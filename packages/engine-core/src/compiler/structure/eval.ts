import type { StructureCatalog } from './tiles/catalog';
import { voxelAt } from './gridQuery';
import { bodyObstruction, evaluationBlockAt, hasStandSupport } from './meta/blockPhysics';
import { evaluateScalarInt } from '../../project/structure/expr';
import type { StructureOp, StructureSourceUnit } from '../../project/structure/contract';
import { readonlyCache } from '../../readonlyBuffer';
import { deepFreeze } from '../../immutable';
import {
  buildCustomPlacementsFromTags,
  parseFacingOf,
  verifyReachableHygiene,
} from './ops/hygiene';
import type { EvaluatedStructureResult, StructureRoomMeta, StructureStairMeta } from './contract';
import { finalizeEvaluatedGrid } from './ops/jigsaw';
import { compileEvaluatedInteriors } from './interior/compile';
import { createOpContext, type StructureOpContext, type StructureOpHandler } from './ops/opContext';
import { isOctagonOutside, isOctagonPerimeter } from './ops/octagon';
import { ARCH_OP_HANDLERS, getStairMetas } from './ops/opsArch';
import { TRANSFORM_OP_HANDLERS } from './ops/opsTransform';
import { TREE_OP_HANDLERS } from './ops/opsTree';
import { VOXEL_OP_HANDLERS } from './ops/opsVoxel';
import { resolveOpeningConnections, resolveRoomEnclosure, solveBlockConnections } from './solver';
import { resolveStructureUnitDesigns, type ResolvedStructureDesigns } from './designResolve';
import { buildTreeHierarchy } from '../tree/treeHierarchy';
import { IDENTITY_FRAME, createEvalState, failEval, type EvalState } from './weather/weathering';

const STRUCTURE_OP_HANDLERS: Readonly<Record<StructureOp['op'], StructureOpHandler>> =
  Object.freeze({
    ...VOXEL_OP_HANDLERS,
    ...ARCH_OP_HANDLERS,
    ...TRANSFORM_OP_HANDLERS,
    ...TREE_OP_HANDLERS,
  });

const dispatchOp = (ctx: StructureOpContext, op: StructureOp): void => {
  STRUCTURE_OP_HANDLERS[op.op](ctx, op);
};

const isInsideRoomXZ = (room: StructureRoomMeta, x: number, z: number): boolean =>
  x > room.from[0] &&
  x < room.to[0] &&
  z > room.from[2] &&
  z < room.to[2] &&
  (room.shape !== 'octagon' ||
    (!isOctagonOutside(x, z, room.from, room.to) && !isOctagonPerimeter(x, z, room.from, room.to)));

const assertExitCellValid = (
  rootPath: string,
  state: EvalState,
  upperRooms: readonly StructureRoomMeta[],
  yTo: number,
  [tx, ty, tz]: readonly [number, number, number],
): void => {
  const [w, h, d] = state.size;
  if (tx < 0 || tx >= w || ty < 1 || ty + 1 >= h || tz < 0 || tz >= d) {
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) out of bounds`,
    );
  }
  if (!upperRooms.some((r) => isInsideRoomXZ(r, tx, tz))) {
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) outside upper room interior bounds (${upperRooms.map((r) => r.name).join(', ')})`,
    );
  }
  const feet = evaluationBlockAt(state, tx, ty, tz);
  if (!hasStandSupport(evaluationBlockAt(state, tx, yTo, tz), feet)) {
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) missing floor below at y=${yTo}`,
    );
  }
  const obstruction = bodyObstruction(feet, evaluationBlockAt(state, tx, ty + 1, tz));
  if (obstruction !== undefined) {
    const blk = state.states[voxelAt(state, tx, ty + obstruction, tz)]!;
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) headroom blocked by ${blk.block}`,
    );
  }
};

const validateUpperStairExits = (
  rootPath: string,
  state: EvalState,
  rooms: readonly StructureRoomMeta[],
  stairs: readonly StructureStairMeta[],
): void => {
  for (const stair of stairs) {
    const upperRooms = rooms.filter((r) => r.from[1] <= stair.yTo && r.to[1] > stair.yTo);
    if (upperRooms.length === 0) continue;
    for (const cell of stair.exitCells)
      assertExitCellValid(rootPath, state, upperRooms, stair.yTo, cell);
  }
};

const selectStyle = (state: EvalState, file: string, ref: string) => {
  const [alias, id] = ref.split('.');
  const imp = state.units.get(file)!.imports.find((i) => i.alias === alias);
  const record = imp && state.units.get(state.relative(file, imp.path))?.records?.[id!];
  if (!imp || record?.schema !== 'structure_style')
    return failEval(file, 'structure.unknown-style', 'Unknown structure style ' + ref);
  state.usedImports.get(file)?.add(imp.alias);
  return record.value;
};
const collectProtectedAir = (state: EvalState): readonly number[] => {
  const out: number[] = [];
  for (let i = 0; i < state.voxels.length; i += 1) {
    if (state.carvedAir[i] || state.protectedAir[i]) out.push(i);
  }
  return out;
};

const attachGridExtras = (
  baseGrid: EvaluatedStructureResult['grid'],
  stairs: readonly StructureStairMeta[],
  state: EvalState,
  originY: number,
  root: StructureSourceUnit,
): EvaluatedStructureResult['grid'] => {
  const {
    intentionalBreaches: breaches,
    chimneyTops,
    catalog,
    nbtSuspensions,
    crownLobes,
    treeLimbs,
  } = state;
  const hasTreeGeom = treeLimbs.length > 0 || crownLobes.length > 0;
  const treeHierarchy = hasTreeGeom
    ? buildTreeHierarchy(state.seed, treeLimbs, crownLobes)
    : undefined;
  const protectedAirIndices = hasTreeGeom ? collectProtectedAir(state) : [];
  return {
    ...baseGrid,
    ...(nbtSuspensions.length ? { nbtSuspensions } : {}),
    ...(originY < 0 ? { originY } : {}),
    ...(catalog.building(root.traits.tags).policy?.stamp === 'tree'
      ? { auditProfile: 'tree' as const }
      : {}),
    ...(stairs.length > 0 ? { stairs } : {}),
    ...(breaches.length > 0 ? { intentionalBreaches: breaches } : {}),
    ...(chimneyTops.length > 0 ? { chimneyTops } : {}),
    ...(crownLobes.length > 0 ? { crownLobes } : {}),
    ...(treeHierarchy ? { treeHierarchy } : {}),
    ...(protectedAirIndices.length > 0 ? { protectedAirIndices } : {}),
  };
};

const scanMinOriginY = (root: StructureSourceUnit, rootPath: string): number => {
  let minY = root.originY ?? 0;
  for (const op of root.ops) {
    if (op.op === 'floor') {
      const y = evaluateScalarInt(op.y, root.params, rootPath);
      if (y < minY) minY = y;
    }
  }
  return minY;
};

const finalizeEvalResult = (
  rootPath: string,
  root: StructureSourceUnit,
  state: EvalState,
  originY: number,
): EvaluatedStructureResult => {
  const { catalog, voxels, states, stateToIdx, size } = state;
  solveBlockConnections(catalog.blocks, voxels, states, stateToIdx, size);
  const rooms = resolveRoomEnclosure([...state.rooms.values()], state.voxels, state.size);
  const openings = resolveOpeningConnections(state.openingPlan.committed, rooms);
  const stairs = getStairMetas(state);
  validateUpperStairExits(rootPath, state, rooms, stairs);
  const interiors =
    state.interiorSpecs.length > 0
      ? compileEvaluatedInteriors(state, state.interiorSpecs, rooms, openings, stairs)
      : [];
  verifyReachableHygiene(
    rootPath,
    state.units,
    state.relative,
    state.usedImports,
    state.usedPaletteKeys,
    state.usedPrefabs,
    failEval,
  );
  const placements = buildCustomPlacementsFromTags(
    state.size,
    state.voxels,
    state.states,
    state.customTags,
    parseFacingOf,
  );
  const baseGrid = finalizeEvaluatedGrid(
    root,
    state.size,
    state.voxels,
    state.states,
    state.customTags,
    state.floors,
    rooms,
    openings,
    state.sockets,
    catalog.trim,
    state.hasRoofTrim,
    state.roofCount,
    state.dormerCount,
    state.chimneyCount,
    state.stats,
    placements,
    interiors.length > 0 ? interiors : undefined,
  );
  const grid = attachGridExtras(baseGrid, stairs, state, originY, root);
  return {
    unit: root,
    grid,
    prefabUses: state.prefabUses,
  };
};

export const evaluateStructure = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, specifier: string) => string,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): EvaluatedStructureResult => {
  const cache = readonlyCache(evaluatedGridCache, (result) => [result.grid.voxels]);
  const cached = cache.get(rootPath);
  if (cached) return cached;
  const resolved = resolveStructureUnitDesigns(units, relative);
  const result = evaluateResolvedStructure(
    catalog,
    rootPath,
    resolved,
    relative,
    evaluatedGridCache,
  );
  if (evaluatedGridCache) cache.set(rootPath, deepFreeze(result));
  return result;
};

export const evaluateResolvedStructure = (
  catalog: StructureCatalog,
  rootPath: string,
  { units: resolvedUnits, usedImports: designUsedImports }: ResolvedStructureDesigns,
  relative: (owner: string, specifier: string) => string,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
): EvaluatedStructureResult => {
  const root = resolvedUnits.get(rootPath)!;
  const originY = scanMinOriginY(root, rootPath);
  const state = createEvalState(
    catalog,
    rootPath,
    resolvedUnits,
    relative,
    evaluatedGridCache,
    originY,
  );
  for (const [owner, aliases] of designUsedImports) {
    const target = state.usedImports.get(owner);
    if (target) for (const a of aliases) target.add(a);
  }
  if (root.style) {
    const style = selectStyle(state, rootPath, root.style);
    state.catalog = {
      ...catalog,
      defaultInterior: style.architecture,
      trim: { ...catalog.trim, defaultArch: style.trim_profile },
    };
  }
  const rootFrame =
    originY < 0 ? { ...IDENTITY_FRAME, offset: [0, -originY, 0] as const } : IDENTITY_FRAME;
  const rootCtx = createOpContext(state, rootPath, rootFrame, 0, dispatchOp);
  for (const op of root.ops) rootCtx.evalOp(op);
  return finalizeEvalResult(rootPath, root, state, originY);
};
