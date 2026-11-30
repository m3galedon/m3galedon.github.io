// Upload queue. Audio leaves the phone as soon as each segment is cut, so a crash,
// a locked phone or a dead battery loses at most the segment being recorded.
//
// - One upload at a time, in order.
// - Network errors retry forever with backoff; the queue is held in memory meanwhile.
// - If the server says the session is closed (it timed out while we were offline),
//   the remaining audio rolls over into a continuation session.

import type { RecorderApi, SessionDescriptor } from './api';
import { BYTES_PER_MS, type Segment } from './segmenter';

interface Item extends Segment {
  sessionId: string;
}

export interface UploadStats {
  pending: number;
  pendingMs: number;
  uploadedMs: number;
  droppedMs: number;
  lastError: string | null;
  lastOkAt: number | null;
}

export interface UploaderOptions {
  /** Above this much buffered audio the oldest segments are dropped (keeps the WebView alive). */
  maxBufferBytes: number;
  backoffMs: number[];
}

export const DEFAULT_UPLOADER: UploaderOptions = {
  maxBufferBytes: 120 * 1024 * 1024, // about an hour of audio
  backoffMs: [1_000, 2_000, 4_000, 8_000, 15_000, 30_000],
};

export interface UploaderHooks {
  /** Called when a session was closed server-side; returns the descriptor of its continuation. */
  rollover(closed: SessionDescriptor): SessionDescriptor;
  onChange(): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export class Uploader {
  private queue: Item[] = [];
  private queuedBytes = 0;
  private running = false;
  private readonly sessions = new Map<string, SessionDescriptor>();
  private readonly created = new Set<string>();
  private wake: (() => void) | null = null;
  private idleWaiters: Array<() => void> = [];
  private stopped = false;

  readonly stats: UploadStats = { pending: 0, pendingMs: 0, uploadedMs: 0, droppedMs: 0, lastError: null, lastOkAt: null };

  constructor(
    private readonly api: RecorderApi,
    private readonly hooks: UploaderHooks,
    private readonly opts: UploaderOptions = DEFAULT_UPLOADER,
  ) {}

  /** Make a session known. `alreadyCreated` skips the create call when resuming one that exists. */
  register(d: SessionDescriptor, alreadyCreated = false): void {
    this.sessions.set(d.id, d);
    if (alreadyCreated) this.created.add(d.id);
  }

  enqueue(sessionId: string, segment: Segment): void {
    this.queue.push({ sessionId, ...segment });
    this.queuedBytes += segment.pcm.length;
    while (this.queuedBytes > this.opts.maxBufferBytes && this.queue.length > 1) {
      // Never drop the head: it may be mid-upload.
      const [dropped] = this.queue.splice(1, 1);
      this.queuedBytes -= dropped!.pcm.length;
      this.stats.droppedMs += dropped!.pcm.length / BYTES_PER_MS;
    }
    this.refresh();
    void this.pump();
  }

  /** Zero the per-recording counters when a new recording begins. */
  resetCounters(): void {
    this.stats.uploadedMs = 0;
    this.stats.droppedMs = 0;
    this.stats.lastError = null;
  }

  /** Retry now instead of waiting out the backoff (e.g. the user fixed the token). */
  kick(): void {
    this.wake?.();
    void this.pump();
  }

  /** Resolves when everything queued so far has been uploaded. */
  whenIdle(): Promise<void> {
    if (this.queue.length === 0 && !this.running) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** Make sure a session exists on the server even if it has no audio yet. */
  async ensureCreated(sessionId: string): Promise<void> {
    if (this.created.has(sessionId)) return;
    const d = this.sessions.get(sessionId);
    if (!d) throw new Error(`unknown session ${sessionId}`);
    await this.api.createSession(d);
    this.created.add(sessionId);
  }

  /** Throw away everything still waiting to upload (the user discarded the recording). */
  clear(): void {
    this.queue = [];
    this.queuedBytes = 0;
    this.stats.lastError = null;
    this.refresh();
    this.wake?.();
  }

  dispose(): void {
    this.stopped = true;
    this.wake?.();
  }

  private refresh(): void {
    this.stats.pending = this.queue.length;
    this.stats.pendingMs = this.queuedBytes / BYTES_PER_MS;
    this.hooks.onChange();
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    let failures = 0;
    let rollovers = 0;
    try {
      while (this.queue.length > 0 && !this.stopped) {
        const item = this.queue[0]!;
        try {
          await this.ensureCreated(item.sessionId);
          const result = await this.api.putChunk(item.sessionId, item.startMs, item.pcm);
          if (result === 'closed') {
            // A healthy server accepts audio for a brand-new session, so repeated
            // refusals mean something else is wrong: back off instead of spinning.
            if (++rollovers > 3) throw new Error('Server keeps refusing audio');
            this.rollOver(item.sessionId);
            continue;
          }
          rollovers = 0;
          if (this.queue[0] === item) {
            this.queue.shift();
            this.queuedBytes -= item.pcm.length;
          }
          this.stats.uploadedMs += item.pcm.length / BYTES_PER_MS;
          this.stats.lastOkAt = this.hooks.now();
          this.stats.lastError = null;
          failures = 0;
          this.refresh();
        } catch (e) {
          this.stats.lastError = e instanceof Error ? e.message : String(e);
          this.hooks.onChange();
          const wait = this.opts.backoffMs[Math.min(failures, this.opts.backoffMs.length - 1)]!;
          failures++;
          await Promise.race([this.hooks.sleep(wait), new Promise<void>((resolve) => (this.wake = resolve))]);
          this.wake = null;
        }
      }
    } finally {
      this.running = false;
      if (this.queue.length === 0) {
        const waiters = this.idleWaiters;
        this.idleWaiters = [];
        for (const w of waiters) w();
      }
    }
  }

  private rollOver(closedId: string): void {
    const closed = this.sessions.get(closedId);
    if (!closed) throw new Error(`unknown session ${closedId}`);
    const next = this.hooks.rollover(closed);
    this.register(next);
    for (const item of this.queue) if (item.sessionId === closedId) item.sessionId = next.id;
    this.hooks.onChange();
  }
}
