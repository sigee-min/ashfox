import * as THREE from 'three';
import { CAMERA_LENS_LIMITS } from '../../../adapters/v185';
import type { ViewFrame, ViewLimits } from '../../spec/gameplay/view';
import type { SpatialWorld, SpatialBody } from '../../../adapters/v185';

type ViewSpace = Pick<SpatialWorld, 'query'>;
const viewClamp = THREE.MathUtils.clamp;
const viewForward = (yaw: number, pitch: number) =>
  new THREE.Vector3(
    -Math.sin(yaw) * Math.cos(pitch),
    Math.sin(pitch),
    -Math.cos(yaw) * Math.cos(pitch),
  );

/** One per perspective camera. Call once after presentation, before world.render.
 * Pass the result as render options and mask the owner's presentation when
 * hideOwner is true. An unavailable pose must not be displayed.
 * When using world.setCamera, bind a game-owned copy once and mirror
 * camera.fov into that lens before world.update so ADS keeps its history. */
export class GameplayView {
  private recovering = false;
  private occluded = false;
  private previous?: THREE.Vector3;
  private mode?: ViewFrame['mode'];
  private zoom = 0;
  private pan = new THREE.Vector3();
  private arm = 0;
  private hold = 0;
  private side = 0;
  private aim = 0;
  private kick = 0;
  private offset = new THREE.Vector2();
  readonly gear = new Set<string>();

  constructor(
    private readonly owner: string,
    private readonly limits: ViewLimits,
  ) {
    const { minPitch, maxPitch, minDistance, maxDistance, headRadius } = limits;
    if (!(
      minPitch <= maxPitch &&
      minPitch > -Math.PI / 2 &&
      maxPitch < Math.PI / 2 &&
      minDistance > 0 &&
      maxDistance >= minDistance &&
      headRadius >= 0 &&
      Number.isFinite(headRadius + maxDistance)
    ))
      throw new RangeError('Invalid view limits');
  }
  recoil(radians: number) {
    if (Number.isFinite(radians)) this.kick = viewClamp(this.kick + radians, -0.15, 0.15);
  }

  private sweep(world: ViewSpace, start: THREE.Vector3, delta: THREE.Vector3, radius: number) {
    const travel = delta.length();
    const { status, hits } = world.query({
      origin: start.toArray(),
      path: travel
        ? { kind: 'cast', direction: delta.clone().normalize().toArray(), travel }
        : { kind: 'overlap' },
      probe: { kind: 'capsule', axis: [0, 0, 0], radius },
      exclude: this.owner,
      layers: ['terrain', 'bridge', 'structure', 'door', 'model'],
      limit: 16,
    });
    if (status !== 'miss' && status !== 'hit') return -1;
    const h = hits.find((hit) => !this.gear.has(hit.entity));
    return h ? (h.startOverlap ? -1 : Math.max(0, h.distance - 0.002)) : travel;
  }

  private boom(
    frame: ViewFrame,
    forward: THREE.Vector3,
    scale: number,
    aspect: number,
    cut: boolean,
  ) {
    const { mode, yaw, distance, cursor, eye, pivot } = frame;
    if (mode === 'first')
      return new THREE.Vector3().fromArray(eye ?? pivot).sub(new THREE.Vector3().fromArray(pivot));
    const right = new THREE.Vector3(Math.cos(yaw), 0, -Math.sin(yaw));
    const d = viewClamp(distance, this.limits.minDistance, this.limits.maxDistance);
    const arm = forward.clone().multiplyScalar(-d);
    if (mode === 'shoulder') return arm.addScaledVector(right, this.side);
    if (cut) this.pan.set(0, 0, 0);
    else if (cursor && this.zoom !== d) {
      const up = right.clone().cross(forward);
      const ray = forward
        .clone()
        .addScaledVector(right, cursor[0] * scale * aspect)
        .addScaledVector(up, cursor[1] * scale);
      if (ray.y < -1e-5)
        this.pan.addScaledVector(ray.multiplyScalar(forward.y / ray.y).sub(forward), this.zoom - d);
    }
    this.zoom = d;
    return arm.add(this.pan);
  }

  /** Overhead only its own position has to be clear. A lintel, a roof or a crown
   * on the way down occludes the owner and does not pull the camera to the floor. */
  private above(world: ViewSpace, end: THREE.Vector3, radius: number, span: number) {
    if (!this.occluded || this.sweep(world, end, new THREE.Vector3(), radius) < 0) return;
    this.arm = span;
    this.hold = 0;
    this.recovering = false;
    return end;
  }

  private place(
    world: ViewSpace,
    pivot: THREE.Vector3,
    boom: THREE.Vector3,
    radius: number,
    dt: number,
    cut: boolean,
    overhead: boolean,
  ) {
    const allowed = this.sweep(world, pivot, boom, radius);
    if (allowed < 0) return;
    const span = boom.length();
    this.occluded = overhead && allowed < span;
    const above = this.above(world, boom.clone().add(pivot), radius, span);
    if (above) return above;
    let length = allowed;
    if (!cut && this.recovering && allowed > this.arm) {
      length = this.hold
        ? this.arm
        : THREE.MathUtils.lerp(this.arm, allowed, -Math.expm1(-10 * dt));
    }
    const position = boom.clone().setLength(length).add(pivot);
    // Find a clear chord as well as a clear boom on a fast orbit. First try
    // retaining the compressed arm when moving sideways past a narrow post.
    if (!cut && this.previous) {
      for (let i = 0; i < 6; i++) {
        const chord = position.clone().sub(this.previous);
        if (this.sweep(world, this.previous, chord, radius) >= chord.length()) break;
        length = i === 5 ? 0 : length > this.arm ? this.arm : length / 2;
        position.copy(boom).setLength(length).add(pivot);
      }
    }
    this.hold = cut ? 0 : Math.max(0, this.hold - dt);
    if (length < span && (cut || length < this.arm)) this.hold = 0.08;
    this.recovering = length < span - 0.0001;
    this.arm = length;
    return position;
  }

  private look(frame: ViewFrame, position: THREE.Vector3, pitch: number, dt: number, cut: boolean) {
    const delta = frame.target && new THREE.Vector3().fromArray(frame.target).sub(position);
    if (delta && delta.lengthSq() > 1e-10) {
      const yaw = Math.atan2(-delta.x, -delta.z) - frame.yaw;
      this.offset.set(
        Math.atan2(Math.sin(yaw), Math.cos(yaw)),
        Math.asin(delta.normalize().y) - pitch,
      );
    } else this.offset.multiplyScalar(cut ? 0 : Math.exp(-14 * dt));
    return viewForward(
      frame.yaw + this.offset.x,
      viewClamp(pitch + this.offset.y + this.kick, this.limits.minPitch, this.limits.maxPitch),
    );
  }

  update(world: ViewSpace, camera: THREE.PerspectiveCamera, frame: ViewFrame, dt: number) {
    const { mode, pivot, yaw } = frame;
    const cameraCut = !!frame.cut || this.mode !== mode;
    const blend = cameraCut ? 1 : -Math.expm1(-16 * dt);
    this.aim = THREE.MathUtils.lerp(this.aim, viewClamp(frame.aim, 0, 1), blend);
    this.side = THREE.MathUtils.lerp(this.side, frame.shoulder, blend);
    const pitch = viewClamp(frame.pitch, this.limits.minPitch, this.limits.maxPitch);
    const fov = viewClamp(
      THREE.MathUtils.lerp(frame.fov, frame.aimFov, this.aim),
      CAMERA_LENS_LIMITS.minFov,
      CAMERA_LENS_LIMITS.maxFov,
    );
    const scale = Math.tan((fov * Math.PI) / 360) / camera.zoom;
    const radius = Math.max(0.1, camera.near * Math.hypot(1, scale, scale * camera.aspect) + 0.005);
    const boom = this.boom(frame, viewForward(yaw, pitch), scale, camera.aspect, cameraCut);
    const position = this.place(
      world,
      new THREE.Vector3().fromArray(pivot),
      boom,
      radius,
      dt,
      cameraCut,
      mode === 'overhead',
    );
    if (!position) {
      this.mode = undefined;
      return;
    }
    const forward = this.look(frame, position, pitch, dt, cameraCut);
    this.kick *= Math.exp(-18 * dt);
    camera.position.copy(position);
    camera.lookAt(forward.add(position));
    camera.fov = fov;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
    this.mode = mode;
    this.previous = position;
    return {
      cameraCut,
      hideOwner: mode === 'first' || this.arm <= this.limits.headRadius + radius,
      /** Overhead with something solid above the owner. Fade or cut it away. */
      occluded: this.occluded,
    };
  }
}

/** Attach to the structure's unquantized placement. Static grid boxes use sixteenths. */
export function collisionOverlay(body: SpatialBody, region: THREE.Box3) {
  const group = new THREE.Group();
  for (const [layer, , x, y, z, u, v, w, frame] of body.boxes) {
    if (layer !== 'structure' || frame !== undefined) continue;
    const box = new THREE.Box3(
      new THREE.Vector3(x, y, z).divideScalar(16),
      new THREE.Vector3(u, v, w).divideScalar(16),
    );
    if (!region.intersectsBox(box)) continue;
    const helper = new THREE.Box3Helper(box, 0x42ffde);
    for (const material of [helper.material].flat()) {
      material.depthTest = false;
      material.depthWrite = false;
    }
    helper.renderOrder = 1;
    group.add(helper);
  }
  return group;
}
