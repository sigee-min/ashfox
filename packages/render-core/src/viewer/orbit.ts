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
  readonly onWake?: () => void;
  readonly onStateChange?: () => void;
  readonly onClick?: (clientX: number, clientY: number) => void;
  readonly enableDblClickReset?: boolean;
  readonly canHandleKey?: (event: KeyboardEvent, activeMode: 'orbit' | 'fly') => boolean;
  readonly createFlyController?: (opts: {
    readonly camera: THREE.PerspectiveCamera;
    readonly host: HTMLElement;
    readonly reducedQuery: ReducedMotionLike;
    readonly onWake?: () => void;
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

/** Share of the frame a fitted box fills on its tighter axis. */
const FRAME_FILL = 0.95;
/** A storey is seen from at least this high, so its floor shows past the near wall. */
const SECTION_ELEVATION = 0.8;
const nearest = (radius: number): number => Math.max(0.15, radius * 0.6);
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

/** Distance from `target` towards `arm` that keeps every corner of `box` inside the frame. */
export const fitBoxDistance = (
  camera: THREE.PerspectiveCamera,
  box: THREE.Box3,
  target: THREE.Vector3,
  arm: THREE.Vector3,
): number => {
  const tanY = FRAME_FILL * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const back = arm.clone().normalize();
  const right = new THREE.Vector3().crossVectors(camera.up, back).normalize();
  const up = new THREE.Vector3().crossVectors(back, right);
  const c = new THREE.Vector3();
  let dist = 0;
  for (let i = 0; i < 8; i += 1) {
    c.set(
      i & 1 ? box.max.x : box.min.x,
      i & 2 ? box.max.y : box.min.y,
      i & 4 ? box.max.z : box.min.z,
    ).sub(target);
    const wide = Math.abs(c.dot(right)) / (tanY * camera.aspect);
    dist = Math.max(dist, c.dot(back) + Math.max(wide, Math.abs(c.dot(up)) / tanY, camera.near));
  }
  return dist;
};

const winListen = <K extends keyof WindowEventMap>(
  on: boolean,
  type: K,
  fn: (e: WindowEventMap[K]) => void,
): void => {
  if (typeof window !== 'undefined')
    on ? window.addEventListener(type, fn) : window.removeEventListener(type, fn);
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
  private box = new THREE.Box3();
  private exterior: {
    box: THREE.Box3;
    arm: THREE.Vector3;
    to: THREE.Vector3;
    zoom: number;
  } | null = null;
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
        onWake: opts.onWake,
        onStateChange: () => opts.onStateChange?.(),
      }) ?? null;
    this.controls.addEventListener('start', this.onStart);
    if (opts.enableDblClickReset !== false) opts.host.addEventListener('dblclick', this.onDblClick);
  }

  private readonly onStart = () => void (this.transition = null);
  private readonly onDblClick = () => {
    if (this.active) this.resetView();
  };
  private readonly onDown = (e: PointerEvent) => {
    if (!this.active || this.mode !== 'orbit') return;
    this.pointers.add(e.pointerId);
    if (e.button === 0) this.down = { id: e.pointerId, x: e.clientX, y: e.clientY };
    if (e.shiftKey && !this.basePan) {
      this.shiftPan = true;
      this.controls.enablePan = true;
    }
  };
  private readonly onUp = (e: PointerEvent) => {
    this.pointers.delete(e.pointerId);
    if (this.shiftPan) {
      this.shiftPan = false;
      this.controls.enablePan = this.basePan;
    }
    const d = this.down;
    this.down = null;
    if (
      this.opts.onClick &&
      e.type === 'pointerup' &&
      d?.id === e.pointerId &&
      Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5
    )
      this.opts.onClick(e.clientX, e.clientY);
  };
  private readonly onKeyDown = (e: KeyboardEvent) => {
    if (!this.opts.canHandleKey?.(e, this.mode)) return void this.fly?.releaseKey(e.code);
    e.preventDefault();
    if (e.code === 'KeyR') this.resetView();
    else this.fly?.pressKey(e.code);
  };
  private readonly onKeyUp = (e: KeyboardEvent) => this.fly?.releaseKey(e.code);

  private resetView() {
    this.setPreset('reset', false);
    if (this.mode === 'orbit') this.opts.onStateChange?.();
    this.opts.onWake?.();
  }
  private viewport(width?: number, height?: number) {
    const { host } = this.opts;
    return { w: width || host.clientWidth || 320, h: height || host.clientHeight || 280 };
  }
  private worldDist() {
    const { w, h } = this.viewport();
    return this.radius * (w / h < 1 ? 2.85 : w / h >= 1.2 ? 2.15 : 2.5);
  }
  private fitDist(arm: THREE.Vector3, target: THREE.Vector3): number {
    if (this.worldHome) return this.worldDist();
    const { camera, controls } = this;
    const dist = Math.max(controls.minDistance, fitBoxDistance(camera, this.box, target, arm));
    controls.maxDistance = Math.max(controls.maxDistance, dist);
    camera.far = Math.max(camera.far, dist * 2);
    camera.updateProjectionMatrix();
    return dist;
  }
  private move(pos: THREE.Vector3, target: THREE.Vector3, instant: boolean) {
    if (!instant && !this.rq.matches) {
      this.transition = { pos: pos.clone(), target: target.clone() };
      return;
    }
    this.transition = null;
    this.controls.target.copy(target);
    this.camera.position.copy(pos);
    this.controls.update(0);
  }
  private setOrbitBound(bind: boolean) {
    const { host } = this.opts;
    winListen(bind, 'pointerup', this.onUp);
    winListen(bind, 'pointercancel', this.onUp);
    if (bind) {
      host.addEventListener('pointerdown', this.onDown, { capture: true });
      if (this.opts.onWake) this.controls.addEventListener('change', this.opts.onWake);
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
    if (this.opts.onWake) this.controls.removeEventListener('change', this.opts.onWake);
    this.controls.dispose();
    for (const id of this.pointers)
      if (host.hasPointerCapture?.(id)) host.releasePointerCapture(id);
    this.pointers.clear();
    this.controls = makeControls(this.camera, this.controls);
    this.controls.addEventListener('start', this.onStart);
  }
  private setInputActive(next: boolean) {
    if (this.active === next) return;
    this.active = next;
    if (this.opts.canHandleKey) {
      winListen(next, 'keydown', this.onKeyDown);
      winListen(next, 'keyup', this.onKeyUp);
    }
    if (this.mode === 'fly') next ? this.fly?.attach() : this.fly?.detach();
    else this.setOrbitBound(next);
  }
  syncAutoRotate() {
    this.controls.autoRotate = Boolean(
      this.active && this.mode === 'orbit' && this.reqRotate && !this.rq.matches,
    );
  }
  attachInput = () => this.setInputActive(true);
  detachInput = () => this.setInputActive(false);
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
    this.camera.getWorldDirection(this.dir);
    this.controls.target
      .copy(this.camera.position)
      .addScaledVector(this.dir, Math.min(Math.max(2, this.radius * 0.45), 64));
    this.setOrbitBound(true);
    this.controls.update(0);
    return this.mode;
  }
  frameBounds(bounds: THREE.Box3, opts: FrameBoundsOptions = {}) {
    const { camera, controls } = this;
    const domain = opts.domain ?? 'model';
    const isWorld = domain === 'world';
    const size = bounds.getSize(new THREE.Vector3());
    this.center = bounds.getCenter(new THREE.Vector3());
    // Centre and size of empty bounds are zero, where their corners are infinite.
    this.box = new THREE.Box3().setFromCenterAndSize(this.center, size);
    this.exterior = null;
    this.radius = Math.max(0.25, size.length() / 2);
    this.basePan =
      opts.enablePan !== undefined ? Boolean(opts.enablePan) : domain === 'structure' || isWorld;
    controls.enablePan = this.basePan;
    controls.enableZoom = Boolean(opts.enableZoom);
    let pose: PosePair;
    if (isWorld) {
      const frustum = computeWorldFrustumPlanes(
        (opts.worldRoot ?? { userData: { worldMeta: opts.worldMeta } }) as THREE.Object3D,
      );
      const spawn = (
        opts.worldMeta ??
        (opts.worldRoot?.userData as { worldMeta?: WorldMetaView } | undefined)?.worldMeta
      )?.cameraSpawn;
      camera.near = frustum.near;
      camera.far = frustum.far;
      camera.fov = spawn?.fovDeg ?? 46;
      controls.minDistance = spawn?.minDistance ?? 6;
      controls.maxDistance = spawn?.maxDistance ?? Math.max(120, frustum.size * 1.4);
      pose = spawn
        ? { pos: new THREE.Vector3(...spawn.position), target: new THREE.Vector3(...spawn.target) }
        : {
            pos: this.center
              .clone()
              .add(offset(0.66, 0.34, Math.min(Math.max(this.radius * 0.35, 42), 68))),
            target: this.center,
          };
      this.worldHome = { pos: pose.pos.clone(), target: pose.target.clone() };
      this.frameDist = this.worldDist();
    } else {
      this.worldHome = null;
      camera.fov = 34;
      controls.minDistance = nearest(this.radius);
      controls.maxDistance = Math.max(6, this.radius * 14);
      camera.near = Math.min(0.1, Math.max(0.005, this.radius * 0.02));
      camera.far = Math.max(200, this.radius * 80);
      const { w, h } = this.viewport();
      camera.aspect = w / h;
      const arm = offset(DEFAULT_AZIMUTH, 0.28, 1);
      arm.multiplyScalar(this.fitDist(arm, this.center));
      pose = { pos: arm.add(this.center), target: this.center };
    }
    camera.updateProjectionMatrix();
    this.preset = 'iso';
    this.fly?.setBoundsContext(this.radius, bounds.min.y);
    this.fly?.setHomePose(pose.pos, pose.target);
    this.move(pose.pos, pose.target, true);
    this.setMode(opts.cameraMode || (isWorld ? 'fly' : 'orbit'));
    if (this.mode === 'fly') this.fly?.syncFromCamera();
    this.syncAutoRotate();
  }
  /** Frames one storey of the framed asset; `null` returns to the pose outside it. */
  frameSection(section: THREE.Box3 | null) {
    if (this.worldHome) return;
    if (this.mode === 'fly') this.setMode('orbit');
    const { camera, controls } = this;
    const arm = camera.position.clone().sub(controls.target);
    this.exterior ??= {
      box: this.box,
      arm: arm.clone(),
      to: controls.target.clone(),
      zoom: arm.length() / this.fitDist(arm, controls.target),
    };
    const outside = this.exterior;
    this.box = section?.clone() ?? outside.box;
    this.center = this.box.getCenter(new THREE.Vector3());
    // A storey may sit far closer than the whole asset allows.
    const size = this.box.getSize(new THREE.Vector3());
    controls.minDistance = nearest(size.length() / 2);
    const to = section ? this.center : outside.to;
    const next = (section ? arm : outside.arm).clone().normalize();
    if (section) {
      const flat = Math.hypot(next.x, next.z);
      const el = Math.max(SECTION_ELEVATION, Math.atan2(next.y, flat));
      next.copy(offset(Math.atan2(next.x, next.z), el, 1));
    } else this.exterior = null;
    const dist = this.fitDist(next, to) * (section ? 1 : outside.zoom);
    this.move(next.multiplyScalar(dist).add(to), to, true);
  }
  resize(width?: number, height?: number) {
    const { camera, controls } = this;
    const { w, h } = this.viewport(width, height);
    if (this.mode === 'fly' && this.fly) {
      this.fly.resize(w, h);
      return { w, h };
    }
    // An asset keeps its zoom relative to the fit, and a running transition settles at the new one.
    const pose = this.transition ?? { pos: camera.position, target: controls.target };
    const arm = pose.pos.clone().sub(pose.target);
    const before = this.worldHome ? this.frameDist : this.fitDist(arm, pose.target);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    const next = this.fitDist(arm, pose.target);
    if (!this.worldHome || !this.transition)
      pose.pos
        .sub(pose.target)
        .multiplyScalar(next / before)
        .add(pose.target);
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
    const arm = offset(az, el, 1);
    this.move(arm.multiplyScalar(this.fitDist(arm, target)).add(target), target, instant);
    return key;
  }
  setAngle(arg: number | string, instant = false): string {
    if (typeof arg === 'string' && PRESET_ANGLES[arg]) return this.setPreset(arg, instant);
    const rad = Number(arg);
    if (Number.isNaN(rad)) return this.setPreset('iso', instant);
    if (this.mode === 'fly') this.setMode('orbit');
    const arm = new THREE.Vector3(Math.sin(rad), 0.28, Math.cos(rad));
    const d = this.fitDist(arm, this.center);
    // A world scales the raised arm as it is; an asset stands at exactly the fitted distance.
    if (!this.worldHome) arm.normalize();
    this.preset = 'custom';
    this.move(arm.multiplyScalar(d).add(this.center), this.center, instant);
    return 'custom';
  }
  setPose(pos: readonly [number, number, number], target: readonly [number, number, number]) {
    if (this.mode === 'fly') this.setMode('orbit');
    this.preset = 'custom';
    this.move(new THREE.Vector3(...pos), new THREE.Vector3(...target), true);
  }
  setAutoRotate(enabled: boolean): boolean {
    this.reqRotate = Boolean(enabled);
    this.syncAutoRotate();
    return this.controls.autoRotate;
  }
  setSpeedMultiplier = (mult: number) => this.fly?.setSpeedMultiplier(mult) ?? 1;
  update(delta: number) {
    if (this.mode === 'fly' && this.fly) return this.fly.update(delta);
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
    return controls.autoRotate || this.transition !== null;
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
  dispose() {
    if (this.opts.enableDblClickReset !== false)
      this.opts.host.removeEventListener('dblclick', this.onDblClick);
    this.setInputActive(false);
    this.fly?.dispose();
    this.controls.removeEventListener('start', this.onStart);
  }
}

/** Single canonical camera and orbit controller shared by developer and landing/Studio viewers. */
export const createOrbitController = (options: OrbitControllerOptions) =>
  new OrbitCameraController(options);
