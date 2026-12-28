import * as THREE from 'three';
import { lampChromaticity } from './worldInteriorLighting';
import { LIGHT_ACTIVE_RANGE_M, type RankedLight } from './worldLightRank';
import type { resolveImpact } from '../../spec/impact';

type LightHit = ReturnType<typeof resolveImpact>;
type ImpactSlot = {
  readonly light: THREE.PointLight;
  readonly shadowSlot: boolean;
  entry?: RankedLight;
};

/** Leave the weakest two non-shadow positions free even between hits. */
export function impactShare(count: number, reserved = false): number {
  return reserved ? Math.min(2, Math.floor(count / 8)) : 0;
}

/** The host supplies nearby opaque voxel bounds in the same metre frame as the resolved point.
 * Stop at the back of the nearest wall. Its facing surface still receives the pulse. */
function impactRange(at: THREE.Vector3, solids: readonly THREE.Box3[]) {
  let range = 3;
  for (const box of solids) {
    const { min, max } = box;
    if (box.containsPoint(at)) return 0;
    const thickness = Math.min(max.x - min.x, max.y - min.y, max.z - min.z);
    range = Math.min(range, box.distanceToPoint(at) + thickness);
  }
  return range;
}

class ImpactPulse {
  key = '';
  age = 0;
  duration = 0;
  range = 0;
  power = 0;
  score = 0;
  readonly at = new THREE.Vector3();
  readonly color = new THREE.Color();
  slot?: ImpactSlot;
  private readonly lower: [number, number, number] = [0, 0, 0];
  private readonly upper: [number, number, number] = [0, 0, 0];
  private readonly position: [number, number, number] = [0, 0, 0];
  private readonly bindings: readonly RankedLight[];
  private binding = 0;

  constructor(key: number) {
    // Room transfer caches by key and detects movement by identity. Two identities
    // per pulse bound that cache even if every contact is at a different point.
    const data = {
      id: 'impact/' + key,
      sourceKind: 'impact',
      appearance: { id: 'impact', weight: 1, halo: false },
      position: this.position,
      enclosure: { min: this.lower, max: this.upper },
      color: '#ffffff',
      radius: 3,
      intensity: 0,
      shadow: false,
    };
    const source = {
      data,
      outdoor: false,
      phase: 0,
      weight: data.appearance.weight,
      halo: data.appearance.halo,
    };
    const entry = { key, source, distance: 0, score: 0, order: 0 };
    this.bindings = [entry, { ...entry }];
  }

  move(at: THREE.Vector3, range: number) {
    this.at.copy(at).toArray(this.position);
    for (let i = 0; i < 3; i++) {
      this.lower[i] = this.position[i]! - range;
      this.upper[i] = this.position[i]! + range;
    }
  }

  bind(slot: ImpactSlot) {
    if (this.age < 0) this.binding ^= 1;
    this.slot = slot;
    slot.entry = this.bindings[this.binding];
  }

  release() {
    if (this.slot) this.slot.light.intensity = 0;
    this.slot = undefined;
    this.key = '';
  }
}

/** Submit once on delivery, before the world update. Paused updates use zero simulation delta. */
export class AshfoxImpactLights {
  private readonly pulses: [ImpactPulse, ImpactPulse] = [new ImpactPulse(-1), new ImpactPulse(-2)];
  private readonly at = new THREE.Vector3();
  private readonly eye = new THREE.Vector3();
  private tracking = false;

  play({ event, response }: LightHit, ticksPerSecond: number, solids: readonly THREE.Box3[]) {
    const { flash } = response;
    if (!flash || !(ticksPerSecond > 0) || !event.intensity) return;
    const { normal, point, key } = event;
    const at = this.at.set(
      point[0] + normal[0] * 0.25,
      point[1] + normal[1] * 0.25,
      point[2] + normal[2] * 0.25,
    );
    const range = impactRange(at, solids);
    if (!(range > 0)) return;
    const power = flash.lumens * event.intensity;
    const score = power / (1 + this.eye.distanceToSquared(at));
    let target = this.pulses[0];
    for (const pulse of this.pulses) {
      if (pulse.key === key) return;
      if (target.key && (!pulse.key || pulse.score < target.score)) target = pulse;
    }
    if (target.key && target.score >= score) return;
    target.key = key;
    target.move(at, range);
    lampChromaticity(target.color.fromArray(flash.color));
    target.score = score;
    target.power = power;
    target.range = range;
    target.age = -1;
    target.duration = THREE.MathUtils.clamp(flash.ticks / ticksPerSecond, 0.08, 0.2);
  }

  cancel(key: string) {
    for (const pulse of this.pulses) if (pulse.key === key) pulse.release();
  }

  clear() {
    for (const pulse of this.pulses) pulse.release();
    this.tracking = false;
  }

  update(slots: readonly ImpactSlot[], eye: THREE.Vector3, dt: number) {
    let cursor = slots.length;
    const [a, b] = this.pulses;
    if (b.key && (!a.key || b.score > a.score)) this.pulses.reverse();
    for (const pulse of this.pulses) {
      if (!pulse.key) continue;
      pulse.slot = undefined;
      if (
        pulse.age >= 0 &&
        this.tracking &&
        this.eye.distanceToSquared(eye) > LIGHT_ACTIVE_RANGE_M ** 2
      ) {
        pulse.release();
        continue;
      }
      if (pulse.age >= 0) pulse.age += Math.max(0, dt);
      if (pulse.age + 1e-8 >= pulse.duration) {
        pulse.release();
        continue;
      }
      while (cursor && (slots[cursor - 1]!.entry || slots[cursor - 1]!.shadowSlot)) cursor--;
      if (!cursor) {
        pulse.release();
        continue;
      }
      const slot = slots[--cursor]!;
      pulse.bind(slot);
      pulse.age = Math.max(0, pulse.age);
      const light = slot.light;
      light.position.copy(pulse.at);
      light.color.copy(pulse.color);
      light.distance = pulse.range;
      light.intensity = 0;
    }
    this.eye.copy(eye);
    this.tracking = true;
  }

  /** Room masks are ready. Keep transient flux out of the exposure meter and lamp ranking. */
  illuminate(preExposure: number) {
    for (const pulse of this.pulses) {
      if (!pulse.slot) continue;
      pulse.slot.entry = undefined;
      pulse.slot.light.power = pulse.power * (1 - pulse.age / pulse.duration) ** 2 * preExposure;
    }
  }
}
