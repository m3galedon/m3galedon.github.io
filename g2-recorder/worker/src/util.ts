// Kept out of index.ts: a Worker's entry module may only export handlers and classes.
export const VERSION = '0.1.2';

const enc = new TextEncoder();

export const SESSION_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[a-z0-9]{8}$/;

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

export function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacHex(key: string, message: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', k, enc.encode(message)));
}

/** Constant-time string comparison (compares digests so length does not leak). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(a)),
    crypto.subtle.digest('SHA-256', enc.encode(b)),
  ]);
  const x = new Uint8Array(da);
  const y = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

/** Per-session read key, so a transcript link can be handed to another system without the app token. */
export async function readKey(appToken: string, sessionId: string): Promise<string> {
  return (await hmacHex(appToken, `read:${sessionId}`)).slice(0, 40);
}

export function pad13(n: number): string {
  return String(Math.max(0, Math.floor(n))).padStart(13, '0');
}

export function chunkKey(sessionId: string, startMs: number): string {
  return `audio/${sessionId}/${pad13(startMs)}.pcm`;
}

export function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = raw === undefined || raw === '' ? NaN : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Whisper reads at most about 224 tokens of prompt and silently drops the rest,
 * so the combined prompt is capped well inside that.
 */
export const MAX_PROMPT_CHARS = 800;

/**
 * The speech model's spelling hint: the public STT_PROMPT (jargon) plus the
 * private STT_NAMES list, which is a Worker secret fed from a GitHub secret and
 * never appears in this repository. Names may be separated by commas, semicolons
 * or new lines. Names that would push the prompt past the cap are left out
 * whole, never cut in half.
 */
export function buildSttPrompt(prompt: string | undefined, names: string | undefined): string | undefined {
  const base = (prompt ?? '').trim().replace(/\s+/g, ' ');
  const list = [...new Set((names ?? '').split(/[,;\n\r]+/).map((n) => n.trim().replace(/\s+/g, ' ')).filter(Boolean))];
  let out = base;
  if (list.length) {
    let line = '';
    for (const name of list) {
      const next = line ? `${line}, ${name}` : `Names: ${name}`;
      if ((out ? out.length + 1 : 0) + next.length + 1 > MAX_PROMPT_CHARS) break;
      line = next;
    }
    if (line) out = out ? `${out} ${line}.` : `${line}.`;
  }
  return out ? out.slice(0, MAX_PROMPT_CHARS) : undefined;
}
