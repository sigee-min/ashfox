import { FNV1A_OFFSET, fnv1a32 } from '@ashfox/internal-contracts';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';

import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorPropSpec,
  type InteriorRenderLayer,
  type SubVoxelBoxIR,
} from './contract';
import { effectivePropYaw, propBoxRotation16 } from './zoneRect';

export interface JoinEdges {
  readonly left: boolean;
  readonly right: boolean;
  readonly front: boolean;
  readonly back: boolean;
}

export const NO_JOINS: JoinEdges = {
  left: false,
  right: false,
  front: false,
  back: false,
};

export const hashSeed01 = (seed: number, salt: string): number =>
  fnv1a32(salt, (FNV1A_OFFSET ^ (seed | 0)) >>> 0) / 4294967296;

export const signedSeed = (seed: number, salt: string): number => hashSeed01(seed, salt) * 2 - 1;

interface LocalBoxDraft {
  readonly tag: string;
  readonly part?: 'detail' | 'caster' | 'relief';
  readonly from: Vec3;
  readonly to: Vec3;
  readonly tile: string;
  readonly layer?: InteriorRenderLayer;
  readonly colorTint?: string;
}

/** Draft boxes and the local Y of their designated support surface. */
export const box16 = (
  name: string | readonly [string, NonNullable<LocalBoxDraft['part']>],
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  tile: string,
  layer: InteriorRenderLayer = 'opaque',
  colorTint?: string,
): LocalBoxDraft => ({
  ...(typeof name === 'string' ? { tag: name } : { tag: name[0], part: name[1] }),
  from: [x0, y0, z0],
  to: [x1, y1, z1],
  tile,
  layer,
  ...(colorTint ? { colorTint } : {}),
});

/** Authored placement dimensions remain the pose envelope even for shallower geometry. */
export const authoredPropSizeB = (spec: InteriorPropSpec): readonly [number, number] =>
  spec.size ?? [1, 1];

const rotatePt = ([x, y, z]: Vec3, w16: number, d16: number, facing: CardinalFacing): Vec3 => {
  if (facing === 'east') return [d16 - z, y, x];
  if (facing === 'south') return [w16 - x, y, d16 - z];
  if (facing === 'west') return [z, y, w16 - x];
  return [x, y, z];
};

const resolveBoxPivot16 = (
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): Vec3 => {
  const rotW = facing === 'east' || facing === 'west' ? d16 : w16;
  const rotD = facing === 'east' || facing === 'west' ? w16 : d16;
  return [origin16[0] + rotW / 2, origin16[1], origin16[2] + rotD / 2];
};

interface ResolvedPropPose {
  readonly origin16: Vec3;
  readonly pivot16: Vec3;
  readonly anchorPos: Vec3;
  readonly rotationYDeg: number;
}

/** Resolves a prop's post-translation 1/16 origin, geometry pivot, and block-space hook anchor. */
export const resolvePropPose = (
  baseAt: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
  offsetX16: number,
  offsetZ16: number,
  rotationYDeg: number,
): ResolvedPropPose => {
  const origin16: Vec3 = [
    baseAt[0] * SUBVOXEL_UNITS_PER_BLOCK + offsetX16,
    baseAt[1] * SUBVOXEL_UNITS_PER_BLOCK,
    baseAt[2] * SUBVOXEL_UNITS_PER_BLOCK + offsetZ16,
  ];
  const pivot16 = resolveBoxPivot16(origin16, w16, d16, facing);
  return {
    origin16,
    pivot16,
    anchorPos: [
      pivot16[0] / SUBVOXEL_UNITS_PER_BLOCK,
      pivot16[1] / SUBVOXEL_UNITS_PER_BLOCK,
      pivot16[2] / SUBVOXEL_UNITS_PER_BLOCK,
    ],
    rotationYDeg: effectivePropYaw(rotationYDeg),
  };
};

/** Applies the same authored cardinal frame to geometry and footprint boxes. */
export const orientLocalBox16 = (
  from: Vec3,
  to: Vec3,
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
): { readonly from_16: Vec3; readonly to_16: Vec3 } => {
  const a = rotatePt(from, w16, d16, facing);
  const c = rotatePt(to, w16, d16, facing);
  return {
    from_16: [
      origin16[0] + Math.min(a[0], c[0]),
      origin16[1] + Math.min(a[1], c[1]),
      origin16[2] + Math.min(a[2], c[2]),
    ],
    to_16: [
      origin16[0] + Math.max(a[0], c[0]),
      origin16[1] + Math.max(a[1], c[1]),
      origin16[2] + Math.max(a[2], c[2]),
    ],
  };
};

export const finalizeLocalBoxes = (
  id: string,
  drafts: readonly LocalBoxDraft[],
  origin16: Vec3,
  w16: number,
  d16: number,
  facing: CardinalFacing,
  rotationYDeg = 0,
  zoneId?: string,
): readonly SubVoxelBoxIR[] => {
  const rotation = propBoxRotation16(resolveBoxPivot16(origin16, w16, d16, facing), rotationYDeg);
  return drafts.map((b, idx) => {
    const detail = b.part === 'detail' || b.part === 'relief';
    const bounds = orientLocalBox16(b.from, b.to, origin16, w16, d16, facing);
    return {
      id: `${id}:${b.tag}:${idx}`,
      ...bounds,
      collides: !detail,
      contactShade: b.part === 'caster' || b.part === 'relief' || bounds.from_16[1] === origin16[1],
      lightSource: b.layer === 'emissive',
      ...(detail ? { fixture: 'detail' as const } : {}),
      tile_id: b.tile,
      layer: b.layer ?? 'opaque',
      ...(b.colorTint ? { color_tint: b.colorTint } : {}),
      ...rotation,
      ...(bounds.from_16[1] === origin16[1] ? { contact_ao: 0.7 } : {}),
      semantic_tag: detail ? `clutter:${b.tag}` : `prop:${b.tag}`,
      ...(zoneId ? { zone_id: zoneId } : {}),
    };
  });
};
