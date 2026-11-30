import type { LanguageShare } from './lang';

export type Status =
  | 'recording' // chunks are still arriving
  | 'processing' // closed, transcription running
  | 'transcribed' // transcript ready; delivery pending or not configured
  | 'delivered' // webhook accepted the transcript
  | 'undelivered' // webhook kept failing; transcript is still available to pull
  | 'empty'; // nothing worth sending (no audio or no speech)

export interface Meta {
  id: string;
  title: string;
  source: string;
  tz: string;
  continues?: string;
  /** Public origin of the Worker, captured at creation, used to build links. */
  origin: string;
  status: Status;
  createdAt: number;
  startedAt: number;
  lastActivityAt: number;
  finishedAt?: number;
  finishReason?: string;
  chunks: number;
  bytes: number;
  audioMs: number;
  spanMs: number;
  pendingChunks: number;
  failedChunks: number;
  words: number;
  language?: string;
  /** Share of transcribed audio per language, largest first. */
  languages?: LanguageShare[];
  /** Set while transcription is paused until a usage limit resets. */
  waitingUntil?: number;
  waitingFor?: string;
  deliverAttempts: number;
  deliveredAt?: number;
  deliverError?: string;
}

/** One uploaded audio segment. Short keys: there can be thousands per session. */
export interface ChunkRec {
  /** start, epoch ms */
  s: number;
  /** duration, ms */
  d: number;
  /** size, bytes */
  b: number;
  /** p = pending, d = done, s = skipped (silence), f = failed */
  st: 'p' | 'd' | 's' | 'f';
  /** transcription attempts */
  a: number;
  /** text */
  t?: string;
  /** detected language */
  l?: string;
  /** last error */
  e?: string;
  /** not before: earliest time (epoch ms) of the next attempt */
  nx?: number;
  /** attempts refused for a usage limit (daily allowance, capacity) */
  q?: number;
}

export interface CreateInput {
  id: string;
  title?: string;
  source?: string;
  tz?: string;
  startedAt?: number;
  continues?: string;
}

export interface DeliveryPayload {
  type: 'recording.transcript';
  version: 1;
  source: string;
  /** Short, safe summary line. The transcript itself is in `transcript`. */
  text: string;
  session_id: string;
  title: string;
  started_at: string;
  ended_at: string;
  timezone: string;
  duration_seconds: number;
  audio_seconds: number;
  word_count: number;
  /** Main language (Whisper code). */
  language?: string;
  /** Every language heard, with its share of the transcribed audio in percent. */
  languages?: LanguageShare[];
  incomplete: boolean;
  /** True when the transcript was cut to fit the receiver; the full text is at transcript_url. */
  transcript_truncated: boolean;
  /** Present and true only for the connection test sent from the app's settings. */
  test?: boolean;
  transcript: string;
  transcript_url: string;
  audio_url: string;
}

export interface DeliverResult {
  ok: boolean;
  status: number;
  detail?: string;
}
