import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LANGUAGES,
  dominantScript,
  fixLabelByScript,
  languageShares,
  normalizeLang,
  parseLanguageList,
  pinLanguage,
} from '../src/lang';

describe('language helpers', () => {
  it('normalises names and codes', () => {
    expect(normalizeLang('English')).toBe('en');
    expect(normalizeLang('Filipino')).toBe('tl');
    expect(normalizeLang(' GU ')).toBe('gu');
    expect(normalizeLang('')).toBeUndefined();
    expect(parseLanguageList('en, ar,hi  gujarati')).toEqual(['en', 'ar', 'hi', 'gu']);
    expect(parseLanguageList('')).toEqual([]);
  });

  it('finds the script of the text', () => {
    expect(dominantScript('مرحبا كيف الحال')).toBe('arabic');
    expect(dominantScript('नमस्ते आप कैसे हैं')).toBe('devanagari');
    expect(dominantScript('કેમ છો મજામાં')).toBe('gujarati');
    expect(dominantScript('സുഖമാണോ')).toBe('malayalam');
    expect(dominantScript('Kumusta ka na?')).toBe('latin');
    expect(dominantScript('1234 ...')).toBeUndefined();
  });

  it('corrects a label the script contradicts', () => {
    expect(fixLabelByScript('hi', 'કેમ છો મજામાં')).toBe('gu');
    expect(fixLabelByScript('hi', 'آپ کیسے ہیں')).toBe('ur');
    expect(fixLabelByScript('ur', 'आप कैसे हैं')).toBe('hi');
    expect(fixLabelByScript('ta', 'സുഖമാണോ')).toBe('ml');
    expect(fixLabelByScript('ar', 'مرحبا')).toBe('ar');
    expect(fixLabelByScript('fa', 'سلام خوبی')).toBe('fa');
    // Romanised Hindi keeps its label.
    expect(fixLabelByScript('hi', 'aap kaise ho bhai')).toBe('hi');
  });

  it('decides when to transcribe a part again with the language pinned', () => {
    const check = { allowed: DEFAULT_LANGUAGES, minProbability: 0.5 };
    // Confident and allowed: keep.
    expect(pinLanguage('ar', 0.95, 'en', check)).toBeUndefined();
    // Outside the list: pin to the main language, or the first allowed one.
    expect(pinLanguage('cy', 0.9, 'ar', check)).toBe('ar');
    expect(pinLanguage('cy', 0.9, undefined, check)).toBe('en');
    // Unsure: pin to the main language.
    expect(pinLanguage('hi', 0.3, 'en', check)).toBe('en');
    // Unsure, allowed, nothing to compare with yet: keep.
    expect(pinLanguage('hi', 0.3, undefined, check)).toBeUndefined();
    // Already the main language: nothing to gain.
    expect(pinLanguage('en', 0.3, 'en', check)).toBeUndefined();
    // No list: only low confidence counts.
    expect(pinLanguage('cy', 0.9, 'en', { allowed: [], minProbability: 0.5 })).toBeUndefined();
  });

  it('measures each language by audio length', () => {
    expect(
      languageShares([
        { l: 'en', d: 70_000 },
        { l: 'ar', d: 25_000 },
        { l: 'hi', d: 5_000 },
        { d: 30_000 },
      ]),
    ).toEqual([
      { code: 'en', name: 'English', share: 70 },
      { code: 'ar', name: 'Arabic', share: 25 },
      { code: 'hi', name: 'Hindi', share: 5 },
    ]);
  });
});
