import type { WorldBridgeStyle } from '../../project/world/contract';
import type { WorldCompiledBridge, WorldZ3TileRole, WorldZ3VoxelBlock } from './contract';
import { sampleGridBilinear } from './noise';

const deckTileOf = (style: WorldBridgeStyle): WorldZ3TileRole => {
  if (style === 'timber') return 'spruce_planks';
  if (style === 'girder') return 'concrete_slab';
  return 'cobble_road';
};

const supportTileOf = (style: WorldBridgeStyle): WorldZ3TileRole => {
  if (style === 'timber') return 'spruce_timber';
  if (style === 'girder') return 'concrete_slab';
  return 'stone_brick';
};

const railTileOf = (style: WorldBridgeStyle): WorldZ3TileRole => {
  if (style === 'timber') return 'bridge_timber';
  if (style === 'girder') return 'concrete_slab';
  return 'stone_brick';
};

/** Computes integer cell indices (`0..span-1`) for bridge abutments and river piers. */
const computeBridgePierIndices = (span: number, style: WorldBridgeStyle): readonly number[] => {
  const last = Math.max(1, span - 1);
  if (style === 'ford') return [0, last];
  const bays =
    style === 'arch' ? (span >= 28 ? 3 : span >= 16 ? 2 : 1) : span >= 18 ? 3 : span >= 9 ? 2 : 1;
  const set = new Set<number>([0, last]);
  for (let b = 1; b < bays; b += 1) {
    set.add(Math.round((b / bays) * last));
  }
  return [...set].sort((a, b) => a - b);
};

/** Returns exact integer `[x, z]` pier coordinates along a cardinal bridge span. */
export const buildBridgePierCoords = (
  center: readonly [number, number],
  dir: readonly [number, number],
  span: number,
  style: WorldBridgeStyle,
): readonly (readonly [number, number])[] => {
  const halfSpan = Math.floor(span * 0.5);
  return computeBridgePierIndices(span, style).map((k) => {
    const along = k - halfSpan;
    return [Math.round(center[0] + dir[0] * along), Math.round(center[1] + dir[1] * along)];
  });
};

const pushBlock = (
  out: WorldZ3VoxelBlock[],
  x: number,
  y: number,
  z: number,
  shape: WorldZ3VoxelBlock['shape'],
  tile: WorldZ3TileRole,
  facing: 0 | 90 | 180 | 270,
  ownerId: string,
): void => {
  out.push({ x, y, z, shape, tile, facing, kind: 'bridge', ownerId });
};

const emitPierColumn = (
  out: WorldZ3VoxelBlock[],
  wx: number,
  wz: number,
  bedY: number,
  deckY: number,
  tile: WorldZ3TileRole,
  facing: 0 | 90 | 180 | 270,
  ownerId: string,
): void => {
  const minY = Math.min(deckY - 2, Math.floor(bedY) - 1);
  for (let y = minY; y <= deckY - 2; y += 1) {
    pushBlock(out, wx, y, wz, 'full', tile, facing, ownerId);
  }
};

const emitArchVoussoirs = (
  out: WorldZ3VoxelBlock[],
  wx: number,
  wz: number,
  k: number,
  pierIndices: readonly number[],
  deckY: number,
  facing: 0 | 90 | 180 | 270,
  ownerId: string,
): void => {
  let prevPier = 0;
  let nextPier = pierIndices[pierIndices.length - 1] ?? 1;
  for (let p = 1; p < pierIndices.length; p += 1) {
    if (k <= pierIndices[p]!) {
      prevPier = pierIndices[p - 1]!;
      nextPier = pierIndices[p]!;
      break;
    }
  }
  const bayLen = Math.max(2, nextPier - prevPier);
  const localT = (k - prevPier) / bayLen;
  const edgeDist = Math.min(localT, 1 - localT);
  if (edgeDist < 0.2) {
    pushBlock(out, wx, deckY - 2, wz, 'full', 'bridge_arch', facing, ownerId);
    pushBlock(out, wx, deckY - 3, wz, 'stair', 'bridge_arch', facing, ownerId);
  } else if (edgeDist < 0.35) {
    pushBlock(out, wx, deckY - 2, wz, 'slab', 'bridge_arch', facing, ownerId);
  }
};

interface BridgeBlockBuildCtx {
  readonly bridge: WorldCompiledBridge;
  readonly heights: Float32Array;
  readonly gridSize: number;
  readonly size: number;
  readonly dx: number;
  readonly dz: number;
  readonly px: number;
  readonly pz: number;
  readonly span: number;
  readonly widthBlocks: number;
  readonly deckY: number;
  readonly facing: 0 | 90 | 180 | 270;
  readonly halfSpan: number;
  readonly acrossStart: number;
  readonly pierIndices: readonly number[];
  readonly pierSet: ReadonlySet<number>;
  readonly dTile: WorldZ3TileRole;
  readonly sTile: WorldZ3TileRole;
  readonly rTile: WorldZ3TileRole;
}

const emitBridgeCell = (
  ctx: BridgeBlockBuildCtx,
  k: number,
  a: number,
  out: WorldZ3VoxelBlock[],
): void => {
  const { bridge, deckY, facing, span, widthBlocks } = ctx;
  const along = k - ctx.halfSpan;
  const across = ctx.acrossStart + a;
  const wx = Math.round(bridge.position[0] + ctx.dx * along + ctx.px * across);
  const wz = Math.round(bridge.position[2] + ctx.dz * along + ctx.pz * across);
  pushBlock(out, wx, deckY - 1, wz, 'full', ctx.dTile, facing, bridge.name);
  const isPier = ctx.pierSet.has(k);
  const isSide = a === 0 || a === widthBlocks - 1;
  if (isPier && (bridge.style !== 'timber' || isSide)) {
    const bedY = sampleGridBilinear(ctx.heights, ctx.gridSize, ctx.size, wx + 0.5, wz + 0.5);
    const colTile = k === 0 || k === span - 1 ? 'stone_brick' : ctx.sTile;
    emitPierColumn(out, wx, wz, bedY, deckY, colTile, facing, bridge.name);
  } else if (bridge.style === 'arch' && !isPier) {
    emitArchVoussoirs(out, wx, wz, k, ctx.pierIndices, deckY, facing, bridge.name);
  }
  if (bridge.style !== 'ford' && isSide) {
    const rShape = bridge.style === 'timber' ? 'fence' : 'wall';
    pushBlock(out, wx, deckY, wz, rShape, ctx.rTile, facing, bridge.name);
    if (isPier) pushBlock(out, wx, deckY + 1, wz, 'lantern', 'lantern', facing, bridge.name);
  }
};

/** Synthesizes a cardinal Z³ bridge into canonical `1x1x1m` integer voxel block records. */
export const buildBridgeVoxelBlocks = (
  bridge: WorldCompiledBridge,
  heights: Float32Array,
  gridSize: number,
  size: number,
): readonly WorldZ3VoxelBlock[] => {
  const [dx, dz] = [Math.round(bridge.direction[0]), Math.round(bridge.direction[1])];
  const span = Math.max(2, Math.round(bridge.span));
  const widthBlocks = bridge.widthBlocks ?? Math.max(1, Math.round(bridge.width));
  const pierIndices = computeBridgePierIndices(span, bridge.style);
  const ctx: BridgeBlockBuildCtx = {
    bridge,
    heights,
    gridSize,
    size,
    dx,
    dz,
    px: -dz,
    pz: dx,
    span,
    widthBlocks,
    deckY: bridge.deckY ?? Math.round(bridge.position[1]),
    facing: bridge.cardinalDeg ?? 0,
    halfSpan: Math.floor(span * 0.5),
    acrossStart: -Math.floor(widthBlocks * 0.5),
    pierIndices,
    pierSet: new Set(pierIndices),
    dTile: deckTileOf(bridge.style),
    sTile: supportTileOf(bridge.style),
    rTile: railTileOf(bridge.style),
  };
  const out: WorldZ3VoxelBlock[] = [];
  for (let k = 0; k < span; k += 1) {
    for (let a = 0; a < widthBlocks; a += 1) emitBridgeCell(ctx, k, a, out);
  }
  return out;
};
