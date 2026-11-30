// What the glasses show. Pure functions: state in, text out.
// The display is 576x288, one fixed font, so screens are a few short lines.

import type { RecorderState, Result } from './recorder';

export interface UiFlags {
  /** Token and Worker address are set. */
  configured: boolean;
  /** Show only a dot while recording, to stay out of the way in a meeting. */
  dim: boolean;
  /** Waiting for the user to confirm stop. */
  confirmStop: boolean;
}

export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

export function human(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m`;
  return `${total}s`;
}

/** One-line problems worth interrupting a meeting for. */
export function warnings(s: RecorderState): string[] {
  const out: string[] = [];
  if (s.phase === 'recording' && !s.micOk) out.push('! No sound from the microphone');
  if (s.upload.droppedMs > 0) out.push(`! Lost ${human(s.upload.droppedMs)}: phone was offline too long`);
  if (s.upload.lastError && (s.phase === 'recording' || s.phase === 'stopping')) {
    if (/token/i.test(s.upload.lastError)) out.push('! Access token rejected: check phone');
    else out.push(s.upload.pendingMs > 0 ? `! Offline: holding ${human(s.upload.pendingMs)} on phone` : '! Offline: will retry');
  }
  return out;
}

export function resultLine(r: Result): string {
  const size = `${human(r.spanMs)}, ${r.words} words`;
  switch (r.kind) {
    case 'sent':
      return `Sent. ${size}.`;
    case 'ready':
      return `Transcript ready. ${size}.`;
    case 'retrying':
      return 'Transcript ready. Delivery is retrying.';
    case 'undelivered':
      return 'Transcript ready, delivery failed. See phone.';
    case 'empty':
      return 'Nothing to send: no speech heard.';
    default:
      return 'Still processing. It is sent when ready.';
  }
}

export function hudText(s: RecorderState, ui: UiFlags): string {
  if (!ui.configured) {
    return ['Session Recorder', '', 'Set-up needed: open this app on', 'your phone and paste the access token.'].join('\n');
  }
  const warn = warnings(s);

  switch (s.phase) {
    case 'idle':
      return ['Session Recorder', '', 'Tap: start recording', 'Double tap: exit', ...(s.notice ? ['', s.notice] : [])].join('\n');

    case 'recording': {
      if (ui.confirmStop) return ['Stop and send?', '', 'Tap: yes, stop', 'Double tap: keep recording'].join('\n');
      if (ui.dim) return ['●', ...warn].join('\n');
      // Rounded down to 5 s so the display is not redrawn every second for hours.
      const elapsed = Math.floor(s.capturedMs / 5000) * 5000;
      return [
        `● REC ${clock(elapsed)}`,
        `Saved: ${clock(Math.floor(s.upload.uploadedMs / 5000) * 5000)}`,
        ...warn,
        '',
        'Tap: dim screen',
        'Double tap: stop and send',
      ].join('\n');
    }

    case 'stopping':
      return ['Saving the last audio...', s.upload.pending > 0 ? `${s.upload.pending} part(s) to go` : 'Closing the recording', ...warn].join('\n');

    case 'processing': {
      const total = s.server?.chunks ?? 0;
      const left = s.server?.pendingChunks ?? total;
      const line = s.server?.status === 'transcribed' ? 'Sending the transcript...' : total > 0 ? `Transcribing ${total - left}/${total}` : 'Transcribing...';
      return [line, '', 'You can take the glasses off.', 'It finishes on its own.'].join('\n');
    }

    case 'done':
      return [s.result ? resultLine(s.result) : 'Done.', '', 'Tap: new recording', 'Double tap: exit'].join('\n');
  }
}

/** Plain-language reading of how the webhook answered the test message. */
export function deliveryVerdict(r: { ok: boolean; status?: number; detail?: string; error?: string }): string {
  if (r.error === 'no_webhook') return 'No webhook is set on the server yet, so transcripts are kept but not sent.';
  if (r.ok) return `Delivered: the webhook answered ${r.status}.`;
  if (!r.status) return `The webhook could not be reached${r.detail ? ` (${r.detail})` : ''}.`;
  if (r.status === 401 || r.status === 403) return `The webhook refused the token (${r.status}).`;
  if (r.status === 404) return 'The webhook address was not found (404).';
  return `The webhook answered ${r.status}${r.detail ? `: ${r.detail}` : ''}.`;
}
