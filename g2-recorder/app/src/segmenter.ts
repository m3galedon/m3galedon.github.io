// Turns the continuous microphone stream into upload-sized segments.
//
// Audio is PCM 16 kHz, signed 16-bit LE, mono (32 bytes per millisecond).
// A segment is cut at the first quiet moment after `minMs`, or hard at `maxMs`,
// so the speech model rarely gets a segment that starts or ends mid-word.
// Segments are contiguous: no sample is dropped between them.

export const BYTES_PER_MS = 32;

export interface Segment {
  /** Epoch ms of the first sample. Doubles as the segment's id on the server. */
  startMs: number;
  pcm: Uint8Array;
}

export interface SegmenterOptions {
  minMs: number;
  maxMs: number;
  /** A frame quieter than this RMS (0..32768) counts as a pause. */
  quietRms: number;
  /** How long the pause must last before we cut. */
  quietMs: number;
  /** If the mic stalls for longer than this, the next audio starts a new segment at the real time. */
  gapMs: number;
}

export const DEFAULT_SEGMENTER: SegmenterOptions = {
  minMs: 20_000,
  maxMs: 30_000,
  quietRms: 250,
  quietMs: 200,
  gapMs: 2_000,
};

export function frameRms(pcm: Uint8Array): number {
  const samples = pcm.length >> 1;
  if (samples === 0) return 0;
  const v = new DataView(pcm.buffer, pcm.byteOffset, samples * 2);
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const s = v.getInt16(i * 2, true);
    sum += s * s;
  }
  return Math.sqrt(sum / samples);
}

export class Segmenter {
  private parts: Uint8Array[] = [];
  private bytes = 0;
  private startMs = 0;
  /** End of the previous segment; the next one never starts before it. */
  private lastEndMs = 0;
  private quietRunMs = 0;
  /** An odd trailing byte waiting for its other half. */
  private carry: number | null = null;

  constructor(
    private readonly emit: (segment: Segment) => void,
    private readonly opts: SegmenterOptions = DEFAULT_SEGMENTER,
  ) {}

  get bufferedMs(): number {
    return this.bytes / BYTES_PER_MS;
  }

  push(input: Uint8Array, nowMs: number): void {
    let frame = input;
    if (this.carry !== null) {
      const joined = new Uint8Array(frame.length + 1);
      joined[0] = this.carry;
      joined.set(frame, 1);
      frame = joined;
      this.carry = null;
    }
    if (frame.length % 2 === 1) {
      this.carry = frame[frame.length - 1]!;
      frame = frame.subarray(0, frame.length - 1);
    }
    if (frame.length === 0) return;

    const frameMs = frame.length / BYTES_PER_MS;

    if (this.bytes > 0) {
      // Where the sample clock says this frame should end, versus the wall clock.
      const expectedEnd = this.startMs + this.bufferedMs + frameMs;
      if (nowMs - expectedEnd > this.opts.gapMs) this.flush();
    }
    if (this.bytes === 0) {
      this.startMs = Math.max(Math.round(nowMs - frameMs), this.lastEndMs);
      this.quietRunMs = 0;
    }

    // Copy: the bridge may reuse the buffer it handed us.
    this.parts.push(frame.slice());
    this.bytes += frame.length;

    if (frameRms(frame) < this.opts.quietRms) this.quietRunMs += frameMs;
    else this.quietRunMs = 0;

    const ms = this.bufferedMs;
    if (ms >= this.opts.maxMs || (ms >= this.opts.minMs && this.quietRunMs >= this.opts.quietMs)) this.flush();
  }

  /** Emit whatever is buffered (used on stop, and when the mic stalls). */
  flush(): void {
    if (this.bytes === 0) return;
    const pcm = new Uint8Array(this.bytes);
    let at = 0;
    for (const p of this.parts) {
      pcm.set(p, at);
      at += p.length;
    }
    const segment: Segment = { startMs: this.startMs, pcm };
    this.lastEndMs = this.startMs + Math.ceil(this.bytes / BYTES_PER_MS);
    this.parts = [];
    this.bytes = 0;
    this.quietRunMs = 0;
    this.emit(segment);
  }

  /** Drop buffered audio without emitting (used when a recording is discarded). */
  reset(): void {
    this.parts = [];
    this.bytes = 0;
    this.quietRunMs = 0;
    this.carry = null;
  }
}
