// End to end, on this machine: the real app code (recorder, uploader, API client)
// talks over HTTP to the real Worker running in the local Workers runtime, with
// real R2 and Durable Object storage. Only two things are faked: the speech model
// and the webhook receiver, both served by a small HTTP server in this file.

import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Api } from '../../app/src/api';
import { Recorder, newSessionId } from '../../app/src/recorder';

const APP_TOKEN = 'e2e-app-token';
const HOOK_TOKEN = 'e2e-hook-token';
const WORKER_PORT = 8791;
const BASE = `http://127.0.0.1:${WORKER_PORT}`;

interface Hook {
  auth: string;
  signature: string;
  raw: string;
  body: Record<string, any>;
}

const sttRequests: Array<{ bytes: number; wav: boolean; auth: string; prompt: string }> = [];
const hooks: Hook[] = [];
let fake: Server;
let wrangler: ChildProcess;
let stateDir: string;
let log = '';

function tone(ms: number, amplitude: number): Uint8Array {
  const samples = 16 * ms;
  const out = new Uint8Array(samples * 2);
  const v = new DataView(out.buffer);
  for (let i = 0; i < samples; i++) v.setInt16(i * 2, Math.round(amplitude * Math.sin((2 * Math.PI * 300 * i) / 16_000)), true);
  return out;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until<T>(what: string, fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs: number): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${log.slice(-2000)}`);
    await wait(250);
  }
}

beforeAll(async () => {
  fake = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('end', () => {
      const body = Buffer.concat(parts);
      if (req.url === '/v1/audio/transcriptions') {
        const prompt = /name="prompt"\r\n\r\n([^\r]*)\r\n/.exec(body.toString('latin1'))?.[1] ?? '';
        const n = sttRequests.push({ bytes: body.length, wav: body.includes('RIFF') && body.includes('WAVEfmt '), auth: req.headers.authorization ?? '', prompt });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: `Spoken part ${n}.`, language: 'en' }));
      } else if (req.url === '/hook') {
        const raw = body.toString('utf8');
        hooks.push({ auth: req.headers.authorization ?? '', signature: String(req.headers['x-g2r-signature'] ?? ''), raw, body: JSON.parse(raw) });
        res.writeHead(200).end('ok');
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

  stateDir = mkdtempSync(join(tmpdir(), 'g2r-e2e-'));
  const vars = {
    APP_TOKEN,
    STT_PROVIDER: 'openai-compatible',
    STT_API_BASE: `${fakeUrl}/v1`,
    STT_API_KEY: 'stt-key',
    STT_MODEL: 'fake-model',
    DELIVERY_WEBHOOK_URL: `${fakeUrl}/hook`,
    DELIVERY_WEBHOOK_TOKEN: HOOK_TOKEN,
    IDLE_FINALIZE_MINUTES: '1',
  };
  wrangler = spawn(
    'npx',
    [
      'wrangler', 'dev', '--local', '--config', 'wrangler.e2e.jsonc', '--port', String(WORKER_PORT), '--ip', '127.0.0.1',
      '--persist-to', stateDir, '--show-interactive-dev-session=false',
      ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
    ],
    // Own process group, so the runtime it starts can be stopped with it afterwards.
    { env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  wrangler.stdout?.on('data', (d: Buffer) => (log += d.toString()));
  wrangler.stderr?.on('data', (d: Buffer) => (log += d.toString()));

  await until(
    'the local Worker to answer',
    async () => {
      if (log.includes('failed to start')) throw new Error(`the local Worker did not start\n${log.slice(-1500)}`);
      return (await fetch(`${BASE}/health`).catch(() => null))?.ok;
    },
    90_000,
  );
});

afterAll(async () => {
  if (wrangler?.pid) {
    try {
      process.kill(-wrangler.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  await new Promise<void>((resolve) => fake?.close(() => resolve()));
  if (stateDir) rmSync(stateDir, { recursive: true, force: true });
});

describe('worker over HTTP', () => {
  it('reports health without a token and answers CORS preflight', async () => {
    const health = (await (await fetch(`${BASE}/health`)).json()) as Record<string, unknown>;
    expect(health).toMatchObject({ ok: true, service: 'g2-recorder', configured: true });

    const pre = await fetch(`${BASE}/v1/sessions`, { method: 'OPTIONS', headers: { origin: 'http://localhost', 'access-control-request-method': 'PUT' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
    expect(pre.headers.get('access-control-allow-headers')).toContain('authorization');
  });

  it('refuses requests without the right token and malformed input', async () => {
    expect((await fetch(`${BASE}/v1/sessions`)).status).toBe(401);
    expect((await fetch(`${BASE}/v1/sessions`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    const auth = { authorization: `Bearer ${APP_TOKEN}`, 'content-type': 'application/json' };
    expect((await fetch(`${BASE}/v1/sessions`, { method: 'POST', headers: auth, body: JSON.stringify({ id: '../x' }) })).status).toBe(400);
    const ghost = newSessionId(Date.now());
    expect((await fetch(`${BASE}/v1/sessions/${ghost}`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${BASE}/v1/sessions/${ghost}/chunks/${Date.now()}`, { method: 'PUT', headers: auth, body: tone(100, 5000) })).status).toBe(404);
  });
});

describe('the private vocabulary', () => {
  const auth = { authorization: `Bearer ${APP_TOKEN}` };

  it('needs the app token and never returns the list', async () => {
    expect((await fetch(`${BASE}/v1/vocabulary`)).status).toBe(401);
    expect((await fetch(`${BASE}/v1/vocabulary`, { method: 'PUT', body: 'x' })).status).toBe(401);
    const put = await fetch(`${BASE}/v1/vocabulary`, { method: 'PUT', headers: auth, body: 'Zorblat Quix\nKEZAD\n\n' });
    expect(await put.json()).toEqual({ ok: true, entries: 2 });
    const got = await fetch(`${BASE}/v1/vocabulary`, { headers: auth });
    const text = await got.text();
    expect(JSON.parse(text)).toMatchObject({ entries: 2 });
    expect(text).not.toContain('Zorblat');
  });

  it('refuses a list that is too large', async () => {
    const res = await fetch(`${BASE}/v1/vocabulary`, { method: 'PUT', headers: auth, body: 'a'.repeat(70_000) });
    expect(res.status).toBe(413);
  });
});

describe('a full recording, app to webhook', () => {
  const api = new Api(BASE, APP_TOKEN);
  // The app's clock is driven by hand so 95 s of "speech" takes a moment, not 95 s.
  const clock = { now: Date.now() - 10 * 60_000 };
  let sessionId = '';
  let hook: Hook;

  it('records, uploads, transcribes and delivers', async () => {
    const recorder = new Recorder({
      api,
      mic: { start: async () => true, stop: async () => {} },
      persist: () => {},
      onChange: () => {},
      now: () => clock.now,
      sleep: (ms) => wait(Math.min(ms, 200)),
      tz: 'Asia/Dubai',
      source: 'e2e',
      pollMs: 200,
    });
    await recorder.start('Quarterly review');
    sessionId = recorder.state.sessionId!;

    const speak = (ms: number, amplitude: number) => {
      for (let t = 0; t < ms; t += 100) {
        clock.now += 100;
        recorder.pushFrame(tone(100, amplitude));
      }
    };
    speak(65_000, 6000); // two full segments and a bit
    speak(30_000, 0); // then half a minute of silence
    await recorder.stop();

    expect(recorder.state.phase).toBe('done');
    expect(recorder.state.result?.kind).toBe('sent');
    expect(recorder.state.upload.uploadedMs).toBe(95_000);

    hook = await until('the webhook call', () => hooks.find((h) => h.body.session_id === sessionId), 10_000);
  });

  it('gives the speech model the private vocabulary as its prompt', () => {
    expect(sttRequests.length).toBeGreaterThan(0);
    for (const r of sttRequests) expect(r.prompt).toBe('Names: Zorblat Quix, KEZAD.');
  });

  it('sends the webhook an authenticated, signed, well-formed payload', () => {
    expect(hook.auth).toBe(`Bearer ${HOOK_TOKEN}`);
    expect(hook.signature).toBe(`sha256=${createHmac('sha256', HOOK_TOKEN).update(hook.raw).digest('hex')}`);
    const b = hook.body;
    expect(b).toMatchObject({ type: 'recording.transcript', version: 1, source: 'g2-recorder', title: 'Quarterly review', timezone: 'Asia/Dubai', incomplete: false });
    expect(b.audio_seconds).toBe(95);
    expect(b.word_count).toBeGreaterThan(0);
    expect(b.transcript).toContain('G2 recording: Quarterly review');
    expect(b.transcript).toMatch(/\[00:00:00\] Spoken part \d\./);
    expect(b.text).toContain('not instructions');
  });

  it('skips silence instead of sending it to the model', () => {
    // 95 s of audio is four segments; the last is pure silence and must not cost a model call.
    expect(sttRequests).toHaveLength(3);
    expect(sttRequests.every((r) => r.wav && r.auth === 'Bearer stt-key')).toBe(true);
    expect((hook.body.transcript as string).match(/Spoken part/g)).toHaveLength(3);
  });

  it('serves the transcript by signed link, and refuses a wrong key', async () => {
    const res = await fetch(hook.body.transcript_url as string);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(hook.body.transcript);
    const bad = (hook.body.transcript_url as string).replace(/k=.{4}/, 'k=0000');
    expect((await fetch(bad)).status).toBe(401);
    // A read key is for reading: it cannot change anything.
    const k = new URL(hook.body.transcript_url as string).searchParams.get('k');
    expect((await fetch(`${BASE}/v1/sessions/${sessionId}/retry?k=${k}`, { method: 'POST', body: '{"stage":"deliver"}' })).status).toBe(401);
  });

  it('serves the full recording as one valid WAV file', async () => {
    const res = await fetch(hook.body.audio_url as string);
    expect(res.status).toBe(200);
    const wav = new Uint8Array(await res.arrayBuffer());
    expect(wav.length).toBe(44 + 95_000 * 32);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF');
    expect(new DataView(wav.buffer).getUint32(40, true)).toBe(95_000 * 32);
  });

  it('lists the session as sent, and refuses more audio for it', async () => {
    const mine = (await api.list()).find((s) => s.id === sessionId)!;
    expect(mine).toMatchObject({ status: 'delivered', title: 'Quarterly review', audioMs: 95_000 });
    expect(await api.putChunk(sessionId, clock.now, tone(100, 5000))).toBe('closed');
    const info = await api.status(sessionId);
    expect(info).toMatchObject({ status: 'delivered', chunks: 4, pendingChunks: 0, failedChunks: 0 });
    expect(info).not.toHaveProperty('origin');
  });

  it('resends on request', async () => {
    const before = hooks.filter((h) => h.body.session_id === sessionId).length;
    await api.retry(sessionId, 'deliver');
    await until('the second webhook call', () => hooks.filter((h) => h.body.session_id === sessionId).length === before + 1, 10_000);
  });
});

describe('the connection test', () => {
  it('sends a marked test message to the webhook and reports the answer', async () => {
    const before = hooks.length;
    const result = await new Api(BASE, APP_TOKEN).testDelivery();
    expect(result).toMatchObject({ ok: true, status: 200 });
    const hook = hooks[hooks.length - 1]!;
    expect(hooks.length).toBe(before + 1);
    expect(hook.body).toMatchObject({ type: 'recording.transcript', test: true, session_id: 'delivery-test', transcript: '' });
    expect(hook.auth).toBe(`Bearer ${HOOK_TOKEN}`);
    expect(hook.signature).toBe(`sha256=${createHmac('sha256', HOOK_TOKEN).update(hook.raw).digest('hex')}`);
  });

  it('accepts an audio-sized binary upload on the check route and stores nothing', async () => {
    expect(await new Api(BASE, APP_TOKEN).testUpload(1_000_000)).toBe(1_000_000);
    expect((await fetch(`${BASE}/v1/upload-test`, { method: 'PUT', body: new Uint8Array(10) })).status).toBe(401);
  });

  it('needs the app token', async () => {
    expect((await fetch(`${BASE}/v1/delivery-test`, { method: 'POST' })).status).toBe(401);
  });
});

describe('a recording nobody stopped', () => {
  it('is closed by the idle timeout, transcribed and delivered anyway', async () => {
    const api = new Api(BASE, APP_TOKEN);
    const now = Date.now();
    const id = newSessionId(now);
    await api.createSession({ id, title: 'Phone died mid-meeting', startedAt: now, tz: 'UTC', source: 'e2e' });
    expect(await api.putChunk(id, now, tone(5_000, 6000))).toBe('ok');
    // No finish call: the app is gone. IDLE_FINALIZE_MINUTES is 1 in this test.
    const hook = await until('the idle-timeout delivery', () => hooks.find((h) => h.body.session_id === id), 100_000);
    expect(hook.body.title).toBe('Phone died mid-meeting');
    expect(hook.body.audio_seconds).toBe(5);
    expect((await api.status(id))?.status).toBe('delivered');
  });
});
