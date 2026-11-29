// Audio helpers. Everything in this project is PCM 16 kHz, signed 16-bit LE, mono,
// which is what the Even Hub SDK delivers from both the glasses and the phone mic.

export const SAMPLE_RATE = 16_000;
export const BYTES_PER_SECOND = SAMPLE_RATE * 2;
export const BYTES_PER_MS = BYTES_PER_SECOND / 1000;

function ascii(out: Uint8Array, at: number, s: string): void {
  for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i);
}

/** 44-byte RIFF/WAVE header for `dataBytes` of 16 kHz mono s16le PCM. */
export function wavHeader(dataBytes: number): Uint8Array {
  const out = new Uint8Array(44);
  const v = new DataView(out.buffer);
  ascii(out, 0, 'RIFF');
  v.setUint32(4, 36 + dataBytes, true);
  ascii(out, 8, 'WAVE');
  ascii(out, 12, 'fmt ');
  v.setUint32(16, 16, true); // fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, SAMPLE_RATE, true);
  v.setUint32(28, BYTES_PER_SECOND, true);
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  ascii(out, 36, 'data');
  v.setUint32(40, dataBytes, true);
  return out;
}

export function wavFromPcm(pcm: Uint8Array): Uint8Array {
  const out = new Uint8Array(44 + pcm.length);
  out.set(wavHeader(pcm.length), 0);
  out.set(pcm, 44);
  return out;
}

/**
 * Loudest RMS over any `windowMs` window (0..32768). Using the loudest window
 * rather than the whole-chunk average means a few words inside a long quiet
 * stretch still count as speech.
 */
export function peakRms(pcm: Uint8Array, windowMs = 500): number {
  const samples = pcm.length >> 1;
  if (samples === 0) return 0;
  const v = new DataView(pcm.buffer, pcm.byteOffset, samples * 2);
  const win = Math.max(1, Math.floor((SAMPLE_RATE * windowMs) / 1000));
  let peak = 0;
  for (let start = 0; start < samples; start += win) {
    const end = Math.min(samples, start + win);
    let sum = 0;
    for (let i = start; i < end; i++) {
      const s = v.getInt16(i * 2, true);
      sum += s * s;
    }
    const rms = Math.sqrt(sum / (end - start));
    if (rms > peak) peak = rms;
  }
  return peak;
}

export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}
