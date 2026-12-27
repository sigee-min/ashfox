import type { PlayerBinding, PlayerEdge } from '../../../../spec/gameplay/view';

const playerPadButtons = [
  'South',
  'East',
  'West',
  'North',
  'LeftTrigger',
  'RightTrigger',
  'LeftTrigger2',
  'RightTrigger2',
  'Select',
  'Start',
  'LeftThumb',
  'RightThumb',
  'DPadUp',
  'DPadDown',
  'DPadLeft',
  'DPadRight',
  'Mode',
];
const playerPadAxes = ['LeftStickX', 'LeftStickY', 'RightStickX', 'RightStickY'];
export class PlayerInput {
  /** Last active physical binding, ignoring releases and repeated pad polls. */
  usingPad = false;
  private readonly bindings = new Map<string, PlayerBinding>();
  private readonly sources = new Map<string, number>();
  private readonly axes = new Map<string, number>();
  private readonly deltas = new Map<string, number>();
  private edges: PlayerEdge[] = [];
  private listeners?: AbortController;

  bind(...contexts: readonly (readonly PlayerBinding[])[]) {
    this.clear();
    this.bindings.clear();
    for (const context of contexts)
      for (const b of context) {
        if (!this.bindings.has(b.control)) this.bindings.set(b.control, b);
      }
  }
  clear() {
    this.sources.clear();
    this.axes.clear();
    this.deltas.clear();
    this.edges = [];
  }
  axis(action: string) {
    return this.axes.get(action) ?? 0;
  }
  /** Device-independent action sample, before the next fixed step. */
  inject(action: string, value: number) {
    const next = Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
    const pressed = next !== 0;
    if (pressed !== (this.axis(action) !== 0)) this.edges.push({ action, pressed });
    this.axes.set(action, next);
  }
  drain() {
    const result = this.edges;
    this.edges = [];
    return result;
  }
  sample(control: string, value: number) {
    const b = this.bindings.get(control);
    if (!b) return;
    const zone = b.deadZone ?? 0;
    const scaled =
      Math.abs(value) > zone && zone < 1
        ? (Math.sign(value) * (Math.abs(value) - zone)) / (1 - zone)
        : 0;
    const next = scaled * (b.scale ?? 1);
    if (next && this.sources.get(control) !== next) this.usingPad = control.startsWith('Pad');
    this.sources.set(control, next);
    let sum = 0;
    for (const [key, binding] of this.bindings)
      if (binding.action === b.action) sum += this.sources.get(key) ?? 0;
    this.inject(b.action, sum);
  }
  impulse(action: string, delta: number) {
    if (Number.isFinite(delta)) this.deltas.set(action, (this.deltas.get(action) ?? 0) + delta);
  }
  take(action: string) {
    const d = this.deltas.get(action) ?? 0;
    this.deltas.delete(action);
    return d;
  }
  private motion(control: string, delta: number) {
    const b = this.bindings.get(control);
    if (b && delta) this.usingPad = false;
    if (b) this.impulse(b.action, delta * (b.scale ?? 1));
  }
  /** Call only in a trusted click or key gesture. The browser can deny capture. */
  async lock(canvas: HTMLElement) {
    await canvas.requestPointerLock();
  }
  /** Poll the selected standard pad once before stepping. */
  poll(pad: Gamepad) {
    if (!pad.connected) {
      this.clear();
      return;
    }
    pad.buttons.forEach((b, i) => this.sample('Pad' + playerPadButtons[i], b.value));
    pad.axes.forEach((a, i) => this.sample('Pad' + playerPadAxes[i], i % 2 ? -a : a));
  }
  attach(canvas: HTMLElement, keepGesture?: () => boolean) {
    this.dispose();
    this.listeners = new AbortController();
    const opts = { signal: this.listeners.signal };
    const doc = canvas.ownerDocument,
      win = doc.defaultView!;
    this.listeners.signal.addEventListener('abort', () => {
      if (doc.pointerLockElement === canvas) doc.exitPointerLock();
    });
    const reset = () => this.clear();
    win.addEventListener('blur', reset, opts);
    win.addEventListener('gamepaddisconnected', reset, opts);
    doc.addEventListener(
      'pointerlockchange',
      () => {
        if (doc.pointerLockElement !== canvas && !keepGesture?.()) reset();
      },
      opts,
    );
    win.addEventListener(
      'keydown',
      (e) => {
        if (!e.repeat) this.sample(e.code, 1);
      },
      opts,
    );
    win.addEventListener('keyup', (e) => this.sample(e.code, 0), opts);
    canvas.addEventListener('mousedown', (e) => this.sample('Mouse' + e.button, 1), opts);
    win.addEventListener('mouseup', (e) => this.sample('Mouse' + e.button, 0), opts);
    canvas.addEventListener('wheel', (e) => this.motion('Wheel', e.deltaY), opts);
    win.addEventListener(
      'mousemove',
      (e) => {
        if (doc.pointerLockElement === canvas || e.target === canvas) {
          this.motion('MouseX', e.movementX);
          this.motion('MouseY', e.movementY);
        }
      },
      opts,
    );
  }
  dispose() {
    this.listeners?.abort();
    this.listeners = undefined;
    this.clear();
  }
}
