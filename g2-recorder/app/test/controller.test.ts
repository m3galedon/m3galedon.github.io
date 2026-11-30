import { describe, expect, it } from 'vitest';
import { AUTO_DIM_MS, CONFIRM_MS, Controller } from '../src/controller';
import { deliveryVerdict, hudText, resultLine, warnings } from '../src/view';
import { rig, settle } from './helpers';

function withController(settings = { dim: true, configured: true }) {
  const r = rig();
  let exits = 0;
  const controller = new Controller({
    recorder: r.recorder,
    now: () => r.clock.now,
    exit: () => void exits++,
    onChange: () => {},
    settings: () => settings,
    title: () => undefined,
  });
  const screen = () => hudText(r.recorder.state, controller.flags());
  return { ...r, controller, screen, exits: () => exits, settings };
}

describe('gestures', () => {
  it('tap starts from the start screen; double tap asks the app to exit', async () => {
    const c = withController();
    expect(c.screen()).toContain('Tap: start recording');
    c.controller.gesture('double');
    expect(c.exits()).toBe(1);
    c.controller.gesture('tap');
    await settle();
    expect(c.recorder.state.phase).toBe('recording');
  });

  it('a single tap while recording only dims the display, never stops', async () => {
    const c = withController();
    c.controller.gesture('tap');
    await settle();
    c.speak(5_000);
    expect(c.screen()).toContain('● REC 00:00:05');
    for (let i = 0; i < 7; i++) c.controller.gesture('tap');
    expect(c.recorder.state.phase).toBe('recording');
    expect(c.screen()).toBe('●');
    c.controller.gesture('tap');
    expect(c.screen()).toContain('Double tap: stop and send');
  });

  it('stopping takes a double tap and then a confirming tap', async () => {
    const c = withController();
    c.controller.gesture('tap');
    await settle();
    c.speak(3_000);
    c.controller.gesture('double');
    expect(c.recorder.state.phase).toBe('recording');
    expect(c.screen()).toContain('Stop and send?');
    c.controller.gesture('tap');
    await settle();
    expect(c.recorder.state.phase).toBe('done');
    expect(c.screen()).toContain('Sent.');
  });

  it('the stop question times out or can be cancelled, and recording carries on', async () => {
    const c = withController();
    c.controller.gesture('tap');
    await settle();

    c.controller.gesture('double');
    c.clock.now += CONFIRM_MS + 1;
    c.controller.tick();
    expect(c.screen()).not.toContain('Stop and send?');
    c.controller.gesture('tap'); // just dims now
    expect(c.recorder.state.phase).toBe('recording');

    c.controller.gesture('double');
    c.controller.gesture('double');
    expect(c.screen()).not.toContain('Stop and send?');
    expect(c.recorder.state.phase).toBe('recording');
  });

  it('dims by itself after a while when the setting is on, and not when it is off', async () => {
    const on = withController({ dim: true, configured: true });
    on.controller.gesture('tap');
    await settle();
    on.clock.now += AUTO_DIM_MS;
    on.controller.tick();
    expect(on.screen()).toBe('●');

    const off = withController({ dim: false, configured: true });
    off.controller.gesture('tap');
    await settle();
    off.clock.now += AUTO_DIM_MS * 3;
    off.controller.tick();
    expect(off.screen()).toContain('● REC');
  });

  it('ignores taps while audio is still being saved', async () => {
    const c = withController();
    c.controller.gesture('tap');
    await settle();
    c.speak(3_000);
    c.server.offline = true;
    c.controller.gesture('double');
    c.controller.gesture('tap');
    await settle();
    expect(c.recorder.state.phase).toBe('stopping');
    c.controller.gesture('tap');
    c.controller.gesture('double');
    expect(c.recorder.state.phase).toBe('stopping');
    expect(c.exits()).toBe(0);
    expect(c.screen()).toContain('Saving the last audio');
  });

  it('does nothing until the app is set up', async () => {
    const c = withController({ dim: true, configured: false });
    expect(c.screen()).toContain('Set-up needed');
    c.controller.gesture('tap');
    await settle();
    expect(c.recorder.state.phase).toBe('idle');
  });

  it('from the result screen, tap starts the next recording', async () => {
    const c = withController();
    c.controller.gesture('tap');
    await settle();
    c.speak(2_000);
    c.controller.stop();
    await settle();
    expect(c.recorder.state.phase).toBe('done');
    c.controller.gesture('tap');
    await settle();
    expect(c.recorder.state.phase).toBe('recording');
    expect(c.server.sessions.size).toBe(2);
  });
});

describe('display text', () => {
  it('keeps warnings visible even when dimmed', async () => {
    const c = withController();
    c.server.offline = true;
    c.controller.gesture('tap');
    await settle();
    c.speak(31_000);
    await settle();
    c.controller.gesture('tap'); // dim
    expect(c.screen()).toBe('●\n! Offline: holding 30s on phone');

    c.recorder.state.upload.lastError = 'Access token rejected';
    expect(warnings(c.recorder.state)).toEqual(['! Access token rejected: check phone']);
  });

  it('fits the glasses: short lines, few of them', async () => {
    const c = withController();
    c.server.offline = true;
    c.controller.gesture('tap');
    await settle();
    c.speak(31_000);
    c.clock.now += 20_000;
    c.recorder.tick(); // also trips the silent-microphone warning
    const lines = c.screen().split('\n');
    expect(lines.length).toBeLessThanOrEqual(8);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(44);
  });

  it('explains how the webhook answered a connection test', () => {
    expect(deliveryVerdict({ ok: true, status: 200 })).toBe('Delivered: the webhook answered 200.');
    expect(deliveryVerdict({ ok: false, error: 'no_webhook' })).toContain('No webhook is set');
    expect(deliveryVerdict({ ok: false, status: 401 })).toBe('The webhook refused the token (401).');
    expect(deliveryVerdict({ ok: false, status: 404 })).toContain('not found');
    expect(deliveryVerdict({ ok: false, status: 0, detail: 'timed out' })).toBe('The webhook could not be reached (timed out).');
    expect(deliveryVerdict({ ok: false, status: 500, detail: 'boom' })).toBe('The webhook answered 500: boom.');
  });

  it('words every result plainly', () => {
    const at = 0;
    expect(resultLine({ kind: 'sent', words: 8412, spanMs: 3_480_000, at })).toBe('Sent. 58m, 8412 words.');
    expect(resultLine({ kind: 'empty', words: 0, spanMs: 0, at })).toBe('Nothing to send: no speech heard.');
    expect(resultLine({ kind: 'unknown', words: 0, spanMs: 0, at })).toContain('Still processing');
  });
});
