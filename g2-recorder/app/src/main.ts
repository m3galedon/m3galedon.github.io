// Entry point. Wires the Even Hub bridge (glasses display, gestures, microphone,
// phone storage) to the recorder, and draws the phone-side screen.

import {
  AudioInputSource,
  CreateStartUpPageContainer,
  OsEventTypeList,
  RebuildPageContainer,
  StartUpPageCreateResult,
  TextContainerProperty,
  TextContainerUpgrade,
  waitForEvenAppBridge,
  type EvenAppBridge,
  type EvenHubEvent,
} from '@evenrealities/even_hub_sdk';
import { Api, type RecorderApi, type SessionInfo } from './api';
import { Controller } from './controller';
import { Recorder, type ActivePointer, type RecorderState } from './recorder';
import { clock, deliveryVerdict, hudText, human, resultLine, warnings } from './view';
import './style.css';

interface Settings {
  token: string;
  workerUrl: string;
  mic: 'glasses' | 'phone';
  /** Start recording as soon as the app is opened from the glasses menu. */
  autoStart: boolean;
  /** Reduce the recording screen to a dot after a few seconds. */
  dim: boolean;
}

const BUILT_IN_WORKER_URL: string = (import.meta.env.VITE_WORKER_URL as string | undefined) ?? '';
declare const __APP_VERSION__: string;
const KEY_SETTINGS = 'g2r.settings';
const KEY_ACTIVE = 'g2r.active';
// Development only (vite dev server): prefill the token so the simulator can run unattended.
// Production builds drop this branch, so a token can never be baked into a package.
const DEV_TOKEN: string = import.meta.env.DEV ? ((import.meta.env.VITE_DEV_TOKEN as string | undefined) ?? '') : '';
const DEFAULTS: Settings = { token: DEV_TOKEN, workerUrl: BUILT_IN_WORKER_URL, mic: 'glasses', autoStart: false, dim: true };

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// ---------------------------------------------------------------------------
// Bridge access. Every call goes through one queue: the bridge shares a single
// Bluetooth link, and overlapping calls can drop the connection.
// ---------------------------------------------------------------------------

let bridge: EvenAppBridge | null = null;
let chain: Promise<unknown> = Promise.resolve();

function viaBridge<T>(fn: (b: EvenAppBridge) => Promise<T>, fallback: T): Promise<T> {
  const b = bridge;
  if (!b) return Promise.resolve(fallback);
  const run = chain.then(() => fn(b)).catch((e) => {
    console.warn('bridge call failed', e);
    return fallback;
  });
  chain = run;
  return run;
}

async function load<T>(key: string): Promise<T | null> {
  const raw = bridge ? await viaBridge((b) => b.getLocalStorage(key), '') : (window.localStorage.getItem(key) ?? '');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function save(key: string, value: unknown): void {
  const raw = value === null ? '' : JSON.stringify(value);
  if (bridge) void viaBridge((b) => b.setLocalStorage(key, raw), false);
  else window.localStorage.setItem(key, raw);
}

// ---------------------------------------------------------------------------
// Glasses display: one full-screen text container that also receives gestures.
// ---------------------------------------------------------------------------

const CONTAINER = { containerID: 1, containerName: 'main' };

class Hud {
  private shown = '';
  private wanted = '';
  private busy = false;
  ready = false;

  async init(text: string): Promise<boolean> {
    const page = {
      containerTotalNum: 1,
      textObject: [
        new TextContainerProperty({
          ...CONTAINER,
          xPosition: 0,
          yPosition: 0,
          width: 576,
          height: 288,
          borderWidth: 0,
          paddingLength: 12,
          isEventCapture: 1,
          content: text,
        }),
      ],
    };
    const created = await viaBridge((b) => b.createStartUpPageContainer(new CreateStartUpPageContainer(page)), null);
    // After a WebView restart the page may already exist: rebuild it instead.
    this.ready = created === StartUpPageCreateResult.success || (await viaBridge((b) => b.rebuildPageContainer(new RebuildPageContainer(page)), false));
    if (this.ready) this.shown = this.wanted = text;
    return this.ready;
  }

  set(text: string): void {
    this.wanted = text;
    if (!this.ready || this.busy || this.wanted === this.shown) return;
    this.busy = true;
    void (async () => {
      // Only the newest text matters; skip anything superseded while we were sending.
      while (this.wanted !== this.shown) {
        const next = this.wanted;
        await viaBridge((b) => b.textContainerUpgrade(new TextContainerUpgrade({ ...CONTAINER, content: next })), false);
        this.shown = next;
      }
      this.busy = false;
    })();
  }
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

let settings: Settings = { ...DEFAULTS };
let api = new Api(settings.workerUrl, settings.token);
const hud = new Hud();
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const configured = (): boolean => settings.token !== '' && settings.workerUrl !== '';

// The recorder keeps one API handle; this forwards to whichever the settings currently give.
const liveApi: RecorderApi = {
  createSession: (d) => api.createSession(d),
  putChunk: (id, startMs, pcm) => api.putChunk(id, startMs, pcm),
  finish: (id, reason) => api.finish(id, reason),
  status: (id) => api.status(id),
};

const recorder = new Recorder({
  api: liveApi,
  mic: {
    start: () => viaBridge((b) => b.audioControl(true, settings.mic === 'phone' ? AudioInputSource.Phone : AudioInputSource.Glasses), false),
    stop: async () => void (await viaBridge((b) => b.audioControl(false), false)),
  },
  persist: (active: ActivePointer | null) => save(KEY_ACTIVE, active),
  onChange: () => render(),
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  tz,
  source: 'g2',
});

const controller = new Controller({
  recorder,
  now: () => Date.now(),
  exit: () => void viaBridge((b) => b.shutDownPageContainer(1), false),
  onChange: () => render(),
  settings: () => ({ dim: settings.dim, configured: configured() }),
  title: () => $<HTMLInputElement>('title').value.trim() || undefined,
});

function toBytes(pcm: unknown): Uint8Array {
  if (pcm instanceof Uint8Array) return pcm;
  if (Array.isArray(pcm)) return Uint8Array.from(pcm as number[]);
  if (typeof pcm === 'string') {
    const bin = atob(pcm);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(0);
}

function onEvent(event: EvenHubEvent): void {
  if (event.audioEvent) {
    recorder.pushFrame(toBytes(event.audioEvent.audioPcm));
    return;
  }
  // Taps on a text container arrive as sysEvent; scrolls as textEvent. A tap has
  // event type 0, which the protocol omits, so "missing" means tap.
  const sys = event.sysEvent;
  if (sys) {
    if (sys.imuData) return;
    const type = sys.eventType ?? OsEventTypeList.CLICK_EVENT;
    if (type === OsEventTypeList.CLICK_EVENT) controller.gesture('tap');
    else if (type === OsEventTypeList.DOUBLE_CLICK_EVENT) controller.gesture('double');
    else if (type === OsEventTypeList.SYSTEM_EXIT_EVENT) controller.stop('app-exit');
    else if (type === OsEventTypeList.ABNORMAL_EXIT_EVENT) recorder.suspend();
    else if (type === OsEventTypeList.FOREGROUND_ENTER_EVENT) render();
    return;
  }
  const other = event.textEvent ?? event.listEvent;
  if (other && other.eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) controller.gesture('double');
}

// ---------------------------------------------------------------------------
// Phone-side screen
// ---------------------------------------------------------------------------

const PHASE_LABEL: Record<RecorderState['phase'], string> = {
  idle: 'Ready',
  recording: 'Recording',
  stopping: 'Saving',
  processing: 'Transcribing',
  done: 'Done',
};

let lastPhase: RecorderState['phase'] = 'idle';
/** The Discard button needs a second tap within a few seconds, so it cannot be hit by accident. */
let armedDiscardUntil = 0;

function render(): void {
  const s = recorder.state;
  const flags = controller.flags();
  hud.set(hudText(s, flags));

  // A recording just finished (or was closed): bring the list up to date.
  if (s.phase !== lastPhase) {
    if (s.phase === 'done' || s.phase === 'processing') void refreshList();
    lastPhase = s.phase;
  }

  document.body.dataset.phase = s.phase;
  $('phase').textContent = configured() ? PHASE_LABEL[s.phase] : 'Set-up needed';
  $('timer').textContent = s.phase === 'idle' ? '00:00:00' : clock(s.capturedMs);

  let detail = '';
  if (!configured()) detail = 'Paste your access token under Settings to begin.';
  else if (s.phase === 'recording') detail = `${s.title} · saved ${clock(s.upload.uploadedMs)}`;
  else if (s.phase === 'stopping') detail = s.upload.pending > 0 ? `Uploading ${s.upload.pending} part(s)…` : 'Closing the recording…';
  else if (s.phase === 'processing') {
    const total = s.server?.chunks ?? 0;
    const left = s.server?.pendingChunks ?? total;
    detail = s.server?.status === 'transcribed' ? 'Sending the transcript…' : total ? `Transcribing ${total - left} of ${total} parts…` : 'Transcribing…';
  } else if (s.phase === 'done' && s.result) detail = resultLine(s.result);
  else if (s.notice) detail = s.notice;
  $('detail').textContent = detail;

  const warn = warnings(s);
  $('warn').textContent = warn.join('\n');
  $('warn').hidden = warn.length === 0;

  // The phone has room for the real reason an upload failed; the glasses only say "Offline".
  const reason = s.phase === 'recording' || s.phase === 'stopping' ? s.upload.lastError : null;
  $('error-detail').textContent = reason ? `Reason: ${reason}` : '';
  $('error-detail').hidden = !reason;

  const discard = $<HTMLButtonElement>('discard');
  const canDiscard = s.phase === 'stopping' || (s.phase === 'recording' && s.upload.lastError !== null);
  discard.hidden = !canDiscard;
  if (!canDiscard) armedDiscardUntil = 0;
  discard.textContent = Date.now() < armedDiscardUntil ? 'Tap again to discard' : 'Discard this recording';

  const button = $<HTMLButtonElement>('action');
  button.disabled = !configured() || s.phase === 'stopping' || s.phase === 'processing';
  button.textContent = s.phase === 'recording' ? 'Stop and send' : s.phase === 'stopping' || s.phase === 'processing' ? 'Working…' : 'Start recording';
  $<HTMLInputElement>('title').disabled = s.phase !== 'idle' && s.phase !== 'done';
}

function statusLabel(x: SessionInfo): string {
  switch (x.status) {
    case 'recording':
      return 'Recording';
    case 'processing':
      return 'Transcribing';
    case 'transcribed':
      return 'Transcript ready';
    case 'delivered':
      return 'Sent';
    case 'undelivered':
      return 'Delivery failed';
    case 'empty':
      return 'No speech';
    default:
      return x.status;
  }
}

async function refreshList(): Promise<void> {
  const list = $('sessions');
  if (!configured()) {
    list.replaceChildren();
    return;
  }
  try {
    const sessions = await api.list();
    list.replaceChildren(
      ...sessions.map((x) => {
        const li = document.createElement('li');
        const when = x.startedAt ? new Date(x.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
        const head = document.createElement('div');
        head.className = 'row-title';
        head.textContent = x.title || 'Untitled recording';
        const sub = document.createElement('div');
        sub.className = 'row-sub';
        sub.textContent = `${when} · ${human(x.audioMs)} · ${statusLabel(x)}${x.words ? ` · ${x.words} words` : ''}`;
        li.append(head, sub);

        const hasTranscript = ['transcribed', 'delivered', 'undelivered'].includes(x.status);
        if (hasTranscript) {
          const actions = document.createElement('div');
          actions.className = 'row-actions';
          const view = document.createElement('button');
          view.textContent = 'Read';
          view.onclick = () => void showTranscript(x.id);
          const resend = document.createElement('button');
          resend.textContent = 'Send again';
          resend.onclick = async () => {
            resend.disabled = true;
            try {
              await api.retry(x.id, 'deliver');
              resend.textContent = 'Queued';
            } catch (e) {
              resend.textContent = 'Failed';
              console.warn(e);
            }
          };
          actions.append(view, resend);
          li.append(actions);
        }
        return li;
      }),
    );
    $('list-note').textContent = sessions.length ? '' : 'No recordings yet.';
  } catch (e) {
    $('list-note').textContent = e instanceof Error ? e.message : 'Could not load recordings.';
  }
}

async function showTranscript(id: string): Promise<void> {
  const box = $('transcript');
  box.hidden = false;
  box.textContent = 'Loading…';
  try {
    const res = await fetch(`${settings.workerUrl.replace(/\/+$/, '')}/v1/sessions/${id}/transcript`, {
      headers: { authorization: `Bearer ${settings.token}` },
    });
    box.textContent = res.ok ? await res.text() : `Could not load the transcript (${res.status}).`;
  } catch {
    box.textContent = 'Could not load the transcript.';
  }
  box.scrollIntoView({ behavior: 'smooth' });
}

function fillSettingsForm(): void {
  $<HTMLInputElement>('token').value = settings.token;
  $<HTMLInputElement>('worker').value = settings.workerUrl;
  $<HTMLSelectElement>('mic').value = settings.mic;
  $<HTMLInputElement>('autostart').checked = settings.autoStart;
  $<HTMLInputElement>('dim').checked = settings.dim;
  $<HTMLDetailsElement>('settings').open = !configured();
}

async function saveSettings(): Promise<void> {
  const next: Settings = {
    token: $<HTMLInputElement>('token').value.trim(),
    workerUrl: $<HTMLInputElement>('worker').value.trim().replace(/\/+$/, ''),
    mic: $<HTMLSelectElement>('mic').value === 'phone' ? 'phone' : 'glasses',
    autoStart: $<HTMLInputElement>('autostart').checked,
    dim: $<HTMLInputElement>('dim').checked,
  };
  settings = next;
  api = new Api(settings.workerUrl, settings.token);
  save(KEY_SETTINGS, settings);
  recorder.kick();
  render();

  const note = $('settings-note');
  if (!configured()) {
    note.textContent = 'Saved. Add both the address and the token to finish.';
    return;
  }
  // Three separate checks, so a failure says which part of the link is broken.
  const steps: Array<[string, () => Promise<unknown>]> = [
    ['Reach the server', () => api.health()],
    ['Token accepted', () => api.list(1)],
    ['Upload audio (1 MB)', async () => {
      const sent = 1_000_000;
      const got = await api.testUpload(sent);
      if (got !== sent) throw new Error(`server received ${got} of ${sent} bytes`);
    }],
  ];
  const lines: string[] = [];
  for (const [label, run] of steps) {
    note.textContent = [...lines, `${label}: checking…`].join('\n');
    try {
      await run();
      lines.push(`${label}: OK`);
    } catch (e) {
      lines.push(`${label}: FAILED. ${e instanceof Error ? e.message : String(e)}`);
      note.textContent = lines.join('\n');
      return;
    }
  }
  note.textContent = `Connected.\n${lines.join('\n')}`;
  void refreshList();
}

async function testDelivery(): Promise<void> {
  const note = $('delivery-note');
  const button = $<HTMLButtonElement>('test-delivery');
  if (!configured()) {
    note.textContent = 'Save the server address and token first.';
    return;
  }
  button.disabled = true;
  note.textContent = 'Sending a test…';
  try {
    note.textContent = deliveryVerdict(await api.testDelivery());
  } catch (e) {
    note.textContent = e instanceof Error ? e.message : 'Could not reach the server.';
  } finally {
    button.disabled = false;
  }
}

async function boot(): Promise<void> {
  bridge = await Promise.race([waitForEvenAppBridge(), new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000))]).catch(() => null);
  $('env').textContent = bridge ? '' : 'Not running inside the Even app: recording is unavailable here, but settings and past recordings work.';

  settings = { ...DEFAULTS, ...((await load<Partial<Settings>>(KEY_SETTINGS)) ?? {}) };
  if (!settings.workerUrl) settings.workerUrl = BUILT_IN_WORKER_URL;
  api = new Api(settings.workerUrl, settings.token);
  fillSettingsForm();

  $('action').onclick = () => {
    if (recorder.state.phase === 'recording') controller.stop();
    else if (recorder.state.phase === 'done') {
      recorder.acknowledge();
      controller.start();
    } else controller.start();
  };
  $('save').onclick = () => void saveSettings();
  $('refresh').onclick = () => void refreshList();
  $('test-delivery').onclick = () => void testDelivery();
  $('discard').onclick = () => {
    if (Date.now() < armedDiscardUntil) {
      armedDiscardUntil = 0;
      void recorder.discard();
    } else {
      armedDiscardUntil = Date.now() + 5000;
      render();
    }
  };
  $('version').textContent = `Version ${__APP_VERSION__}`;

  if (bridge) {
    // The host reports the launch source once, shortly after load; it can arrive before or after set-up below.
    let launchedFromGlasses = false;
    let ready = false;
    const maybeAutoStart = (): void => {
      if (ready && launchedFromGlasses && settings.autoStart && configured() && recorder.state.phase === 'idle') controller.start();
    };
    bridge.onLaunchSource((source) => {
      launchedFromGlasses = source === 'glassesMenu';
      maybeAutoStart();
    });
    bridge.onEvenHubEvent(onEvent);
    // The glasses microphone only opens once the startup page exists.
    await hud.init(hudText(recorder.state, controller.flags()));

    const active = await load<ActivePointer>(KEY_ACTIVE);
    if (active && configured() && (await recorder.resume(active))) controller.wake();
    ready = true;
    maybeAutoStart();
  }

  setInterval(() => {
    controller.tick();
    recorder.tick();
    render();
  }, 1000);

  // Last chance to hand over buffered audio if the page is being torn down.
  window.addEventListener('pagehide', () => recorder.suspend());

  render();
  void refreshList();
}

void boot();
