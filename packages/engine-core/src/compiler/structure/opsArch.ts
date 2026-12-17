import type { RoomProgram, TypedDesign } from '../../project/program/syntax/schemas';
import { AIR_STATE, reflectState, turnState, type BlockState } from '../../project/structure/block';
import {
  MAX_STRUCTURE_OPS,
  type AcousticSpace,
  type BlockRotation,
  type CardinalFacing,
  type FacadeOpeningSpec,
  type IntVec2,
  type IntVec3,
  type PorchSpec,
  type StairStyle,
  type StructureOp,
} from '../../project/structure/contract';
import { transformFacing } from '../../project/structure/facings';
import { mirrorHinge, withBlockProperties } from '../../project/structure/state';
import type {
  BayGlazingFootprint,
  StructureFloorMeta,
  StructureOpeningMeta,
  StructureRoomMeta,
  StructureStairMeta,
} from './contract';
import { bodyObstruction, evaluationBlockAt } from './meta';
import {
  applyFrame,
  defineOpHandler,
  getTransformGroupHandler,
  handleWeatherOp,
  putVoxel,
  resolvePaletteEntry,
  transformAnchor,
  transformBlockState,
  transformJetty,
  transformRoomBounds,
  transformXZ,
  type EvalState,
  type FrameTransform,
  type OpeningDelta,
  type PaletteResolution,
  type StructureOpContext,
  type StructureOpHandler,
} from './opsCore';
import { emitRoof, type RoofVoxelAccess } from './roof';
import {
  CARDINAL_OFFSETS,
  classifyFootprintCell,
  isFootprintCorner,
  isOctagonOutside,
  isOctagonPerimeter,
  octagonWallRange,
  OPPOSITE,
  TURN_LEFT,
  TURN_RIGHT,
} from './spatial';
import { defaultBlock, type BlockCatalog, type BlockDescriptor } from './tiles';

// --- Wall frame & orientation ---

const wallOrientation = (localWall: CardinalFacing, frame: FrameTransform) => {
  const along = localWall === 'north' || localWall === 'south' ? 'east' : 'south';
  const direction = transformFacing(along, frame);
  return {
    wall: transformFacing(localWall, frame),
    localWall,
    reverse: direction === 'west' || direction === 'north',
    mirrored: frame.mirrorX,
  };
};
type WallOrientation = Readonly<ReturnType<typeof wallOrientation>>;

interface WallFrame {
  readonly spanLen: number;
  readonly minY: number;
  readonly maxY: number;
  readonly cellAt: (u: number, depthOffset?: number) => readonly [number, number];
}

const buildWallFrame = (room: StructureRoomMeta, wall: CardinalFacing): WallFrame => {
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

const doorHinge = (spec: FacadeOpeningSpec, orientation: WallOrientation, col: number) => {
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

interface FloorRoomEnvelope {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}
type RoomBounds = Pick<StructureRoomMeta, 'from' | 'to'>;

const inferCorbelStair = (blocks: BlockCatalog, source: BlockState) => {
  const record = blocks.get(source.block);
  if (record?.value.form === 'stair') return { block: record.id };
  return record?.value.corbel
    ? { block: record.value.corbel }
    : defaultBlock(blocks, 'default_corbel');
};

const extendFloorEnvelope = (
  envelope: FloorRoomEnvelope | null,
  { from, to }: RoomBounds,
): FloorRoomEnvelope => ({
  minX: Math.min(envelope?.minX ?? from[0], from[0]),
  maxX: Math.max(envelope?.maxX ?? to[0], to[0]),
  minZ: Math.min(envelope?.minZ ?? from[2], from[2]),
  maxZ: Math.max(envelope?.maxZ ?? to[2], to[2]),
});

const expandRoomForJetty = (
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

const emitRoomJetty = (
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

// --- Facade openings ---

interface FacadeEvalContext extends WallOrientation {
  readonly blocks: BlockCatalog;
  readonly ownerPath: string;
  readonly room: StructureRoomMeta;
  readonly resolve: (key: string, owner: string, pos: IntVec3) => PaletteResolution;
  readonly put: (x: number, y: number, z: number, state: BlockState, alias: string | null) => void;
  readonly carve: (x: number, y: number, z: number) => void;
  readonly fail: (code: string, message: string) => never;
}
type FacadeTarget = Omit<FacadeEvalContext, 'put' | 'carve'>;

const putResolvedFacade = (
  ctx: FacadeEvalContext,
  x: number,
  y: number,
  z: number,
  key: string,
) => {
  const res = ctx.resolve(key, ctx.ownerPath, [x, y, z]);
  ctx.put(x, y, z, res.state, res.assetAlias);
};

const emitPorchPillars = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  uStart: number,
  uEnd: number,
  yBase: number,
  yTop: number,
  porch: PorchSpec,
): void => {
  if (!porch.pillars) return;
  for (const pu of [uStart, uEnd]) {
    const [px, pz] = frame.cellAt(pu, porch.depth);
    for (let py = yBase; py <= yTop + 1; py += 1) putResolvedFacade(ctx, px, py, pz, porch.pillars);
    if (porch.lamps) putResolvedFacade(ctx, px, yTop + 2, pz, porch.lamps);
  }
  for (let d = 1; d <= porch.depth; d += 1)
    for (let u = uStart; u <= uEnd; u += 1) {
      const [cx, cz] = frame.cellAt(u, d);
      putResolvedFacade(ctx, cx, yTop + 1, cz, porch.floor);
    }
};

const emitPorchStructure = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u0: number,
  yBase: number,
  yTop: number,
  width: number,
  porch: PorchSpec,
): void => {
  const minU = ctx.room.shape === 'octagon' ? 0 : -1;
  const maxU = ctx.room.shape === 'octagon' ? frame.spanLen - 1 : frame.spanLen;
  const [uStart, uEnd] = [Math.max(minU, u0 - 1), Math.min(maxU, u0 + width)];
  const floorY = ctx.room.from[1];
  for (let d = 1; d <= porch.depth; d += 1)
    for (let u = uStart; u <= uEnd; u += 1) {
      const [px, pz] = frame.cellAt(u, d);
      putResolvedFacade(ctx, px, floorY, pz, porch.floor);
    }
  if (porch.steps) {
    for (let u = u0; u < u0 + width; u += 1) {
      const [sx, sz] = frame.cellAt(u, porch.depth);
      const res = ctx.resolve(porch.steps, ctx.ownerPath, [sx, floorY, sz]);
      ctx.put(
        sx,
        floorY,
        sz,
        withBlockProperties(res.state, { facing: OPPOSITE[ctx.wall], half: 'bottom' }),
        res.assetAlias,
      );
    }
  }
  emitPorchPillars(ctx, frame, uStart, uEnd, yBase, yTop, porch);
};

const emitBayColumn = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u: number,
  y0: number,
  y1: number,
  isSideGlass: boolean,
  glassKey: string,
  sillKey: string | undefined,
  hoodKey: string | undefined,
): void => {
  const [wx, wz] = frame.cellAt(u, 0);
  const [bx, bz] = frame.cellAt(u, 1);
  for (let y = y0; y <= y1; y += 1) {
    ctx.carve(wx, y, wz);
    if (isSideGlass) putResolvedFacade(ctx, wx, y, wz, glassKey);
    putResolvedFacade(ctx, bx, y, bz, glassKey);
  }
  if (y0 - 1 >= ctx.room.from[1]) {
    const s = sillKey
      ? ctx.resolve(sillKey, ctx.ownerPath, [bx, y0 - 1, bz])
      : {
          state: { ...defaultBlock(ctx.blocks, 'bay_slab'), properties: { type: 'top' } },
          assetAlias: null,
        };
    ctx.put(bx, y0 - 1, bz, s.state, s.assetAlias);
  }
  if (y1 + 1 <= ctx.room.to[1]) {
    const h = hoodKey
      ? ctx.resolve(hoodKey, ctx.ownerPath, [bx, y1 + 1, bz])
      : {
          state: { ...defaultBlock(ctx.blocks, 'bay_slab'), properties: { type: 'bottom' } },
          assetAlias: null,
        };
    const hoodState =
      ctx.blocks.get(h.state.block)?.value.form === 'stair'
        ? withBlockProperties(h.state, { facing: OPPOSITE[ctx.wall], half: 'bottom' })
        : h.state;
    ctx.put(bx, y1 + 1, bz, hoodState, h.assetAlias);
  }
};

const emitBayWindow = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u0: number,
  y0: number,
  y1: number,
  spec: FacadeOpeningSpec,
): readonly BayGlazingFootprint[] => {
  const glassKey = spec.glass ?? defaultBlock(ctx.blocks, 'glazing').block;
  const sideGlazing: BayGlazingFootprint[] = [];
  for (let col = 0; col < spec.width; col += 1) {
    const u = u0 + col;
    const isSideGlass = spec.width >= 3 && (col === 0 || col === spec.width - 1);
    emitBayColumn(
      ctx,
      frame,
      u,
      y0,
      y1,
      isSideGlass,
      glassKey,
      spec.sill ?? spec.frame,
      spec.lintel ?? spec.sill,
    );
    if (isSideGlass) {
      const [wx, wz] = frame.cellAt(u, 0);
      sideGlazing.push({ role: 'side', from: [wx, y0, wz], to: [wx, y1, wz] });
    }
  }
  const [fx0, fz0] = frame.cellAt(u0, 1);
  const [fx1, fz1] = frame.cellAt(u0 + spec.width - 1, 1);
  return [
    {
      role: 'front',
      from: [Math.min(fx0, fx1), y0, Math.min(fz0, fz1)],
      to: [Math.max(fx0, fx1), y1, Math.max(fz0, fz1)],
    },
    ...sideGlazing,
  ];
};

const emitArcadeLintel = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u0: number,
  u1: number,
  yTop: number,
  lintel: string | undefined,
): void => {
  if (!lintel || yTop > ctx.room.to[1]) return;
  for (let u = u0 - 1; u <= u1 + 1; u += 1) {
    if (u < -1 || u > frame.spanLen) continue;
    const [bx, bz] = frame.cellAt(u, 1);
    putResolvedFacade(ctx, bx, yTop, bz, lintel);
  }
};

const emitArcadeOpening = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u0: number,
  y0: number,
  y1: number,
  spec: FacadeOpeningSpec,
): void => {
  const u1 = u0 + spec.width - 1;
  for (let col = 0; col < spec.width; col += 1) {
    const [wx, wz] = frame.cellAt(u0 + col, 0);
    for (let y = y0; y <= y1; y += 1) ctx.carve(wx, y, wz);
  }
  const sampleKey = spec.frame ?? spec.lintel;
  const archStair = inferCorbelStair(
    ctx.blocks,
    sampleKey
      ? ctx.resolve(sampleKey, ctx.ownerPath, [0, y1, 0]).state
      : defaultBlock(ctx.blocks, 'default_frame'),
  );
  if (spec.height >= 3 && spec.width >= 2) {
    const ns = ctx.wall === 'north' || ctx.wall === 'south';
    const [lx, lz] = frame.cellAt(u0, 0);
    const [rx, rz] = frame.cellAt(u1, 0);
    ctx.put(
      lx,
      y1,
      lz,
      withBlockProperties(archStair, { facing: ns ? 'west' : 'north', half: 'top' }),
      null,
    );
    ctx.put(
      rx,
      y1,
      rz,
      withBlockProperties(archStair, { facing: ns ? 'east' : 'south', half: 'top' }),
      null,
    );
  }
  emitArcadeLintel(ctx, frame, u0, u1, y1 + 1, spec.lintel);
};

const emitSillAndLintel = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u0: number,
  y0: number,
  y1: number,
  spec: FacadeOpeningSpec,
): void => {
  if (spec.sill && y0 - 1 >= ctx.room.from[1]) {
    for (let u = u0; u < u0 + spec.width; u += 1) {
      const [sx, sz] = frame.cellAt(u, 1);
      putResolvedFacade(ctx, sx, y0 - 1, sz, spec.sill);
    }
  }
  if (spec.lintel && y1 + 1 <= ctx.room.to[1]) {
    for (let u = u0 - 1; u <= u0 + spec.width; u += 1) {
      if (u < -1 || u > frame.spanLen) continue;
      const [lx, lz] = frame.cellAt(u, spec.recess ? 0 : 1);
      putResolvedFacade(ctx, lx, y1 + 1, lz, spec.lintel);
    }
  }
};

const emitShuttersAndFrame = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u0: number,
  y0: number,
  y1: number,
  spec: FacadeOpeningSpec,
): void => {
  const minU = ctx.room.shape === 'octagon' ? 0 : -1;
  const maxU = ctx.room.shape === 'octagon' ? frame.spanLen - 1 : frame.spanLen;
  for (const sideU of [u0 - 1, u0 + spec.width]) {
    if (spec.shutter && sideU >= 0 && sideU < frame.spanLen) {
      const [bx, bz] = frame.cellAt(sideU, 1);
      for (let y = y0; y <= y1; y += 1) {
        const res = ctx.resolve(spec.shutter, ctx.ownerPath, [bx, y, bz]);
        ctx.put(
          bx,
          y,
          bz,
          withBlockProperties(res.state, { facing: ctx.wall, open: 'true' }),
          res.assetAlias,
        );
      }
    }
    if (spec.frame && sideU >= minU && sideU <= maxU) {
      const [fx, fz] = frame.cellAt(sideU, 0);
      for (let y = y0; y <= y1; y += 1) putResolvedFacade(ctx, fx, y, fz, spec.frame);
    }
  }
};

const placeOpeningCell = (
  ctx: FacadeEvalContext,
  wx: number,
  y: number,
  wz: number,
  y0: number,
  col: number,
  spec: FacadeOpeningSpec,
): void => {
  ctx.carve(wx, y, wz);
  if (spec.kind === 'door') {
    const res = spec.block
      ? ctx.resolve(spec.block, ctx.ownerPath, [wx, y, wz])
      : { state: defaultBlock(ctx.blocks, 'default_door'), assetAlias: null };
    ctx.put(
      wx,
      y,
      wz,
      withBlockProperties(res.state, {
        facing: OPPOSITE[ctx.wall],
        half: y === y0 ? 'lower' : 'upper',
        hinge: doorHinge(spec, ctx, col),
        open: 'false',
      }),
      res.assetAlias,
    );
  } else if (spec.kind === 'window') {
    const res = spec.glass
      ? ctx.resolve(spec.glass, ctx.ownerPath, [wx, y, wz])
      : { state: defaultBlock(ctx.blocks, 'glazing'), assetAlias: null };
    ctx.put(wx, y, wz, res.state, res.assetAlias);
  }
};

const emitSingleOpening = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u0: number,
  y0: number,
  spec: FacadeOpeningSpec,
): readonly BayGlazingFootprint[] => {
  const y1 = y0 + spec.height - 1;
  if (spec.kind === 'bay_window' || spec.kind === 'arcade') {
    const glazing = spec.kind === 'bay_window' ? emitBayWindow(ctx, frame, u0, y0, y1, spec) : [];
    if (spec.kind === 'arcade') emitArcadeOpening(ctx, frame, u0, y0, y1, spec);
    emitShuttersAndFrame(ctx, frame, u0, y0, y1, spec);
    return glazing;
  }
  for (let col = 0; col < spec.width; col += 1) {
    const [wx, wz] = frame.cellAt(u0 + col, 0);
    for (let y = y0; y <= y1; y += 1) placeOpeningCell(ctx, wx, y, wz, y0, col, spec);
  }
  emitSillAndLintel(ctx, frame, u0, y0, y1, spec);
  emitShuttersAndFrame(ctx, frame, u0, y0, y1, spec);
  if (spec.kind === 'door' && spec.porch)
    emitPorchStructure(ctx, frame, u0, y0, y1, spec.width, spec.porch);
  return [];
};

const resolveUOffsets = (ctx: FacadeTarget, frame: WallFrame, spec: FacadeOpeningSpec) => {
  const p = spec.placement;
  if (p.mode === 'at') {
    const base = p.at === 'center' ? Math.floor((frame.spanLen - spec.width) / 2) : p.at;
    return { start: base + (p.offset ?? 0), step: 0, count: 1 };
  }
  if (p.mode === 'symmetric') {
    const [left, right] = [p.offset, frame.spanLen - spec.width - p.offset];
    if (left === right) return { start: left, step: 0, count: 1 };
    if (left + spec.width > right)
      ctx.fail('structure.opening-overlap', `Symmetric overlap on ${ctx.room.name}.${ctx.wall}`);
    return { start: left, step: right - left, count: 2 };
  }
  if (p.count === 1)
    return { start: Math.floor((frame.spanLen - spec.width) / 2), step: 0, count: 1 };
  const step = Math.floor((frame.spanLen - 2 * p.margin - spec.width) / (p.count - 1));
  if (step < spec.width)
    ctx.fail(
      'structure.facade-out-of-bounds',
      `Repeat out of bounds on ${ctx.room.name}.${ctx.wall}`,
    );
  return { start: p.margin, step, count: p.count };
};

const makeOpeningMeta = (
  ctx: FacadeTarget,
  frame: WallFrame,
  u0: number,
  y0: number,
  spec: FacadeOpeningSpec,
): StructureOpeningMeta => {
  const [sx0, sz0] = frame.cellAt(u0);
  const [sx1, sz1] = frame.cellAt(u0 + spec.width - 1);
  return {
    kind: spec.kind,
    room: ctx.room.name,
    wall: ctx.wall,
    from: [Math.min(sx0, sx1), y0, Math.min(sz0, sz1)],
    to: [Math.max(sx0, sx1), y0 + spec.height - 1, Math.max(sz0, sz1)],
    ...(spec.hinge ? { hinge: ctx.mirrored ? mirrorHinge(spec.hinge) : spec.hinge } : {}),
    ...(spec.stainedGlassColor ? { stainedGlassColor: spec.stainedGlassColor } : {}),
  };
};

type FacadeRun = {
  spec: FacadeOpeningSpec;
  y0: number;
  step: number;
  count: number;
  order: number;
};

const collectFacadeRuns = (
  ctx: FacadeTarget,
  frame: WallFrame,
  openings: readonly FacadeOpeningSpec[],
): FacadeRun[][] => {
  const pending: FacadeRun[][] = [];
  openings.forEach((spec, order) => {
    const y0 = frame.minY + (spec.yOffset ?? (spec.kind === 'window' ? 1 : 0));
    const { start, step, count } = resolveUOffsets(ctx, frame, spec);
    const u1 = start + (count - 1) * step + spec.width - 1;
    if (start < 0 || u1 >= frame.spanLen || y0 < frame.minY || y0 + spec.height - 1 > frame.maxY)
      ctx.fail(
        'structure.facade-out-of-bounds',
        `Opening out of bounds on ${ctx.room.name}.${ctx.wall}`,
      );
    (pending[ctx.reverse ? frame.spanLen - 1 - u1 : start] ??= []).push({
      spec,
      y0,
      step,
      count,
      order,
    });
  });
  return pending;
};

const stageFacadeTarget = (
  ctx: FacadeTarget,
  openings: readonly FacadeOpeningSpec[],
  plan: OpeningDelta,
): void => {
  const frame = buildWallFrame(ctx.room, ctx.wall);
  const pending = collectFacadeRuns(ctx, frame, openings);
  const expanded: {
    meta: StructureOpeningMeta;
    spec: FacadeOpeningSpec;
    u0: number;
    y0: number;
  }[] = [];
  for (let u0 = 0; u0 < pending.length; u0++) {
    const runs = pending[u0];
    if (!runs) continue;
    runs.sort((a, b) => a.y0 - b.y0 || a.order - b.order);
    for (const run of runs) {
      const meta = makeOpeningMeta(ctx, frame, u0, run.y0, run.spec);
      plan.reserve(meta);
      expanded.push({ meta, spec: run.spec, u0, y0: run.y0 });
      if (--run.count > 0) (pending[u0 + run.step] ??= []).push(run);
    }
  }
  for (const { meta, spec, u0, y0 } of expanded) {
    const { put, carve, finish } = plan.stage(meta);
    finish(emitSingleOpening({ ...ctx, put, carve }, frame, u0, y0, spec));
  }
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

const emitRoomShell = (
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

// --- Staircase emitter ---

interface StaircaseInput {
  readonly style: StairStyle;
  readonly mirrored: boolean;
  readonly at: IntVec2;
  readonly yFrom: number;
  readonly yTo: number;
  readonly facing: CardinalFacing;
  readonly width: number;
  readonly stair: string;
  readonly landing?: string;
  readonly rail?: string;
  readonly headroom: number;
}

interface StairEvalContext {
  readonly ownerPath: string;
  readonly size: IntVec3;
  readonly reserve: (work: number) => void;
  readonly room: StructureRoomMeta | null;
  readonly openings: readonly StructureOpeningMeta[];
  readonly blockAt: (x: number, y: number, z: number) => BlockDescriptor | undefined;
  readonly put: (
    x: number,
    y: number,
    z: number,
    state: BlockState,
    assetAlias: string | null,
  ) => void;
  readonly carve: (x: number, y: number, z: number) => void;
  readonly resolve: (key: string, owner: string, pos: IntVec3) => PaletteResolution;
  readonly fail: (code: string, message: string) => never;
}

const isOutsideRoomInterior = (r: StructureRoomMeta, x: number, z: number): boolean =>
  x <= r.from[0] ||
  x >= r.to[0] ||
  z <= r.from[2] ||
  z >= r.to[2] ||
  (r.shape === 'octagon' &&
    (isOctagonOutside(x, z, r.from, r.to) || isOctagonPerimeter(x, z, r.from, r.to)));

const assertWalkCell = (
  ctx: StairEvalContext,
  code: string,
  label: string,
  [x, y, z]: IntVec3,
  checkRoom: boolean,
  checkBody: boolean,
): void => {
  const [w, h, d] = ctx.size;
  if (x < 0 || x >= w || y < 0 || (checkBody ? y + 1 >= h : y >= h) || z < 0 || z >= d)
    ctx.fail(code, `${label} (${x}, ${y}, ${z}) out of grid bounds`);
  if (checkRoom && ctx.room && isOutsideRoomInterior(ctx.room, x, z))
    ctx.fail(code, `${label} (${x}, ${y}, ${z}) outside room "${ctx.room.name}" interior`);
  const hitOp = (oy: number) =>
    ctx.openings.find(
      (op) =>
        x >= op.from[0] &&
        x <= op.to[0] &&
        oy >= op.from[1] &&
        oy <= op.to[1] &&
        z >= op.from[2] &&
        z <= op.to[2],
    );
  const op = hitOp(y) ?? (checkBody ? hitOp(y + 1) : undefined);
  if (op) ctx.fail(code, `${label} (${x}, ${y}, ${z}) blocks opening in ${op.room}`);
  if (checkBody && bodyObstruction(ctx.blockAt(x, y, z), ctx.blockAt(x, y + 1, z)) !== undefined)
    ctx.fail(code, `${label} (${x}, ${y}, ${z}) blocked by wall or solid block`);
};

const lateral = (input: Pick<StaircaseInput, 'mirrored'>, dir: CardinalFacing) =>
  (input.mirrored ? TURN_LEFT : TURN_RIGHT)[dir];

const spiralTread = (input: StaircaseInput, i: number) => {
  let forward = input.facing;
  for (let side = 0; side < Math.floor(i / 2) % 4; side++) forward = lateral(input, forward);
  const [dx, dz] = CARDINAL_OFFSETS[OPPOSITE[lateral(input, forward)]];
  const [fx, fz] = CARDINAL_OFFSETS[forward];
  const corner = i % 2;
  return {
    x: input.at[0] + dx + corner * fx,
    z: input.at[1] + dz + corner * fz,
    facing: corner ? lateral(input, forward) : forward,
  };
};

const computeTurnedLayout = (input: StaircaseInput, rise: number) => {
  const firstSteps = Math.max(1, Math.floor(rise / 2));
  const secondSteps = rise - firstSteps;
  const uTurn = input.style === 'u_turn';
  const [fx, fz] = CARDINAL_OFFSETS[input.facing];
  const [lx, lz] = [input.at[0] + fx * firstSteps, input.at[1] + fz * firstSteps];
  const turn = lateral(input, input.facing);
  const [tx, tz] = CARDINAL_OFFSETS[turn];
  const far = input.width - 1;
  const exitFacing = uTurn ? OPPOSITE[input.facing] : turn;
  const [ex, ez] = CARDINAL_OFFSETS[exitFacing];
  return {
    firstSteps,
    secondSteps,
    lx,
    lz,
    landY: input.yFrom + firstSteps,
    turn,
    exitFacing,
    s2x: uTurn ? lx + tx * (input.width + far) + ex : lx + fx * far + tx * input.width,
    s2z: uTurn ? lz + tz * (input.width + far) + ez : lz + fz * far + tz * input.width,
    uTurn,
  };
};

interface StairVisitor {
  readonly step: (x: number, y: number, z: number, facing: CardinalFacing) => void;
  readonly landing: (x: number, y: number, z: number) => void;
  readonly rail?: (cell: IntVec3) => void;
}

const visitRun = (
  visit: StairVisitor,
  input: StaircaseInput,
  sx: number,
  sz: number,
  yStart: number,
  steps: number,
  facing: CardinalFacing,
): void => {
  const [fx, fz] = CARDINAL_OFFSETS[facing];
  const [rx, rz] = CARDINAL_OFFSETS[lateral(input, facing)];
  for (let i = 0; i < steps; i += 1) {
    const [x, y, z] = [sx + fx * i, yStart + i, sz + fz * i];
    for (let w = 0; w < input.width; w += 1) visit.step(x + rx * w, y, z + rz * w, facing);
    visit.rail?.([x - rx, y, z - rz]);
    visit.rail?.([x - rx, y + 1, z - rz]);
    if (input.style === 'u_turn') continue;
    visit.rail?.([x + rx * input.width, y, z + rz * input.width]);
    visit.rail?.([x + rx * input.width, y + 1, z + rz * input.width]);
  }
};

const visitFlights = (visit: StairVisitor, input: StaircaseInput): void => {
  const rise = input.yTo - input.yFrom;
  if (input.style === 'straight')
    return visitRun(visit, input, input.at[0], input.at[1], input.yFrom + 1, rise, input.facing);
  const t = computeTurnedLayout(input, rise);
  visitRun(visit, input, input.at[0], input.at[1], input.yFrom + 1, t.firstSteps, input.facing);
  const [fx, fz] = CARDINAL_OFFSETS[input.facing];
  const [tx, tz] = CARDINAL_OFFSETS[t.turn];
  const vLimit = t.uTurn ? input.width * 2 : input.width;
  for (let u = 0; u < input.width; u += 1)
    for (let v = 0; v < vLimit; v += 1)
      visit.landing(t.lx + fx * u + tx * v, t.landY, t.lz + fz * u + tz * v);
  visitRun(visit, input, t.s2x, t.s2z, t.landY + 1, t.secondSteps, t.exitFacing);
};

const flightEnds = (input: StaircaseInput) => {
  const rise = input.yTo - input.yFrom;
  if (input.style === 'spiral')
    return { bottom: spiralTread(input, 0), top: spiralTread(input, rise - 1), width: 1 };
  const [x, z] = input.at;
  const bottom = { x, z, facing: input.facing };
  if (input.style === 'straight') {
    const [fx, fz] = CARDINAL_OFFSETS[input.facing];
    return {
      bottom,
      width: input.width,
      top: { x: x + fx * (rise - 1), z: z + fz * (rise - 1), facing: input.facing },
    };
  }
  const t = computeTurnedLayout(input, rise);
  const [ex, ez] = CARDINAL_OFFSETS[t.exitFacing];
  return {
    bottom,
    width: input.width,
    top: {
      x: t.secondSteps > 0 ? t.s2x + ex * (t.secondSteps - 1) : t.lx,
      z: t.secondSteps > 0 ? t.s2z + ez * (t.secondSteps - 1) : t.lz,
      facing: t.exitFacing,
    },
  };
};

const approachCells = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  end: { readonly x: number; readonly z: number; readonly facing: CardinalFacing },
  width: number,
  kind: 'entry' | 'exit',
): IntVec3[] => {
  const entry = kind === 'entry';
  const [fx, fz] = CARDINAL_OFFSETS[entry ? OPPOSITE[end.facing] : end.facing];
  const [rx, rz] = CARDINAL_OFFSETS[lateral(input, end.facing)];
  const y = (entry ? input.yFrom : input.yTo) + 1;
  const cells: IntVec3[] = [];
  for (let i = 1; i <= 2; i++) {
    for (let w = 0; w < width; w++) {
      const [x, z] = [end.x + fx * i + rx * w, end.z + fz * i + rz * w];
      if (x < 0 || x >= ctx.size[0] || z < 0 || z >= ctx.size[2])
        ctx.fail(
          `structure.stair-${kind}-blocked`,
          `Stair ${kind} (${x}, ${y}, ${z}) out of grid bounds`,
        );
      cells.push([x, y, z]);
    }
  }
  return cells;
};

const placeStairStep = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
  withStringer: boolean,
): void => {
  assertWalkCell(ctx, 'structure.stair-blocked', 'Stair cell', [x, y, z], true, false);
  const res = ctx.resolve(input.stair, ctx.ownerPath, [x, y, z]);
  ctx.put(x, y, z, withBlockProperties(res.state, { facing, half: 'bottom' }), res.assetAlias);
  for (let hy = y + 1; hy <= Math.min(ctx.size[1] - 1, y + input.headroom); hy += 1)
    ctx.carve(x, hy, z);
  if (withStringer && y > input.yFrom + 1 && !ctx.blockAt(x, y - 1, z)) {
    const sRes = ctx.resolve(input.stair, ctx.ownerPath, [x, y - 1, z]);
    ctx.put(
      x,
      y - 1,
      z,
      withBlockProperties(sRes.state, { facing: OPPOSITE[facing], half: 'top' }),
      sRes.assetAlias,
    );
  }
};

const placeStairLanding = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  x: number,
  y: number,
  z: number,
): void => {
  assertWalkCell(ctx, 'structure.stair-blocked', 'Stair cell', [x, y, z], true, false);
  const res = ctx.resolve(input.landing ?? input.stair, ctx.ownerPath, [x, y, z]);
  ctx.put(x, y, z, res.state, res.assetAlias);
  for (let hy = y + 1; hy <= Math.min(ctx.size[1] - 1, y + input.headroom); hy += 1)
    ctx.carve(x, hy, z);
};

const emitSpiralBody = (ctx: StairEvalContext, input: StaircaseInput, rise: number): void => {
  const postKey = input.rail ?? input.landing ?? input.stair;
  for (let y = input.yFrom + 1; y <= input.yTo; y++) {
    assertWalkCell(
      ctx,
      'structure.stair-blocked',
      'Stair cell',
      [input.at[0], y, input.at[1]],
      true,
      false,
    );
    const post = ctx.resolve(postKey, ctx.ownerPath, [input.at[0], y, input.at[1]]);
    ctx.put(input.at[0], y, input.at[1], post.state, post.assetAlias);
  }
  for (let i = 0; i < rise; i++) {
    const t = spiralTread(input, i);
    const y = input.yFrom + 1 + i;
    placeStairStep(ctx, input, t.x, y, t.z, t.facing, (y - input.yFrom) % 2 === 0);
  }
};

const tryPlaceStairRail = (
  ctx: StairEvalContext,
  rail: string,
  cell: IntVec3,
  blocked: Set<string>,
  railCells: IntVec3[],
): void => {
  const key = cell.join(',');
  const [w, h, d] = ctx.size;
  if (blocked.has(key)) return;
  blocked.add(key);
  if (cell[0] < 0 || cell[0] >= w || cell[1] < 0 || cell[1] >= h || cell[2] < 0 || cell[2] >= d)
    return;
  if ((ctx.room && isOutsideRoomInterior(ctx.room, cell[0], cell[2])) || ctx.blockAt(...cell))
    return;
  const res = ctx.resolve(rail, ctx.ownerPath, cell);
  ctx.put(cell[0], cell[1], cell[2], res.state, res.assetAlias);
  railCells.push(cell);
};

const collectStairSteps = (input: StaircaseInput, rise: number): IntVec3[] => {
  const stepCells: IntVec3[] = [];
  const collect = (x: number, y: number, z: number) => {
    stepCells.push([x, y, z]);
  };
  if (input.style === 'spiral') {
    for (let y = input.yFrom + 1; y <= input.yTo; y++) collect(input.at[0], y, input.at[1]);
    for (let i = 0; i < rise; i++) {
      const t = spiralTread(input, i);
      collect(t.x, input.yFrom + 1 + i, t.z);
    }
  } else visitFlights({ step: collect, landing: collect }, input);
  return stepCells;
};

const assertStairBounds = (ctx: StairEvalContext, input: StaircaseInput): void => {
  if (input.headroom < 2 || input.yTo <= input.yFrom)
    ctx.fail('structure.invalid-stair', 'Staircase requires headroom >= 2 and yTo > yFrom');
  if (
    !Number.isSafeInteger(input.yFrom) ||
    !Number.isSafeInteger(input.yTo) ||
    input.yFrom < 0 ||
    input.yTo >= ctx.size[1]
  )
    ctx.fail('structure.invalid-stair', 'Translated staircase height out of grid bounds');
  if (input.yTo + 2 >= ctx.size[1])
    ctx.fail('structure.stair-exit-blocked', 'Stair top exit out of grid bounds');
};

const assertStairApproaches = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  entryCells: readonly IntVec3[],
  exitCells: readonly IntVec3[],
): void => {
  for (const [cells, kind] of [
    [entryCells, 'entry'],
    [exitCells, 'exit'],
  ] as const) {
    const code =
      kind === 'entry' ? 'structure.stair-entry-blocked' : 'structure.stair-exit-blocked';
    const label = `${kind === 'entry' ? 'Stair bottom entry' : 'Stair top exit'} (at ${input.at[0]},${input.at[1]})`;
    for (const cell of cells)
      assertWalkCell(
        ctx,
        code,
        label,
        cell,
        Boolean(ctx.room && (kind === 'entry' || cell[1] <= ctx.room.to[1] + 1)),
        true,
      );
  }
};

const emitStaircase = (ctx: StairEvalContext, input: StaircaseInput) => {
  assertStairBounds(ctx, input);
  const { bottom, top, width } = flightEnds(input);
  const entryCells = approachCells(ctx, input, bottom, width, 'entry');
  const exitCells = approachCells(ctx, input, top, width, 'exit');
  const rise = input.yTo - input.yFrom;
  const landingRows = input.style === 'u_turn' ? 2 : input.style === 'l_turn' ? 1 : 0;
  ctx.reserve(rise * (input.style === 'spiral' ? 2 : width) + landingRows * width * width);
  const stepCells = collectStairSteps(input, rise);
  const railCells: IntVec3[] = [];
  if (input.style === 'spiral') emitSpiralBody(ctx, input, rise);
  else {
    const blocked = new Set([...stepCells, ...entryCells, ...exitCells].map((c) => c.join(',')));
    const rail = input.rail;
    visitFlights(
      {
        step: (x, y, z, f) => placeStairStep(ctx, input, x, y, z, f, true),
        landing: (x, y, z) => placeStairLanding(ctx, input, x, y, z),
        rail: rail ? (cell) => tryPlaceStairRail(ctx, rail, cell, blocked, railCells) : undefined,
      },
      input,
    );
  }
  assertStairApproaches(ctx, input, entryCells, exitCells);
  return { stepCells, entryCells, exitCells, exitFacing: top.facing, railCells };
};

// --- Roof guard & architectural op handlers ---

const roofHeightMap = new WeakMap<EvalState, Int16Array>();

const canPlaceRoofCell = (
  roofMaxY: Int16Array,
  voxels: Int32Array,
  [w, h, d]: IntVec3,
  isRoomInterior: EvalState['isRoomInterior'],
  [x, y, z]: IntVec3,
  kind: 'roof' | 'gable' | 'soffit',
): boolean => {
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return true;
  const prev = roofMaxY[z * w + x]!;
  if (kind === 'soffit')
    return prev < y && voxels[(y * d + z) * w + x]! <= 0 && !isRoomInterior(x, y, z);
  if (kind === 'gable') return prev < y && !isRoomInterior(x, y, z);
  return prev < y || (prev === y && voxels[(y * d + z) * w + x]! <= 0);
};

const readRoofVoxelAt = (
  state: EvalState,
  worldPlaced: boolean,
  frame: FrameTransform,
  [wx, wy, wz]: IntVec3,
): BlockState | null => {
  const [w, h, d] = state.size;
  if (wx < 0 || wx >= w || wy < 0 || wy >= h || wz < 0 || wz >= d) return null;
  const v = state.voxels[(wy * d + wz) * w + wx]!;
  if (v <= 0) return null;
  const raw = state.states[v]!;
  if (worldPlaced) return raw;
  const unrot = turnState(raw, ((360 - frame.rotate) % 360) as BlockRotation);
  return frame.mirrorX ? reflectState(unrot, 'x') : unrot;
};

const stageRoofGuard = (state: EvalState, toW: (c: IntVec3) => IntVec3, roofMaxY: Int16Array) => {
  const pending = new Map<number, number>();
  const canPlace: RoofVoxelAccess['canPlace'] = (x, y, z, kind) => {
    const world = toW([x, y, z]);
    if (!canPlaceRoofCell(roofMaxY, state.voxels, state.size, state.isRoomInterior, world, kind))
      return false;
    if (kind === 'roof') {
      const col = world[2] * state.size[0] + world[0];
      if (world[1] > (pending.get(col) ?? roofMaxY[col]!)) pending.set(col, world[1]);
    }
    return true;
  };
  return {
    canPlace,
    commit: () => {
      for (const [col, y] of pending) roofMaxY[col] = y;
      pending.clear();
    },
  };
};

const getRoofGuard = (
  state: EvalState,
  ownerPath: string,
  worldPlaced: boolean,
  frame: FrameTransform,
) => {
  let roofMaxY = roofHeightMap.get(state);
  if (!roofMaxY) {
    roofMaxY = new Int16Array(state.size[0] * state.size[2]).fill(-1);
    roofHeightMap.set(state, roofMaxY);
  }
  const toW = (c: IntVec3): IntVec3 => (worldPlaced ? c : applyFrame(c, frame));
  const [w, h, d] = state.size;
  const { canPlace, commit } = stageRoofGuard(state, toW, roofMaxY);
  const access: RoofVoxelAccess = {
    blocks: state.catalog.blocks,
    canPlace,
    readVoxel: (x, y, z) => readRoofVoxelAt(state, worldPlaced, frame, toW([x, y, z])),
    inBounds: (x, y, z) => {
      const [wx, wy, wz] = toW([x, y, z]);
      return wx >= 0 && wx < w && wy >= 0 && wy < h && wz >= 0 && wz < d;
    },
    prevRoofMaxY: (x, z) => {
      const [wx, , wz] = toW([x, 0, z]);
      if (wx < 0 || wx >= w || wz < 0 || wz >= d) return -Infinity;
      const maxY = roofMaxY![wz * w + wx]!;
      return maxY < 0 ? -Infinity : worldPlaced ? maxY : maxY - frame.offset[1];
    },
    isInsideRoom: (x, y, z) => state.isRoomInterior(...toW([x, y, z])),
    forcePut: (x, y, z, b, a) =>
      putVoxel(
        state,
        ownerPath,
        toW([x, y, z]),
        worldPlaced ? b : transformBlockState(b, frame),
        a,
      ),
  };
  return { access, commit };
};

const assertRoomBounds = (ctx: StructureOpContext, name: string, bounds: RoomBounds): void => {
  const { size } = ctx.state;
  for (const axis of [0, 1, 2] as const) {
    const [min, max] = [bounds.from[axis], bounds.to[axis]];
    if (
      !Number.isSafeInteger(min) ||
      !Number.isSafeInteger(max) ||
      min < 0 ||
      min > max ||
      max >= size[axis]
    )
      ctx.fail('structure.out-of-bounds', `Room "${name}" outside grid (${size.join(', ')})`);
  }
};

const evaluateRoomBounds = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'room' }>,
  floor: StructureFloorMeta,
) => {
  const [[x, z], [w, d]] = [ctx.evalVec2(op.from), ctx.evalVec2(op.size)];
  if (w < 3 || d < 3) ctx.fail('structure.invalid-room', `Room "${op.name}" size >= 3x3`);
  const bounds = transformRoomBounds(x, z, w, d, floor.y, floor.height, ctx.frame);
  assertRoomBounds(ctx, op.name, bounds);
  return bounds;
};

const resolveFinish = (
  ctx: StructureOpContext,
  records: Readonly<Record<string, TypedDesign>>,
  finish: NonNullable<Extract<TypedDesign, { schema: 'room_program' }>['value']['finish']>,
): RoomProgram['finish'] => {
  const resolved: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(finish)) {
    if (field !== 'opening_style' && field !== 'wall_decor') {
      resolved[field] = value;
      continue;
    }
    const rec = records[finish[field]!];
    if (rec?.schema !== field)
      return ctx.fail('structure.unknown-finish', 'Expected ' + field + ' record ' + value);
    Object.assign(resolved, rec.value);
  }
  return resolved as RoomProgram['finish'];
};

const resolveProgram = (ctx: StructureOpContext, owner: string, ref: string): RoomProgram => {
  const [alias, id, ...rest] = ref.split('.');
  const imp = ctx.state.units.get(owner)!.imports.find((i) => i.alias === alias);
  const records = imp && ctx.state.units.get(ctx.state.relative(owner, imp.path))?.records;
  const design = id && !rest.length ? records?.[id] : undefined;
  if (!imp || !records || design?.schema !== 'room_program')
    return ctx.fail('structure.unknown-program', 'Unknown room program ' + ref);
  ctx.state.usedImports.get(owner)?.add(imp.alias);
  const { slots, finish } = design.value;
  return {
    ...design.value,
    finish: finish && resolveFinish(ctx, records, finish),
    slots: slots.map((slot) => (slot.group ? { ...slot, group: alias + '.' + slot.group } : slot)),
  };
};

const emitRoom = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'room' }>,
  footprint: RoomBounds,
  floor: StructureFloorMeta,
  envelope: FloorRoomEnvelope | null,
): void => {
  const { state, ownerPath, frame } = ctx;
  const { bounds, edges } = expandRoomForJetty(footprint, envelope, floor.jetty);
  if (bounds !== footprint) assertRoomBounds(ctx, op.name, bounds);
  if (state.rooms.has(op.name)) ctx.fail('structure.duplicate-room', `Duplicate room "${op.name}"`);
  const prev = state.overlappingRoom(bounds);
  if (prev) ctx.fail('structure.room-overlap', `Room "${op.name}" overlaps room "${prev.name}"`);
  const meta = emitRoomShell(ctx, op, bounds);
  if (Object.keys(edges).length > 0) emitRoomJetty(state, ownerPath, op, bounds, edges);
  const program = op.program ? resolveProgram(ctx, ownerPath, op.program) : undefined;
  state.registerRoom(program ? { ...meta, program } : meta);
  state.stats.roomCount += 1;
  if (op.interior || program)
    state.interiorSpecs.push({
      ownerPath,
      op: {
        ...(op.interior ?? {
          op: 'interior',
          volumes: [],
          props: [],
          groups: [],
          stories: [],
          draperies: [],
        }),
        room: op.name,
      },
      frame,
    });
};

const planFloorJetty = (
  ctx: StructureOpContext,
  ops: readonly StructureOp[],
  meta: StructureFloorMeta,
) => {
  let envelope: FloorRoomEnvelope | null = null;
  const operations: (() => void)[] = [];
  ctx.visitChildren(ops, (childCtx, child, execute) => {
    const expand = getTransformGroupHandler(child);
    if (expand) return expand(childCtx, child);
    if (child.op !== 'room') return void operations.push(execute);
    const bounds = evaluateRoomBounds(childCtx, child, meta);
    envelope = extendFloorEnvelope(envelope, bounds);
    operations.push(() => emitRoom(childCtx, child, bounds, meta, envelope));
  });
  return operations;
};

const handleFloorOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'floor' }>,
): void => {
  const { state, frame } = ctx;
  const [y, height] = [ctx.evalScalar(op.y) + frame.offset[1], ctx.evalScalar(op.height)];
  if (height < 3 || y < 0 || y + height >= state.size[1])
    ctx.fail('structure.invalid-floor', `Floor "${op.name}" out of height`);
  if (state.floorNames.has(op.name))
    ctx.fail('structure.duplicate-floor', `Duplicate floor "${op.name}"`);
  state.floorNames.add(op.name);
  const jetty = transformJetty(op.jetty, frame);
  const meta: StructureFloorMeta = { name: op.name, y, height, ...(jetty ? { jetty } : {}) };
  state.floors.push(meta);
  const prev = state.currentFloor;
  state.currentFloor = meta;
  if (jetty) for (const execute of planFloorJetty(ctx, op.ops, meta)) execute();
  else for (const child of op.ops) ctx.evalChild(child);
  state.currentFloor = prev;
};

const STAIR_METAS = new WeakMap<EvalState, StructureStairMeta[]>();
export const getStairMetas = (state: EvalState): readonly StructureStairMeta[] =>
  STAIR_METAS.get(state) ?? [];

const resolveStairSpanY = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'staircase' }>,
  room: StructureRoomMeta | null,
): readonly [number, number] => {
  const { state, frame } = ctx;
  const yFrom =
    op.yFrom !== undefined
      ? ctx.evalScalar(op.yFrom) + frame.offset[1]
      : (room?.from[1] ?? state.currentFloor?.y ?? 0);
  const yTo =
    op.yTo !== undefined
      ? ctx.evalScalar(op.yTo) + frame.offset[1]
      : (room?.to[1] ??
        (state.currentFloor ? state.currentFloor.y + state.currentFloor.height : yFrom + 4));
  return [yFrom, yTo];
};

const handleStairOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'staircase' }>,
): void => {
  const { state, ownerPath, frame } = ctx;
  const room = op.inRoom ? (state.rooms.get(op.inRoom) ?? null) : null;
  if (op.inRoom && !room) ctx.fail('structure.unknown-room', `Unknown room "${op.inRoom}"`);
  const [yFrom, yTo] = resolveStairSpanY(ctx, op, room);
  const [lx, lz] = ctx.evalVec2(op.at);
  const [wx, , wz] = applyFrame([lx, 0, lz], frame);
  const facing = transformFacing(op.facing, frame);
  const geom = emitStaircase(
    {
      ownerPath,
      size: state.size,
      reserve: (work) => {
        state.opCount += work;
        if (state.opCount > MAX_STRUCTURE_OPS)
          ctx.fail('structure.budget', 'Staircase exceeds structure evaluation budget');
      },
      room,
      openings: state.openingPlan.committed,
      blockAt: (x, y, z) => evaluationBlockAt(state, x, y, z),
      put: (x, y, z, s, a) => ctx.putVoxel([x, y, z], s, a),
      carve: (x, y, z) => ctx.putVoxel([x, y, z], AIR_STATE, null, true),
      resolve: (k, o, p) => {
        const res = ctx.resolvePalette(k, p, o);
        return { ...res, state: transformBlockState(res.state, frame) };
      },
      fail: (c, m) => ctx.fail(c, m),
    },
    {
      style: op.style,
      mirrored: frame.mirrorX,
      at: [wx, wz],
      yFrom,
      yTo,
      facing,
      width: op.width ?? 1,
      stair: op.stair,
      landing: op.landing,
      rail: op.rail,
      headroom: op.headroom ?? 3,
    },
  );
  const stairs = STAIR_METAS.get(state) ?? [];
  stairs.push({
    id: `stair_${stairs.length}`,
    ...(op.inRoom ? { inRoom: op.inRoom } : {}),
    style: op.style,
    yFrom,
    yTo,
    facing,
    exitFacing: geom.exitFacing,
    stepCells: geom.stepCells,
    entryCells: geom.entryCells,
    exitCells: geom.exitCells,
    ...(geom.railCells.length > 0 ? { railCells: geom.railCells } : {}),
  });
  STAIR_METAS.set(state, stairs);
  state.stats.stairCount += 1;
};

const frameRoofOp = (
  op: Extract<StructureOp, { op: 'roof' }>,
  frame: FrameTransform,
): Extract<StructureOp, { op: 'roof' }> =>
  !op.on
    ? op
    : {
        ...op,
        axis: frame.rotate === 90 || frame.rotate === 270 ? (op.axis === 'x' ? 'z' : 'x') : op.axis,
        ...(op.dormers
          ? { dormers: op.dormers.map((d) => ({ ...d, wall: transformFacing(d.wall, frame) })) }
          : {}),
        ...(op.chimneys
          ? {
              chimneys: op.chimneys.map((c) => ({
                ...c,
                corner: transformAnchor(c.corner, frame) as typeof c.corner,
                offset: transformXZ(c.offset, frame),
              })),
            }
          : {}),
      };

const handleRoofOp = (ctx: StructureOpContext, op: Extract<StructureOp, { op: 'roof' }>): void => {
  const { state, ownerPath, frame } = ctx;
  const worldPlaced = Boolean(op.on);
  const guard = getRoofGuard(state, ownerPath, worldPlaced, frame);
  const toW = (c: IntVec3): IntVec3 => (worldPlaced ? c : applyFrame(c, frame));
  const framedOp = frameRoofOp(op, frame);
  const target = framedOp.on
    ? state.roofBounds(framedOp.on)
    : { from: ctx.evalVec3(op.from!), to: ctx.evalVec3(op.to!) };
  if (!target) return ctx.fail('structure.unknown-room', `Unknown roof room "${framedOp.on}"`);
  const res = emitRoof(
    {
      blocks: state.catalog.blocks,
      style: framedOp.style,
      axis: framedOp.axis,
      from: target.from,
      to: target.to,
      overhang: framedOp.overhang ?? 0,
      pitch: framedOp.pitch ?? 'standard',
      stair: framedOp.stair,
      trim: framedOp.trim,
      ridge: framedOp.ridge,
      gable: framedOp.gable,
      underEave: framedOp.underEave,
      battlement: framedOp.battlement,
      access: guard.access,
      dormers: framedOp.dormers,
      chimneys: framedOp.chimneys,
    },
    state.rooms,
    (x, y, z, b, a) =>
      ctx.putVoxel(toW([x, y, z]), worldPlaced ? b : transformBlockState(b, frame), a),
    (x, y, z) => ctx.putVoxel(toW([x, y, z]), AIR_STATE, null),
    (k, o, p) => {
      const r = ctx.resolvePalette(k, p ?? [0, 0, 0], o);
      return { ...r, definition: state.catalog.blocks.get(r.state.block)?.value };
    },
    ownerPath,
  );
  guard.commit();
  state.roofCount += 1;
  if (res.hasTrim) state.hasRoofTrim = true;
  state.dormerCount += res.dormerCount;
  state.chimneyCount += res.chimneyCount;
  state.chimneyTops.push(...res.chimneyTops.map(toW));
};

const handleFacadeOp = (
  ctx: StructureOpContext,
  op: Extract<StructureOp, { op: 'facade' }>,
): void => {
  const { state, ownerPath, frame, fail } = ctx;
  const resolve = (key: string, owner: string, pos: IntVec3) => ctx.resolvePalette(key, pos, owner);
  state.openingPlan.apply(ctx, (delta) => {
    for (const target of op.targets) {
      const room = state.rooms.get(target.room);
      if (!room) return fail('structure.unknown-room', `Unknown room "${target.room}" in facade`);
      stageFacadeTarget(
        {
          blocks: state.catalog.blocks,
          ownerPath,
          room,
          ...wallOrientation(target.wall, frame),
          resolve,
          fail,
        },
        op.openings,
        delta,
      );
    }
  });
  state.stats.facadeCount += 1;
};

export const ARCH_OP_HANDLERS: Readonly<
  Record<'floor' | 'room' | 'staircase' | 'roof' | 'facade' | 'weathering', StructureOpHandler>
> = {
  floor: defineOpHandler<'floor'>(handleFloorOp),
  room: defineOpHandler<'room'>((ctx, op) => {
    const floor = ctx.state.currentFloor;
    if (!floor)
      return ctx.fail('structure.room-no-floor', `Room "${op.name}" must be inside a floor`);
    emitRoom(ctx, op, evaluateRoomBounds(ctx, op, floor), floor, null);
  }),
  staircase: defineOpHandler<'staircase'>(handleStairOp),
  roof: defineOpHandler<'roof'>(handleRoofOp),
  facade: defineOpHandler<'facade'>(handleFacadeOp),
  weathering: defineOpHandler<'weathering'>(handleWeatherOp),
};
