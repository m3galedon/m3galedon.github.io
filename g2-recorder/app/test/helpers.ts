import type { RecorderApi, ServerStatus, SessionDescriptor, SessionInfo } from '../src/api';
import { Recorder, type ActivePointer, type RecorderDeps } from '../src/recorder';

export const T0 = 1_796_000_000_000;

/** `ms` of PCM at a constant amplitude (0 = silence). */
export function pcm(ms: number, amplitude: number): Uint8Array {
  const samples = Math.floor(16 * ms);
  const out = new Uint8Array(samples * 2);
  const v = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) v.setInt16(i * 2, i % 2 === 0 ? amplitude : -amplitude, true);
  return out;
}

/** Let pending promise chains run. */
export async function settle(rounds = 30): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

interface FakeSession {
  desc: SessionDescriptor;
  chunks: Array<{ startMs: number; bytes: number }>;
  closed: boolean;
  finished?: string;
  polls: number;
}

/** In-memory stand-in for the Worker. */
export class FakeServer implements RecorderApi {
  sessions = new Map<string, FakeSession>();
  calls: string[] = [];
  /** While true every call fails, like a phone with no signal. */
  offline = false;
  /** Fail this many upcoming calls with a network-style error. */
  failNext = 0;
  failWith = 'Failed to fetch';
  /** Statuses returned by successive status() calls after finish. */
  afterFinish: ServerStatus[] = ['processing', 'delivered'];
  webhook = true;

  private maybeFail(): void {
    if (this.offline) throw new Error(this.failWith);
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error(this.failWith);
    }
  }

  private info(s: FakeSession, status: ServerStatus): SessionInfo & { webhook: boolean } {
    const audioMs = s.chunks.reduce((n, c) => n + c.bytes / 32, 0);
    return {
      id: s.desc.id,
      title: s.desc.title,
      status,
      startedAt: s.desc.startedAt,
      audioMs,
      spanMs: audioMs,
      chunks: s.chunks.length,
      pendingChunks: status === 'processing' ? s.chunks.length : 0,
      words: status === 'delivered' || status === 'transcribed' ? 1234 : 0,
      webhook: this.webhook,
    };
  }

  async createSession(d: SessionDescriptor): Promise<void> {
    this.calls.push(`create:${d.id}`);
    this.maybeFail();
    if (!this.sessions.has(d.id)) this.sessions.set(d.id, { desc: d, chunks: [], closed: false, polls: 0 });
  }

  async putChunk(sessionId: string, startMs: number, data: Uint8Array): Promise<'ok' | 'closed'> {
    this.calls.push(`put:${sessionId}:${startMs}`);
    this.maybeFail();
    const s = this.sessions.get(sessionId);
    if (!s || s.closed) return 'closed';
    if (!s.chunks.some((c) => c.startMs === startMs)) s.chunks.push({ startMs, bytes: data.length });
    return 'ok';
  }

  async finish(sessionId: string, reason: string): Promise<SessionInfo | null> {
    this.calls.push(`finish:${sessionId}`);
    this.maybeFail();
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    s.closed = true;
    s.finished = reason;
    return this.info(s, s.chunks.length ? 'processing' : 'empty');
  }

  async status(sessionId: string): Promise<SessionInfo | null> {
    this.calls.push(`status:${sessionId}`);
    this.maybeFail();
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    const status = this.afterFinish[Math.min(s.polls++, this.afterFinish.length - 1)]!;
    return this.info(s, status);
  }

  /** Simulate the server's idle timeout closing a session. */
  close(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s) s.closed = true;
  }

  totalMs(sessionId: string): number {
    return (this.sessions.get(sessionId)?.chunks ?? []).reduce((n, c) => n + c.bytes / 32, 0);
  }
}

export function rig(overrides: Partial<RecorderDeps> = {}) {
  const server = new FakeServer();
  const clock = { now: T0 };
  const mic = { starts: 0, stops: 0, ok: true };
  const saved: Array<ActivePointer | null> = [];
  let changes = 0;
  const recorder = new Recorder({
    api: server,
    mic: {
      start: async () => {
        mic.starts++;
        return mic.ok;
      },
      stop: async () => void mic.stops++,
    },
    persist: (p) => void saved.push(p ? { ...p } : null),
    onChange: () => void changes++,
    now: () => clock.now,
    // Sleeping yields to other work and advances the fake clock instead of waiting.
    // Time stands still while the fake server is offline, so retry loops do not skew timestamps.
    sleep: (ms) =>
      new Promise<void>((resolve) =>
        setTimeout(() => {
          if (!server.offline) clock.now += ms;
          resolve();
        }, 0),
      ),
    tz: 'Asia/Dubai',
    source: 'g2',
    pollMs: 4000,
    ...overrides,
  });

  /** Feed `ms` of audio as 100 ms frames, advancing the clock in step. */
  function speak(ms: number, amplitude = 6000): void {
    for (let t = 0; t < ms; t += 100) {
      clock.now += 100;
      recorder.pushFrame(pcm(100, amplitude));
    }
  }

  return { recorder, server, clock, mic, saved, speak, changes: () => changes };
}
