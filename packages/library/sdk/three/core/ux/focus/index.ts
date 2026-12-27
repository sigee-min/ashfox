import type { UxEvent } from '../../../../spec/ux/contract';
import type { PlayerInput } from '../../gameplay/view/input';

const focusRanks = { hud: 1, modal: 2, radial: 3, text: 4, pause: 5 };
export interface InputLayer {
  readonly kind: keyof typeof focusRanks;
  /** Stable layer identity and initial focus target. */
  readonly control: string;
  readonly priority?: number;
  readonly dismissible?: boolean;
  /** HUD actions consumed before gameplay. Other layers are exclusive. */
  readonly actions?: readonly string[];
}
type FocusAction = Extract<UxEvent, { kind: 'action' }>;
export interface FocusRoute {
  owner: string;
  event: FocusAction;
  effect: 'action' | 'composition' | 'gesture' | 'pop';
}

/** One per view. Keep the physical map bound. Route each edge synchronously,
 * then read axes and finishFrame once before presentation, even on zero-tick frames.
 * Leave the host camera and simulation clock untouched while UI owns input. */
export class InputFocus {
  private layers: { layer: InputLayer; target: string }[] = [];
  private held = new Map<string, { device: string; action: string; active: boolean }>();
  private baseTarget?: string;
  private edge = -1;
  private suspended = false;
  private disposed = false;
  private fence = false;
  private lock?: { release: () => void; dispose: () => void };
  private locked = false;
  private pointer?: { device: string; action?: string };
  aiming = false;
  composing = false;

  constructor(
    private readonly back: string,
    private readonly aim: string,
    private readonly mode: 'hold' | 'toggle' = 'hold',
  ) {}
  private get top() {
    return this.layers.at(-1);
  }
  get target() {
    return this.top?.target ?? this.baseTarget;
  }
  get cursor() {
    return !!this.pointer || this.layers.some(({ layer }) => layer.kind !== 'hud');
  }
  get resumeRequired() {
    return !!this.lock && !this.cursor && !this.locked && !this.disposed && !this.suspended;
  }
  get playing() {
    return !this.cursor && !this.suspended && !this.disposed && !this.resumeRequired;
  }
  get pointerOwner() {
    return this.pointer?.device;
  }
  /** Claim a gesture until its release, cancellation or layer change. */
  capture(device: string, action?: string) {
    if (
      !this.top ||
      this.suspended ||
      this.disposed ||
      this.resumeRequired ||
      this.pointer !== undefined
    )
      return false;
    this.pointer = { device, action };
    this.aiming = false;
    this.fence = true;
    this.lock?.release();
    return true;
  }
  private reset() {
    for (const held of this.held.values()) held.active = false;
    this.pointer = undefined;
    this.composing = this.aiming = false;
    this.fence = true;
  }
  push(layer: InputLayer) {
    if (
      this.disposed ||
      layer.control === 'gameplay' ||
      this.layers.some((x) => x.layer.control === layer.control)
    )
      return false;
    const rank = layer.priority ?? focusRanks[layer.kind];
    const top = this.top?.layer;
    if (top && rank < (top.priority ?? focusRanks[top.kind])) return false;
    this.layers.push({ layer, target: layer.control });
    this.reset();
    if (this.cursor) this.lock?.release();
    return true;
  }
  /** Forward session lifecycle and focus changes in event order. */
  update(
    event: Extract<
      UxEvent,
      {
        kind: 'focus' | 'push' | 'pop' | 'blur' | 'resume' | 'disconnect' | 'dispose';
      }
    >,
  ) {
    if (this.disposed) return;
    switch (event.kind) {
      case 'push':
        this.push({ kind: 'modal', control: event.control });
        return;
      case 'focus':
        if (this.top) this.top.target = event.control;
        else this.baseTarget = event.control;
        return;
      case 'pop':
        if (this.layers.pop()) this.reset();
        return;
      case 'resume':
        this.suspended = false;
        return;
      case 'blur':
        this.suspended = true;
        this.lock?.release();
        break;
      case 'dispose':
        this.disposed = true;
        this.layers = [];
        this.baseTarget = undefined;
        this.held.clear();
        this.lock?.dispose();
        break;
    }
    this.reset();
  }
  private cancel() {
    if (this.composing) {
      this.composing = false;
      return 'composition';
    }
    if (this.pointer !== undefined) {
      this.reset();
      return 'gesture';
    }
    if (this.top && this.top.layer.dismissible !== false) {
      this.update({ kind: 'pop' });
      return 'pop';
    }
    return 'action';
  }
  private owner(action: string) {
    if (this.pointer && this.top) return this.top.layer.control;
    for (let i = this.layers.length - 1; i >= 0; i--) {
      const l = this.layers[i].layer;
      if (l.kind !== 'hud' || l.actions?.includes(action) || action === this.back) return l.control;
    }
    return 'gameplay';
  }
  private active(action: string) {
    for (const h of this.held.values()) if (h.active && h.action === action) return true;
    return false;
  }
  private release(key: string, { device, action, phase }: FocusAction) {
    const held = this.held.get(key);
    this.held.delete(key);
    const p = this.pointer;
    if (
      p?.device === device &&
      (phase === 'cancel' ||
        (action !== this.back && (p.action === undefined || p.action === action)))
    )
      this.reset();
    if (!held?.active) return false;
    if (action === this.aim && this.mode === 'hold')
      this.aiming = this.playing && this.active(this.aim);
    return true;
  }
  route(event: FocusAction): FocusRoute | undefined {
    if (event.edge <= this.edge || this.disposed || !Number.isSafeInteger(event.edge)) return;
    this.edge = event.edge;
    const { action, phase, device } = event;
    const owner = this.owner(action);
    const key = JSON.stringify([device, action]);
    if (phase === 'release' || phase === 'cancel') {
      if (!this.release(key, event)) return;
      return { owner, event, effect: 'action' };
    }
    const blocked =
      this.suspended ||
      this.resumeRequired ||
      (this.pointer !== undefined && device !== this.pointer.device && action !== this.back);
    if (phase === 'press') {
      if (this.held.has(key)) return;
      this.held.set(key, { action, device, active: !blocked && action !== this.back });
    }
    if (blocked) return;
    if (action === this.back) return { owner, event, effect: this.cancel() };
    if (owner === 'gameplay' && action === this.aim)
      this.aiming = this.mode === 'toggle' ? !this.aiming : phase === 'press';
    return { owner, event, effect: 'action' };
  }
  /** Use a stable device ID for a combined PlayerInput lane. */
  drain(input: PlayerInput, device: string, consume: (route: FocusRoute) => void) {
    for (const { action, pressed } of input.drain()) {
      const r = this.route({
        kind: 'action',
        action,
        phase: pressed ? 'press' : 'release',
        edge: this.edge + 1,
        device,
      });
      if (r) consume(r);
    }
    // Unlock and device loss can clear the lane without emitting releases.
    for (const [key, h] of this.held)
      if (h.device === device && !input.axis(h.action)) {
        this.held.delete(key);
        if (h.active) this.reset();
      }
  }
  axis(input: PlayerInput, action: string) {
    return this.playing && this.owner(action) === 'gameplay' && this.active(action)
      ? input.axis(action)
      : 0;
  }
  /** Consume every configured relative action. Discard the transition frame. */
  finishFrame(input: PlayerInput, actions: readonly string[]) {
    const values = actions.map((action) => {
      const value = input.take(action);
      return this.playing && !this.fence && this.owner(action) === 'gameplay' ? value : 0;
    });
    this.fence = false;
    return values;
  }
  /** Attach once instead of calling input.attach separately. Bind the returned
   * request to a trusted button shown while resumeRequired. The browser
   * restores the absolute cursor. Dispose via update({kind:'dispose'}). */
  attach(input: PlayerInput, canvas: HTMLElement) {
    if (this.lock || this.disposed) throw new Error('Input focus already attached or disposed');
    input.attach(canvas, () => !!this.pointer);
    const doc = canvas.ownerDocument;
    const win = doc.defaultView!;
    const listeners = new AbortController();
    const opts = { signal: listeners.signal };
    let pending = false;
    let wanted = false;
    const owns = () => doc.pointerLockElement === canvas;
    const release = () => {
      wanted = this.locked = false;
      if (owns()) doc.exitPointerLock();
    };
    const denied = () => {
      if (!pending) return;
      pending = wanted = false;
      if (this.disposed) listeners.abort();
    };
    const changed = () => {
      if (owns()) {
        pending = false;
        if (!wanted) release();
        else {
          this.locked = true;
          this.reset();
          input.drain();
        }
      } else if (this.locked) {
        this.locked = wanted = false;
        this.reset();
      }
      if (this.disposed && !pending) listeners.abort();
    };
    doc.addEventListener('pointerlockchange', changed, opts);
    doc.addEventListener('pointerlockerror', denied, opts);
    win.addEventListener('blur', () => this.update({ kind: 'blur' }), opts);
    win.addEventListener('focus', () => this.update({ kind: 'resume' }), opts);
    win.addEventListener('gamepaddisconnected', () => this.reset(), opts);
    this.lock = {
      release,
      dispose: () => {
        release();
        input.dispose();
        if (!pending) listeners.abort();
      },
    };
    return () => {
      if (!this.resumeRequired || pending || doc.pointerLockElement || !doc.hasFocus()) return;
      pending = wanted = true;
      input.lock(canvas).catch(denied);
    };
  }
}
