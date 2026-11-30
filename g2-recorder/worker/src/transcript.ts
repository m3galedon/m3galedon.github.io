import type { ChunkRec, Meta } from './types';

const PARAGRAPH_MS = 120_000; // new timestamped paragraph at least every 2 minutes
const BREAK_GAP_MS = 5_000; // a pause in captured audio this long starts a new paragraph
const NOTE_GAP_MS = 30_000; // a hole this long is called out explicitly

export interface Paragraph {
  offsetMs: number;
  text: string;
  /** Language code the model detected for this stretch, when known. */
  lang?: string;
}

/** Languages worth naming in full; anything else is shown by its code. */
const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English', ar: 'Arabic', hi: 'Hindi', gu: 'Gujarati', ur: 'Urdu', ml: 'Malayalam', ta: 'Tamil',
  te: 'Telugu', kn: 'Kannada', mr: 'Marathi', pa: 'Punjabi', bn: 'Bengali', ne: 'Nepali', si: 'Sinhala',
  sd: 'Sindhi', tl: 'Tagalog', fa: 'Persian', ps: 'Pashto', tr: 'Turkish', id: 'Indonesian', fr: 'French',
  de: 'German', es: 'Spanish', it: 'Italian', pt: 'Portuguese', ru: 'Russian', zh: 'Chinese', ja: 'Japanese',
  ko: 'Korean',
};

/** Some services answer "arabic", others "ar". Store the short code either way. */
export function languageCode(raw: string | undefined): string | undefined {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return undefined;
  if (LANGUAGE_NAMES[v]) return v;
  const byName = Object.entries(LANGUAGE_NAMES).find(([, name]) => name.toLowerCase() === v);
  return byName ? byName[0] : v.slice(0, 12);
}

export function languageName(code: string): string {
  return LANGUAGE_NAMES[code] ?? code;
}

export interface Transcript {
  /** Header plus body, ready to read. */
  text: string;
  /** Timestamped paragraphs only. */
  body: string;
  paragraphs: Paragraph[];
  words: number;
  /** The language most of the recording is in. */
  language?: string;
  /** Every language heard, most-spoken first. */
  languages: string[];
  failedChunks: number;
}

export function clock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

export function human(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

export function localTime(epochMs: number, tz: string): string {
  const fmt = (timeZone: string) =>
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(epochMs));
  try {
    return `${fmt(tz)} (${tz})`;
  } catch {
    return `${fmt('UTC')} (UTC)`;
  }
}

function countWords(s: string): number {
  const t = s.trim();
  return t ? t.split(/\s+/).length : 0;
}

export function buildTranscript(meta: Meta, chunks: ChunkRec[]): Transcript {
  const sorted = [...chunks].sort((a, b) => a.s - b.s);
  const paragraphs: Paragraph[] = [];
  const langMs = new Map<string, number>(); // speaking time per language
  let failedChunks = 0;

  const base = sorted.length ? sorted[0]!.s : meta.startedAt;
  let current: Paragraph | null = null;
  let prevEnd = base;

  for (const c of sorted) {
    const offset = c.s - base;
    const gap = c.s - prevEnd;
    prevEnd = c.s + c.d;

    if (gap >= NOTE_GAP_MS) {
      paragraphs.push({ offsetMs: offset - gap, text: `(no audio captured for ${human(gap)})` });
      current = null;
    }
    if (c.st === 'f') {
      failedChunks++;
      paragraphs.push({ offsetMs: offset, text: `(${human(c.d)} of audio could not be transcribed)` });
      current = null;
      continue;
    }
    if (c.st !== 'd' || !c.t) continue;
    if (c.l) langMs.set(c.l, (langMs.get(c.l) ?? 0) + c.d);

    // A change of language starts a new paragraph, so each one can be labelled.
    if (!current || gap >= BREAK_GAP_MS || offset - current.offsetMs >= PARAGRAPH_MS || current.lang !== c.l) {
      current = { offsetMs: offset, text: c.t, ...(c.l ? { lang: c.l } : {}) };
      paragraphs.push(current);
    } else {
      current.text += ` ${c.t}`;
    }
  }

  const ranked = [...langMs.entries()].sort((a, b) => b[1] - a[1]);
  const languages = ranked.map(([code]) => code);
  const language = languages[0];
  const spokenMs = ranked.reduce((n, [, ms]) => n + ms, 0);

  // Only stretches in a language other than the main one are labelled, to keep the page clean.
  const body = paragraphs
    .map((p) => `[${clock(p.offsetMs)}] ${p.lang && p.lang !== language ? `[${languageName(p.lang)}] ` : ''}${p.text}`)
    .join('\n\n');
  const words = paragraphs.reduce((n, p) => (p.text.startsWith('(') ? n : n + countWords(p.text)), 0);

  const spanMs = sorted.length ? prevEnd - base : 0;
  const audioMs = sorted.reduce((n, c) => n + c.d, 0);
  const header = [
    `G2 recording: ${meta.title}`,
    `Started: ${localTime(base, meta.tz)}`,
    `Length: ${human(spanMs)} (audio captured: ${human(audioMs)})`,
    `Words: ${words}`,
    ...(ranked.length === 1 ? [`Language: ${languageName(language!)}`] : []),
    ...(ranked.length > 1
      ? [`Languages: ${ranked.map(([code, ms]) => `${languageName(code)} ${Math.max(1, Math.round((100 * ms) / spokenMs))}%`).join(', ')}`]
      : []),
  ];
  if (meta.continues) header.push(`Continues session: ${meta.continues}`);
  if (failedChunks) header.push(`Note: ${failedChunks} segment(s) could not be transcribed; the audio is kept.`);

  return { text: `${header.join('\n')}\n\n${body}\n`, body, paragraphs, words, language, languages, failedChunks };
}
