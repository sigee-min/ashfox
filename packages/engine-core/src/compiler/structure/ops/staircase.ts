import { type IntVec2 } from '../../../project/structure/contract';
import { type StructureOpeningMeta } from '../contract';
import { type PaletteResolution } from './evalState';
import { type BlockState } from '../../../project/structure/block';
import type { CardinalFacing, IntVec3, StairStyle } from '../../../project/structure/contract';
import { withBlockProperties } from '../../../project/structure/state';
import type { StructureRoomMeta } from '../contract';
import { bodyObstruction } from '../meta/physics';
import {
  CARDINAL_OFFSETS,
  isOctagonOutside,
  isOctagonPerimeter,
  OPPOSITE,
  TURN_LEFT,
  TURN_RIGHT,
} from '../spatial';
import { type BlockDescriptor } from '../tiles';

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

export const emitStaircase = (ctx: StairEvalContext, input: StaircaseInput) => {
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
