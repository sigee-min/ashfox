import type { BlockState } from '../../../project/structure/block';
import { bodyObstruction } from '../meta/blockPhysics';
import type { BlockDescriptor } from '../tiles/blocks';
import type {
  CardinalFacing,
  IntVec2,
  IntVec3,
  StairStyle,
} from '../../../project/structure/contract';
import { withBlockProperties } from '../../../project/structure/state';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import { CARDINAL_OFFSETS, OPPOSITE, TURN_LEFT, TURN_RIGHT } from '../gridQuery';
import { isOctagonOutside, isOctagonPerimeter } from './octagon';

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
  readonly resolve: (
    keyOrState: string,
    ownerPath: string,
    pos: IntVec3,
  ) => { readonly state: BlockState; readonly assetAlias: string | null };
  readonly fail: (code: string, message: string) => never;
}

export interface StaircaseGeometry {
  readonly exitFacing: CardinalFacing;
  readonly stepCells: readonly IntVec3[];
  readonly entryCells: readonly IntVec3[];
  readonly exitCells: readonly IntVec3[];
  readonly railCells: readonly IntVec3[];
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
  if (x < 0 || x >= w || y < 0 || (checkBody ? y + 1 >= h : y >= h) || z < 0 || z >= d) {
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
  const op = hitOp(y) ?? (checkBody ? hitOp(y + 1) : undefined);
  if (op) ctx.fail(code, `${label} (${x}, ${y}, ${z}) blocks opening in ${op.room}`);
  if (!checkBody) return;
  if (bodyObstruction(ctx.blockAt(x, y, z), ctx.blockAt(x, y + 1, z)) !== undefined) {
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

const placeRail = (ctx: StairEvalContext, rail: string, cell: IntVec3): boolean => {
  const [w, h, d] = ctx.size;
  const [x, y, z] = cell;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  if (ctx.room && isOutsideRoomInterior(ctx.room, x, z)) return false;
  if (ctx.blockAt(x, y, z)) return false;
  const res = ctx.resolve(rail, ctx.ownerPath, cell);
  ctx.put(x, y, z, res.state, res.assetAlias);
  return true;
};

const placeStringerSupport = (
  ctx: StairEvalContext,
  input: StaircaseInput,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
): void => {
  if (y <= input.yFrom + 1 || ctx.blockAt(x, y - 1, z)) return;
  const res = ctx.resolve(input.stair, ctx.ownerPath, [x, y - 1, z]);
  ctx.put(
    x,
    y - 1,
    z,
    withBlockProperties(res.state, { facing: OPPOSITE[facing], half: 'top' }),
    res.assetAlias,
  );
};

type StairPlan = Pick<
  StaircaseInput,
  'style' | 'at' | 'yFrom' | 'yTo' | 'facing' | 'width' | 'mirrored'
>;
const lateral = (input: StairPlan, dir: CardinalFacing) =>
  (input.mirrored ? TURN_LEFT : TURN_RIGHT)[dir];

interface StairVisitor {
  readonly step: (x: number, y: number, z: number, facing: CardinalFacing) => void;
  readonly landing: (x: number, y: number, z: number) => void;
  readonly rail?: (cell: IntVec3) => void;
}

// Keep palette insertion order stable by visiting each tread before its rails.
const visitRun = (
  visit: StairVisitor,
  input: StairPlan,
  sx: number,
  sz: number,
  yStart: number,
  steps: number,
  facing: CardinalFacing,
): void => {
  const [fx, fz] = CARDINAL_OFFSETS[facing];
  const [rx, rz] = CARDINAL_OFFSETS[lateral(input, facing)];
  for (let i = 0; i < steps; i += 1) {
    const x = sx + fx * i;
    const y = yStart + i;
    const z = sz + fz * i;
    for (let w = 0; w < input.width; w += 1) {
      visit.step(x + rx * w, y, z + rz * w, facing);
    }
    visit.rail?.([x - rx, y, z - rz]);
    visit.rail?.([x - rx, y + 1, z - rz]);
    if (input.style === 'u_turn') continue;
    visit.rail?.([x + rx * input.width, y, z + rz * input.width]);
    visit.rail?.([x + rx * input.width, y + 1, z + rz * input.width]);
  }
};

// Each pair advances from a side midpoint to its corner, turning on the corner tread.
const spiralTread = (input: StairPlan, i: number) => {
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

const visitSpiral = (
  input: StairPlan,
  post: (x: number, y: number, z: number) => void,
  step: StairVisitor['step'],
) => {
  const [cx, cz] = input.at;
  for (let y = input.yFrom + 1; y <= input.yTo; y++) post(cx, y, cz);
  for (let i = 0; i < input.yTo - input.yFrom; i++) {
    const { x, z, facing } = spiralTread(input, i);
    step(x, input.yFrom + 1 + i, z, facing);
  }
};

const emitSpiral = (ctx: StairEvalContext, input: StaircaseInput): void => {
  visitSpiral(
    input,
    (cx, y, cz) => {
      const postKey = input.rail ?? input.landing ?? input.stair;
      const post = ctx.resolve(postKey, ctx.ownerPath, [cx, y, cz]);
      assertCellValid(ctx, cx, y, cz);
      ctx.put(cx, y, cz, post.state, post.assetAlias);
    },
    (x, y, z, dir) => {
      placeStep(ctx, input, x, y, z, dir);
      if ((y - input.yFrom) % 2 === 0) placeStringerSupport(ctx, input, x, y, z, dir);
    },
  );
};

const computeTurnedLayout = (input: StairPlan, rise: number) => {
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

const visitFlights = (visit: StairVisitor, input: StairPlan): void => {
  const rise = input.yTo - input.yFrom;
  if (input.style === 'straight') {
    visitRun(visit, input, input.at[0], input.at[1], input.yFrom + 1, rise, input.facing);
    return;
  }
  const t = computeTurnedLayout(input, rise);
  visitRun(visit, input, input.at[0], input.at[1], input.yFrom + 1, t.firstSteps, input.facing);
  const [fx, fz] = CARDINAL_OFFSETS[input.facing];
  const [tx, tz] = CARDINAL_OFFSETS[t.turn];
  const vLimit = t.uTurn ? input.width * 2 : input.width;
  for (let u = 0; u < input.width; u += 1) {
    for (let v = 0; v < vLimit; v += 1)
      visit.landing(t.lx + fx * u + tx * v, t.landY, t.lz + fz * u + tz * v);
  }
  visitRun(visit, input, t.s2x, t.s2z, t.landY + 1, t.secondSteps, t.exitFacing);
};

type StairFootprint = Omit<StaircaseGeometry, 'railCells'>;

const flightEnds = (input: StairPlan) => {
  const rise = input.yTo - input.yFrom;
  if (input.style === 'spiral')
    return { bottom: spiralTread(input, 0), top: spiralTread(input, rise - 1), width: 1 };
  const [x, z] = input.at;
  const bottom = { x, z, facing: input.facing };
  const width = input.width;
  if (input.style === 'straight') {
    const [fx, fz] = CARDINAL_OFFSETS[input.facing];
    return {
      bottom,
      width,
      top: { x: x + fx * (rise - 1), z: z + fz * (rise - 1), facing: input.facing },
    };
  }
  const t = computeTurnedLayout(input, rise);
  const [ex, ez] = CARDINAL_OFFSETS[t.exitFacing];
  return {
    bottom,
    width,
    top: {
      x: t.secondSteps > 0 ? t.s2x + ex * (t.secondSteps - 1) : t.lx,
      z: t.secondSteps > 0 ? t.s2z + ez * (t.secondSteps - 1) : t.lz,
      facing: t.exitFacing,
    },
  };
};

const approach = (
  ctx: StairEvalContext,
  input: StairPlan,
  end: ReturnType<typeof flightEnds>['top'],
  width: number,
  kind: 'entry' | 'exit',
) => {
  const entry = kind === 'entry';
  const [fx, fz] = CARDINAL_OFFSETS[entry ? OPPOSITE[end.facing] : end.facing];
  const [rx, rz] = CARDINAL_OFFSETS[lateral(input, end.facing)];
  const y = (entry ? input.yFrom : input.yTo) + 1;
  const cells: IntVec3[] = [];
  for (let i = 1; i <= 2; i++) {
    for (let w = 0; w < width; w++) {
      const x = end.x + fx * i + rx * w;
      const z = end.z + fz * i + rz * w;
      if (x < 0 || x >= ctx.size[0] || z < 0 || z >= ctx.size[2]) {
        ctx.fail(
          `structure.stair-${kind}-blocked`,
          `Stair ${kind} (${x}, ${y}, ${z}) out of grid bounds`,
        );
      }
      cells.push([x, y, z]);
    }
  }
  return cells;
};

const computeFootprint = (ctx: StairEvalContext, input: StairPlan): StairFootprint => {
  const { bottom, top, width } = flightEnds(input);
  const entryCells = approach(ctx, input, bottom, width, 'entry');
  const exitCells = approach(ctx, input, top, width, 'exit');
  const rise = input.yTo - input.yFrom;
  const landingRows = input.style === 'u_turn' ? 2 : input.style === 'l_turn' ? 1 : 0;
  ctx.reserve(rise * (input.style === 'spiral' ? 2 : width) + landingRows * width * width);
  const stepCells: IntVec3[] = [];
  const collect = (x: number, y: number, z: number) => {
    stepCells.push([x, y, z]);
  };
  if (input.style === 'spiral') visitSpiral(input, collect, collect);
  else visitFlights({ step: collect, landing: collect }, input);
  return { stepCells, entryCells, exitCells, exitFacing: top.facing };
};

const createRailVisitor = (
  plan: StairFootprint,
  placed: IntVec3[],
  ctx: StairEvalContext,
  rail: string,
) => {
  const blocked = new Set(
    [...plan.stepCells, ...plan.entryCells, ...plan.exitCells].map((cell) => cell.join(',')),
  );
  return (cell: IntVec3): void => {
    const key = cell.join(',');
    if (blocked.has(key)) return;
    blocked.add(key);
    if (placeRail(ctx, rail, cell)) placed.push(cell);
  };
};

export const emitStaircase = (ctx: StairEvalContext, input: StaircaseInput): StaircaseGeometry => {
  if (input.headroom < 2 || input.yTo <= input.yFrom) {
    ctx.fail('structure.invalid-stair', 'Staircase requires headroom >= 2 and yTo > yFrom');
  }
  // The exit needs two walkable blocks above the last tread.
  if (
    !Number.isSafeInteger(input.yFrom) ||
    !Number.isSafeInteger(input.yTo) ||
    input.yFrom < 0 ||
    input.yTo >= ctx.size[1]
  ) {
    ctx.fail('structure.invalid-stair', 'Translated staircase height out of grid bounds');
  }
  if (input.yTo + 2 >= ctx.size[1])
    ctx.fail('structure.stair-exit-blocked', 'Stair top exit out of grid bounds');
  const plan = computeFootprint(ctx, input);
  const railCells: IntVec3[] = [];
  const { rail } = input;
  if (input.style === 'spiral') emitSpiral(ctx, input);
  else
    visitFlights(
      {
        step: (x, y, z, facing) => {
          placeStep(ctx, input, x, y, z, facing);
          placeStringerSupport(ctx, input, x, y, z, facing);
        },
        landing: (x, y, z) => placeLanding(ctx, input, x, y, z),
        rail: rail ? createRailVisitor(plan, railCells, ctx, rail) : undefined,
      },
      input,
    );
  assertApproachCellsValid(ctx, input, plan.entryCells, 'entry');
  assertApproachCellsValid(ctx, input, plan.exitCells, 'exit');
  return { ...plan, railCells };
};
