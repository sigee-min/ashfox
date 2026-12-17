import { type AcousticSpace, type FacadeOpeningSpec } from '../../../project/structure/contract';
import { mirrorHinge } from '../../../project/structure/state';
import { type BlockCatalog } from '../contract';
import { AIR_STATE, type BlockState } from '../../../project/structure/block';
import type { CardinalFacing, IntVec3, StructureOp } from '../../../project/structure/contract';
import { transformFacing } from '../../../project/structure/facings';
import { withBlockProperties } from '../../../project/structure/state';
import type { StructureRoomMeta } from '../contract';
import {
  CARDINAL_OFFSETS,
  classifyFootprintCell,
  isFootprintCorner,
  isOctagonOutside,
  octagonWallRange,
  OPPOSITE,
  TURN_RIGHT,
} from '../spatial';
import { defaultBlock } from '../tiles';
import type { StructureOpContext } from './coreOps';
import { putVoxel, resolvePaletteEntry, type EvalState } from './evalState';
import { transformBlockState, type FrameTransform } from './transform';

// --- Wall frame & orientation ---

export const wallOrientation = (localWall: CardinalFacing, frame: FrameTransform) => {
  const along = localWall === 'north' || localWall === 'south' ? 'east' : 'south';
  const direction = transformFacing(along, frame);
  return {
    wall: transformFacing(localWall, frame),
    localWall,
    reverse: direction === 'west' || direction === 'north',
    mirrored: frame.mirrorX,
  };
};
export type WallOrientation = Readonly<ReturnType<typeof wallOrientation>>;

export interface WallFrame {
  readonly spanLen: number;
  readonly minY: number;
  readonly maxY: number;
  readonly cellAt: (u: number, depthOffset?: number) => readonly [number, number];
}

export const buildWallFrame = (room: StructureRoomMeta, wall: CardinalFacing): WallFrame => {
  const [x0, y0, z0] = room.from;
  const [x1, y1, z1] = room.to;
  const [ox, oz] = CARDINAL_OFFSETS[wall];
  const ns = wall === 'north' || wall === 'south';
  const [u0, u1] =
    room.shape === 'octagon'
      ? octagonWallRange(room.from, room.to, wall)
      : ns
        ? [x0 + 1, x1 - 1]
        : [z0 + 1, z1 - 1];
  const base = wall === 'north' ? z0 : wall === 'south' ? z1 : wall === 'west' ? x0 : x1;
  return {
    spanLen: u1 - u0 + 1,
    minY: y0 + 1,
    maxY: y1 - 1,
    cellAt: ns
      ? (u, d = 0) => [u0 + u + ox * d, base + oz * d]
      : (u, d = 0) => [base + ox * d, u0 + u + oz * d],
  };
};

export const doorHinge = (spec: FacadeOpeningSpec, orientation: WallOrientation, col: number) => {
  const localCol = orientation.reverse ? spec.width - 1 - col : col;
  let hinge: 'left' | 'right';
  if (spec.width === 1) {
    hinge = spec.hinge ?? 'left';
  } else {
    const [dx, dz] = CARDINAL_OFFSETS[TURN_RIGHT[OPPOSITE[orientation.localWall]]];
    hinge = localCol >= spec.width / 2 === (dx > 0 || dz > 0) ? 'right' : 'left';
  }
  return orientation.mirrored ? mirrorHinge(hinge) : hinge;
};

// --- Jetty, porch, bay window, arcade & room shell ---

export interface FloorRoomEnvelope {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}
export type RoomBounds = Pick<StructureRoomMeta, 'from' | 'to'>;

export const inferCorbelStair = (blocks: BlockCatalog, source: BlockState) => {
  const record = blocks.get(source.block);
  if (record?.value.form === 'stair') return { block: record.id };
  return record?.value.corbel
    ? { block: record.value.corbel }
    : defaultBlock(blocks, 'default_corbel');
};

export const extendFloorEnvelope = (
  envelope: FloorRoomEnvelope | null,
  { from, to }: RoomBounds,
): FloorRoomEnvelope => ({
  minX: Math.min(envelope?.minX ?? from[0], from[0]),
  maxX: Math.max(envelope?.maxX ?? to[0], to[0]),
  minZ: Math.min(envelope?.minZ ?? from[2], from[2]),
  maxZ: Math.max(envelope?.maxZ ?? to[2], to[2]),
});

export const expandRoomForJetty = (
  bounds: RoomBounds,
  envelope: FloorRoomEnvelope | null,
  jetty: Readonly<Partial<Record<CardinalFacing, number>>> | undefined,
) => {
  if (!jetty || !envelope) return { bounds, edges: {} as Partial<Record<CardinalFacing, number>> };
  const { from, to } = bounds;
  const edges: Partial<Record<CardinalFacing, number>> = {};
  if (from[0] === envelope.minX && jetty.west) edges.west = jetty.west;
  if (to[0] === envelope.maxX && jetty.east) edges.east = jetty.east;
  if (from[2] === envelope.minZ && jetty.north) edges.north = jetty.north;
  if (to[2] === envelope.maxZ && jetty.south) edges.south = jetty.south;
  return {
    bounds: {
      from: [from[0] - (edges.west ?? 0), from[1], from[2] - (edges.north ?? 0)] as IntVec3,
      to: [to[0] + (edges.east ?? 0), to[1], to[2] + (edges.south ?? 0)] as IntVec3,
    },
    edges,
  };
};

interface JettyStrip {
  readonly dir: CardinalFacing;
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
}

const jettyDirStrips = (
  from: IntVec3,
  to: IntVec3,
  edges: Readonly<Partial<Record<CardinalFacing, number>>>,
): JettyStrip[] => {
  const list: JettyStrip[] = [];
  if (edges.north)
    list.push({ dir: 'north', x0: from[0], x1: to[0], z0: from[2], z1: from[2] + edges.north - 1 });
  if (edges.south)
    list.push({ dir: 'south', x0: from[0], x1: to[0], z0: to[2] - edges.south + 1, z1: to[2] });
  if (edges.west)
    list.push({ dir: 'west', x0: from[0], x1: from[0] + edges.west - 1, z0: from[2], z1: to[2] });
  if (edges.east)
    list.push({ dir: 'east', x0: to[0] - edges.east + 1, x1: to[0], z0: from[2], z1: to[2] });
  return list;
};

const isGridEmpty = (state: EvalState, x: number, y: number, z: number): boolean => {
  const [w, h, d] = state.size;
  return (
    x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d && state.voxels[(y * d + z) * w + x]! <= 0
  );
};

const putJettyBeam = (
  state: EvalState,
  ownerPath: string,
  from: IntVec3,
  to: IntVec3,
  beamKey: string,
  ns: boolean,
  x: number,
  yFloor: number,
  z: number,
): void => {
  const res = resolvePaletteEntry(state, beamKey, ownerPath, [x, yFloor, z]);
  const onCorner = (x === from[0] || x === to[0]) && (z === from[2] || z === to[2]);
  const axis: 'x' | 'y' | 'z' = onCorner ? 'y' : ns ? 'x' : 'z';
  const bState =
    res.state.axis || state.catalog.blocks.get(res.state.block)?.value.pillar
      ? { ...res.state, axis }
      : res.state;
  putVoxel(state, ownerPath, [x, yFloor, z], bState, res.assetAlias);
};

const emitJettyCell = (
  state: EvalState,
  ownerPath: string,
  shape: 'rect' | 'octagon' | undefined,
  from: IntVec3,
  to: IntVec3,
  beamKey: string | undefined,
  strip: JettyStrip,
  corbelStair: BlockState,
  x: number,
  z: number,
): void => {
  if (shape === 'octagon' && isOctagonOutside(x, z, from, to)) return;
  const yFloor = from[1];
  const ns = strip.dir === 'north' || strip.dir === 'south';
  if (beamKey) putJettyBeam(state, ownerPath, from, to, beamKey, ns, x, yFloor, z);
  const [u, uMax] = ns ? [x - strip.x0, strip.x1 - strip.x0] : [z - strip.z0, strip.z1 - strip.z0];
  if (yFloor >= 1 && (u % 2 === 0 || u === uMax) && isGridEmpty(state, x, yFloor - 1, z))
    putVoxel(
      state,
      ownerPath,
      [x, yFloor - 1, z],
      withBlockProperties(corbelStair, { facing: OPPOSITE[strip.dir], half: 'top' }),
      null,
    );
};

export const emitRoomJetty = (
  state: EvalState,
  ownerPath: string,
  op: Extract<StructureOp, { op: 'room' }>,
  bounds: RoomBounds,
  edges: Readonly<Partial<Record<CardinalFacing, number>>>,
): void => {
  const strips = jettyDirStrips(bounds.from, bounds.to, edges);
  if (strips.length === 0) return;
  const beamKey = op.frame ?? op.floor ?? op.wall;
  const corbelStair = beamKey
    ? inferCorbelStair(
        state.catalog.blocks,
        resolvePaletteEntry(state, beamKey, ownerPath, bounds.from).state,
      )
    : defaultBlock(state.catalog.blocks, 'default_corbel');
  for (const strip of strips)
    for (let z = strip.z0; z <= strip.z1; z += 1)
      for (let x = strip.x0; x <= strip.x1; x += 1)
        emitJettyCell(
          state,
          ownerPath,
          op.shape,
          bounds.from,
          bounds.to,
          beamKey,
          strip,
          corbelStair,
          x,
          z,
        );
};

// --- Room shell ---

const fillRoomColumn = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'room' }>,
  bounds: RoomBounds,
  x: number,
  z: number,
  put: (p: IntVec3, s: BlockState, a: string | null) => void,
  putUnp: (p: IntVec3, s: BlockState, a: string | null) => void,
): void => {
  const role = classifyFootprintCell(x, z, bounds.from, bounds.to, op.shape);
  if (role === 'outside') return;
  const onPerim = role === 'perimeter';
  const isCorner = onPerim && isFootprintCorner(x, z, bounds.from, bounds.to, op.shape);
  const [y0, y1] = [bounds.from[1], bounds.to[1]];
  const baseKey = onPerim ? (op.plinth ?? op.wall ?? op.floor) : op.floor;
  if (baseKey) {
    const res = ctx.resolvePalette(baseKey, [x, y0, z], ctx.ownerPath);
    putUnp([x, y0, z], res.state, res.assetAlias);
  }
  const wallKey = isCorner && op.frame ? op.frame : op.wall;
  for (let y = y0 + 1; y <= y1 - 1; y += 1) {
    if (!onPerim) putUnp([x, y, z], AIR_STATE, null);
    else if (wallKey) {
      const res = ctx.resolvePalette(wallKey, [x, y, z], ctx.ownerPath);
      put([x, y, z], res.state, res.assetAlias);
    }
  }
  const topKey = onPerim ? (op.frame ?? op.wall ?? op.ceiling) : op.ceiling;
  if (op.kind !== 'courtyard' && topKey) {
    const res = ctx.resolvePalette(topKey, [x, y1, z], ctx.ownerPath);
    putUnp([x, y1, z], res.state, res.assetAlias);
  }
};

export const emitRoomShell = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'room' }>,
  bounds: RoomBounds,
): StructureRoomMeta => {
  const { state, ownerPath, frame } = ctx;
  const put = (p: IntVec3, s: BlockState, a: string | null) =>
    ctx.putVoxel(p, transformBlockState(s, frame), a);
  const putUnp = (p: IntVec3, s: BlockState, a: string | null) =>
    ctx.putUnprotected(p, transformBlockState(s, frame), a);
  for (let z = bounds.from[2]; z <= bounds.to[2]; z += 1)
    for (let x = bounds.from[0]; x <= bounds.to[0]; x += 1)
      fillRoomColumn(ctx, op, bounds, x, z, put, putUnp);
  const wallRec = op.wall
    ? state.catalog.blocks.get(ctx.resolvePalette(op.wall, bounds.from, ownerPath).state.block)
        ?.value
    : undefined;
  const wallMasonry = Boolean(wallRec?.tags.includes('masonry') || wallRec?.tags.includes('stone'));
  const [rw, rd] = [bounds.to[0] - bounds.from[0] + 1, bounds.to[2] - bounds.from[2] + 1];
  const acousticSpace: AcousticSpace =
    op.kind === 'courtyard'
      ? 'outdoor'
      : (rw - 2) * (rd - 2) <= 12
        ? 'small_chamber'
        : op.kind === 'tower' || wallMasonry
          ? 'stone_hall'
          : 'timber_room';
  return {
    name: op.name,
    kind: op.kind,
    acousticSpace,
    from: bounds.from,
    to: bounds.to,
    enclosed: op.kind !== 'courtyard',
    ...(op.shape ? { shape: op.shape } : {}),
  };
};
