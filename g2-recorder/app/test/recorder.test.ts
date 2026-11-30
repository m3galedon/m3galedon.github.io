import { describe, expect, it } from 'vitest';
import { RESUME_WINDOW_MS, defaultTitle, newSessionId } from '../src/recorder';
import { DEFAULT_SEGMENTER, Segmenter, frameRms, type Segment } from '../src/segmenter';
import { T0, pcm, rig, settle } from './helpers';

describe('segmenter', () => {
  function collect(opts = DEFAULT_SEGMENTER) {
    const out: Segment[] = [];
    return { out, seg: new Segmenter((s) => out.push(s), opts) };
  }

  it('measures loudness', () => {
    expect(frameRms(pcm(100, 0))).toBe(0);
    expect(frameRms(pcm(100, 6000))).toBeCloseTo(6000, 0);
  });

  it('cuts hard at the maximum when nobody pauses, without losing samples', () => {
    const { out, seg } = collect();
    let now = T0;
    for (let i = 0; i < 650; i++) seg.push(pcm(100, 6000), (now += 100));
    expect(out.map((s) => s.pcm.length / 32)).toEqual([30_000, 30_000]);
    seg.flush();
    expect(out).toHaveLength(3);
    expect(out[2]!.pcm.length / 32).toBe(5_000);
    // Contiguous: each segment starts where the last ended.
    expect(out[1]!.startMs - out[0]!.startMs).toBe(30_000);
    expect(out[2]!.startMs - out[1]!.startMs).toBe(30_000);
    expect(out[0]!.startMs).toBe(T0);
  });

  it('prefers to cut at a pause once past the minimum length', () => {
    const { out, seg } = collect();
    let now = T0;
    for (let i = 0; i < 220; i++) seg.push(pcm(100, 6000), (now += 100)); // 22 s of speech
    expect(out).toHaveLength(0);
    seg.push(pcm(100, 20), (now += 100));
    expect(out).toHaveLength(0); // 100 ms is not yet a pause
    seg.push(pcm(100, 20), (now += 100));
    expect(out).toHaveLength(1);
    expect(out[0]!.pcm.length / 32).toBe(22_200);
  });

  it('does not cut on a pause before the minimum length', () => {
    const { out, seg } = collect();
    let now = T0;
    for (let i = 0; i < 100; i++) seg.push(pcm(100, 20), (now += 100));
    expect(out).toHaveLength(0);
  });

  it('starts a new segment at the real time after the microphone stalls', () => {
    const { out, seg } = collect();
    let now = T0;
    for (let i = 0; i < 50; i++) seg.push(pcm(100, 6000), (now += 100));
    now += 60_000; // phone locked for a minute
    seg.push(pcm(100, 6000), (now += 100));
    expect(out).toHaveLength(1);
    expect(out[0]!.pcm.length / 32).toBe(5_000);
    seg.flush();
    expect(out[1]!.startMs).toBe(T0 + 5_000 + 60_000);
  });

  it('keeps going when frames arrive late in a burst', () => {
    const { out, seg } = collect();
    // 3 s of audio delivered at one instant must stay one continuous segment.
    for (let i = 0; i < 30; i++) seg.push(pcm(100, 6000), T0 + 3000);
    seg.flush();
    expect(out).toHaveLength(1);
    expect(out[0]!.pcm.length / 32).toBe(3_000);
  });

  it('never emits half a sample when frames have odd lengths', () => {
    const { out, seg } = collect();
    const whole = pcm(100, 6000);
    seg.push(whole.subarray(0, 1001), T0 + 100);
    seg.push(whole.subarray(1001), T0 + 200);
    seg.flush();
    expect(out[0]!.pcm.length).toBe(3200);
    expect(Array.from(out[0]!.pcm)).toEqual(Array.from(whole));
  });

  it('copies frames, because the caller may reuse its buffer', () => {
    const { out, seg } = collect();
    const frame = pcm(100, 6000);
    const before = Array.from(frame);
    seg.push(frame, T0 + 100);
    frame.fill(0);
    seg.flush();
    expect(Array.from(out[0]!.pcm)).toEqual(before);
  });
});

describe('recorder', () => {
  it('makes server-valid, time-ordered session ids and a readable default title', () => {
    const id = newSessionId(T0);
    expect(id).toMatch(/^[0-9]{8}T[0-9]{6}Z-[a-z0-9]{8}$/);
    expect(newSessionId(T0 + 1000) > id.slice(0, 16)).toBe(true);
    expect(defaultTitle(T0, 'Asia/Dubai')).toMatch(/^Recording \d{2} \w{3},? \d{2}:\d{2}$/);
    expect(defaultTitle(T0, 'Not/AZone')).toMatch(/^Recording /);
  });

  it('records, uploads as it goes, then stops and follows the transcript to delivery', async () => {
    const r = rig();
    await r.recorder.start('Board prep');
    expect(r.recorder.state.phase).toBe('recording');
    expect(r.mic.starts).toBe(1);
    const id = r.recorder.state.sessionId!;
    expect(r.saved.at(-1)).toMatchObject({ sessionId: id, title: 'Board prep' });

    r.speak(65_000);
    await settle();
    // Two full segments are already safe on the server while still recording.
    expect(r.server.totalMs(id)).toBe(60_000);
    expect(r.recorder.state.upload.uploadedMs).toBe(60_000);

    await r.recorder.stop();
    expect(r.mic.stops).toBe(1);
    expect(r.server.totalMs(id)).toBe(65_000);
    expect(r.server.sessions.get(id)!.finished).toBe('stopped');
    expect(r.recorder.state.phase).toBe('done');
    expect(r.recorder.state.result).toMatchObject({ kind: 'sent', words: 1234 });
    expect(r.saved.at(-1)).toBeNull();

    r.recorder.acknowledge();
    expect(r.recorder.state.phase).toBe('idle');
    // One create, in-order chunk uploads, one finish.
    expect(r.server.calls.filter((c) => c.startsWith('create:'))).toHaveLength(1);
    expect(r.server.calls.filter((c) => c.startsWith('finish:'))).toHaveLength(1);
    const puts = r.server.calls.filter((c) => c.startsWith('put:')).map((c) => Number(c.split(':')[2]));
    expect(puts).toEqual([...puts].sort((a, b) => a - b));
  });

  it('starts capturing with no network and uploads everything once it returns', async () => {
    const r = rig();
    r.server.offline = true;
    await r.recorder.start();
    const id = r.recorder.state.sessionId!;
    r.speak(95_000);
    await settle();
    expect(r.server.sessions.size).toBe(0);
    expect(r.recorder.state.upload.pending).toBe(3);
    expect(r.recorder.state.upload.lastError).toBe('Failed to fetch');

    r.server.offline = false;
    r.recorder.kick();
    await settle();
    expect(r.server.totalMs(id)).toBe(90_000);
    expect(r.recorder.state.upload.pending).toBe(0);
    expect(r.recorder.state.upload.lastError).toBeNull();
  });

  it('waits for the upload backlog before closing the session', async () => {
    const r = rig();
    await r.recorder.start();
    const id = r.recorder.state.sessionId!;
    r.speak(40_000);
    await settle();
    r.server.failNext = 5; // connection drops just as the user stops
    await r.recorder.stop();
    expect(r.server.totalMs(id)).toBe(40_000);
    const calls = r.server.calls;
    expect(calls.indexOf(`finish:${id}`)).toBeGreaterThan(calls.lastIndexOf(calls.filter((c) => c.startsWith('put:')).at(-1)!));
    expect(r.recorder.state.result?.kind).toBe('sent');
  });

  it('rolls over to a continuation when the server closed the session while offline', async () => {
    const r = rig();
    await r.recorder.start('Site visit');
    const first = r.recorder.state.sessionId!;
    r.speak(31_000);
    await settle();
    expect(r.server.totalMs(first)).toBe(30_000);

    r.server.close(first); // idle timeout fired server-side
    r.speak(60_000);
    await settle();

    const second = r.recorder.state.sessionId!;
    expect(second).not.toBe(first);
    const cont = r.server.sessions.get(second)!;
    expect(cont.desc.continues).toBe(first);
    expect(cont.desc.title).toBe('Site visit (continued)');
    expect(r.server.totalMs(first)).toBe(30_000);
    expect(r.server.totalMs(second)).toBe(60_000);
    expect(r.saved.at(-1)).toMatchObject({ sessionId: second });

    await r.recorder.stop();
    expect(cont.finished).toBe('stopped');
    expect(r.server.totalMs(first) + r.server.totalMs(second)).toBe(91_000);
  });

  it('resumes the same session after a WebView restart, without re-creating it', async () => {
    const a = rig();
    await a.recorder.start('Long workshop');
    a.speak(31_000);
    await settle();
    const pointer = a.saved.at(-1)!;

    // New page instance, same server, two minutes later.
    const b = rig();
    b.server.sessions = a.server.sessions;
    b.clock.now = a.clock.now + 120_000;
    expect(await b.recorder.resume(pointer)).toBe(true);
    expect(b.recorder.state.sessionId).toBe(pointer.sessionId);
    expect(b.recorder.state.title).toBe('Long workshop');
    expect(b.mic.starts).toBe(1);
    b.speak(30_000);
    await settle();
    expect(b.server.calls.some((c) => c.startsWith('create:'))).toBe(false);
    expect(b.server.totalMs(pointer.sessionId)).toBe(60_000);
  });

  it('does not silently resume a recording that was interrupted long ago', async () => {
    const r = rig();
    const stale = { sessionId: newSessionId(T0), title: 'Old', startedAt: T0, tz: 'UTC', beatAt: T0 };
    r.clock.now = T0 + RESUME_WINDOW_MS + 1;
    expect(await r.recorder.resume(stale)).toBe(false);
    expect(r.recorder.state.phase).toBe('idle');
    expect(r.mic.starts).toBe(0);
    expect(r.saved.at(-1)).toBeNull();
    expect(r.recorder.state.notice).toContain('interrupted');
  });

  it('flags a silent microphone and asks for it again', async () => {
    const r = rig();
    await r.recorder.start();
    r.speak(1000);
    r.recorder.tick();
    expect(r.recorder.state.micOk).toBe(true);

    r.clock.now += 9_000;
    r.recorder.tick();
    expect(r.recorder.state.micOk).toBe(false);
    expect(r.mic.starts).toBe(2);

    r.speak(100);
    expect(r.recorder.state.micOk).toBe(true);
  });

  it('shows a microphone that never opened', async () => {
    const r = rig();
    r.mic.ok = false;
    await r.recorder.start();
    expect(r.recorder.state.phase).toBe('recording');
    expect(r.recorder.state.micOk).toBe(false);
  });

  it('refreshes the saved pointer about once a minute while recording', async () => {
    const r = rig();
    await r.recorder.start();
    const before = r.saved.length;
    for (let i = 0; i < 125; i++) {
      r.clock.now += 1000;
      r.recorder.tick();
    }
    expect(r.saved.length - before).toBe(2);
    expect(r.saved.at(-1)!.beatAt).toBe(T0 + 120_000);
  });

  it('drops the oldest waiting audio only when the offline buffer is full', async () => {
    const r = rig({ uploader: { maxBufferBytes: 32 * 70_000, backoffMs: [1000] } });
    r.server.offline = true;
    await r.recorder.start();
    r.speak(125_000); // four 30 s segments cut; buffer holds two
    await settle();
    expect(r.recorder.state.upload.pending).toBe(2);
    expect(r.recorder.state.upload.droppedMs).toBe(60_000);
  });

  it('reports each outcome the server can end on', async () => {
    const cases = [
      { after: ['transcribed'] as const, webhook: false, kind: 'ready' },
      { after: ['empty'] as const, webhook: true, kind: 'empty' },
      { after: ['undelivered'] as const, webhook: true, kind: 'undelivered' },
      { after: ['transcribed'] as const, webhook: true, kind: 'retrying' },
    ];
    for (const c of cases) {
      const r = rig();
      r.server.afterFinish = [...c.after];
      r.server.webhook = c.webhook;
      await r.recorder.start();
      r.speak(5_000);
      await r.recorder.stop();
      expect(r.recorder.state.result?.kind).toBe(c.kind);
    }
  });

  it('counts each recording from zero', async () => {
    const r = rig();
    await r.recorder.start();
    r.speak(31_000);
    await r.recorder.stop();
    r.recorder.acknowledge();
    await r.recorder.start();
    expect(r.recorder.state.capturedMs).toBe(0);
    expect(r.recorder.state.upload.uploadedMs).toBe(0);
    r.speak(31_000);
    await settle();
    expect(r.recorder.state.upload.uploadedMs).toBe(30_000);
  });

  it('closes an empty recording cleanly', async () => {
    const r = rig();
    await r.recorder.start();
    await r.recorder.stop();
    expect(r.recorder.state.result?.kind).toBe('empty');
    expect(r.server.calls.filter((c) => c.startsWith('create:'))).toHaveLength(1);
  });

  it('hands over buffered audio on an unclean exit and keeps the pointer for a relaunch', async () => {
    const r = rig();
    await r.recorder.start();
    const id = r.recorder.state.sessionId!;
    r.speak(12_000);
    r.recorder.suspend();
    await settle();
    expect(r.server.totalMs(id)).toBe(12_000);
    expect(r.saved.at(-1)).toMatchObject({ sessionId: id });
    expect(r.server.sessions.get(id)!.finished).toBeUndefined();
  });

  it('can discard a recording whose uploads are stuck, and start a fresh one', async () => {
    const r = rig();
    r.server.offline = true;
    await r.recorder.start();
    r.speak(65_000);
    void r.recorder.stop(); // hangs in "saving": nothing can upload
    await settle();
    expect(r.recorder.state.phase).toBe('stopping');
    expect(r.recorder.state.upload.pending).toBe(3);

    await r.recorder.discard();
    await settle();
    expect(r.recorder.state.phase).toBe('idle');
    expect(r.recorder.state.upload.pending).toBe(0);
    expect(r.saved.at(-1)).toBeNull();
    expect(r.server.calls.some((c) => c.startsWith('finish:'))).toBe(false);

    // The abandoned stop() must not come back to life once the network returns.
    r.server.offline = false;
    await r.recorder.start('Second try');
    r.speak(31_000);
    await r.recorder.stop();
    expect(r.recorder.state.result?.kind).toBe('sent');
    expect(r.server.sessions.size).toBe(1);
    expect([...r.server.sessions.values()][0]!.desc.title).toBe('Second try');
  });

  it('ignores audio and repeated commands outside a recording', async () => {
    const r = rig();
    r.recorder.pushFrame(pcm(100, 6000));
    await r.recorder.stop();
    expect(r.recorder.state.phase).toBe('idle');
    await r.recorder.start();
    await r.recorder.start();
    expect(r.mic.starts).toBe(1);
  });
});
