import { toBase64, wavFromPcm } from './audio';
import { normalizeLang } from './lang';

export interface SttResult {
  text: string;
  language?: string;
  /** Confidence of the language guess, 0 to 1, when the provider reports it. */
  probability?: number;
}

export interface SttOptions {
  language?: string;
  prompt?: string;
}

export type Stt = (pcm: Uint8Array, opts: SttOptions) => Promise<SttResult>;

interface AiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface SttEnv {
  AI?: AiBinding;
  STT_PROVIDER?: string;
  STT_MODEL?: string;
  STT_API_BASE?: string;
  STT_API_KEY?: string;
}

const DEFAULT_WORKERS_AI_MODEL = '@cf/openai/whisper-large-v3-turbo';

/** Whisper on Cloudflare Workers AI. No extra account or key needed. */
function workersAi(ai: AiBinding, model: string): Stt {
  return async (pcm, opts) => {
    const input: Record<string, unknown> = {
      audio: toBase64(wavFromPcm(pcm)),
      task: 'transcribe',
      vad_filter: true,
    };
    if (opts.language) input.language = opts.language;
    if (opts.prompt) input.initial_prompt = opts.prompt;
    const out = (await ai.run(model, input)) as {
      text?: string;
      transcription_info?: { language?: string; language_probability?: number };
    };
    const info = out?.transcription_info;
    return {
      text: (out?.text ?? '').trim(),
      language: normalizeLang(info?.language),
      ...(typeof info?.language_probability === 'number' ? { probability: info.language_probability } : {}),
    };
  };
}

/**
 * Any service that speaks the OpenAI `/audio/transcriptions` API
 * (OpenAI, Groq, a self-hosted whisper server, ...). Lets the model be
 * upgraded with three settings and no code change.
 */
function openAiCompatible(base: string, key: string | undefined, model: string): Stt {
  const url = `${base.replace(/\/+$/, '')}/audio/transcriptions`;
  return async (pcm, opts) => {
    const form = new FormData();
    form.append('file', new Blob([wavFromPcm(pcm)], { type: 'audio/wav' }), 'chunk.wav');
    form.append('model', model);
    form.append('response_format', 'json');
    if (opts.language) form.append('language', opts.language);
    if (opts.prompt) form.append('prompt', opts.prompt);
    const res = await fetch(url, {
      method: 'POST',
      headers: key ? { authorization: `Bearer ${key}` } : {},
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`stt http ${res.status} ${detail}`.trim());
    }
    const out = (await res.json()) as { text?: string; language?: string };
    return { text: (out.text ?? '').trim(), language: normalizeLang(out.language) };
  };
}

export function makeStt(env: SttEnv): Stt {
  const provider = (env.STT_PROVIDER || 'workers-ai').toLowerCase();
  if (provider === 'openai-compatible') {
    if (!env.STT_API_BASE || !env.STT_MODEL) {
      throw new Error('STT_PROVIDER=openai-compatible needs STT_API_BASE and STT_MODEL');
    }
    return openAiCompatible(env.STT_API_BASE, env.STT_API_KEY, env.STT_MODEL);
  }
  if (provider === 'workers-ai') {
    if (!env.AI) throw new Error('Workers AI binding "AI" is missing');
    return workersAi(env.AI, env.STT_MODEL || DEFAULT_WORKERS_AI_MODEL);
  }
  throw new Error(`unknown STT_PROVIDER "${provider}"`);
}
