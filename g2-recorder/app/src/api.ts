// Client for the g2-recorder Worker.

export type ServerStatus = 'recording' | 'processing' | 'transcribed' | 'delivered' | 'undelivered' | 'empty';

export interface SessionInfo {
  id: string;
  title: string;
  status: ServerStatus;
  startedAt: number;
  audioMs: number;
  spanMs?: number;
  chunks?: number;
  pendingChunks?: number;
  failedChunks?: number;
  words: number;
  deliverError?: string;
}

export interface SessionDescriptor {
  id: string;
  title: string;
  startedAt: number;
  tz: string;
  source: string;
  continues?: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The part of the API the uploader needs, so tests can fake it. */
export interface RecorderApi {
  createSession(d: SessionDescriptor): Promise<void>;
  /** 'closed' means the server no longer accepts audio for this session. */
  putChunk(sessionId: string, startMs: number, pcm: Uint8Array): Promise<'ok' | 'closed'>;
  finish(sessionId: string, reason: string): Promise<SessionInfo | null>;
  status(sessionId: string): Promise<SessionInfo | null>;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export class Api implements RecorderApi {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly fetchFn: FetchFn = (input, init) => fetch(input, init),
  ) {}

  get configured(): boolean {
    return this.baseUrl !== '' && this.token !== '';
  }

  private async call(method: string, path: string, body?: BodyInit, contentType?: string, timeoutMs = 30_000): Promise<Response> {
    // The browser's own timeout signal. The Even SDK replaces setTimeout with timers
    // driven by the host app, so a hand-rolled timeout could fire at the wrong moment
    // and cancel an upload that was going fine.
    const native = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function';
    const ctrl = native ? null : new AbortController();
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      return await this.fetchFn(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, ...(contentType ? { 'content-type': contentType } : {}) },
        body,
        signal: native ? AbortSignal.timeout(timeoutMs) : ctrl!.signal,
      });
    } catch (e) {
      // Say what actually happened, in words that can be read back from a phone screen.
      const name = e instanceof Error ? e.name : '';
      const text = e instanceof Error ? e.message : String(e);
      if (name === 'TimeoutError' || name === 'AbortError') throw new ApiError(0, `No answer after ${Math.round(timeoutMs / 1000)}s (${method} ${path.split('/').slice(0, 3).join('/')})`);
      throw new ApiError(0, `Could not connect: ${text || name || 'unknown error'} (${method})`);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  private async fail(res: Response): Promise<never> {
    const detail = await res.text().catch(() => '');
    throw new ApiError(res.status, res.status === 401 ? 'Access token rejected' : `Server answered ${res.status} ${detail.slice(0, 80)}`.trim());
  }

  async health(): Promise<{ ok: boolean; version: string; configured: boolean }> {
    const res = await this.call('GET', '/health', undefined, undefined, 10_000);
    if (!res.ok) await this.fail(res);
    return (await res.json()) as { ok: boolean; version: string; configured: boolean };
  }

  async createSession(d: SessionDescriptor): Promise<void> {
    const res = await this.call('POST', '/v1/sessions', JSON.stringify(d), 'application/json');
    if (!res.ok) await this.fail(res);
  }

  async putChunk(sessionId: string, startMs: number, pcm: Uint8Array): Promise<'ok' | 'closed'> {
    const res = await this.call('PUT', `/v1/sessions/${sessionId}/chunks/${startMs}`, pcm as unknown as BodyInit, 'application/octet-stream', 60_000);
    if (res.ok) return 'ok';
    if (res.status === 409 || res.status === 404) return 'closed';
    return this.fail(res);
  }

  async finish(sessionId: string, reason: string): Promise<SessionInfo | null> {
    const res = await this.call('POST', `/v1/sessions/${sessionId}/finish`, JSON.stringify({ reason }), 'application/json');
    if (res.status === 404) return null;
    if (!res.ok) await this.fail(res);
    return ((await res.json()) as { session: SessionInfo }).session;
  }

  async status(sessionId: string): Promise<SessionInfo | null> {
    const res = await this.call('GET', `/v1/sessions/${sessionId}`);
    if (res.status === 404) return null;
    if (!res.ok) await this.fail(res);
    return ((await res.json()) as { session: SessionInfo }).session;
  }

  async list(limit = 15): Promise<SessionInfo[]> {
    const res = await this.call('GET', `/v1/sessions?limit=${limit}`);
    if (!res.ok) await this.fail(res);
    return ((await res.json()) as { sessions: SessionInfo[] }).sessions;
  }

  /** Send `bytes` of dummy audio the same way a recording is uploaded; the server only counts it. */
  async testUpload(bytes: number): Promise<number> {
    const res = await this.call('PUT', '/v1/upload-test', new Uint8Array(bytes) as unknown as BodyInit, 'application/octet-stream', 60_000);
    if (!res.ok) await this.fail(res);
    return ((await res.json()) as { bytes: number }).bytes;
  }

  /** Ask the server to send a harmless test message to the webhook, and report how it answered. */
  async testDelivery(): Promise<{ ok: boolean; status?: number; detail?: string; error?: string }> {
    const res = await this.call('POST', '/v1/delivery-test', '{}', 'application/json', 45_000);
    if (!res.ok) await this.fail(res);
    return (await res.json()) as { ok: boolean; status?: number; detail?: string; error?: string };
  }

  async retry(sessionId: string, stage: 'transcribe' | 'deliver'): Promise<void> {
    const res = await this.call('POST', `/v1/sessions/${sessionId}/retry`, JSON.stringify({ stage }), 'application/json');
    if (!res.ok) await this.fail(res);
  }
}
