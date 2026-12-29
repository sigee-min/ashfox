import {
  buildWallFrame,
  doorHinge,
  inferCorbelStair,
  type WallOrientation,
  type WallFrame,
} from './massing';
import type {
  BayGlazingFootprint,
  BlockCatalog,
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../contract';
import type { PorchSpec, FacadeOpeningSpec, IntVec3 } from '../../../project/structure/contract';
import { type BlockState } from '../../../project/structure/block';
import { mirrorHinge, withBlockProperties } from '../../../project/structure/state';
import { OPPOSITE } from '../spatial';
import { defaultBlock, resolveGridState } from '../tiles';
import type { OpeningDelta, PaletteResolution } from './evalState';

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
      putResolvedFacade(ctx, cx, yTop + 1, cz, porch.canopy ?? porch.floor);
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

const horizontal = (ctx: FacadeEvalContext, state: BlockState): BlockState =>
  state.axis || ctx.blocks.get(state.block)?.value.pillar
    ? { ...state, axis: ctx.wall === 'east' || ctx.wall === 'west' ? 'z' : 'x' }
    : state;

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
        : horizontal(ctx, h.state);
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

const emitLintel = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u0: number,
  u1: number,
  yTop: number,
  lintel: string | undefined,
  depth: number,
): void => {
  if (!lintel || yTop > ctx.room.to[1]) return;
  for (let u = u0 - 1; u <= u1 + 1; u += 1) {
    if (u < -1 || u > frame.spanLen) continue;
    const [bx, bz] = frame.cellAt(u, depth);
    const res = ctx.resolve(lintel, ctx.ownerPath, [bx, yTop, bz]);
    ctx.put(bx, yTop, bz, horizontal(ctx, res.state), res.assetAlias);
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
  emitLintel(ctx, frame, u0, u1, y1 + 1, spec.lintel, 1);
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
  emitLintel(ctx, frame, u0, u0 + spec.width - 1, y1 + 1, spec.lintel, spec.recess ? 0 : 1);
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
): boolean => {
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
    // The glass slot can include partial infill. It stays in the mesh alongside
    // the pane, while an opaque block closes the opening completely.
    const { descriptor } = resolveGridState(ctx.blocks, res.state);
    return res.assetAlias === null && descriptor.shape !== 'air' && !descriptor.solidOpaque;
  }
  return false;
};

const emitSingleOpening = (
  ctx: FacadeEvalContext,
  frame: WallFrame,
  u0: number,
  y0: number,
  spec: FacadeOpeningSpec,
): StructureOpeningMeta['glazingFootprint'] => {
  const y1 = y0 + spec.height - 1;
  if (spec.kind === 'bay_window' || spec.kind === 'arcade') {
    const glazing =
      spec.kind === 'bay_window' ? emitBayWindow(ctx, frame, u0, y0, y1, spec) : undefined;
    if (spec.kind === 'arcade') emitArcadeOpening(ctx, frame, u0, y0, y1, spec);
    emitShuttersAndFrame(ctx, frame, u0, y0, y1, spec);
    return glazing;
  }
  let glazed = false;
  for (let col = 0; col < spec.width; col += 1) {
    const [wx, wz] = frame.cellAt(u0 + col, 0);
    for (let y = y0; y <= y1; y += 1)
      if (placeOpeningCell(ctx, wx, y, wz, y0, col, spec)) glazed = true;
  }
  emitSillAndLintel(ctx, frame, u0, y0, y1, spec);
  emitShuttersAndFrame(ctx, frame, u0, y0, y1, spec);
  if (spec.kind === 'door' && spec.porch)
    emitPorchStructure(ctx, frame, u0, y0, y1, spec.width, spec.porch);
  return glazed ? 'flat' : undefined;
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
    side: ctx.wall,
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

export const stageFacadeTarget = (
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
