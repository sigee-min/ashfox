import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import {
  type WorldMetaView,
  computeWorldFrustumPlanes,
} from '../../../../packages/library/sdk/three/adapters/v185';

export interface ReducedMotionLike {
  readonly matches: boolean;
}

export interface FlyController {
  attach(): void;
  detach(): void;
  pressKey(code: string): void;
  releaseKey(code: string): void;
  update(dt: number): boolean;
  reset(): void;
  resize(w: number, h: number): void;
  dispose(): void;
  syncFromCamera(): void;
  setBoundsContext(radius: number, floorY: number): void;
  setHomePose(pos: THREE.Vector3, target: THREE.Vector3): void;
  setSpeedMultiplier(mult: number): number;
  getSpeedMultiplier(): number;
  isLocked(): boolean;
}

export interface OrbitControllerOptions {
  readonly host: HTMLElement;
  readonly reducedMotionQuery?: ReducedMotionLike;
  readonly onStateChange?: () => void;
  readonly onClick?: (clientX: number, clientY: number) => void;
  readonly enableDblClickReset?: boolean;
  readonly canHandleKey?: (event: KeyboardEvent, activeMode: 'orbit' | 'fly') => boolean;
  readonly createFlyController?: (opts: {
    readonly camera: THREE.PerspectiveCamera;
    readonly host: HTMLElement;
    readonly reducedQuery: ReducedMotionLike;
    readonly onStateChange: () => void;
  }) => FlyController;
}

export interface FrameBoundsOptions {
  readonly domain?: string;
  readonly enableZoom?: boolean;
  readonly enablePan?: boolean;
  readonly cameraMode?: 'orbit' | 'fly';
  readonly worldRoot?: THREE.Object3D;
  readonly worldMeta?: WorldMetaView;
}

interface PosePair {
  readonly pos: THREE.Vector3;
  readonly target: THREE.Vector3;
}

const DEFAULT_AZIMUTH = Math.PI + 0.65;
const PRESET_ANGLES: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  iso: [DEFAULT_AZIMUTH, 0.28],
  reset: [DEFAULT_AZIMUTH, 0.28],
  front: [Math.PI, 0.14],
  side: [Math.PI * 1.5, 0.14],
  top: [Math.PI, Math.PI * 0.45],
});

const offset = (az: number, el: number, d: number): THREE.Vector3 => {
  const c = Math.cos(el);
  return new THREE.Vector3(Math.sin(az) * c * d, Math.sin(el) * d, Math.cos(az) * c * d);
};

const winListen = <K extends keyof WindowEventMap>(
  on: boolean,
  type: K,
  fn: (e: WindowEventMap[K]) => void,
): void => {
  if (typeof window === 'undefined') return;
  if (on) window.addEventListener(type, fn);
  else window.removeEventListener(type, fn);
};

const makeControls = (camera: THREE.PerspectiveCamera, prev?: OrbitControls): OrbitControls => {
  const [pos, quat] = [camera.position.clone(), camera.quaternion.clone()];
  const c = new OrbitControls(camera);
  camera.position.copy(pos);
  camera.quaternion.copy(quat);
  Object.assign(c, {
    enabled: false,
    enableDamping: true,
    dampingFactor: 0.08,
    minPolarAngle: 0.05,
    maxPolarAngle: Math.PI - 0.12,
    autoRotateSpeed: 1.6,
    ...(prev && {
      minDistance: prev.minDistance,
      maxDistance: prev.maxDistance,
      enableZoom: prev.enableZoom,
      enablePan: prev.enablePan,
    }),
  });
  if (prev) c.target.copy(prev.target);
  return c;
};

class OrbitCameraController {
  readonly camera = new THREE.PerspectiveCamera(34, 1, 0.01, 1000);
  private readonly rq: ReducedMotionLike;
  private readonly fly: FlyController | null;
  private controls: OrbitControls;
  private center = new THREE.Vector3();
  private radius = 1;
  private frameDist = 0;
  private basePan = false;
  private shiftPan = false;
  private reqRotate = false;
  private preset = 'iso';
  private mode: 'orbit' | 'fly' = 'orbit';
  private active = false;
  private transition: PosePair | null = null;
  private worldHome: PosePair | null = null;
  private down: { readonly id: number; readonly x: number; readonly y: number } | null = null;
  private readonly dir = new THREE.Vector3();
  private readonly pointers = new Set<number>();

  constructor(private readonly opts: OrbitControllerOptions) {
    this.rq = opts.reducedMotionQuery ?? { matches: false };
    opts.host.tabIndex = 0;
    this.controls = makeControls(this.camera);
    this.fly =
      opts.createFlyController?.({
        camera: this.camera,
        host: opts.host,
        reducedQuery: this.rq,
        onStateChange: () => opts.onStateChange?.(),
      }) ?? null;
    this.controls.addEventListener('start', this.onStart);
    if (opts.enableDblClickReset !== false) opts.host.addEventListener('dblclick', this.onDblClick);
  }

  private resetView(): void {
    this.setPreset('reset', false);
    if (this.mode === 'orbit') this.opts.onStateChange?.();
  }

  private readonly onStart = (): void => void (this.transition = null);
  private readonly onDblClick = (): void => {
    if (this.active) this.resetView();
  };
  private readonly onDown = (e: PointerEvent): void => {
    if (!this.active || this.mode !== 'orbit') return;
    this.pointers.add(e.pointerId);
    if (e.button === 0) this.down = { id: e.pointerId, x: e.clientX, y: e.clientY };
    if (e.shiftKey && !this.basePan) {
      this.shiftPan = true;
      this.controls.enablePan = true;
    }
  };
  private readonly onUp = (e: PointerEvent): void => {
    this.pointers.delete(e.pointerId);
    if (this.shiftPan) {
      this.shiftPan = false;
      this.controls.enablePan = this.basePan;
    }
    const d = this.down;
    this.down = null;
    if (this.opts.onClick && e.type === 'pointerup' && d?.id === e.pointerId) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) this.opts.onClick(e.clientX, e.clientY);
    }
  };
  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (!this.opts.canHandleKey?.(e, this.mode)) return void this.fly?.releaseKey(e.code);
    e.preventDefault();
    if (e.code === 'KeyR') this.resetView();
    else this.fly?.pressKey(e.code);
  };
  private readonly onKeyUp = (e: KeyboardEvent): void => this.fly?.releaseKey(e.code);

  private fitDist(): number {
    const { clientWidth, clientHeight } = this.opts.host;
    const aspect = (clientWidth || 320) / Math.max(1, clientHeight || 280);
    return this.radius * (aspect < 1 ? 2.85 : aspect >= 1.2 ? 2.15 : 2.5);
  }

  private move(pos: THREE.Vector3, target: THREE.Vector3, instant: boolean): void {
    if (!instant && !this.rq.matches) {
      this.transition = { pos: pos.clone(), target: target.clone() };
      return;
    }
    this.transition = null;
    this.controls.target.copy(target);
    this.camera.position.copy(pos);
    this.controls.update(0);
  }

  private setOrbitBound(bind: boolean): void {
    const { host } = this.opts;
    winListen(bind, 'pointerup', this.onUp);
    winListen(bind, 'pointercancel', this.onUp);
    if (bind) {
      host.addEventListener('pointerdown', this.onDown, { capture: true });
      this.controls.connect(host);
      this.controls.enabled = true;
      return this.syncAutoRotate();
    }
    this.transition = this.down = null;
    host.removeEventListener('pointerdown', this.onDown, { capture: true });
    if (this.shiftPan) {
      this.shiftPan = false;
      this.controls.enablePan = this.basePan;
    }
    this.controls.removeEventListener('start', this.onStart);
    this.controls.dispose();
    for (const id of this.pointers)
      if (host.hasPointerCapture?.(id)) host.releasePointerCapture(id);
    this.pointers.clear();
    this.controls = makeControls(this.camera, this.controls);
    this.controls.addEventListener('start', this.onStart);
  }

  private frameWorld(opts: FrameBoundsOptions): PosePair {
    const { camera, controls } = this;
    const frustum = computeWorldFrustumPlanes(
      (opts.worldRoot ?? { userData: { worldMeta: opts.worldMeta } }) as THREE.Object3D,
    );
    const meta =
      opts.worldMeta ??
      (opts.worldRoot?.userData as { worldMeta?: WorldMetaView } | undefined)?.worldMeta;
    const spawn = meta?.cameraSpawn;
    camera.near = frustum.near;
    camera.far = frustum.far;
    camera.fov = spawn?.fovDeg ?? 46;
    controls.minDistance = spawn?.minDistance ?? 6;
    controls.maxDistance = spawn?.maxDistance ?? Math.max(120, frustum.size * 1.4);
    const d = Math.min(Math.max(this.radius * 0.35, 42), 68);
    return spawn
      ? { pos: new THREE.Vector3(...spawn.position), target: new THREE.Vector3(...spawn.target) }
      : { pos: this.center.clone().add(offset(0.66, 0.34, d)), target: this.center };
  }

  syncAutoRotate(): void {
    this.controls.autoRotate = Boolean(
      this.active && this.mode === 'orbit' && this.reqRotate && !this.rq.matches,
    );
  }

  private setInputActive(next: boolean): void {
    if (this.active === next) return;
    this.active = next;
    if (this.opts.canHandleKey) {
      winListen(next, 'keydown', this.onKeyDown);
      winListen(next, 'keyup', this.onKeyUp);
    }
    if (this.mode === 'fly') next ? this.fly?.attach() : this.fly?.detach();
    else this.setOrbitBound(next);
  }

  attachInput = (): void => this.setInputActive(true);
  detachInput = (): void => this.setInputActive(false);

  setMode(next: string): 'orbit' | 'fly' {
    const resolved: 'orbit' | 'fly' = next === 'fly' && this.fly ? 'fly' : 'orbit';
    if (resolved === this.mode) return this.mode;
    if (this.active) this.mode === 'fly' ? this.fly?.detach() : this.setOrbitBound(false);
    this.mode = resolved;
    if (!this.active) return this.mode;
    if (this.mode === 'fly') {
      this.fly?.attach();
      return this.mode;
    }
    const dist = Math.min(Math.max(2, this.radius * 0.45), 64);
    this.camera.getWorldDirection(this.dir);
    this.controls.target.copy(this.camera.position).addScaledVector(this.dir, dist);
    this.setOrbitBound(true);
    this.controls.update(0);
    return this.mode;
  }

  frameBounds(bounds: THREE.Box3, opts: FrameBoundsOptions = {}): void {
    const { camera, controls } = this;
    const domain = opts.domain ?? 'model';
    const isWorld = domain === 'world';
    this.center = bounds.getCenter(new THREE.Vector3());
    this.radius = Math.max(0.25, bounds.getSize(new THREE.Vector3()).length() * 0.5);
    this.basePan =
      opts.enablePan !== undefined ? Boolean(opts.enablePan) : domain === 'structure' || isWorld;
    controls.enablePan = this.basePan;
    controls.enableZoom = Boolean(opts.enableZoom);
    let pose: PosePair;
    if (isWorld) {
      pose = this.frameWorld(opts);
      this.worldHome = { pos: pose.pos.clone(), target: pose.target.clone() };
    } else {
      this.worldHome = null;
      camera.fov = 34;
      controls.minDistance = Math.max(0.15, this.radius * 0.6);
      controls.maxDistance = Math.max(6, this.radius * 14);
      camera.near = Math.min(0.1, Math.max(0.005, this.radius * 0.02));
      camera.far = Math.max(200, this.radius * 80);
      pose = {
        pos: this.center.clone().add(offset(DEFAULT_AZIMUTH, 0.28, this.fitDist())),
        target: this.center,
      };
    }
    camera.updateProjectionMatrix();
    this.frameDist = this.fitDist();
    this.preset = 'iso';
    this.fly?.setBoundsContext(this.radius, bounds.min.y);
    this.fly?.setHomePose(pose.pos, pose.target);
    this.move(pose.pos, pose.target, true);
    this.setMode(opts.cameraMode || (isWorld ? 'fly' : 'orbit'));
    if (this.mode === 'fly') this.fly?.syncFromCamera();
    this.syncAutoRotate();
  }

  resize(width?: number, height?: number) {
    const { camera, controls } = this;
    const w = width ?? (this.opts.host.clientWidth || 320);
    const h = height ?? (this.opts.host.clientHeight || 280);
    if (this.mode === 'fly' && this.fly) {
      this.fly.resize(w, h);
      return { w, h };
    }
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    const next = this.fitDist();
    if (this.frameDist > 0 && !this.transition) {
      camera.position
        .sub(controls.target)
        .multiplyScalar(next / this.frameDist)
        .add(controls.target);
    }
    this.frameDist = next;
    controls.update(0);
    return { w, h };
  }

  setPreset(preset: string, instant = false): string {
    if (this.mode === 'fly' && preset === 'reset' && this.fly) {
      this.fly.reset();
      return 'reset';
    }
    if (this.mode === 'fly') this.setMode('orbit');
    if (preset === 'reset' && this.worldHome) {
      this.preset = 'reset';
      this.move(this.worldHome.pos, this.worldHome.target, instant);
      return 'reset';
    }
    const key = PRESET_ANGLES[preset] ? preset : 'iso';
    const [az, el] = PRESET_ANGLES[key]!;
    const target = key === 'reset' ? this.center : this.controls.target;
    this.preset = key;
    this.move(target.clone().add(offset(az, el, this.fitDist())), target, instant);
    return key;
  }

  setAngle(arg: number | string, instant = false): string {
    if (typeof arg === 'string' && PRESET_ANGLES[arg]) return this.setPreset(arg, instant);
    const rad = Number(arg);
    if (Number.isNaN(rad)) return this.setPreset('iso', instant);
    if (this.mode === 'fly') this.setMode('orbit');
    const d = this.fitDist();
    const goal = this.center
      .clone()
      .add(new THREE.Vector3(Math.sin(rad) * d, d * 0.28, Math.cos(rad) * d));
    this.preset = 'custom';
    this.move(goal, this.center, instant);
    return 'custom';
  }

  setPose(pos: readonly [number, number, number], target: readonly [number, number, number]): void {
    if (this.mode === 'fly') this.setMode('orbit');
    this.preset = 'custom';
    this.move(new THREE.Vector3(...pos), new THREE.Vector3(...target), true);
  }

  setAutoRotate(enabled: boolean): boolean {
    this.reqRotate = Boolean(enabled);
    this.syncAutoRotate();
    return this.controls.autoRotate;
  }

  setSpeedMultiplier = (mult: number): number => this.fly?.setSpeedMultiplier(mult) ?? 1;

  update(delta: number): void {
    if (this.mode === 'fly' && this.fly) return void this.fly.update(delta);
    const { camera, controls, transition } = this;
    if (transition) {
      const a = 1 - Math.exp(-10 * Math.max(delta, 0.001));
      camera.position.lerp(transition.pos, a);
      controls.target.lerp(transition.target, a);
      const eps = this.radius * 0.002;
      if (
        camera.position.distanceTo(transition.pos) < eps &&
        controls.target.distanceTo(transition.target) < eps
      ) {
        camera.position.copy(transition.pos);
        controls.target.copy(transition.target);
        this.transition = null;
      }
    }
    controls.update(delta);
  }

  getPose = () => {
    const { position: p, fov, near, far, aspect } = this.camera;
    const t = this.controls.target;
    return {
      position: [p.x, p.y, p.z] as const,
      target: [t.x, t.y, t.z] as const,
      fov,
      near,
      far,
      aspect,
    };
  };

  getState = () => ({
    autoRotate: this.controls.autoRotate,
    cameraPreset: this.preset,
    cameraMode: this.mode,
    flySpeed: this.fly?.getSpeedMultiplier() ?? 1,
    pointerLocked: this.fly?.isLocked() ?? false,
  });

  dispose(): void {
    if (this.opts.enableDblClickReset !== false)
      this.opts.host.removeEventListener('dblclick', this.onDblClick);
    this.detachInput();
    this.fly?.dispose();
    this.controls.removeEventListener('start', this.onStart);
  }
}

/** Single canonical camera and orbit controller shared by developer and landing/Studio viewers. */
export const createOrbitController = (options: OrbitControllerOptions) =>
  new OrbitCameraController(options);
