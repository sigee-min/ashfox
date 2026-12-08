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
}

export interface ModelDamageStateMeta {
  readonly state: DamageStateKind;
  readonly baseId?: string;
  readonly breakVfx?: string;
  readonly breakSound?: string;
  readonly variants?: Readonly<Record<string, string>>;
}

export interface ModelHitZone {
  readonly id: string;
  readonly bone: string;
  readonly shape: HitZoneShape;
  readonly multiplier: number;
  readonly tag: string;
  readonly center: Vec3;
  readonly localCenter: Vec3;
  readonly size?: Vec3;
  readonly min?: Vec3;
  readonly max?: Vec3;
  readonly radius?: number;
  readonly height?: number;
}

interface HitZoneAabb {
  readonly min: Vec3;
  readonly max: Vec3;
}

const roundMetric = (v: number): number => Math.round(v * 10000) / 10000;

const boneWorldOrigin = (bone: SceneNode | undefined, unitScale: number): Vec3 => {
  if (!bone) return [0, 0, 0];
  const o = nodeOrigin(bone);
  return [
    roundMetric(o[0] * unitScale),
    roundMetric(o[1] * unitScale),
    roundMetric(o[2] * unitScale),
  ];
};

const resolveBounds = (bounds: HitZoneAabb | undefined, fallbackCenter: Vec3): HitZoneAabb => {
  if (!bounds) {
    const pad = 0.1;
    return {
      min: [
        roundMetric(fallbackCenter[0] - pad),
        roundMetric(fallbackCenter[1] - pad),
        roundMetric(fallbackCenter[2] - pad),
      ],
      max: [
        roundMetric(fallbackCenter[0] + pad),
        roundMetric(fallbackCenter[1] + pad),
        roundMetric(fallbackCenter[2] + pad),
      ],
    };
  }
  const { min, max } = bounds;
  return {
    min: [roundMetric(min[0]), roundMetric(min[1]), roundMetric(min[2])],
    max: [roundMetric(max[0]), roundMetric(max[1]), roundMetric(max[2])],
  };
};

const buildHitZoneGeometry = (
  hz: CompiledHitZone,
  bounds: HitZoneAabb,
  bonePos: Vec3,
): ModelHitZone => {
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

export interface VisiblePartBox {
  readonly node: SceneNode;
  readonly box: HitZoneAabb;
}

interface HitZoneBounds {
  direct: boolean;
  bounds: { min: [number, number, number]; max: [number, number, number] } | undefined;
}

const includePartBox = (entry: HitZoneBounds, box: HitZoneAabb, direct: boolean): void => {
  if (entry.direct && !direct) return;
  // The first direct match replaces any descendant bounds collected so far.
  if (!entry.bounds || (direct && !entry.direct)) {
    entry.direct = direct;
    entry.bounds = { min: [...box.min], max: [...box.max] };
    return;
  }
  const { min, max } = entry.bounds;
  for (let i = 0; i < 3; i += 1) {
    min[i] = Math.min(min[i]!, box.min[i]!);
    max[i] = Math.max(max[i]!, box.max[i]!);
  }
};

const FALLBACK_ANCESTOR_LIMIT = 128;

const indexPartBounds = (
  hitzones: readonly CompiledHitZone[],
  nodes: Readonly<Record<string, SceneNode>>,
  partBoxes: readonly VisiblePartBox[],
): ReadonlyMap<string, HitZoneBounds> => {
  const boundsByBone = new Map<string, HitZoneBounds>();
  for (const { bone } of hitzones) boundsByBone.set(bone, { direct: false, bounds: undefined });
  for (const { node, box } of partBoxes) {
    let foundNearestBone = false;
    let parentId = node.parentId;
    // Only the fallback has a depth limit. A nearest bone can still match beyond it.
    for (
      let depth = 0;
      parentId && (depth < FALLBACK_ANCESTOR_LIMIT || !foundNearestBone);
      depth += 1
    ) {
      const ancestor = nodes[parentId];
      if (!ancestor) break;
      const direct: boolean = !foundNearestBone && ancestor.kind === 'bone';
      foundNearestBone ||= direct;
      const entry = boundsByBone.get(ancestor.id);
      if (entry && (direct || depth < FALLBACK_ANCESTOR_LIMIT)) includePartBox(entry, box, direct);
      parentId = ancestor.parentId;
    }
  }
  return boundsByBone;
};

/** Evaluate bone-bound hitzone shapes in world and bone-local meter coordinates. */
export const evaluateModelHitZones = (
  hitzones: readonly CompiledHitZone[] | undefined,
  nodes: Readonly<Record<string, SceneNode>>,
  partBoxes: readonly VisiblePartBox[],
  unitScale: number,
): readonly ModelHitZone[] => {
  if (!hitzones || hitzones.length === 0) return [];
  const boundsByBone = indexPartBounds(hitzones, nodes, partBoxes);
  return freeze(
    hitzones.map((hz) => {
      const bonePos = boneWorldOrigin(nodes[hz.bone], unitScale);
      const bounds = resolveBounds(boundsByBone.get(hz.bone)?.bounds, bonePos);
      return buildHitZoneGeometry(hz, bounds, bonePos);
    }),
  );
};
