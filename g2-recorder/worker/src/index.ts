// G2 Session Recorder backend.
//
//   glasses app --(30 s PCM chunks)--> Worker --> R2 (audio) + Durable Object (state)
//   on stop / idle timeout:  Durable Object alarm --> speech-to-text --> transcript --> webhook
//
// Every route except /health needs `Authorization: Bearer <APP_TOKEN>`. Read-only
// routes for one session also accept `?k=<read key>` so a link can be handed on.

import { DurableObject } from 'cloudflare:workers';
import { wavHeader } from './audio';
import { DEFAULT_CONFIG, SessionCore, type AddChunkResult, type Config } from './core';
import { deliverWebhook } from './deliver';
import { DEFAULT_LANGUAGES, parseLanguageList } from './lang';
import { makeStt, type SttEnv } from './stt';
import type { CreateInput, Meta } from './types';
import { SESSION_ID_RE, VERSION, buildSttPrompt, chunkKey, clampInt, errorMessage, json, readKey, safeEqual } from './util';

const MAX_CHUNK_BYTES = 4 * 1024 * 1024; // ~2 minutes of audio; the app sends ~30 s

/**
 * Private spelling list (names and terms), written by the daily vocabulary sync
 * with the app token. It is only ever read into the speech model's prompt: no
 * route returns its contents, and it is never logged.
 */
const VOCABULARY_KEY = 'private/vocabulary.txt';
const MAX_VOCABULARY_BYTES = 64 * 1024;

async function readVocabulary(bucket: R2Bucket): Promise<string> {
  const obj = await bucket.get(VOCABULARY_KEY);
  return obj ? obj.text() : '';
}

export interface Env extends SttEnv {
  BUCKET: R2Bucket;
  SESSION: DurableObjectNamespace<SessionDO>;
  APP_TOKEN?: string;
  DELIVERY_WEBHOOK_URL?: string;
  DELIVERY_WEBHOOK_TOKEN?: string;
  IDLE_FINALIZE_MINUTES?: string;
  DELIVERY_MAX_BYTES?: string;
  SILENCE_RMS?: string;
  STT_LANGUAGE?: string;
  STT_LANGUAGES?: string;
  STT_MIN_LANGUAGE_CONFIDENCE?: string;
  STT_PROMPT?: string;
  /** Secret: private list of names for spelling, never in the repository. */
  STT_NAMES?: string;
}

function configFromEnv(env: Env): Config {
  const prompt = buildSttPrompt(env.STT_PROMPT, env.STT_NAMES);
  return {
    ...DEFAULT_CONFIG,
    idleFinalizeMs: clampInt(env.IDLE_FINALIZE_MINUTES, 20, 1, 240) * 60_000,
    silenceRms: clampInt(env.SILENCE_RMS, DEFAULT_CONFIG.silenceRms, 0, 20_000),
    deliverMaxBytes: clampInt(env.DELIVERY_MAX_BYTES, 0, 0, 50_000_000),
    ...(env.STT_LANGUAGE ? { language: env.STT_LANGUAGE } : {}),
    languages: env.STT_LANGUAGES === undefined ? DEFAULT_LANGUAGES : parseLanguageList(env.STT_LANGUAGES),
    minLanguageProbability: clampInt(env.STT_MIN_LANGUAGE_CONFIDENCE, 50, 0, 100) / 100,
    ...(prompt ? { prompt } : {}),
  };
}

export class SessionDO extends DurableObject<Env> {
  private core(): SessionCore {
    const env = this.env;
    const storage = this.ctx.storage;
    const webhook = env.DELIVERY_WEBHOOK_URL;
    let vocabulary: Promise<string> | undefined;
    return new SessionCore({
      kv: {
        get: (key) => storage.get(key),
        put: (key, value) => storage.put(key, value),
        list: (prefix) => storage.list({ prefix }),
      },
      bucket: env.BUCKET,
      stt: () => {
        const base = makeStt(env);
        return async (pcm, opts) => {
          // Read once per run: the list changes at most daily. The STT_NAMES secret comes first.
          vocabulary ??= readVocabulary(env.BUCKET).catch(() => '');
          const prompt = buildSttPrompt(env.STT_PROMPT, `${env.STT_NAMES ?? ''}\n${await vocabulary}`);
          return base(pcm, { ...opts, ...(prompt ? { prompt } : {}) });
        };
      },
      deliver: webhook ? (payload) => deliverWebhook(webhook, env.DELIVERY_WEBHOOK_TOKEN, payload) : undefined,
      links: async (meta) => {
        const k = await readKey(env.APP_TOKEN ?? '', meta.id);
        const base = `${meta.origin}/v1/sessions/${meta.id}`;
        return { transcriptUrl: `${base}/transcript?k=${k}`, audioUrl: `${base}/audio.wav?k=${k}` };
      },
      now: () => Date.now(),
      setAlarm: (at) => storage.setAlarm(at),
      cfg: configFromEnv(env),
    });
  }

  create(input: CreateInput & { origin: string }): Promise<Meta> {
    return this.core().create(input);
  }
  addChunk(startMs: number, body: ArrayBuffer): Promise<AddChunkResult> {
    return this.core().addChunk(startMs, body);
  }
  finish(reason: string): Promise<Meta | undefined> {
    return this.core().finish(reason);
  }
  retry(stage: 'transcribe' | 'deliver'): Promise<Meta | undefined> {
    return this.core().retry(stage);
  }
  status(): Promise<Meta | undefined> {
    return this.core().meta();
  }
  chunkList(): Promise<Array<{ s: number; b: number }>> {
    return this.core().chunkList();
  }
  audioAvailable(): Promise<boolean> {
    return this.core().audioAvailable();
  }

  override async alarm(): Promise<void> {
    try {
      await this.core().alarm();
    } catch (e) {
      // Never lose the pipeline to an unexpected error: log and try again shortly.
      console.error('alarm failed', errorMessage(e));
      await this.ctx.storage.setAlarm(Date.now() + 30_000);
    }
  }
}

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
  'access-control-allow-headers': 'authorization,content-type',
  'access-control-max-age': '86400',
};

function withCors(res: Response): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
  return out;
}

/** Strip internal fields before a session leaves the Worker; say whether a webhook will receive it. */
function publicMeta(meta: Meta, env: Env): Omit<Meta, 'origin'> & { webhook: boolean } {
  const { origin: _origin, ...rest } = meta;
  return { ...rest, webhook: Boolean(env.DELIVERY_WEBHOOK_URL) };
}

async function hasAppToken(req: Request, env: Env): Promise<boolean> {
  const header = req.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return token !== '' && (await safeEqual(token, env.APP_TOKEN ?? ''));
}

async function hasReadKey(url: URL, env: Env, sessionId: string): Promise<boolean> {
  const k = url.searchParams.get('k') ?? '';
  return k !== '' && (await safeEqual(k, await readKey(env.APP_TOKEN ?? '', sessionId)));
}

function stub(env: Env, id: string) {
  return env.SESSION.get(env.SESSION.idFromName(id));
}

async function listSessions(env: Env, limit: number): Promise<unknown[]> {
  const rows: Array<{ key: string; md: Record<string, string> }> = [];
  let cursor: string | undefined;
  for (let page = 0; page < 5; page++) {
    const res = await env.BUCKET.list({ prefix: 'meta/', include: ['customMetadata'], limit: 1000, cursor });
    for (const o of res.objects) rows.push({ key: o.key, md: o.customMetadata ?? {} });
    if (!res.truncated) break;
    cursor = res.cursor;
  }
  // Ids start with a UTC timestamp, so key order is time order.
  rows.sort((a, b) => (a.key < b.key ? 1 : -1));
  return rows.slice(0, limit).map(({ key, md }) => {
    let title = md.title ?? '';
    try {
      title = decodeURIComponent(title);
    } catch {
      /* keep the raw value */
    }
    return {
      id: key.slice('meta/'.length, -'.json'.length),
      status: md.status ?? 'unknown',
      title,
      startedAt: Number(md.startedAt ?? 0),
      audioMs: Number(md.audioMs ?? 0),
      words: Number(md.words ?? 0),
    };
  });
}

function audioStream(env: Env, id: string, chunks: Array<{ s: number; b: number }>): ReadableStream<Uint8Array> {
  const total = chunks.reduce((n, c) => n + c.b, 0);
  let i = -1;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (i === -1) {
        i = 0;
        controller.enqueue(wavHeader(total));
        return;
      }
      const c = chunks[i++];
      if (!c) {
        controller.close();
        return;
      }
      const obj = await env.BUCKET.get(chunkKey(id, c.s));
      // Keep the declared length right even if one object is missing.
      controller.enqueue(obj ? new Uint8Array(await obj.arrayBuffer()) : new Uint8Array(c.b));
    },
  });
}

async function route(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;

  if (path === '/health' || path === '/') {
    return json({ ok: true, service: 'g2-recorder', version: VERSION, configured: Boolean(env.APP_TOKEN) });
  }
  if (!env.APP_TOKEN) return json({ error: 'not_configured', hint: 'set the APP_TOKEN secret' }, 503);

  const app = await hasAppToken(req, env);

  if (path === '/v1/sessions') {
    if (!app) return json({ error: 'unauthorized' }, 401);
    if (method === 'GET') {
      const limit = clampInt(url.searchParams.get('limit') ?? undefined, 30, 1, 200);
      return json({ sessions: await listSessions(env, limit) });
    }
    if (method === 'POST') {
      const body = (await req.json().catch(() => null)) as CreateInput | null;
      if (!body || typeof body.id !== 'string' || !SESSION_ID_RE.test(body.id)) {
        return json({ error: 'bad_request', hint: 'id must look like 20261129T184500Z-ab12cd34' }, 400);
      }
      if (body.continues !== undefined && (typeof body.continues !== 'string' || !SESSION_ID_RE.test(body.continues))) {
        return json({ error: 'bad_request', hint: 'continues must be a session id' }, 400);
      }
      const meta = await stub(env, body.id).create({
        id: body.id,
        title: typeof body.title === 'string' ? body.title : undefined,
        source: typeof body.source === 'string' ? body.source : undefined,
        tz: typeof body.tz === 'string' ? body.tz : undefined,
        startedAt: typeof body.startedAt === 'number' ? body.startedAt : undefined,
        continues: body.continues,
        origin: url.origin,
      });
      return json({ session: publicMeta(meta, env) }, 201);
    }
    return json({ error: 'method_not_allowed' }, 405);
  }

  if (path === '/v1/vocabulary') {
    // Replace (PUT) or clear (DELETE) the private spelling list. GET says only how many entries it has.
    if (!app) return json({ error: 'unauthorized' }, 401);
    if (method === 'GET') {
      const obj = await env.BUCKET.get(VOCABULARY_KEY);
      const entries = obj ? (await obj.text()).split(/[,;\n\r]+/).filter((e) => e.trim()).length : 0;
      return json({ entries, updatedAt: obj?.uploaded.toISOString() ?? null });
    }
    if (method === 'DELETE') {
      await env.BUCKET.delete(VOCABULARY_KEY);
      return json({ ok: true, entries: 0 });
    }
    if (method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    const text = await req.text();
    if (new TextEncoder().encode(text).length > MAX_VOCABULARY_BYTES) {
      return json({ error: 'too_large', hint: `at most ${MAX_VOCABULARY_BYTES} bytes` }, 413);
    }
    await env.BUCKET.put(VOCABULARY_KEY, text, { httpMetadata: { contentType: 'text/plain; charset=utf-8' } });
    return json({ ok: true, entries: text.split(/[,;\n\r]+/).filter((e) => e.trim()).length });
  }

  if (path === '/v1/upload-test') {
    // Proves an audio-sized binary upload gets from the app to here. Nothing is stored.
    if (!app) return json({ error: 'unauthorized' }, 401);
    if (method !== 'PUT') return json({ error: 'method_not_allowed' }, 405);
    const body = await req.arrayBuffer();
    return json({ ok: true, bytes: body.byteLength });
  }

  if (path === '/v1/delivery-test') {
    // Lets the owner check the webhook address and token from the app, without recording anything.
    if (!app) return json({ error: 'unauthorized' }, 401);
    if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
    if (!env.DELIVERY_WEBHOOK_URL) return json({ ok: false, error: 'no_webhook' });
    const now = new Date().toISOString();
    const result = await deliverWebhook(env.DELIVERY_WEBHOOK_URL, env.DELIVERY_WEBHOOK_TOKEN, {
      type: 'recording.transcript',
      version: 1,
      source: 'g2-recorder',
      test: true,
      text: 'Connection test from the G2 Session Recorder. No recording was made and nothing needs doing.',
      session_id: 'delivery-test',
      title: 'Connection test',
      started_at: now,
      ended_at: now,
      timezone: 'UTC',
      duration_seconds: 0,
      audio_seconds: 0,
      word_count: 0,
      incomplete: false,
      transcript_truncated: false,
      transcript: '',
      transcript_url: '',
      audio_url: '',
    }).catch((e: unknown) => ({ ok: false, status: 0, detail: errorMessage(e) }));
    return json(result);
  }

  const m = /^\/v1\/sessions\/([^/]+)(?:\/(.+))?$/.exec(path);
  if (!m) return json({ error: 'not_found' }, 404);
  const id = m[1]!;
  const rest = m[2] ?? '';
  if (!SESSION_ID_RE.test(id)) return json({ error: 'not_found' }, 404);

  const readOnly = method === 'GET';
  if (!app && !(readOnly && (await hasReadKey(url, env, id)))) return json({ error: 'unauthorized' }, 401);

  const session = stub(env, id);

  if (rest === '' && method === 'GET') {
    const meta = await session.status();
    return meta ? json({ session: publicMeta(meta, env) }) : json({ error: 'not_found' }, 404);
  }

  const chunk = /^chunks\/(\d{1,15})$/.exec(rest);
  if (chunk && method === 'PUT') {
    const startMs = Number(chunk[1]);
    const declared = Number(req.headers.get('content-length') ?? '0');
    if (declared > MAX_CHUNK_BYTES) return json({ error: 'too_large' }, 413);
    const body = await req.arrayBuffer();
    if (body.byteLength === 0 || body.byteLength % 2 !== 0) {
      return json({ error: 'bad_request', hint: 'body must be non-empty 16-bit PCM' }, 400);
    }
    if (body.byteLength > MAX_CHUNK_BYTES) return json({ error: 'too_large' }, 413);
    if (startMs < 1_500_000_000_000 || startMs > Date.now() + 86_400_000) {
      return json({ error: 'bad_request', hint: 'chunk start must be an epoch time in ms' }, 400);
    }
    const res = await session.addChunk(startMs, body);
    if (res.ok) return json(res);
    if (res.reason === 'not_found') return json({ error: 'not_found' }, 404);
    if (res.reason === 'closed') return json({ error: 'session_closed' }, 409);
    return json({ error: 'too_many_chunks' }, 409);
  }

  if (rest === 'finish' && method === 'POST') {
    const body = (await req.json().catch(() => ({}))) as { reason?: unknown };
    const meta = await session.finish(typeof body.reason === 'string' ? body.reason : 'stopped');
    return meta ? json({ session: publicMeta(meta, env) }) : json({ error: 'not_found' }, 404);
  }

  if (rest === 'retry' && method === 'POST') {
    const body = (await req.json().catch(() => ({}))) as { stage?: unknown };
    if (body.stage !== 'transcribe' && body.stage !== 'deliver') {
      return json({ error: 'bad_request', hint: 'stage must be "transcribe" or "deliver"' }, 400);
    }
    if (body.stage === 'transcribe' && (await session.status()) && !(await session.audioAvailable())) {
      return json({ error: 'audio_expired', hint: 'the audio was deleted; the existing transcript is kept' }, 409);
    }
    const meta = await session.retry(body.stage);
    return meta ? json({ session: publicMeta(meta, env) }) : json({ error: 'not_found' }, 404);
  }

  if ((rest === 'transcript' || rest === 'transcript.json') && method === 'GET') {
    const asJson = rest.endsWith('.json');
    const obj = await env.BUCKET.get(`transcripts/${id}.${asJson ? 'json' : 'txt'}`);
    if (!obj) return json({ error: 'not_ready' }, 404);
    return new Response(obj.body, {
      headers: {
        'content-type': asJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }

  if (rest === 'audio.wav' && method === 'GET') {
    let chunks = await session.chunkList();
    if (chunks.length === 0) return json({ error: 'not_found' }, 404);
    if (!(await session.audioAvailable())) {
      return json({ error: 'audio_expired', hint: 'old audio is deleted automatically; the transcript is kept' }, 410);
    }
    // Optional window, in chunks (~30 s each), for plans with a low subrequest limit.
    const from = clampInt(url.searchParams.get('from') ?? undefined, 0, 0, chunks.length);
    const count = clampInt(url.searchParams.get('count') ?? undefined, chunks.length, 1, chunks.length);
    chunks = chunks.slice(from, from + count);
    return new Response(audioStream(env, id, chunks), {
      headers: {
        'content-type': 'audio/wav',
        'content-disposition': `attachment; filename="${id}.wav"`,
        'cache-control': 'no-store',
      },
    });
  }

  return json({ error: 'not_found' }, 404);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      return withCors(await route(req, env, new URL(req.url)));
    } catch (e) {
      console.error('request failed', errorMessage(e));
      return withCors(json({ error: 'internal' }, 500));
    }
  },
} satisfies ExportedHandler<Env>;
