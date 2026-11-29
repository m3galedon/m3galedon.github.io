import type { DeliverResult, DeliveryPayload } from './types';
import { hmacHex } from './util';

/** POST the transcript to the configured webhook. A 2xx answer counts as delivered. */
export async function deliverWebhook(url: string, token: string | undefined, payload: DeliveryPayload): Promise<DeliverResult> {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'user-agent': 'g2-recorder/1',
    'x-g2r-session': payload.session_id,
  };
  if (token) {
    headers.authorization = `Bearer ${token}`;
    // Lets the receiver check the body was not altered and came from this Worker.
    headers['x-g2r-signature'] = `sha256=${await hmacHex(token, body)}`;
  }
  const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(30_000) });
  const ok = res.status >= 200 && res.status < 300;
  const detail = ok ? undefined : (await res.text().catch(() => '')).slice(0, 160);
  return { ok, status: res.status, detail };
}
