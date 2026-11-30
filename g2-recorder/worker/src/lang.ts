// Language labels for transcribed parts. Whisper guesses the language of each
// ~30 s part on its own, which goes wrong on short or mixed parts: Gujarati or
// Urdu heard as Hindi, a quiet English aside heard as something rare. These
// helpers keep the guesses to the languages the owner expects and check them
// against the script the text is actually written in.

/** Languages commonly heard in the UAE, in Whisper's codes. */
export const DEFAULT_LANGUAGES = ['en', 'ar', 'hi', 'ur', 'gu', 'ml', 'ta', 'tl', 'bn', 'fa'];

export const LANGUAGE_NAMES: Record<string, string> = {
  en: 'English',
  ar: 'Arabic',
  hi: 'Hindi',
  ur: 'Urdu',
  gu: 'Gujarati',
  ml: 'Malayalam',
  ta: 'Tamil',
  tl: 'Tagalog',
  bn: 'Bengali',
  fa: 'Persian',
  ru: 'Russian',
  fr: 'French',
  zh: 'Chinese',
  ps: 'Pashto',
  ne: 'Nepali',
  si: 'Sinhala',
  te: 'Telugu',
  kn: 'Kannada',
  mr: 'Marathi',
  pa: 'Punjabi',
};

const NAME_TO_CODE = new Map(Object.entries(LANGUAGE_NAMES).map(([c, n]) => [n.toLowerCase(), c]));
NAME_TO_CODE.set('filipino', 'tl');
NAME_TO_CODE.set('farsi', 'fa');

/**
 * Some providers answer with a name ("english") instead of a code ("en").
 * Returns a lower-case code, or undefined when there is nothing usable.
 */
export function normalizeLang(raw: string | undefined): string | undefined {
  const s = raw?.trim().toLowerCase();
  if (!s) return undefined;
  return NAME_TO_CODE.get(s) ?? s;
}

export function languageName(code: string): string {
  return LANGUAGE_NAMES[code] ?? code;
}

/** Parses "en, ar,hi" into ['en', 'ar', 'hi']. Empty means no restriction. */
export function parseLanguageList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(/[\s,]+/)
    .map((s) => normalizeLang(s))
    .filter((s): s is string => !!s);
}

type Script = 'arabic' | 'devanagari' | 'bengali' | 'gujarati' | 'gurmukhi' | 'tamil' | 'telugu' | 'kannada' | 'malayalam' | 'latin';

const RANGES: [number, number, Script][] = [
  [0x0600, 0x06ff, 'arabic'],
  [0x0750, 0x077f, 'arabic'],
  [0xfb50, 0xfdff, 'arabic'],
  [0xfe70, 0xfeff, 'arabic'],
  [0x0900, 0x097f, 'devanagari'],
  [0x0980, 0x09ff, 'bengali'],
  [0x0a00, 0x0a7f, 'gurmukhi'],
  [0x0a80, 0x0aff, 'gujarati'],
  [0x0b80, 0x0bff, 'tamil'],
  [0x0c00, 0x0c7f, 'telugu'],
  [0x0c80, 0x0cff, 'kannada'],
  [0x0d00, 0x0d7f, 'malayalam'],
];

/** The script most letters of the text are written in, if it is clear (over half). */
export function dominantScript(text: string): Script | undefined {
  const counts = new Map<Script, number>();
  let letters = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    let script: Script | undefined;
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0xc0 && cp <= 0x24f)) script = 'latin';
    else for (const [lo, hi, s] of RANGES) if (cp >= lo && cp <= hi) { script = s; break; }
    if (!script) continue;
    letters++;
    counts.set(script, (counts.get(script) ?? 0) + 1);
  }
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return top && top[1] * 2 > letters ? top[0] : undefined;
}

/** Languages written in each script, first one is the default when the label disagrees. */
const SCRIPT_LANGS: Partial<Record<Script, string[]>> = {
  arabic: ['ar', 'ur', 'fa', 'ps'],
  devanagari: ['hi', 'mr', 'ne'],
  bengali: ['bn'],
  gurmukhi: ['pa'],
  gujarati: ['gu'],
  tamil: ['ta'],
  telugu: ['te'],
  kannada: ['kn'],
  malayalam: ['ml'],
};

/**
 * Corrects a label that the text contradicts: "hi" written in Gujarati script is
 * Gujarati; "hi" written in Arabic script is Urdu. Latin text keeps its label,
 * because romanised Hindi or Arabic is common and the label is then still useful.
 */
export function fixLabelByScript(lang: string | undefined, text: string): string | undefined {
  const script = dominantScript(text);
  if (!script || script === 'latin') return lang;
  const fits = SCRIPT_LANGS[script];
  if (!fits) return lang;
  if (lang && fits.includes(lang)) return lang;
  // Hindi and Urdu are one spoken language in two scripts.
  if (script === 'arabic' && lang === 'hi') return 'ur';
  if (script === 'devanagari' && lang === 'ur') return 'hi';
  return fits[0];
}

export interface LangCheck {
  /** Allowed languages. Empty: any. */
  allowed: string[];
  /** Below this detection confidence (0 to 1), a part is transcribed again. */
  minProbability: number;
}

/**
 * Whether a part's detected language should be distrusted and the part
 * transcribed again with the language pinned. Returns the language to pin, or
 * undefined to keep the result.
 */
export function pinLanguage(
  detected: string | undefined,
  probability: number | undefined,
  main: string | undefined,
  check: LangCheck,
): string | undefined {
  const outside = !!detected && check.allowed.length > 0 && !check.allowed.includes(detected);
  const unsure = probability !== undefined && probability < check.minProbability;
  if (!outside && !unsure) return undefined;
  // Pin to the language the recording has mostly been in so far, else the first allowed one.
  const target = main && (check.allowed.length === 0 || check.allowed.includes(main)) ? main : check.allowed[0];
  if (!target || target === detected) return undefined;
  // An unsure guess that is still an allowed language, with no main language yet, is kept.
  if (!outside && !main) return undefined;
  return target;
}

export interface LanguageShare {
  code: string;
  name: string;
  /** Percent of transcribed audio, rounded. */
  share: number;
}

/** Share of transcribed audio per language, largest first. */
export function languageShares(parts: { l?: string; d: number }[]): LanguageShare[] {
  const ms = new Map<string, number>();
  let total = 0;
  for (const p of parts) {
    if (!p.l) continue;
    ms.set(p.l, (ms.get(p.l) ?? 0) + p.d);
    total += p.d;
  }
  if (!total) return [];
  return [...ms.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([code, d]) => ({ code, name: languageName(code), share: Math.round((d / total) * 100) }));
}
