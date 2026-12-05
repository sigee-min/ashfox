import type {
  BlockRotation,
  CardinalFacing,
  IntVec2,
  IntVec3,
  StairStyle,
  StructureOp,
} from '../../../project/structure/contract';
import { withBlockProperties } from '../../../project/structure/state';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { OPPOSITE } from '../gridQuery';
import { isOctagonOutside, isOctagonPerimeter } from './octagon';

interface StaircaseInput {
  readonly style: StairStyle;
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
  readonly room: StructureRoomMeta | null;
  readonly openings: readonly StructureOpeningMeta[];
  readonly isEmpty: (x: number, y: number, z: number) => boolean;
  readonly put: (x: number, y: number, z: number, state: string, assetAlias: string | null) => void;
  readonly carve: (x: number, y: number, z: number) => void;
  readonly resolve: (
    keyOrState: string,
    ownerPath: string,
    pos: IntVec3,
  ) => { readonly state: string; readonly assetAlias: string | null };
  readonly fail: (code: string, message: string) => never;
}

const DIR = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] } as const;
const RIGHT_DIR: Record<CardinalFacing, CardinalFacing> = {
  north: 'east',
  east: 'south',
  south: 'west',
  west: 'north',
};

interface StaircaseGeometry {
  readonly exitFacing: CardinalFacing;
  readonly stepCells: readonly IntVec3[];
  readonly entryCells: readonly IntVec3[];
  readonly exitCells: readonly IntVec3[];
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
  requireEmpty: boolean,
): void => {
  const [w, h, d] = ctx.size;
  if (x < 0 || x >= w || y < 0 || (requireEmpty ? y + 1 >= h : y >= h) || z < 0 || z >= d) {
    ctx.fail(code, `${label} (${x}, ${y}, ${z}) out of grid bounds`);
  }
  if (checkRoom && ctx.room && isOutsideRoomInterior(ctx.room, x, z)) {
    ctx.fail(code, `${label} (${x}, ${y}, ${z}) outside room "${ctx.room.name}" interior`);
  }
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
  const op = hitOp(y) ?? (requireEmpty ? hitOp(y + 1) : undefined);
  if (op) ctx.fail(code, `${label} (${x}, ${y}, ${z}) blocks opening in ${op.room}`);
  if (requireEmpty && (!ctx.isEmpty(x, y, z) || !ctx.isEmpty(x, y + 1, z))) {
    ctx.fail(code, `${label} (${x}, ${y}, ${z}) blocked by wall or solid block`);
  }
};

const assertCellValid = (ctx: StairEvalContext, x: number, y: number, z: number): void =>
  assertWalkCell(ctx, 'structure.stair-blocked', 'Stair cell', [x, y, z], true, false);

const assertApproachCellsValid = (
  ctx: StairEvalContext,
  input: Pick<StaircaseInput, 'at'>,
  cells: readonly IntVec3[],
  kind: 'entry' | 'exit',
): void => {
  const code = kind === 'entry' ? 'structure.stair-entry-blocked' : 'structure.stair-exit-blocked';
  const label = `${kind === 'entry' ? 'Stair bottom entry' : 'Stair top exit'} (at ${input.at[0]},${input.at[1]})`;
  for (const cell of cells) {
    const checkRoom = Boolean(ctx.room && (kind === 'entry' || cell[1] <= ctx.room.to[1] + 1));
    assertWalkCell(ctx, code, label, cell, checkRoom, true);
  }
};

const carveHeadroom = (
  ctx: StairEvalContext,
  x: number,
  y: number,
  z: number,
  headroom: number,
): void => {
  const h = ctx.size[1];
  for (let hy = y + 1; hy <= Math.min(h - 1, y + headroom); hy += 1) {
    ctx.carve(x, hy, z);
  }
};

const placeStep = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
): void => {
  assertCellValid(ctx, x, y, z);
  const res = ctx.resolve(input.stair, ctx.ownerPath, [x, y, z]);
  ctx.put(x, y, z, withBlockProperties(res.state, { facing, half: 'bottom' }), res.assetAlias);
  carveHeadroom(ctx, x, y, z, input.headroom);
};

const placeLanding = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  x: number,
  y: number,
  z: number,
): void => {
  assertCellValid(ctx, x, y, z);
  const key = input.landing ?? input.stair;
  const res = ctx.resolve(key, ctx.ownerPath, [x, y, z]);
  ctx.put(x, y, z, res.state, res.assetAlias);
  carveHeadroom(ctx, x, y, z, input.headroom);
};

const tryPlaceRail = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  x: number,
  y: number,
  z: number,
): void => {
  if (!input.rail) return;
  const [w, h, d] = ctx.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return;
  if (ctx.room && isOutsideRoomInterior(ctx.room, x, z)) return;
  if (!ctx.isEmpty(x, y, z)) return;
  const res = ctx.resolve(input.rail, ctx.ownerPath, [x, y, z]);
  ctx.put(x, y, z, res.state, res.assetAlias);
};

const placeStringerSupport = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
): void => {
  if (y <= input.yFrom + 1 || !ctx.isEmpty(x, y - 1, z)) return;
  const res = ctx.resolve(input.stair, ctx.ownerPath, [x, y - 1, z]);
  ctx.put(
    x,
    y - 1,
    z,
    withBlockProperties(res.state, { facing: OPPOSITE[facing], half: 'top' }),
    res.assetAlias,
  );
};

const emitRun = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  sx: number,
  sz: number,
  yStart: number,
  steps: number,
  facing: CardinalFacing,
  innerRail = true,
): readonly [number, number] => {
  const [fx, fz] = DIR[facing];
  const [rx, rz] = DIR[RIGHT_DIR[facing]];
  for (let i = 0; i < steps; i += 1) {
    const y = yStart + i;
    for (let w = 0; w < input.width; w += 1) {
      const px = sx + fx * i + rx * w;
      const pz = sz + fz * i + rz * w;
      placeStep(ctx, input, px, y, pz, facing);
      placeStringerSupport(ctx, input, px, y, pz, facing);
    }
    tryPlaceRail(ctx, input, sx + fx * i - rx, y, sz + fz * i - rz);
    tryPlaceRail(ctx, input, sx + fx * i - rx, y + 1, sz + fz * i - rz);
    if (!innerRail) continue;
    tryPlaceRail(ctx, input, sx + fx * i + rx * input.width, y, sz + fz * i + rz * input.width);
    tryPlaceRail(ctx, input, sx + fx * i + rx * input.width, y + 1, sz + fz * i + rz * input.width);
  }
  return [sx + fx * steps, sz + fz * steps];
};

const SPIRAL_RING: readonly [number, number, CardinalFacing | null][] = [
  [0, -1, 'east'],
  [1, -1, null],
  [1, 0, 'south'],
  [1, 1, null],
  [0, 1, 'west'],
  [-1, 1, null],
  [-1, 0, 'north'],
  [-1, -1, null],
];

const spiralStartOffset = (facing: CardinalFacing): number =>
  facing === 'east' ? 0 : facing === 'south' ? 2 : facing === 'west' ? 4 : 6;

const emitSpiral = (ctx: StairEvalContext, input: StaircaseInput, rise: number): void => {
  const [cx, cz] = input.at;
  const startOffset = spiralStartOffset(input.facing);
  for (let y = input.yFrom + 1; y <= input.yTo; y += 1) {
    const postKey = input.rail ?? input.landing ?? input.stair;
    const post = ctx.resolve(postKey, ctx.ownerPath, [cx, y, cz]);
    assertCellValid(ctx, cx, y, cz);
    ctx.put(cx, y, cz, post.state, post.assetAlias);
  }
  for (let i = 0; i < rise; i += 1) {
    const y = input.yFrom + 1 + i;
    const [dx, dz, dir] = SPIRAL_RING[(startOffset + i) % SPIRAL_RING.length]!;
    if (dir) placeStep(ctx, input, cx + dx, y, cz + dz, dir);
    else {
      // A corner is a tread facing the next side, never a full block: every rise stays a step.
      const turn = SPIRAL_RING[(startOffset + i + 1) % SPIRAL_RING.length]![2]!;
      placeStep(ctx, input, cx + dx, y, cz + dz, turn);
      placeStringerSupport(ctx, input, cx + dx, y, cz + dz, turn);
    }
  }
};

const computeTurnedLayout = (
  input: Pick<StaircaseInput, 'style' | 'at' | 'yFrom' | 'facing' | 'width'>,
  rise: number,
) => {
  const firstSteps = Math.max(1, Math.floor(rise / 2));
  const secondSteps = rise - firstSteps;
  const uTurn = input.style === 'u_turn';
  const [fx, fz] = DIR[input.facing];
  const [lx, lz] = [input.at[0] + fx * firstSteps, input.at[1] + fz * firstSteps];
  const turn = RIGHT_DIR[input.facing];
  const [tx, tz] = DIR[turn];
  const far = input.width - 1;
  const exitFacing = uTurn ? OPPOSITE[input.facing] : turn;
  const [ex, ez] = DIR[exitFacing];
  const s2x = uTurn ? lx + tx * (input.width + far) + ex : lx + fx * far + tx * input.width;
  const s2z = uTurn ? lz + tz * (input.width + far) + ez : lz + fz * far + tz * input.width;
  return {
    firstSteps,
    secondSteps,
    lx,
    lz,
    landY: input.yFrom + firstSteps,
    turn,
    exitFacing,
    s2x,
    s2z,
    uTurn,
  };
};

const emitTurnedStaircase = (ctx: StairEvalContext, input: StaircaseInput, rise: number): void => {
  const t = computeTurnedLayout(input, rise);
  emitRun(
    ctx,
    input,
    input.at[0],
    input.at[1],
    input.yFrom + 1,
    t.firstSteps,
    input.facing,
    !t.uTurn,
  );
  const [fx, fz] = DIR[input.facing];
  const [tx, tz] = DIR[t.turn];
  const vLimit = t.uTurn ? input.width * 2 : input.width;
  for (let u = 0; u < input.width; u += 1) {
    for (let v = 0; v < vLimit; v += 1)
      placeLanding(ctx, input, t.lx + fx * u + tx * v, t.landY, t.lz + fz * u + tz * v);
  }
  emitRun(ctx, input, t.s2x, t.s2z, t.landY + 1, t.secondSteps, t.exitFacing, !t.uTurn);
};

const pushRunSpan = (
  out: IntVec3[],
  [ox, oz, yStart, yStep]: readonly [number, number, number, number],
  dir: CardinalFacing,
  width: number,
  [fromStep, toStep]: readonly [number, number],
  widthDir: CardinalFacing = RIGHT_DIR[dir],
): void => {
  const [fx, fz] = DIR[dir];
  const [rx, rz] = DIR[widthDir];
  for (let i = fromStep; i <= toStep; i += 1) {
    for (let w = 0; w < width; w += 1) {
      out.push([ox + fx * i + rx * w, yStart + yStep * (i - fromStep), oz + fz * i + rz * w]);
    }
  }
};

const computeSpiralGeometry = (
  input: Pick<StaircaseInput, 'at' | 'yFrom' | 'yTo' | 'facing'>,
  rise: number,
): StaircaseGeometry => {
  const [cx, cz] = input.at;
  const start = spiralStartOffset(input.facing);
  const stepCells: IntVec3[] = [];
  for (let y = input.yFrom + 1; y <= input.yTo; y += 1) stepCells.push([cx, y, cz]);
  for (let i = 0; i < rise; i += 1) {
    const [dx, dz] = SPIRAL_RING[(start + i) % SPIRAL_RING.length]!;
    stepCells.push([cx + dx, input.yFrom + 1 + i, cz + dz]);
  }
  const [dx0, dz0, d0] = SPIRAL_RING[start]!;
  const [entryCells, exitCells]: [IntVec3[], IntVec3[]] = [[], []];
  pushRunSpan(entryCells, [cx + dx0, cz + dz0, input.yFrom + 1, 0], OPPOSITE[d0!], 1, [1, 2]);
  const topIdx = (start + rise - 1) % SPIRAL_RING.length;
  const [dxl, dzl, dl] = SPIRAL_RING[topIdx]!;
  const exitFacing = dl ?? SPIRAL_RING[(topIdx + 1) % SPIRAL_RING.length]![2]!;
  pushRunSpan(exitCells, [cx + dxl, cz + dzl, input.yTo + 1, 0], exitFacing, 1, [1, 2]);
  return { exitFacing, stepCells, entryCells, exitCells };
};

export const computeStaircaseGeometry = (
  input: Pick<StaircaseInput, 'style' | 'at' | 'yFrom' | 'yTo' | 'facing' | 'width'>,
): StaircaseGeometry => {
  const rise = input.yTo - input.yFrom;
  if (input.style === 'spiral') return computeSpiralGeometry(input, rise);
  const [stepCells, entryCells, exitCells]: [IntVec3[], IntVec3[], IntVec3[]] = [[], [], []];
  const [sx, sz] = input.at;
  const [fx, fz] = DIR[input.facing];
  pushRunSpan(
    entryCells,
    [sx, sz, input.yFrom + 1, 0],
    OPPOSITE[input.facing],
    input.width,
    [1, 2],
    RIGHT_DIR[input.facing],
  );
  if (input.style === 'straight') {
    pushRunSpan(stepCells, [sx, sz, input.yFrom + 1, 1], input.facing, input.width, [0, rise - 1]);
    pushRunSpan(
      exitCells,
      [sx + fx * (rise - 1), sz + fz * (rise - 1), input.yTo + 1, 0],
      input.facing,
      input.width,
      [1, 2],
    );
    return { exitFacing: input.facing, stepCells, entryCells, exitCells };
  }
  const t = computeTurnedLayout(input, rise);
  pushRunSpan(stepCells, [sx, sz, input.yFrom + 1, 1], input.facing, input.width, [
    0,
    t.firstSteps - 1,
  ]);
  const [tx, tz] = DIR[t.turn];
  for (let u = 0; u < input.width; u += 1) {
    for (let v = 0; v < (t.uTurn ? input.width * 2 : input.width); v += 1) {
      stepCells.push([t.lx + fx * u + tx * v, t.landY, t.lz + fz * u + tz * v]);
    }
  }
  pushRunSpan(stepCells, [t.s2x, t.s2z, t.landY + 1, 1], t.exitFacing, input.width, [
    0,
    t.secondSteps - 1,
  ]);
  const [ex, ez] = DIR[t.exitFacing];
  const topOx = t.secondSteps > 0 ? t.s2x + ex * (t.secondSteps - 1) : t.lx;
  const topOz = t.secondSteps > 0 ? t.s2z + ez * (t.secondSteps - 1) : t.lz;
  pushRunSpan(exitCells, [topOx, topOz, input.yTo + 1, 0], t.exitFacing, input.width, [1, 2]);
  return { exitFacing: t.exitFacing, stepCells, entryCells, exitCells };
};

export const emitStaircase = (ctx: StairEvalContext, input: StaircaseInput): void => {
  if (input.headroom < 2 || input.yTo <= input.yFrom) {
    ctx.fail('structure.invalid-stair', 'Staircase requires headroom >= 2 and yTo > yFrom');
  }
  const rise = input.yTo - input.yFrom;
  if (input.style === 'spiral') emitSpiral(ctx, input, rise);
  else if (input.style === 'straight') {
    emitRun(ctx, input, input.at[0], input.at[1], input.yFrom + 1, rise, input.facing);
  } else emitTurnedStaircase(ctx, input, rise);
  const geom = computeStaircaseGeometry(input);
  assertApproachCellsValid(ctx, input, geom.entryCells, 'entry');
  assertApproachCellsValid(ctx, input, geom.exitCells, 'exit');
};

const computePtsBounds = (pts: readonly IntVec3[]) => {
  if (pts.length === 0) return { minX: 0, maxX: 0, minY: 0, minZ: 0, maxZ: 0 };
  let [minX, maxX, minY, minZ, maxZ] = [pts[0]![0], pts[0]![0], pts[0]![1], pts[0]![2], pts[0]![2]];
  for (const [x, y, z] of pts) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  return { minX, maxX, minY, minZ, maxZ };
};

type Ev2 = (v: readonly [string | number, string | number]) => IntVec2;
type Ev3 = (v: readonly [string | number, string | number, string | number]) => IntVec3;
type EvS = (s: string | number) => number;

const alignAxis = (min: number, max: number, span: number, lo: boolean, hi: boolean, off: number) =>
  (lo ? min : hi ? max - span + 1 : Math.floor((min + max - span + 1) / 2)) + off;

export const computeAnchoredOffset = (
  room: StructureRoomMeta,
  pts: readonly IntVec3[],
  anchor: CardinalFacing | 'nw' | 'ne' | 'sw' | 'se' | 'center',
  offset: IntVec2,
): IntVec3 => {
  const [ix0, ix1, iz0, iz1] = [room.from[0] + 1, room.to[0] - 1, room.from[2] + 1, room.to[2] - 1];
  const { minX, maxX, minY, minZ, maxZ } = computePtsBounds(pts);
  const wEdge = anchor === 'nw' || anchor === 'sw' || anchor === 'west';
  const eEdge = anchor === 'ne' || anchor === 'se' || anchor === 'east';
  const nEdge = anchor === 'nw' || anchor === 'ne' || anchor === 'north';
  const sEdge = anchor === 'sw' || anchor === 'se' || anchor === 'south';
  const ax = alignAxis(ix0, ix1, maxX - minX + 1, wEdge, eEdge, offset[0]);
  const az = alignAxis(iz0, iz1, maxZ - minZ + 1, nEdge, sEdge, offset[1]);
  return [ax - minX, room.from[1] + 1 - minY, az - minZ];
};

const addLayerPts = (
  op: Extract<StructureOp, { op: 'layer' }>,
  evalV2: Ev2,
  evalS: EvS,
  rotPt: (pt: IntVec3) => IntVec3,
  coords: IntVec3[],
): void => {
  const [ox, oz] = evalV2(op.origin);
  const ly = evalS(op.y);
  for (let r = 0; r < op.rows.length; r += 1) {
    const row = op.rows[r]!;
    for (let c = 0; c < row.length; c += 1) {
      if (row[c] !== '.' && row[c] !== ' ') coords.push(rotPt([ox + c, ly, oz + r]));
    }
  }
};

const walkPrefabOp = (
  ch: StructureOp,
  evalV2: Ev2,
  evalV3: Ev3,
  evalS: EvS,
  rotPt: (pt: IntVec3) => IntVec3,
  coords: IntVec3[],
): void => {
  if (ch.op === 'set') coords.push(rotPt(evalV3(ch.at)));
  else if (ch.op === 'layer') addLayerPts(ch, evalV2, evalS, rotPt, coords);
  else if ('from' in ch && 'to' in ch && ch.from && ch.to) {
    coords.push(rotPt(evalV3(ch.from)), rotPt(evalV3(ch.to)));
  } else if ('ops' in ch)
    ch.ops.forEach((n) => walkPrefabOp(n, evalV2, evalV3, evalS, rotPt, coords));
};

export const collectPrefabLocalBounds = (
  ops: readonly StructureOp[],
  rotate: BlockRotation,
  evalV2: Ev2,
  evalV3: Ev3,
  evalS: EvS,
): readonly IntVec3[] => {
  const coords: IntVec3[] = [];
  const rotPt = ([x, y, z]: IntVec3): IntVec3 =>
    rotate === 90
      ? [-z, y, x]
      : rotate === 180
        ? [-x, y, -z]
        : rotate === 270
          ? [z, y, -x]
          : [x, y, z];
  ops.forEach((op) => walkPrefabOp(op, evalV2, evalV3, evalS, rotPt, coords));
  return coords;
};
