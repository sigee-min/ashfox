import { clamp01 } from '@ashfox/internal-contracts';
import { linearFactor } from '../../../../textures/colorSpace';
import {
  createVertexColorWriter,
  type LinearVertexColors,
  type VertexColorWriter,
} from '../../../../textures/vertexColor';
import { floraCellHull, floraCellUvRect } from './worldFloraTex';
import {
  decodeVoxelX,
  decodeVoxelY,
  decodeVoxelZ,
  type BotanicalCard,
  type VoxelGrid,
} from './worldPropGrid';

export interface PropFoliageGeometry {
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  readonly uv1: readonly number[];
  readonly colors: LinearVertexColors;
  readonly indices: readonly number[];
}

export interface CrownSwaySpec {
  readonly pivotY: number;
  readonly maxY: number;
  readonly maxR: number;
  readonly packedUv1X: number;
}

/** Computes scale-invariant cantilever sway weight [0..1] shared between leaf blocks and rim sprigs. */
export const crownSwayWeight = (
  px: number,
  py: number,
  pz: number,
  sway: CrownSwaySpec,
): number => {
  const hFrac = clamp01((py - sway.pivotY) / Math.max(0.5, sway.maxY - sway.pivotY));
  const rFrac = clamp01(Math.hypot(px, pz) / Math.max(0.5, sway.maxR));
  return clamp01(hFrac * 0.72 + rFrac * 0.28);
};

/** Derives the unified cantilever wind sway specification for a voxel crown + botanical shell. */
export const buildCrownSwaySpec = (
  grid: VoxelGrid,
  seed: number,
  cards: readonly BotanicalCard[] = [],
): CrownSwaySpec => {
  let minY = Infinity;
  let maxY = -Infinity;
  let maxR = 0.5;
  for (const k of grid.cells.keys()) {
    const [x, y, z] = [decodeVoxelX(k), decodeVoxelY(k), decodeVoxelZ(k)];
    minY = Math.min(minY, y * grid.size);
    maxY = Math.max(maxY, (y + 1) * grid.size);
    maxR = Math.max(maxR, Math.hypot(x * grid.size, z * grid.size) + grid.size * 0.5);
  }
  for (const card of cards) {
    minY = Math.min(minY, card.origin[1], card.tip[1] - card.halfWidth);
    maxY = Math.max(maxY, card.origin[1], card.tip[1] + card.halfWidth);
    maxR = Math.max(
      maxR,
      Math.hypot(card.origin[0], card.origin[2]),
      Math.hypot(card.tip[0], card.tip[2]) + card.halfWidth,
    );
  }
  const pivotY = minY <= grid.size ? 0 : Math.max(0, minY - grid.size * 0.5);
  const spanH = Math.max(0.5, maxY - pivotY);
  const hQ = Math.max(1, Math.round(spanH * 64));
  const phase01 = 0.001 + 0.998 * ((seed & 0xffff) / 65535);
  return { pivotY, maxY, maxR, packedUv1X: hQ + phase01 };
};

const cross3 = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): readonly [number, number, number] => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

const norm3 = (v: readonly [number, number, number]): readonly [number, number, number] => {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
};

const emitSprigCard = (
  card: BotanicalCard,
  sway: CrownSwaySpec,
  pos: number[],
  nrm: number[],
  uvs: number[],
  uv1: number[],
  cols: VertexColorWriter,
  idx: number[],
): void => {
  const dir = norm3([
    card.tip[0] - card.origin[0],
    card.tip[1] - card.origin[1],
    card.tip[2] - card.origin[2],
  ]);
  const ref: readonly [number, number, number] = Math.abs(dir[1]) > 0.92 ? [1, 0, 0] : [0, 1, 0];
  const r = norm3(cross3(dir, ref));
  const u = norm3(cross3(r, dir));
  const [cr, sr] = [Math.cos(card.rollRad), Math.sin(card.rollRad)];
  const side: readonly [number, number, number] = [
    (r[0] * cr + u[0] * sr) * card.halfWidth,
    (r[1] * cr + u[1] * sr) * card.halfWidth,
    (r[2] * cr + u[2] * sr) * card.halfWidth,
  ];
  const cardN = norm3([
    u[0] * cr - r[0] * sr + dir[0] * 0.35,
    u[1] * cr - r[1] * sr + 0.85,
    u[2] * cr - r[2] * sr + dir[2] * 0.35,
  ]);
  const base = pos.length / 3;
  const [u0, v0, u1, v1] = floraCellUvRect(card.cell);
  const hull = floraCellHull(card.cell);
  for (const [lu, lv] of hull) {
    const t = 1 - lv;
    const s = 2 * lu - 1;
    const vx = card.origin[0] + (card.tip[0] - card.origin[0]) * t + side[0] * s;
    const vy = card.origin[1] + (card.tip[1] - card.origin[1]) * t + side[1] * s;
    const vz = card.origin[2] + (card.tip[2] - card.origin[2]) * t + side[2] * s;
    pos.push(vx, vy, vz);
    nrm.push(cardN[0], cardN[1], cardN[2]);
    uvs.push(u0 + (u1 - u0) * lu, v0 + (v1 - v0) * lv);
    uv1.push(sway.packedUv1X, crownSwayWeight(vx, vy, vz, sway));
    const tint = linearFactor(
      card.innerTint[0] + (card.outerTint[0] - card.innerTint[0]) * t,
      card.innerTint[1] + (card.outerTint[1] - card.innerTint[1]) * t,
      card.innerTint[2] + (card.outerTint[2] - card.innerTint[2]) * t,
    );
    cols.corner(tint, 1, 1);
  }
  for (let i = 1; i < hull.length - 1; i += 1) idx.push(base, base + i, base + i + 1);
};

/** Meshes crossed 2.5D botanical shell cards using the exact same cantilever sway contract as leaf blocks. */
export const meshBotanicalShellCards = (
  cards: readonly BotanicalCard[],
  sway: CrownSwaySpec | null,
): PropFoliageGeometry | null => {
  if (cards.length === 0 || !sway) return null;
  const [positions, normals, uvs, uv1, indices]: [
    number[],
    number[],
    number[],
    number[],
    number[],
  ] = [[], [], [], [], []];
  const colors = createVertexColorWriter(4);
  for (const card of cards)
    emitSprigCard(card, sway, positions, normals, uvs, uv1, colors, indices);
  return { positions, normals, uvs, uv1, colors: colors.finish(), indices };
};
