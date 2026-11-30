import { languageShares, type LanguageShare } from './lang';
import type { ChunkRec, Meta } from './types';

const PARAGRAPH_MS = 120_000; // new timestamped paragraph at least every 2 minutes
const BREAK_GAP_MS = 5_000; // a pause in captured audio this long starts a new paragraph
const NOTE_GAP_MS = 30_000; // a hole this long is called out explicitly

export interface Paragraph {
  offsetMs: number;
  text: string;
}

export interface Transcript {
  /** Header plus body, ready to read. */
  text: string;
  /** Timestamped paragraphs only. */
  body: string;
  paragraphs: Paragraph[];
  words: number;
  language?: string;
  /** Every language heard, with its share of the transcribed audio. */
  languages: LanguageShare[];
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
  // Language of each paragraph, kept apart so Paragraph stays { offsetMs, text }.
  const paraLang = new Map<Paragraph, string | undefined>();
  const languages = languageShares(sorted.filter((c) => c.st === 'd' && c.t));
  const language = languages[0]?.code;
  const multilingual = languages.length > 1;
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
    const switched = multilingual && current !== null && paraLang.get(current) !== c.l;
    if (!current || switched || gap >= BREAK_GAP_MS || offset - current.offsetMs >= PARAGRAPH_MS) {
      current = { offsetMs: offset, text: c.t };
      paragraphs.push(current);
      paraLang.set(current, c.l);
    } else {
      current.text += ` ${c.t}`;
    }
  }

  // In a mixed recording, paragraphs not in the main language carry their language code.
  const tag = (p: Paragraph) => {
    const l = paraLang.get(p);
    return multilingual && l && l !== language ? `(${l}) ` : '';
  };
  const body = paragraphs.map((p) => `[${clock(p.offsetMs)}] ${tag(p)}${p.text}`).join('\n\n');
  const words = paragraphs.reduce((n, p) => (p.text.startsWith('(') ? n : n + countWords(p.text)), 0);

  const spanMs = sorted.length ? prevEnd - base : 0;
  const audioMs = sorted.reduce((n, c) => n + c.d, 0);
  const header = [
    `G2 recording: ${meta.title}`,
    `Started: ${localTime(base, meta.tz)}`,
    `Length: ${human(spanMs)} (audio captured: ${human(audioMs)})`,
    `Words: ${words}${language && !multilingual ? ` | Language: ${language}` : ''}`,
  ];
  if (multilingual) header.push(`Languages: ${languages.map((l) => `${l.code} ${l.share}%`).join(', ')}`);
  if (meta.continues) header.push(`Continues session: ${meta.continues}`);
  if (failedChunks) header.push(`Note: ${failedChunks} segment(s) could not be transcribed; the audio is kept.`);

  return { text: `${header.join('\n')}\n\n${body}\n`, body, paragraphs, words, language, languages, failedChunks };
}
