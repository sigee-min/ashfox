import { freeze } from '../immutable';
import type { Vec3 } from './identity';
import { nodeOrigin, type SceneNode } from './scene';

export type HitZoneShape = 'box' | 'capsule' | 'sphere';

export type DamageStateKind = 'intact' | 'damaged' | 'destroyed';

export interface CompiledHitZone {
  readonly id: string;
  readonly bone: string;
  readonly shape: HitZoneShape;
  readonly multiplier: number;
  readonly tag: string;
  /** Authored model-space box in metres. Rig regions otherwise fit the joint geometry. */
  readonly bounds?: { readonly min: Vec3; readonly max: Vec3 };
}

export interface ModelDamageStateMeta {
  readonly state: DamageStateKind;
  readonly baseId?: string;
  readonly breakVfx?: string;
  readonly breakSound?: string;
  readonly variants?: Readonly<Record<string, string>>;
}

export interface ModelHitZone extends CompiledHitZone {
  readonly center: Vec3;
  readonly localCenter: Vec3;
  readonly size?: Vec3;
  readonly min?: Vec3;
  readonly max?: Vec3;
  readonly radius?: number;
  readonly height?: number;
}

const roundMetric = (v: number): number => Math.round(v * 10000) / 10000;

const boneWorldOrigin = (bone: SceneNode, unitScale: number): Vec3 => {
  const o = nodeOrigin(bone);
  return [
    roundMetric(o[0] * unitScale),
    roundMetric(o[1] * unitScale),
    roundMetric(o[2] * unitScale),
  ];
};

const rounded = (v: Vec3): Vec3 => [roundMetric(v[0]), roundMetric(v[1]), roundMetric(v[2])];

export const buildHitZoneGeometry = (
  hz: CompiledHitZone,
  box: { readonly min: Vec3; readonly max: Vec3 },
  bone: SceneNode,
  unitScale: number,
): ModelHitZone => {
  const bounds = { min: rounded(box.min), max: rounded(box.max) };
  const bonePos = boneWorldOrigin(bone, unitScale);
  const dx = Math.max(0.01, bounds.max[0] - bounds.min[0]);
  const dy = Math.max(0.01, bounds.max[1] - bounds.min[1]);
  const dz = Math.max(0.01, bounds.max[2] - bounds.min[2]);
  const center: Vec3 = freeze([
    roundMetric((bounds.min[0] + bounds.max[0]) * 0.5),
    roundMetric((bounds.min[1] + bounds.max[1]) * 0.5),
    roundMetric((bounds.min[2] + bounds.max[2]) * 0.5),
  ]);
  const localCenter: Vec3 = freeze([
    roundMetric(center[0] - bonePos[0]),
    roundMetric(center[1] - bonePos[1]),
    roundMetric(center[2] - bonePos[2]),
  ]);
  if (hz.shape === 'sphere') {
    const radius = roundMetric(Math.max(0.01, Math.max(dx, dy, dz) * 0.5));
    return freeze({ ...hz, center, localCenter, radius });
  }
  if (hz.shape === 'capsule') {
    const radius = roundMetric(Math.max(0.01, Math.min(Math.max(dx, dz) * 0.5, dy * 0.5)));
    const height = roundMetric(Math.max(dy, radius * 2));
    return freeze({ ...hz, center, localCenter, radius, height });
  }
  return freeze({
    ...hz,
    center,
    localCenter,
    size: freeze([roundMetric(dx), roundMetric(dy), roundMetric(dz)] as Vec3),
    min: freeze(bounds.min),
    max: freeze(bounds.max),
  });
};
