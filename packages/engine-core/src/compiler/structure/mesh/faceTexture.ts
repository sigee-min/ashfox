import type { GridState } from '../../../compiler/structure/tiles/blocks';
import { stateParts } from '../../../project/structure/block';
import { CUBE_FACE_FRAMES, type CubeFaceDirection } from '../../../model/scene';
import type { CardinalFacing } from '../../../project/structure/contract';
import { type ParsedBlockState } from '../../../project/structure/state';
import type { BlockDescriptor } from '../tiles/blocks';
import type { LocalBoxSpec } from './subvoxelBox';

type PillarAxis = 'x' | 'y' | 'z';

export interface CachedBlockState {
  readonly parsed: ParsedBlockState;
  readonly facing: CardinalFacing;
  readonly axis: PillarAxis;
}

/** The one parse of a palette state every structure mesher reads (facing and pillar axis). */
export const cacheBlockState = (state: GridState): CachedBlockState => {
  const parsed = stateParts(state);
  const f = parsed.properties.facing;
  const a = parsed.properties.axis;
  return {
    parsed,
    facing: f === 'south' || f === 'east' || f === 'west' ? f : 'north',
    axis: a === 'x' || a === 'z' ? a : 'y',
  };
};

const AXIS_INDEX: Readonly<Record<PillarAxis, 0 | 1 | 2>> = { x: 0, y: 1, z: 2 };

/**
 * Tile of a whole-block face. A pillar's end faces lie on its `axis` (Minecraft `axis=x|y|z`):
 * the positive end takes `top`, the negative end `bottom`, every other face `side`.
 * Living tree structures (`continuousBark`) wrap bark logs continuously over branch tips/joints.
 */
export const tileForFace = (
  d: BlockDescriptor,
  dir: CubeFaceDirection,
  state: Pick<CachedBlockState, 'facing' | 'axis'>,
  continuousBark = false,
): string => {
  if (continuousBark && d.bark) return d.side;
  if (d.pillar && state.axis !== 'y') {
    const n = CUBE_FACE_FRAMES[dir].normal[AXIS_INDEX[state.axis]];
    return n > 0 ? d.top : n < 0 ? d.bottom : d.side;
  }
  return dir === 'up' ? d.top : dir === 'down' ? d.bottom : dir === state.facing ? d.front : d.side;
};

/**
 * True when a pillar side face must turn its tile a quarter so the grain runs along the axis:
 * a horizontal pillar's side faces whose face-u axis is the pillar axis.
 */
export const isPillarSideRotated = (
  d: BlockDescriptor,
  dir: CubeFaceDirection,
  axis: PillarAxis,
): boolean => d.pillar && axis !== 'y' && CUBE_FACE_FRAMES[dir].uAxis[AXIS_INDEX[axis]] !== 0;

export const tileForBoxFace = (
  d: BlockDescriptor,
  s: LocalBoxSpec,
  dir: CubeFaceDirection,
  state: Pick<CachedBlockState, 'facing' | 'axis'>,
  continuousBark = false,
): string => s.tileOverride ?? (s.role ? d[s.role] : tileForFace(d, dir, state, continuousBark));

/** Writes the four corner UVs in `pushQuad` corner order (bottom-left, bottom-right, top-right, top-left). */
export const writeQuadUv = (
  uvs: number[],
  pu: number,
  pv: number,
  uSpan: number,
  vSpan: number,
): void => {
  uvs[0] = pu;
  uvs[1] = pv + vSpan;
  uvs[2] = pu + uSpan;
  uvs[3] = pv + vSpan;
  uvs[4] = pu + uSpan;
  uvs[5] = pv;
  uvs[6] = pu;
  uvs[7] = pv;
};

/**
 * As `writeQuadUv` with the tile turned a quarter: tile u runs up the face and tile v runs along
 * the face-u axis. `pu`/`uSpan` and `pv`/`vSpan` still describe the face's own u and v extents.
 */
export const writeQuadUvRotated = (
  uvs: number[],
  pu: number,
  pv: number,
  uSpan: number,
  vSpan: number,
): void => {
  uvs[0] = pv;
  uvs[1] = pu;
  uvs[2] = pv;
  uvs[3] = pu + uSpan;
  uvs[4] = pv + vSpan;
  uvs[5] = pu + uSpan;
  uvs[6] = pv + vSpan;
  uvs[7] = pu;
};

/**
 * Tile-space origin of a face sub-rectangle, Minecraft auto-UV convention (u along the face
 * basis u axis, v down the face; down faces read v = 1 - z). `a0..a1` spans the face's
 * horizontal grid axis (x, or z on east/west) and `b0..b1` its other axis (y, or z on up/down),
 * both in block units [0, 1]. Adjacent sub-rectangles of one face therefore sample continuous UVs.
 */
export const faceUvOrigin = (
  dir: CubeFaceDirection,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): readonly [number, number] => {
  const { uSign, vSign } = CUBE_FACE_FRAMES[dir];
  return [uSign < 0 ? 1 - a1 : a0, vSign < 0 ? b0 : 1 - b1];
};

const tileShift = (v0: number, v1: number): number => {
  const k = Math.floor(v0 + 1e-6);
  return v1 - k <= 1 + 1e-6 ? k : 0;
};

/** Writes local [0..1] UVs for non-repeating sub-voxel and trim boxes. */
export const writeSpecBoxUv = (dir: CubeFaceDirection, spec: LocalBoxSpec, uvs: number[]): void => {
  const [, a, b] = CUBE_FACE_FRAMES[dir].axes;
  const [ra0, ra1, rb0, rb1] = [
    spec.from[a] / 16,
    spec.to[a] / 16,
    spec.from[b] / 16,
    spec.to[b] / 16,
  ];
  const [ka, kb] = [tileShift(ra0, ra1), tileShift(rb0, rb1)];
  const [a0, a1] = ka !== 0 ? [Math.max(0, ra0 - ka), Math.min(1, ra1 - ka)] : [ra0, ra1];
  const [b0, b1] = kb !== 0 ? [Math.max(0, rb0 - kb), Math.min(1, rb1 - kb)] : [rb0, rb1];
  const [pu, pv] = faceUvOrigin(dir, a0, a1, b0, b1);
  const [du, dv] = [Math.min(1, Math.max(0, a1 - a0)), Math.min(1, Math.max(0, b1 - b0))];
  writeQuadUv(uvs, pu >= 0 && pu + du <= 1 ? pu : 0, pv >= 0 && pv + dv <= 1 ? pv : 0, du, dv);
};
