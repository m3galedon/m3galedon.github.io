// Maps glasses gestures to recorder actions. Kept free of SDK imports so the
// gesture rules can be tested: a brush of the temple must never end a meeting recording.

import type { Recorder } from './recorder';
import type { UiFlags } from './view';

export type Gesture = 'tap' | 'double';

/** How long the "Stop and send?" question stays up before it is dismissed. */
export const CONFIRM_MS = 8_000;
/** With the dim setting on, the full recording screen falls back to a dot after this long. */
export const AUTO_DIM_MS = 20_000;

export interface ControllerDeps {
  recorder: Recorder;
  now(): number;
  /** Ask the Even app to show its own exit dialog. */
  exit(): void;
  onChange(): void;
  settings(): { dim: boolean; configured: boolean };
  title(): string | undefined;
}

export class Controller {
  private dim = false;
  private fullSince = 0;
  private confirmUntil = 0;

  constructor(private readonly d: ControllerDeps) {}

  flags(): UiFlags {
    return { configured: this.d.settings().configured, dim: this.dim, confirmStop: this.d.now() < this.confirmUntil };
  }

  /** Start from any surface (glasses or phone). */
  start(): void {
    if (!this.d.settings().configured) return;
    this.dim = false;
    this.fullSince = this.d.now();
    this.confirmUntil = 0;
    void this.d.recorder.start(this.d.title());
  }

  stop(reason = 'stopped'): void {
    this.confirmUntil = 0;
    void this.d.recorder.stop(reason);
  }

  /** A fresh recording screen (after a resume) starts un-dimmed. */
  wake(): void {
    this.dim = false;
    this.fullSince = this.d.now();
  }

  gesture(g: Gesture): void {
    const r = this.d.recorder;
    const now = this.d.now();
    switch (r.state.phase) {
      case 'idle':
        if (g === 'tap') this.start();
        else this.d.exit();
        break;
      case 'recording':
        if (now < this.confirmUntil) {
          // Answering "Stop and send?"
          if (g === 'tap') this.stop();
          else this.confirmUntil = 0;
        } else if (g === 'double') {
          this.confirmUntil = now + CONFIRM_MS;
          this.dim = false;
          this.fullSince = now;
        } else {
          this.dim = !this.dim;
          this.fullSince = now;
        }
        break;
      case 'done':
        if (g === 'tap') {
          r.acknowledge();
          this.start();
        } else {
          r.acknowledge();
          this.d.exit();
        }
        break;
      default:
        // stopping / processing: nothing to do; uploads must not be interrupted by a stray tap.
        break;
    }
    this.d.onChange();
  }

  /** Call about once a second. */
  tick(): void {
    const now = this.d.now();
    if (this.confirmUntil !== 0 && now >= this.confirmUntil) this.confirmUntil = 0;
    const s = this.d.recorder.state;
    if (s.phase === 'recording' && !this.dim && this.d.settings().dim && this.confirmUntil === 0 && now - this.fullSince >= AUTO_DIM_MS) {
      this.dim = true;
    }
  }
}
