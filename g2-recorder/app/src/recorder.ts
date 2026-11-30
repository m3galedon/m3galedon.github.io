// Recording state machine: idle -> recording -> stopping -> processing -> done.
// No SDK or DOM imports, so it runs under test with a fake microphone and API.

import type { RecorderApi, SessionDescriptor, SessionInfo } from './api';
import { BYTES_PER_MS, DEFAULT_SEGMENTER, Segmenter, type SegmenterOptions } from './segmenter';
import { DEFAULT_UPLOADER, Uploader, type UploadStats, type UploaderOptions } from './uploader';

export type Phase = 'idle' | 'recording' | 'stopping' | 'processing' | 'done';

/** Saved on the phone while recording, so a restarted WebView can pick the session back up. */
export interface ActivePointer {
  sessionId: string;
  title: string;
  startedAt: number;
  tz: string;
  /** Last time the app was known to be alive and recording. */
  beatAt: number;
}

export interface Result {
  kind: 'sent' | 'ready' | 'retrying' | 'undelivered' | 'empty' | 'unknown';
  words: number;
  spanMs: number;
  at: number;
}

export interface RecorderState {
  phase: Phase;
  sessionId: string | null;
  title: string;
  startedAt: number | null;
  capturedMs: number;
  lastFrameAt: number | null;
  /** False while the microphone is on but no audio is arriving. */
  micOk: boolean;
  upload: UploadStats;
  server: SessionInfo | null;
  result: Result | null;
  notice: string | null;
}

export interface Mic {
  start(): Promise<boolean>;
  stop(): Promise<void>;
}

export interface RecorderDeps {
  api: RecorderApi;
  mic: Mic;
  persist(active: ActivePointer | null): void;
  onChange(state: RecorderState): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  tz: string;
  source: string;
  segmenter?: SegmenterOptions;
  uploader?: UploaderOptions;
  /** Tunables, overridable in tests. */
  pollMs?: number;
  pollLimitMs?: number;
  micSilenceMs?: number;
}

/** A recording interrupted for longer than this is not resumed automatically. */
export const RESUME_WINDOW_MS = 15 * 60_000;
const HEARTBEAT_MS = 60_000;
const FINISH_BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000];

export function newSessionId(now: number): string {
  const stamp = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  // getRandomValues works on plain-http pages too; randomUUID does not.
  const rand = crypto.getRandomValues(new Uint8Array(8));
  let tail = '';
  for (const b of rand) tail += alphabet[b % alphabet.length];
  return `${stamp}-${tail}`;
}

export function defaultTitle(now: number, tz: string): string {
  const fmt = (timeZone?: string) =>
    new Intl.DateTimeFormat('en-GB', { timeZone, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(now));
  try {
    return `Recording ${fmt(tz)}`;
  } catch {
    return `Recording ${fmt()}`;
  }
}

export class Recorder {
  readonly state: RecorderState;
  private readonly uploader: Uploader;
  private readonly segmenter: Segmenter;
  private lastBeatAt = 0;
  private lastMicRetryAt = 0;
  private generation = 0;

  constructor(private readonly d: RecorderDeps) {
    this.uploader = new Uploader(
      d.api,
      {
        rollover: (closed) => this.rollover(closed),
        onChange: () => this.changed(),
        now: d.now,
        sleep: d.sleep,
      },
      d.uploader ?? DEFAULT_UPLOADER,
    );
    this.segmenter = new Segmenter((segment) => {
      if (this.state.sessionId) this.uploader.enqueue(this.state.sessionId, segment);
    }, d.segmenter ?? DEFAULT_SEGMENTER);
    this.state = {
      phase: 'idle',
      sessionId: null,
      title: '',
      startedAt: null,
      capturedMs: 0,
      lastFrameAt: null,
      micOk: true,
      upload: this.uploader.stats,
      server: null,
      result: null,
      notice: null,
    };
  }

  private changed(): void {
    this.d.onChange(this.state);
  }

  private pointer(): ActivePointer | null {
    const s = this.state;
    if (!s.sessionId || s.startedAt === null) return null;
    return { sessionId: s.sessionId, title: s.title, startedAt: s.startedAt, tz: this.d.tz, beatAt: this.d.now() };
  }

  private beat(): void {
    this.lastBeatAt = this.d.now();
    this.d.persist(this.pointer());
  }

  private rollover(closed: SessionDescriptor): SessionDescriptor {
    const now = this.d.now();
    const next: SessionDescriptor = {
      id: newSessionId(now),
      title: closed.title.endsWith('(continued)') ? closed.title : `${closed.title} (continued)`,
      startedAt: now,
      tz: closed.tz,
      source: closed.source,
      continues: closed.id,
    };
    if (this.state.sessionId === closed.id) {
      this.state.sessionId = next.id;
      this.state.notice = 'Earlier part was sent on its own; continuing in a new part.';
      if (this.state.phase === 'recording') this.beat();
    }
    return next;
  }

  /** Begin a new recording. Capture starts at once; the network is not needed yet. */
  async start(title?: string): Promise<void> {
    if (this.state.phase !== 'idle' && this.state.phase !== 'done') return;
    const now = this.d.now();
    const d: SessionDescriptor = {
      id: newSessionId(now),
      title: title?.trim() || defaultTitle(now, this.d.tz),
      startedAt: now,
      tz: this.d.tz,
      source: this.d.source,
    };
    this.uploader.register(d);
    // Tell the server straight away (without waiting for it), so a wrong token
    // shows up now instead of half a minute in. Uploads retry this if it fails.
    void this.uploader.ensureCreated(d.id).catch((e: unknown) => {
      this.state.upload.lastError = e instanceof Error ? e.message : String(e);
      this.changed();
    });
    await this.begin(d.id, d.title, now, 0);
  }

  /** Continue a recording that was running when the WebView was restarted. */
  async resume(p: ActivePointer): Promise<boolean> {
    if (this.state.phase !== 'idle') return false;
    if (this.d.now() - p.beatAt > RESUME_WINDOW_MS) {
      this.d.persist(null);
      this.state.notice = 'The last recording was interrupted. What was captured is transcribed and sent automatically.';
      this.changed();
      return false;
    }
    // The session exists on the server (or the first upload rolls over to a new part).
    this.uploader.register({ id: p.sessionId, title: p.title, startedAt: p.startedAt, tz: p.tz, source: this.d.source }, true);
    await this.begin(p.sessionId, p.title, p.startedAt, 0);
    this.state.notice = 'Recording resumed.';
    this.changed();
    return true;
  }

  private async begin(sessionId: string, title: string, startedAt: number, capturedMs: number): Promise<void> {
    this.generation++;
    this.segmenter.reset();
    this.uploader.resetCounters();
    Object.assign(this.state, {
      phase: 'recording',
      sessionId,
      title,
      startedAt,
      capturedMs,
      lastFrameAt: null,
      micOk: true,
      server: null,
      result: null,
      notice: null,
    } satisfies Partial<RecorderState>);
    this.beat();
    this.changed();
    const ok = await this.d.mic.start().catch(() => false);
    this.lastMicRetryAt = this.d.now();
    if (!ok && this.state.phase === 'recording') {
      this.state.micOk = false;
      this.changed();
    }
  }

  /** Feed microphone audio (PCM 16 kHz s16le mono). */
  pushFrame(pcm: Uint8Array): void {
    if (this.state.phase !== 'recording' || pcm.length === 0) return;
    const now = this.d.now();
    this.state.capturedMs += pcm.length / BYTES_PER_MS;
    this.state.lastFrameAt = now;
    this.state.micOk = true;
    this.segmenter.push(pcm, now);
  }

  /** Call about once a second: watchdog, heartbeat, and a refresh for the display. */
  tick(): void {
    if (this.state.phase !== 'recording') return;
    const now = this.d.now();
    const silenceLimit = this.d.micSilenceMs ?? 8_000;
    const since = now - (this.state.lastFrameAt ?? this.lastMicRetryAt);
    if (since > silenceLimit) {
      this.state.micOk = false;
      if (now - this.lastMicRetryAt > silenceLimit) {
        this.lastMicRetryAt = now;
        void this.d.mic.start().catch(() => false); // ask for the microphone again
      }
    }
    if (now - this.lastBeatAt >= HEARTBEAT_MS) this.beat();
    this.changed();
  }

  /** Retry uploads now (e.g. after the token was corrected). */
  kick(): void {
    this.uploader.kick();
  }

  /** Stop, upload what is left, close the session and follow it until the transcript is sent. */
  async stop(reason = 'stopped'): Promise<void> {
    if (this.state.phase !== 'recording') return;
    const gen = this.generation;
    const sessionAtStop = this.state.sessionId;
    this.state.phase = 'stopping';
    this.state.notice = null;
    this.changed();
    await this.d.mic.stop().catch(() => undefined);
    this.segmenter.flush();
    this.changed();

    await this.uploader.whenIdle();
    if (gen !== this.generation) return;

    // The session id can change during the drain if the server had closed the first part.
    const sessionId = this.state.sessionId ?? sessionAtStop;
    if (!sessionId) return;
    let info: SessionInfo | null = null;
    for (let attempt = 0; ; attempt++) {
      try {
        await this.uploader.ensureCreated(sessionId);
        info = await this.d.api.finish(sessionId, reason);
        this.state.upload.lastError = null;
        break;
      } catch (e) {
        this.state.upload.lastError = e instanceof Error ? e.message : String(e);
        this.changed();
        await this.d.sleep(FINISH_BACKOFF_MS[Math.min(attempt, FINISH_BACKOFF_MS.length - 1)]!);
        if (gen !== this.generation) return;
      }
    }
    this.d.persist(null);
    this.state.server = info;
    this.state.phase = 'processing';
    this.changed();
    await this.follow(sessionId, gen);
  }

  private async follow(sessionId: string, gen: number): Promise<void> {
    const pollMs = this.d.pollMs ?? 4_000;
    const limit = this.d.pollLimitMs ?? 45 * 60_000;
    const began = this.d.now();
    let transcribedSince: number | null = null;
    let kind: Result['kind'] = 'unknown';

    while (gen === this.generation) {
      const info = this.state.server;
      if (info) {
        if (info.status === 'delivered') kind = 'sent';
        else if (info.status === 'empty') kind = 'empty';
        else if (info.status === 'undelivered') kind = 'undelivered';
        else if (info.status === 'transcribed') {
          const webhook = (info as SessionInfo & { webhook?: boolean }).webhook;
          transcribedSince ??= this.d.now();
          if (webhook === false) kind = 'ready';
          // The webhook is failing; the server keeps retrying for hours. Stop watching.
          else if (this.d.now() - transcribedSince > 90_000) kind = 'retrying';
        }
        if (kind !== 'unknown') break;
      }
      if (this.d.now() - began > limit) break;
      await this.d.sleep(pollMs);
      if (gen !== this.generation) return;
      try {
        this.state.server = (await this.d.api.status(sessionId)) ?? this.state.server;
        this.changed();
      } catch {
        /* offline: keep polling */
      }
    }
    if (gen !== this.generation) return;
    const info = this.state.server;
    this.state.result = { kind, words: info?.words ?? 0, spanMs: info?.spanMs ?? this.state.capturedMs, at: this.d.now() };
    this.state.phase = 'done';
    this.changed();
  }

  /**
   * Give up on the current recording: stop the microphone and forget audio that has
   * not been uploaded. Whatever already reached the server is closed and sent by its
   * idle timeout. This is the way out when uploads cannot get through.
   */
  async discard(): Promise<void> {
    if (this.state.phase !== 'recording' && this.state.phase !== 'stopping') return;
    this.generation++;
    await this.d.mic.stop().catch(() => undefined);
    this.segmenter.reset();
    this.uploader.clear();
    this.d.persist(null);
    Object.assign(this.state, {
      phase: 'idle',
      sessionId: null,
      startedAt: null,
      capturedMs: 0,
      server: null,
      result: null,
      notice: 'Recording discarded.',
    } satisfies Partial<RecorderState>);
    this.changed();
  }

  /** Return to the start screen after the result was shown. */
  acknowledge(): void {
    if (this.state.phase !== 'done') return;
    this.state.phase = 'idle';
    this.state.sessionId = null;
    this.state.startedAt = null;
    this.changed();
  }

  /**
   * The glasses disconnected or the app is being torn down without a clean stop.
   * Send what we have; keep the pointer so a quick relaunch resumes the same session.
   * If nobody comes back, the server closes it after its idle timeout.
   */
  suspend(): void {
    if (this.state.phase !== 'recording') return;
    this.segmenter.flush();
    this.beat();
  }
}
