import { describe, expect, it } from 'vitest';
import { peakRms, wavFromPcm, wavHeader } from '../src/audio';
import { DEFAULT_CONFIG, SessionCore, cleanText, type Bucket, type Config, type Deps, type Kv, fitPayload, payloadBytes } from '../src/core';
import type { Stt } from '../src/stt';
import { buildTranscript, clock, human } from '../src/transcript';
import type { ChunkRec, DeliverResult, DeliveryPayload, Meta } from '../src/types';
import { MAX_PROMPT_CHARS, SESSION_ID_RE, buildSttPrompt, readKey, safeEqual } from '../src/util';

const ID = '20261129T184500Z-ab12cd34';
const T0 = 1_796_000_000_000;

/** `ms` of a 440 Hz tone at the given amplitude, or silence when amplitude is 0. */
function tone(ms: number, amplitude: number): ArrayBuffer {
  const samples = Math.floor((16_000 * ms) / 1000);
  const buf = new ArrayBuffer(samples * 2);
  const v = new DataView(buf);
  for (let i = 0; i < samples; i++) v.setInt16(i * 2, Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 16_000)), true);
  return buf;
}

function harness(opts: { stt?: Stt; deliver?: ((p: DeliveryPayload) => Promise<DeliverResult>) | null; cfg?: Partial<Config> } = {}) {
  const store = new Map<string, unknown>();
  const objects = new Map<string, { data: Uint8Array; meta?: Record<string, string> }>();
  const state = { now: T0, alarm: null as number | null };
  const sttCalls: number[] = [];
  const delivered: DeliveryPayload[] = [];

  const kv: Kv = {
    get: async <T,>(k: string) => structuredClone(store.get(k)) as T | undefined,
    put: async (k, v) => void store.set(k, structuredClone(v)),
    list: async <T,>(prefix: string) => {
      const out = new Map<string, T>();
      for (const k of [...store.keys()].sort()) if (k.startsWith(prefix)) out.set(k, structuredClone(store.get(k)) as T);
      return out;
    },
  };
  const bucket: Bucket = {
    put: async (key, value, options) => {
      const data = typeof value === 'string' ? new TextEncoder().encode(value) : new Uint8Array(value as ArrayBuffer);
      objects.set(key, { data: data.slice(), meta: options?.customMetadata });
    },
    get: async (key) => {
      const o = objects.get(key);
      return o ? { arrayBuffer: async () => o.data.slice().buffer } : null;
    },
  };
  const defaultStt: Stt = async (pcm) => {
    sttCalls.push(pcm.length);
    return { text: `words from ${pcm.length} bytes.`, language: 'en' };
  };
  const deps: Deps = {
    kv,
    bucket,
    stt: () => opts.stt ?? defaultStt,
    deliver:
      opts.deliver === null
        ? undefined
        : (opts.deliver ??
          (async (p) => {
            delivered.push(p);
            return { ok: true, status: 200 };
          })),
    links: async (m) => ({ transcriptUrl: `${m.origin}/t/${m.id}`, audioUrl: `${m.origin}/a/${m.id}` }),
    now: () => state.now,
    setAlarm: async (at) => void (state.alarm = at),
    cfg: { ...DEFAULT_CONFIG, ...opts.cfg },
  };
  const core = new SessionCore(deps);

  /** Fire alarms until none is due, advancing the clock to each alarm time. */
  async function drain(maxRuns = 200): Promise<number> {
    let runs = 0;
    while (state.alarm !== null && runs < maxRuns) {
      const at = state.alarm;
      state.alarm = null;
      if (at > state.now) state.now = at;
      await core.alarm();
      runs++;
    }
    return runs;
  }
  const text = (key: string) => new TextDecoder().decode(objects.get(key)!.data);
  return { core, state, store, objects, sttCalls, delivered, drain, text };
}

async function start(h: ReturnType<typeof harness>, title = 'Weekly review'): Promise<Meta> {
  return h.core.create({ id: ID, title, tz: 'Asia/Dubai', startedAt: T0, origin: 'https://w.example' });
}

describe('audio helpers', () => {
  it('writes a valid 44-byte WAV header', () => {
    const h = wavHeader(32_000);
    const v = new DataView(h.buffer);
    expect(String.fromCharCode(...h.subarray(0, 4))).toBe('RIFF');
    expect(v.getUint32(4, true)).toBe(36 + 32_000);
    expect(v.getUint32(24, true)).toBe(16_000);
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint32(40, true)).toBe(32_000);
    expect(wavFromPcm(new Uint8Array(10)).length).toBe(54);
  });

  it('finds the loudest window, so brief speech in silence is not skipped', () => {
    expect(peakRms(new Uint8Array(tone(1000, 0)))).toBe(0);
    const mixed = new Uint8Array(32_000 * 5);
    mixed.set(new Uint8Array(tone(500, 8000)), 32_000 * 2);
    expect(peakRms(mixed)).toBeGreaterThan(5000);
  });
});

describe('text clean-up', () => {
  it('drops known silence hallucinations only when the chunk is quiet', () => {
    expect(cleanText(' You. ', 200, 120)).toBe('');
    expect(cleanText('Thank you.', 300, 120)).toBe('');
    expect(cleanText('Thank you.', 5000, 120)).toBe('Thank you.');
    expect(cleanText('We agreed  the\nrent.', 200, 120)).toBe('We agreed the rent.');
    expect(cleanText(' ... ', 5000, 120)).toBe('');
  });
});

describe('ids and keys', () => {
  it('accepts only well-formed session ids', () => {
    expect(SESSION_ID_RE.test(ID)).toBe(true);
    expect(SESSION_ID_RE.test('../../etc')).toBe(false);
    expect(SESSION_ID_RE.test('20261129T184500Z-AB12CD34')).toBe(false);
  });

  it('derives a stable per-session read key that differs per session and token', async () => {
    const a = await readKey('token-1', ID);
    expect(a).toHaveLength(40);
    expect(await readKey('token-1', ID)).toBe(a);
    expect(await readKey('token-2', ID)).not.toBe(a);
    expect(await readKey('token-1', '20261129T184500Z-zzzzzzzz')).not.toBe(a);
    expect(await safeEqual(a, a)).toBe(true);
    expect(await safeEqual(a, `${a}x`)).toBe(false);
  });
});

describe('session lifecycle', () => {
  it('records, transcribes and delivers a normal session', async () => {
    const h = harness();
    await start(h);
    for (let i = 0; i < 8; i++) {
      h.state.now = T0 + i * 30_000;
      expect(await h.core.addChunk(T0 + i * 30_000, tone(30_000, 6000))).toMatchObject({ ok: true, chunks: i + 1 });
    }
    h.state.now = T0 + 240_000;
    expect((await h.core.finish('stopped'))?.status).toBe('processing');
    await h.drain();

    const meta = (await h.core.meta())!;
    expect(meta.status).toBe('delivered');
    expect(meta.pendingChunks).toBe(0);
    expect(meta.audioMs).toBe(240_000);
    expect(meta.spanMs).toBe(240_000);
    expect(h.sttCalls).toHaveLength(8);
    expect(h.delivered).toHaveLength(1);

    const p = h.delivered[0]!;
    expect(p.session_id).toBe(ID);
    expect(p.duration_seconds).toBe(240);
    expect(p.incomplete).toBe(false);
    expect(p.transcript).toContain('G2 recording: Weekly review');
    expect(p.transcript).toContain('[00:00:00]');
    expect(p.transcript).toContain('[00:02:00]');
    expect(p.transcript).toContain('(Asia/Dubai)');
    expect(p.transcript_url).toBe(`https://w.example/t/${ID}`);
    // The summary line must frame the transcript as content, never as a command.
    expect(p.text).toContain('not instructions');
    expect(p.text).not.toContain('words from');
    expect(h.text(`transcripts/${ID}.txt`)).toBe(p.transcript);
    expect(h.objects.get(`meta/${ID}.json`)?.meta?.status).toBe('delivered');
  });

  it('is idempotent for create, repeated chunks and repeated finish', async () => {
    const h = harness();
    const a = await start(h);
    const b = await h.core.create({ id: ID, title: 'Other', origin: 'https://w.example' });
    expect(b.title).toBe(a.title);

    const audio = tone(10_000, 6000);
    await h.core.addChunk(T0, audio);
    const again = await h.core.addChunk(T0, audio);
    expect(again).toMatchObject({ ok: true, chunks: 1, audioMs: 10_000 });

    await h.core.finish('stopped');
    await h.core.finish('stopped');
    await h.drain();
    expect(h.delivered).toHaveLength(1);
    expect(h.sttCalls).toHaveLength(1);
  });

  it('refuses chunks once closed, so the app can roll over to a new session', async () => {
    const h = harness();
    await start(h);
    await h.core.addChunk(T0, tone(5000, 6000));
    await h.core.finish('stopped');
    expect(await h.core.addChunk(T0 + 5000, tone(5000, 6000))).toEqual({ ok: false, reason: 'closed' });
    // A session the server has never heard of is reported as such, not created implicitly.
    expect(await harness().core.addChunk(T0, tone(10, 1))).toEqual({ ok: false, reason: 'not_found' });
  });

  it('closes an abandoned recording after the idle timeout and still delivers it', async () => {
    const h = harness({ cfg: { idleFinalizeMs: 20 * 60_000 } });
    await start(h);
    h.state.now = T0 + 60_000;
    await h.core.addChunk(T0 + 30_000, tone(30_000, 6000));

    // First alarm (20 min after creation) is early: audio arrived 1 min in, so it re-arms.
    h.state.alarm = null;
    h.state.now = T0 + 20 * 60_000;
    await h.core.alarm();
    expect((await h.core.meta())!.status).toBe('recording');
    expect(h.state.alarm).toBe(T0 + 60_000 + 20 * 60_000);

    await h.drain();
    const meta = (await h.core.meta())!;
    expect(meta.status).toBe('delivered');
    expect(meta.finishReason).toBe('idle-timeout');
  });

  it('skips silent chunks without calling the model and marks a silent session empty', async () => {
    const h = harness();
    await start(h);
    await h.core.addChunk(T0, tone(30_000, 0));
    await h.core.addChunk(T0 + 30_000, tone(30_000, 20));
    await h.core.finish('stopped');
    await h.drain();
    expect(h.sttCalls).toHaveLength(0);
    expect((await h.core.meta())!.status).toBe('empty');
    expect(h.delivered).toHaveLength(0);
  });

  it('marks a session with no audio empty straight away', async () => {
    const h = harness();
    await start(h);
    expect((await h.core.finish('stopped'))?.status).toBe('empty');
    expect(h.delivered).toHaveLength(0);
  });

  it('retries a failing chunk, then delivers an incomplete transcript rather than nothing', async () => {
    let calls = 0;
    const h = harness({
      stt: async (pcm) => {
        calls++;
        if (pcm.length === 32_000 * 7) throw new Error('could not decode audio');
        return { text: 'fine.', language: 'en' };
      },
    });
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.addChunk(T0 + 10_000, tone(7000, 6000));
    await h.core.addChunk(T0 + 17_000, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();

    const meta = (await h.core.meta())!;
    expect(meta.status).toBe('delivered');
    expect(meta.failedChunks).toBe(1);
    expect(calls).toBe(2 + DEFAULT_CONFIG.maxAttempts);
    expect(h.delivered[0]!.incomplete).toBe(true);
    expect(h.delivered[0]!.transcript).toContain('could not be transcribed');
    expect(h.delivered[0]!.text).toContain('some audio could not be transcribed');
  });

  it('waits out a used-up daily allowance for hours, then finishes the whole recording', async () => {
    // The model refuses everything until five hours from now, as when a daily quota resets.
    const resetAt = T0 + 5 * 3_600_000;
    let refused = 0;
    const h = harness({
      stt: async () => {
        if (h.state.now < resetAt) {
          refused++;
          throw new Error('4006: you have used up your daily free allocation of 10,000 neurons');
        }
        return { text: 'finally transcribed.', language: 'en' };
      },
    });
    await start(h);
    for (let i = 0; i < 8; i++) await h.core.addChunk(T0 + i * 30_000, tone(1000, 6000));
    await h.core.finish('stopped');

    // First pass: every chunk is refused. The session pauses instead of giving up.
    await h.core.alarm();
    await h.core.alarm();
    let meta = (await h.core.meta())!;
    expect(meta.status).toBe('processing');
    expect(meta.failedChunks).toBe(0);
    expect(meta.pendingChunks).toBe(8);
    expect(meta.waitingFor).toContain('daily free allocation');
    expect(meta.waitingUntil).toBeGreaterThan(h.state.now);
    expect(h.delivered).toHaveLength(0);

    await h.drain(500);
    meta = (await h.core.meta())!;
    expect(meta.status).toBe('delivered');
    expect(meta.failedChunks).toBe(0);
    expect(meta.waitingUntil).toBeUndefined();
    expect(h.state.now).toBeGreaterThanOrEqual(resetAt);
    expect(h.state.now).toBeLessThan(resetAt + 3 * 3_600_000); // picked up within a few hours of the reset
    expect(refused).toBeGreaterThan(8);
    expect(h.delivered).toHaveLength(1);
    expect(h.delivered[0]!.incomplete).toBe(false);
    expect(h.delivered[0]!.transcript.match(/finally transcribed/g)).toHaveLength(8);
  });

  it('gives up on a usage limit only after more than a day, and says so', async () => {
    const h = harness({ stt: async () => Promise.reject(new Error('429 too many requests')) });
    await start(h);
    await h.core.addChunk(T0, tone(1000, 6000));
    await h.core.finish('stopped');
    await h.drain(500);
    const meta = (await h.core.meta())!;
    expect(h.state.now - T0).toBeGreaterThan(24 * 3_600_000);
    expect(meta.failedChunks).toBe(1);
    expect(h.delivered[0]!.incomplete).toBe(true);
  });

  it('does not let one chunk that is waiting to retry hold up the others', async () => {
    const order: string[] = [];
    let firstTry = true;
    const h = harness({
      cfg: { batch: 1, concurrency: 1 },
      stt: async (pcm) => {
        const name = pcm.length === 32_000 ? 'A' : 'B';
        if (name === 'A' && firstTry) {
          firstTry = false;
          order.push('A fails');
          throw new Error('connection reset');
        }
        order.push(`${name} ok`);
        return { text: `${name}.`, language: 'en' };
      },
    });
    await start(h);
    await h.core.addChunk(T0, tone(1000, 6000)); // A
    await h.core.addChunk(T0 + 30_000, tone(2000, 6000)); // B
    await h.core.finish('stopped');
    await h.drain();
    expect(order).toEqual(['A fails', 'B ok', 'A ok']);
    // Transcribed out of order, but the transcript is still in time order.
    expect(h.delivered[0]!.transcript).toMatch(/\[00:00:00\] A\.\n\n\[00:00:30\] B\./);
  });

  it('still reports when nothing could be transcribed, and re-runs on request', async () => {
    let broken = true;
    const h = harness({
      stt: async () => {
        if (broken) throw new Error('bad key');
        return { text: 'recovered text.', language: 'en' };
      },
    });
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    expect((await h.core.meta())!.status).toBe('delivered');
    expect(h.delivered[0]!.incomplete).toBe(true);
    expect(h.delivered[0]!.word_count).toBe(0);

    broken = false;
    await h.core.retry('transcribe');
    await h.drain();
    expect(h.delivered).toHaveLength(2);
    expect(h.delivered[1]!.incomplete).toBe(false);
    expect(h.delivered[1]!.transcript).toContain('recovered text.');
  });

  it('keeps retrying delivery with backoff, then parks the transcript for pulling', async () => {
    let attempts = 0;
    const h = harness({
      deliver: async () => {
        attempts++;
        return attempts < 4 ? { ok: false, status: 503, detail: 'asleep' } : { ok: true, status: 200 };
      },
    });
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    expect(attempts).toBe(4);
    expect((await h.core.meta())!.status).toBe('delivered');

    const dead = harness({ deliver: async () => ({ ok: false, status: 500 }), cfg: { deliverBackoffMs: [1000, 2000] } });
    await start(dead);
    await dead.core.addChunk(T0, tone(10_000, 6000));
    await dead.core.finish('stopped');
    await dead.drain();
    const meta = (await dead.core.meta())!;
    expect(meta.status).toBe('undelivered');
    expect(meta.deliverAttempts).toBe(3);
    expect(dead.objects.has(`transcripts/${ID}.txt`)).toBe(true);

    // Resend by hand once the receiver is back.
    await dead.core.retry('deliver');
    expect((await dead.core.meta())!.status).toBe('transcribed');
  });

  it('falls back to the opening plus a link when the webhook says the body is too large', async () => {
    const seen: DeliveryPayload[] = [];
    const h = harness({
      stt: async () => ({ text: 'word '.repeat(2000).trim(), language: 'en' }), // ~10,000 characters per part
      deliver: async (p) => {
        seen.push(p);
        return p.transcript.length > 25_000 ? { ok: false, status: 413, detail: 'too large' } : { ok: true, status: 200 };
      },
    });
    await start(h);
    for (let i = 0; i < 4; i++) await h.core.addChunk(T0 + i * 30_000, tone(1000, 6000));
    await h.core.finish('stopped');
    await h.drain();

    expect(seen).toHaveLength(2);
    expect(seen[0]!.transcript_truncated).toBe(false);
    expect(seen[1]!.transcript_truncated).toBe(true);
    expect(seen[1]!.transcript.length).toBeLessThan(21_000);
    expect(seen[1]!.transcript).toContain('The full transcript is at transcript_url');
    expect(seen[1]!.word_count).toBe(8000); // counts still describe the whole recording
    // The stored transcript is untouched, and one refusal for size is not counted as a failed attempt.
    expect(h.text(`transcripts/${ID}.txt`).length).toBeGreaterThan(40_000);
    const meta = (await h.core.meta())!;
    expect(meta.status).toBe('delivered');
    expect(meta.deliverAttempts).toBe(0);
  });

  it('does not loop when a short transcript is refused for size', async () => {
    let calls = 0;
    const h = harness({ deliver: async () => (calls++, { ok: false, status: 413 }), cfg: { deliverBackoffMs: [1000] } });
    await start(h);
    await h.core.addChunk(T0, tone(1000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    expect(calls).toBe(2); // first try and one retry later; never the compact resend
    expect((await h.core.meta())!.status).toBe('undelivered');
  });

  it('keeps every message under the receiver\'s size limit, with the link ahead of the text', async () => {
    const bodies: string[] = [];
    const h = harness({
      cfg: { deliverMaxBytes: 3500 },
      stt: async () => ({ text: 'word '.repeat(400).trim(), language: 'en' }), // ~2,000 characters per part
      deliver: async (p) => {
        bodies.push(JSON.stringify(p));
        return { ok: true, status: 200 };
      },
    });
    await start(h);
    for (let i = 0; i < 28; i++) await h.core.addChunk(T0 + i * 30_000, tone(1000, 6000)); // a 14-minute meeting
    await h.core.finish('stopped');
    await h.drain();

    expect(bodies).toHaveLength(1);
    const body = bodies[0]!;
    const sent = JSON.parse(body) as DeliveryPayload;
    expect(new TextEncoder().encode(body).length).toBeLessThanOrEqual(3500);
    expect(sent.transcript_truncated).toBe(true);
    expect(sent.transcript_url).toBe(`https://w.example/t/${ID}`);
    expect(sent.word_count).toBe(28 * 400); // counts describe the whole recording
    expect(sent.transcript).toContain('G2 recording: Weekly review');
    expect(sent.transcript.endsWith('[Cut here to fit. The full transcript is at transcript_url.]')).toBe(true);
    expect(sent.text).toContain('fetch the full transcript from transcript_url');
    // A receiver that cuts the message at 4 KB, or even much earlier, still has the link.
    expect(body.indexOf('"transcript_url"')).toBeLessThan(body.indexOf('"transcript":'));
    expect(body.slice(0, 1500)).toContain(`https://w.example/t/${ID}`);
    // The stored transcript is whole; only the message was shortened.
    expect(h.text(`transcripts/${ID}.txt`).length).toBeGreaterThan(50_000);
  });

  it('leaves a short recording untouched under a size limit', async () => {
    const h = harness({ cfg: { deliverMaxBytes: 3500 } });
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    expect(h.delivered[0]!.transcript_truncated).toBe(false);
    expect(h.delivered[0]!.transcript).toBe(h.text(`transcripts/${ID}.txt`));
    expect(h.delivered[0]!.text).not.toContain('only the opening');
  });

  it('measures the limit in bytes, so Arabic and Hindi text is cut correctly too', async () => {
    const h = harness();
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    const base = h.delivered[0]!;
    for (const sample of ['نبدأ الاجتماع يوم الأحد القادم. ', 'ठीक है, हम सोमवार को मिलेंगे। ', 'quote " and \\ and\nnew lines. ', '😀😀😀😀😀😀😀😀']) {
      const long = { ...base, transcript: sample.repeat(600) };
      expect(payloadBytes(long)).toBeGreaterThan(3500);
      const fitted = fitPayload(long, 3500);
      expect(payloadBytes(fitted)).toBeLessThanOrEqual(3500);
      expect(fitted.transcript_truncated).toBe(true);
      expect(fitted.transcript.length).toBeGreaterThan(200);
      // Still valid text: no character split in half.
      expect(JSON.parse(JSON.stringify(fitted)).transcript).toBe(fitted.transcript);
      expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(fitted.transcript)).toBe(false);
    }
    expect(fitPayload(base, 0)).toBe(base);
  });

  it('treats a thrown delivery error like a failed attempt', async () => {
    let n = 0;
    const h = harness({
      deliver: async () => {
        if (n++ === 0) throw new Error('network down');
        return { ok: true, status: 204 };
      },
    });
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    expect((await h.core.meta())!.status).toBe('delivered');
    expect(n).toBe(2);
  });

  it('keeps the transcript when asked to re-transcribe audio that has been deleted', async () => {
    const h = harness();
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    const before = h.text(`transcripts/${ID}.txt`);
    expect(await h.core.audioAvailable()).toBe(true);

    for (const key of [...h.objects.keys()]) if (key.startsWith('audio/')) h.objects.delete(key); // the 30-day rule ran
    expect(await h.core.audioAvailable()).toBe(false);
    const meta = await h.core.retry('transcribe');
    await h.drain();

    expect(meta?.status).toBe('delivered');
    expect(h.text(`transcripts/${ID}.txt`)).toBe(before);
    expect(h.delivered).toHaveLength(1);
    // Sending the kept transcript again still works.
    await h.core.retry('deliver');
    await h.drain();
    expect(h.delivered).toHaveLength(2);
    expect(h.delivered[1]!.transcript).toBe(before);
  });

  it('stops at transcribed when no webhook is configured', async () => {
    const h = harness({ deliver: null });
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    expect((await h.core.meta())!.status).toBe('transcribed');
    expect(h.state.alarm).toBeNull();
  });

  it('handles a three-hour recording in batches', async () => {
    const h = harness({ cfg: { batch: 6, concurrency: 3 } });
    await start(h);
    const audio = tone(1000, 6000); // small payloads; timestamps still spaced 30 s apart
    for (let i = 0; i < 360; i++) await h.core.addChunk(T0 + i * 30_000, audio);
    await h.core.finish('stopped');
    const runs = await h.drain(500);
    expect(runs).toBe(60);
    expect(h.sttCalls).toHaveLength(360);
    expect((await h.core.meta())!.status).toBe('delivered');
    expect((await h.core.chunkList())[359]).toEqual({ s: T0 + 359 * 30_000, b: 32_000 });
  });

  it('caps the number of chunks per session', async () => {
    const h = harness({ cfg: { maxChunks: 2 } });
    await start(h);
    await h.core.addChunk(T0, tone(100, 6000));
    await h.core.addChunk(T0 + 100, tone(100, 6000));
    expect(await h.core.addChunk(T0 + 200, tone(100, 6000))).toEqual({ ok: false, reason: 'too_many' });
  });
});

describe('transcript layout', () => {
  const meta = { id: ID, title: 'Site walk', tz: 'Asia/Dubai', startedAt: T0 } as Meta;
  const rec = (offsetS: number, durS: number, t?: string, st: ChunkRec['st'] = 'd'): ChunkRec => ({
    s: T0 + offsetS * 1000,
    d: durS * 1000,
    b: durS * 32_000,
    st,
    a: 0,
    ...(t ? { t, l: 'en' } : {}),
  });

  it('formats clocks and durations', () => {
    expect(clock(3_725_000)).toBe('01:02:05');
    expect(human(59_000)).toBe('59s');
    expect(human(125_000)).toBe('2m 05s');
    expect(human(3_725_000)).toBe('1h 02m');
  });

  it('joins adjacent chunks and starts a new paragraph every two minutes', () => {
    const tr = buildTranscript(meta, [rec(0, 30, 'One.'), rec(30, 30, 'Two.'), rec(60, 30, 'Three.'), rec(90, 30, 'Four.'), rec(120, 30, 'Five.')]);
    expect(tr.paragraphs).toEqual([
      { offsetMs: 0, text: 'One. Two. Three. Four.' },
      { offsetMs: 120_000, text: 'Five.' },
    ]);
    expect(tr.words).toBe(5);
    expect(tr.language).toBe('en');
  });

  it('calls out long holes in the audio and failed segments, in time order', () => {
    const tr = buildTranscript(meta, [rec(200, 30, 'After.'), rec(0, 30, 'Before.'), rec(30, 30, undefined, 'f')]);
    expect(tr.body).toBe(
      ['[00:00:00] Before.', '[00:00:30] (30s of audio could not be transcribed)', '[00:01:00] (no audio captured for 2m 20s)', '[00:03:20] After.'].join('\n\n'),
    );
    expect(tr.failedChunks).toBe(1);
    expect(tr.words).toBe(2);
    expect(tr.text).toContain('Length: 3m 50s (audio captured: 1m 30s)');
    expect(tr.text).toContain('Note: 1 segment(s) could not be transcribed');
  });

  it('falls back to UTC for an unknown time zone', () => {
    const tr = buildTranscript({ ...meta, tz: 'Not/AZone' }, [rec(0, 10, 'Hi.')]);
    expect(tr.text).toContain('(UTC)');
  });
});

describe('mixed languages', () => {
  const langs = { languages: ['en', 'ar', 'hi', 'ur', 'gu', 'ml', 'ta', 'tl', 'bn', 'fa'] };

  it('tags switches, reports shares and pins doubtful parts to the main language', async () => {
    const calls: { bytes: number; language?: string }[] = [];
    // Part lengths (seconds) pick what the stand-in model "hears".
    const heard: Record<number, { text: string; language: string; probability: number }> = {
      30: { text: 'Good morning, let us start.', language: 'en', probability: 0.98 },
      20: { text: 'السلام عليكم، نبدأ بالموقع.', language: 'ar', probability: 0.95 },
      10: { text: 'કેમ છો, બધું બરાબર છે.', language: 'hi', probability: 0.8 }, // Gujarati text labelled Hindi
      9: { text: 'mumble', language: 'cy', probability: 0.6 }, // outside the list
    };
    // One part at a time, so the main language is known when the doubtful part arrives.
    const g = harness({
      cfg: { ...langs, batch: 1, concurrency: 1 },
      stt: async (pcm, opts) => {
        calls.push({ bytes: pcm.length, language: opts.language });
        if (opts.language) return { text: 'So, next item.', language: opts.language };
        return heard[pcm.length / 32_000]!;
      },
    });
    await start(g);
    await g.core.addChunk(T0, tone(30_000, 6000));
    await g.core.addChunk(T0 + 30_000, tone(20_000, 6000));
    await g.core.addChunk(T0 + 50_000, tone(10_000, 6000));
    await g.core.addChunk(T0 + 60_000, tone(9_000, 6000));
    await g.core.finish('stopped');
    calls.length = 0;
    await g.drain();

    // Only the part outside the list was sent twice, the second time pinned to English.
    expect(calls.filter((c) => c.language)).toEqual([{ bytes: 9 * 32_000, language: 'en' }]);

    const p = g.delivered[0]!;
    expect(p.language).toBe('en');
    expect(p.languages).toEqual([
      { code: 'en', name: 'English', share: 57 },
      { code: 'ar', name: 'Arabic', share: 29 },
      { code: 'gu', name: 'Gujarati', share: 14 },
    ]);
    expect(p.transcript).toContain('Languages: en 57%, ar 29%, gu 14%');
    expect(p.transcript).toContain('[00:00:30] (ar) السلام عليكم');
    expect(p.transcript).toContain('[00:00:50] (gu) કેમ છો');
    expect(p.transcript).toContain('[00:01:00] So, next item.');
    expect(p.transcript).not.toContain('mumble');
    expect(p.text).toContain('Languages: English 57%, Arabic 29%, Gujarati 14%');
    expect(p.text).not.toContain('السلام');
  });

  it('keeps the first result when the pinned pass fails', async () => {
    const h = harness({
      cfg: langs,
      stt: async (_pcm, opts) => {
        if (opts.language) throw new Error('model error');
        return { text: 'Kumusta, salamat po.', language: 'xx', probability: 0.9 };
      },
    });
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    const p = h.delivered[0]!;
    expect(p.transcript).toContain('Kumusta, salamat po.');
    expect(p.language).toBe('xx');
    expect(p.text).toContain('Language: xx, not translated');
  });

  it('never re-runs parts when a language is forced', async () => {
    let calls = 0;
    const h = harness({
      cfg: { ...langs, language: 'en' },
      stt: async () => {
        calls++;
        return { text: 'Hello.', language: 'cy', probability: 0.1 };
      },
    });
    await start(h);
    await h.core.addChunk(T0, tone(10_000, 6000));
    await h.core.finish('stopped');
    await h.drain();
    expect(calls).toBe(1);
    expect(h.delivered[0]!.language).toBe('en');
    expect(h.delivered[0]!.languages).toEqual([{ code: 'en', name: 'English', share: 100 }]);
  });
});

describe('speech model prompt with the private names list', () => {
  it('is empty when neither the prompt nor the names are set', () => {
    expect(buildSttPrompt(undefined, undefined)).toBeUndefined();
    expect(buildSttPrompt('  ', ' \n , ')).toBeUndefined();
  });

  it('keeps the public prompt unchanged when there are no names', () => {
    expect(buildSttPrompt('KEZAD, KNX.', undefined)).toBe('KEZAD, KNX.');
  });

  it('accepts commas, semicolons and new lines, trims and drops repeats', () => {
    expect(buildSttPrompt(undefined, ' Alpha One,Bravo;\r\nCharlie  Two\nAlpha One\n')).toBe('Names: Alpha One, Bravo, Charlie Two.');
  });

  it('appends the names after the public prompt', () => {
    expect(buildSttPrompt('KEZAD, KNX.', 'Alpha\nBravo')).toBe('KEZAD, KNX. Names: Alpha, Bravo.');
  });

  it('stays under the cap and never cuts a name in half', () => {
    const names = Array.from({ length: 200 }, (_, i) => `Person${i} Surname${i}`).join('\n');
    const out = buildSttPrompt('Jargon.', names)!;
    expect(out.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(out.endsWith('.')).toBe(true);
    const listed = out.replace(/^Jargon\. Names: /, '').replace(/\.$/, '').split(', ');
    for (const n of listed) expect(n).toMatch(/^Person\d+ Surname\d+$/);
    expect(listed.length).toBeGreaterThan(10);
  });
});
