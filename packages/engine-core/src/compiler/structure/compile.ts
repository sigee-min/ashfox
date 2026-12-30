import { readCell } from './bricks';
import { compilePanels } from './panels';
import { mergeInteriorHooks } from './interior/hooksBridge';
import { buildStructureLodLevels } from './mesh/lod';
import type { HooksDocument } from '../../hooks/contract';
import { emptyHooksDocument } from '../../hooks/resolve';
import { deepFreeze } from '../../immutable';
import type { CompiledModel } from '../../model/compiled';
import type { ProjectDocument } from '../../model/document';
import { sealCanonicalBoneFrame, type BoneNode, type SceneNode } from '../../model/scene';
import type { TextureAsset } from '../../model/texture';
import { createProjectDocument } from '../../project/create';
import { readProvenanceEntry, writeProvenanceEntry } from '../../project/source/cache';
import {
  StructureInputError,
  type ResolvedStructureUnit,
  type StructureOp,
  type StructureParamValue,
  type StructureSourceUnit,
} from '../../project/structure/contract';
import type { SourceSpan } from '../../project/source/contract';
import { evaluateScalarExpr, evaluateScalarInt } from '../../project/structure/expr';
import { publishReadonly, readonlyCache } from '../../readonlyBuffer';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import { buildAssetProfile, createPropMeasure } from '../assets/assetProfile';
import type { AssetProfile } from '../assets/contract';
import type {
  EvaluatedStructureResult,
  StructureAuditEvaluator,
  StructureFloorMeta,
  StructureGrid,
  StructureProduct,
  StructureRoomMeta,
  StructureStairMeta,
} from './contract';
import {
  resolveStructureUnitDesigns,
  type Designs,
  type Relative,
  type ResolvedStructureDesigns,
} from './designResolve';
import { compileEvaluatedInteriors } from './interior/compile';
import { resolveRoomBoundaries, resolveRoomGeometry } from './interior/roomRecords';
import { structureFault, type StructureFault } from './interior/bearing';
import { buildStructureBakedMesh } from './mesh/greedyMesh';
import { computeStructureLighting } from './mesh/lighting';
import { bodyObstruction, evaluationBlockAt, hasStandSupport } from './meta/physics';
import { buildPlayableStructureMeta } from './meta/playable';
import { ARCH_OP_HANDLERS, getStairMetas } from './ops/archOps';
import {
  CORE_OP_HANDLERS,
  createOpContext,
  resolveAnchorPlacements,
  type StructureOpHandler,
} from './ops/coreOps';
import { createEvalState, finalizeEvaluatedGrid, type EvalState } from './ops/evalState';
import { verifyReachableHygiene } from './ops/hygiene';
import { IDENTITY_FRAME } from './ops/transform';
import { isRoomEnclosed, solveBlockConnections } from './solver';
import {
  failEval,
  classifyFootprintCell,
  resolveSocketAnchors,
  toStructureFrame,
  voxelAt,
} from './spatial';
import { describeBlockState, type StructureCatalog } from './tiles';

// --- Structure evaluation ---

const STRUCTURE_OP_HANDLERS: Readonly<Record<StructureOp['op'], StructureOpHandler>> =
  Object.freeze({
    ...CORE_OP_HANDLERS,
    ...ARCH_OP_HANDLERS,
  });

const dispatchOp: StructureOpHandler = (ctx, op) => STRUCTURE_OP_HANDLERS[op.op](ctx, op);

const assertExitCellValid = (
  rootPath: string,
  state: EvalState,
  upperRooms: readonly StructureRoomMeta[],
  yTo: number,
  [tx, ty, tz]: readonly [number, number, number],
): void => {
  const [w, h, d] = state.size;
  if (tx < 0 || tx >= w || ty < 1 || ty + 1 >= h || tz < 0 || tz >= d)
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) out of bounds`,
    );
  const inUpper = upperRooms.some(
    (r) =>
      tx > r.from[0] &&
      tx < r.to[0] &&
      tz > r.from[2] &&
      tz < r.to[2] &&
      (r.shape !== 'octagon' ||
        classifyFootprintCell(tx, tz, r.from, r.to, 'octagon') === 'interior'),
  );
  if (!inUpper)
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) outside upper room interior bounds (${upperRooms.map((r) => r.name).join(', ')})`,
    );
  const feet = evaluationBlockAt(state, tx, ty, tz);
  if (!hasStandSupport(evaluationBlockAt(state, tx, yTo, tz), feet))
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) missing floor below at y=${yTo}`,
    );
  const obs = bodyObstruction(feet, evaluationBlockAt(state, tx, ty + 1, tz));
  if (obs !== undefined)
    failEval(
      rootPath,
      'structure.stair-exit-blocked',
      `Stair top exit (${tx}, ${ty}, ${tz}) headroom blocked by ${state.states[voxelAt(state, tx, ty + obs, tz)]!.block}`,
    );
};

type ResolveStructureHooks = (
  grid: StructureGrid,
  placements: EvaluatedStructureResult['placedAnchors'],
) => HooksDocument | undefined;

const attachGridExtras = (
  baseGrid: StructureGrid,
  stairs: readonly StructureStairMeta[],
  state: EvalState,
  originY: number,
  tree: boolean,
  enclosure: StructureSourceUnit['enclosure'],
): StructureGrid => ({
  ...baseGrid,
  ...(state.nbtSuspensions.length ? { nbtSuspensions: state.nbtSuspensions } : {}),
  ...(originY < 0 ? { originY } : {}),
  ...(tree ? { auditProfile: 'tree' as const } : { enclosure: enclosure ?? 'enclosed' }),
  ...(stairs.length > 0 ? { stairs } : {}),
  ...(state.intentionalBreaches.length > 0
    ? { intentionalBreaches: state.intentionalBreaches }
    : {}),
  ...(state.shafts.length > 0 ? { chimneyTops: state.shafts.map((s) => s.top) } : {}),
});

const finalizeEvalResult = (
  rootPath: string,
  root: ResolvedStructureUnit,
  state: EvalState,
  originY: number,
  fail: (fault: StructureFault) => never,
): EvaluatedStructureResult => {
  const tree = state.catalog.building(root.traits.tags).policy?.stamp === 'tree';
  if (root.enclosure && tree)
    throw new StructureInputError({
      code: 'structure.enclosure',
      file: rootPath,
      pointer: 'enclosure',
      expected: 'tree without an enclosure declaration',
      actual: root.enclosure,
    });
  state.budget.admitMesh(state.voxels);
  solveBlockConnections(
    state.catalog.blocks,
    state.voxels,
    state.states,
    state.stateToIdx,
    state.size,
  );
  const rooms = [...state.rooms.values()].map((r) => ({
    ...r,
    enclosed:
      root.enclosure === 'open'
        ? r.kind !== 'courtyard'
        : isRoomEnclosed(r, state.voxels, state.size),
  }));
  const boundaries = resolveRoomBoundaries(rooms, state.openingPlan.committed);
  const stairs = getStairMetas(state);
  for (const stair of stairs) {
    const upperRooms = rooms.filter((r) => r.from[1] <= stair.yTo && r.to[1] > stair.yTo);
    if (upperRooms.length > 0)
      for (const cell of stair.exitCells)
        assertExitCellValid(rootPath, state, upperRooms, stair.yTo, cell);
  }
  const interiors =
    state.interiorSpecs.length > 0
      ? compileEvaluatedInteriors(state, state.interiorSpecs, rooms, boundaries.byRoom, stairs)
      : [];
  // Generated panels and lights bind exported capabilities without a schema reference in the source.
  for (const imp of root.imports)
    if (
      state.units
        .get(state.relative(rootPath, imp.path))
        ?.hooks.unit.schemas.some(
          (s) =>
            s.exported &&
            (s.capability?.kind === 'hinge' ||
              s.capability?.kind === 'slide' ||
              s.capability?.kind === 'ownership'),
        )
    )
      state.usedImports.get(rootPath)!.add(imp.alias);
  verifyReachableHygiene(state);
  const baseGrid = finalizeEvaluatedGrid(
    root,
    state,
    rooms,
    boundaries.parts.map(({ part }) => part),
    interiors.length > 0 ? interiors : undefined,
  );
  const grid = attachGridExtras(baseGrid, stairs, state, originY, tree, root.enclosure);
  const reach = state.catalog.supportReach(rootPath, root.support);
  const fault =
    grid.rooms.length || grid.enclosure === 'open'
      ? structureFault(grid, reach, state.shafts)
      : undefined;
  if (fault) fail(fault);
  return {
    unit: root,
    boundaries,
    grid,
    placedAnchors: resolveAnchorPlacements(state),
    prefabUses: state.prefabUses,
  };
};

const applyRootStyle = (state: EvalState, rootPath: string, styleRef: string): void => {
  const [alias] = styleRef.split('.');
  const imp = state.units.get(rootPath)!.imports.find((i) => i.alias === alias);
  const rec =
    imp && state.catalog.records.find('structure_style', { file: rootPath, id: styleRef });
  if (!imp || !rec)
    throw new StructureInputError({
      code: 'structure.unknown-style',
      file: rootPath,
      span: imp?.pathSpan,
      expected: 'imported structure style',
      actual: styleRef,
    });
  state.usedImports.get(rootPath)?.add(imp.alias);
  state.catalog = {
    ...state.catalog,
    defaultInterior: rec.value.architecture,
    trim: { ...state.catalog.trim, defaultArch: rec.value.trim_profile },
  };
};

const evaluateResolvedStructure = (
  catalog: StructureCatalog,
  rootPath: string,
  { units: resolvedUnits, usedImports: designUsedImports }: ResolvedStructureDesigns,
  relative: (owner: string, specifier: string) => string,
  signal?: AbortSignal,
): EvaluatedStructureResult => {
  signal?.throwIfAborted();
  const root = resolvedUnits.get(rootPath)!;
  let originY = root.originY ?? 0;
  for (const op of root.ops)
    if (op.op === 'floor')
      originY = Math.min(originY, evaluateScalarInt(op.y, root.params, rootPath));
  const start = (dispatch: typeof dispatchOp) => {
    const state = createEvalState(catalog, rootPath, resolvedUnits, relative, originY, signal);
    for (const [owner, aliases] of designUsedImports) {
      const target = state.usedImports.get(owner);
      if (target) for (const a of aliases) target.add(a);
    }
    if (root.style) applyRootStyle(state, rootPath, root.style);
    const rootFrame =
      originY < 0 ? { ...IDENTITY_FRAME, offset: [0, -originY, 0] as const } : IDENTITY_FRAME;
    return { state, context: createOpContext(state, rootPath, rootFrame, 0, dispatch) };
  };
  // Replays the operations, only after a fault, to name the last one that changed the block.
  const fail = ({ code, cell: [x, y, z], message }: StructureFault): never => {
    let found: { readonly file: string; readonly span: SourceSpan } | undefined;
    let [index, last] = [0, -1];
    const { state, context } = start((ctx, op) => {
      dispatchOp(ctx, op);
      if (readCell(ctx.state.voxels, index) === last) return;
      last = readCell(ctx.state.voxels, index);
      found = { file: ctx.ownerPath, span: op.span };
    });
    index = (y * state.size[2] + z) * state.size[0] + x;
    last = readCell(state.voxels, index);
    for (const op of root.ops) context.evalOp(op);
    throw new StructureInputError({
      file: rootPath,
      ...found,
      code,
      pointer: 'build',
      expected: 'valid structure operation',
      actual: message,
    });
  };
  const { state, context } = start(dispatchOp);
  for (const op of root.ops) context.evalOp(op);
  return finalizeEvalResult(rootPath, root, state, originY, fail);
};

interface StructureEvalProof {
  readonly catalog: StructureCatalog;
  readonly profiles: readonly (readonly [string, AssetProfile])[] | undefined;
  readonly units: readonly (readonly [string, StructureSourceUnit])[];
  readonly relative: Relative;
}

const mapEntriesMatch = <V>(
  previous: readonly (readonly [string, V])[],
  current: ReadonlyMap<string, V>,
): boolean => {
  if (previous.length !== current.size) return false;
  for (const [key, value] of previous) {
    if (!current.has(key) || !Object.is(current.get(key), value)) return false;
  }
  return true;
};

const structureEvalMatches = (
  proof: StructureEvalProof,
  catalog: StructureCatalog,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
): boolean =>
  Object.is(proof.catalog, catalog) &&
  Object.is(proof.relative, relative) &&
  (proof.profiles === undefined
    ? catalog.profiles === undefined
    : catalog.profiles !== undefined && mapEntriesMatch(proof.profiles, catalog.profiles)) &&
  mapEntriesMatch(proof.units, units);

const evaluateStructure = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: (owner: string, specifier: string) => string,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  signal?: AbortSignal,
): EvaluatedStructureResult => {
  signal?.throwIfAborted();
  const cache = readonlyCache(evaluatedGridCache, (result) =>
    Array.from(result.grid.voxels.pages.values(), (p) => publishReadonly(p)),
  );
  const cached = readProvenanceEntry<EvaluatedStructureResult, StructureEvalProof>(
    evaluatedGridCache,
    rootPath,
    (proof) => structureEvalMatches(proof, catalog, units, relative),
  );
  if (cached.hit) return cache.get(rootPath)!;
  const result = evaluateResolvedStructure(
    catalog,
    rootPath,
    resolveStructureUnitDesigns(units, relative, catalog),
    relative,
    signal,
  );
  if (!evaluatedGridCache) return result;
  const frozen = deepFreeze(result);
  cache.set(rootPath, frozen);
  const proof: StructureEvalProof = {
    catalog,
    profiles: catalog.profiles ? [...catalog.profiles.entries()] : undefined,
    units: [...units.entries()],
    relative,
  };
  return writeProvenanceEntry(evaluatedGridCache, rootPath, frozen, proof);
};

// --- Top-level compilation, design variants & cut bands ---

const makeStubBone = (id: string, parentId: string | null): BoneNode => {
  const bone: BoneNode = {
    id,
    kind: 'bone',
    name: id,
    parentId,
    transform: { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1], pivot: [0, 0, 0] },
    visible: true,
    canonicalFrame: {
      origin: [0, 0, 0],
      xAxis: [1, 0, 0],
      yAxis: [0, 1, 0],
      zAxis: [0, 0, 1],
      determinant: 1,
      rotation: [0, 0, 0],
    },
  };
  sealCanonicalBoneFrame(bone);
  return bone;
};

const buildStubStructureDocument = (
  grid: StructureGrid,
  customModels: Readonly<Record<string, CompiledModel>>,
): ProjectDocument => {
  const textures: Record<string, TextureAsset> = {};
  const seenModels = new Set<CompiledModel>();
  for (const cp of grid.customPlacements) {
    const model = customModels[cp.assetAlias];
    if (!model || seenModels.has(model)) continue;
    seenModels.add(model);
    for (const [tid, tex] of Object.entries(model.textures)) {
      const newId = `c_${tid}`;
      if (!textures[newId]) textures[newId] = { ...tex, id: newId };
    }
  }
  const nodes: Record<string, SceneNode> = {
    root: makeStubBone('root', null),
    exterior: makeStubBone('exterior', 'root'),
    interior: makeStubBone('interior', 'root'),
    custom: makeStubBone('custom', 'root'),
  };
  const doc = createProjectDocument({
    id: grid.id,
    name: grid.id,
    revision: 'structure-1',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  doc.settings.forward = 'north';
  doc.settings.textureResolution = { width: 64, height: 64 };
  doc.scene = { roots: ['root'], nodes };
  doc.textures = textures;
  return doc;
};

const requireStructureEntry = (
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
): StructureSourceUnit => {
  const root = units.get(rootPath);
  if (!root || root.kind !== 'structure' || root.size === null)
    throw new StructureInputError({
      code: 'structure.entry',
      file: rootPath,
      pointer: 'structure',
      expected: 'structure entry with size and operations',
      actual: root?.kind ?? 'missing',
    });
  return root;
};

const compileEvaluatedStructure = (
  catalog: StructureCatalog,
  rootPath: string,
  root: StructureSourceUnit,
  { grid: evaluated, boundaries, prefabUses, placedAnchors }: EvaluatedStructureResult,
  customModels: Readonly<Record<string, CompiledModel>>,
  evaluateAudit: StructureAuditEvaluator,
  resolveHooks: ResolveStructureHooks | undefined,
  tileTextureCache: Map<string, TextureAsset> | undefined,
  profileId: string,
  measureProp: ReturnType<typeof createPropMeasure>,
  blockSettings: AshfoxBlockSettings,
): StructureProduct => {
  const resolved = evaluated.rooms.length
    ? { ...evaluated, ...resolveRoomGeometry(boundaries, evaluated, catalog, customModels) }
    : evaluated;
  const grid = { ...resolved, panels: compilePanels(resolved, catalog) };
  const gridHooks = resolveSocketAnchors(
    grid,
    mergeInteriorHooks(grid, resolveHooks?.(grid, placedAnchors)),
  );
  const hooks = toStructureFrame(grid, gridHooks);
  const descriptors = grid.states.map(describeBlockState);
  const { lighting, lights } = computeStructureLighting(grid, descriptors);
  const surfaceCatalog = { id: rootPath, surfaces: catalog.surfaces };
  const options = { descriptors, tileTextureCache, blockSettings };
  const bakedMesh = buildStructureBakedMesh(surfaceCatalog, grid, lighting, customModels, options);
  const lodLevels = buildStructureLodLevels(surfaceCatalog, grid, lighting, customModels, options);
  const { playableMeta, walkable, colliders } = buildPlayableStructureMeta(
    surfaceCatalog,
    grid,
    lights,
    hooks,
    descriptors,
  );
  return {
    id: root.id,
    assetProfile: buildAssetProfile(
      profileId,
      root.traits,
      {
        kind: 'structure',
        mesh: bakedMesh,
        models: customModels,
        measure: measureProp,
        file: rootPath,
      },
      hooks,
    ),
    surfaces: catalog.surfaces,
    grid,
    customModels,
    blocks: catalog.blocks,
    blockSettings,
    gridHooks,
    lighting,
    bakedMesh,
    lodLevels,
    playableMeta,
    hooks: { ...(hooks ?? emptyHooksDocument(root.id)), colliders },
    document: buildStubStructureDocument(grid, customModels),
    audit: evaluateAudit(grid, prefabUses, bakedMesh, playableMeta.lights, walkable),
    ...(grid.interiors?.length ? { interiorAudits: grid.interiors.map((i) => i.audit) } : {}),
  };
};

export const compileStructureUnits = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
  evaluateAudit: StructureAuditEvaluator,
  evaluatedGridCache?: Map<string, EvaluatedStructureResult>,
  resolveHooks?: ResolveStructureHooks,
  tileTextureCache?: Map<string, TextureAsset>,
  profileId = rootPath,
  measureProp: ReturnType<typeof createPropMeasure> = createPropMeasure(),
  blockSettings: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  signal?: AbortSignal,
): StructureProduct => {
  const root = requireStructureEntry(rootPath, units);
  return compileEvaluatedStructure(
    catalog,
    rootPath,
    root,
    evaluateStructure(catalog, rootPath, units, relative, evaluatedGridCache, signal),
    customModels,
    evaluateAudit,
    resolveHooks,
    tileTextureCache,
    profileId,
    measureProp,
    blockSettings,
  );
};

const buildVariantUnit = (
  rootPath: string,
  resolvedRoot: ResolvedStructureUnit,
  designs: Designs,
  name: string,
): ResolvedStructureUnit => {
  const design =
    designs[name] ?? failEval(rootPath, 'structure.syntax', `unknown design "${name}"`);
  for (const [field, value] of Object.entries(design)) {
    const base = resolvedRoot.params[field];
    if (base === undefined)
      failEval(rootPath, 'structure.syntax', `design "${name}.${field}" names no param`);
    if (typeof base !== typeof value)
      failEval(
        rootPath,
        'structure.syntax',
        `design "${name}.${field}" is ${typeof value}, param is ${typeof base}`,
      );
  }
  const params: Record<string, StructureParamValue> = {};
  for (const key of Object.keys(resolvedRoot.params)) {
    const override = design[key];
    const source = resolvedRoot.paramSources?.[key];
    params[key] =
      override !== undefined
        ? override
        : source !== undefined
          ? evaluateScalarExpr(source, params, rootPath, 'params')
          : resolvedRoot.params[key]!;
  }
  return { ...resolvedRoot, params };
};

function* designVariants(
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  relative: Relative,
): IterableIterator<readonly [string, ResolvedStructureDesigns]> {
  const root = units.get(rootPath);
  const names = root ? Object.keys(root.rawDesigns ?? {}) : [];
  if (!root || names.length === 0) return;
  const resolved = resolveStructureUnitDesigns(units, relative, catalog);
  const resolvedRoot = resolved.units.get(rootPath)!;
  const designs =
    resolved.designs.get(rootPath) ??
    failEval(rootPath, 'structure.syntax', 'missing resolved designs');
  const batch = { ...resolved, units: new Map(resolved.units) };
  for (const name of names) {
    batch.units.set(rootPath, buildVariantUnit(rootPath, resolvedRoot, designs, name));
    yield [name, batch];
  }
}

export const compileStructureDesignVariants = (
  catalog: StructureCatalog,
  rootPath: string,
  units: ReadonlyMap<string, StructureSourceUnit>,
  customModels: Readonly<Record<string, CompiledModel>>,
  relative: (owner: string, specifier: string) => string,
  evaluateAudit: StructureAuditEvaluator,
  resolveHooks?: ResolveStructureHooks,
  tileTextureCache?: Map<string, TextureAsset>,
  profileId = rootPath,
  measureProp: ReturnType<typeof createPropMeasure> = createPropMeasure(),
  blockSettings: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  signal?: AbortSignal,
): ReadonlyMap<string, StructureProduct> => {
  const out = new Map<string, StructureProduct>();
  for (const [designName, variant] of designVariants(catalog, rootPath, units, relative)) {
    out.set(
      designName,
      compileEvaluatedStructure(
        catalog,
        rootPath,
        requireStructureEntry(rootPath, variant.units),
        evaluateResolvedStructure(catalog, rootPath, variant, relative, signal),
        customModels,
        evaluateAudit,
        resolveHooks,
        tileTextureCache,
        `${profileId}#${designName}`,
        measureProp,
        blockSettings,
      ),
    );
  }
  return out;
};

export const collectStructureCutBands = (
  floors: readonly StructureFloorMeta[],
  height: number,
): readonly { readonly label: string; readonly cutY: number }[] => {
  const byY = new Map<number, string[]>();
  const addBand = (cutY: number, label: string) => {
    const bucket = byY.get(cutY);
    if (!bucket) byY.set(cutY, [label]);
    else if (bucket.length < 2 && !bucket.includes(label)) bucket.push(label);
  };
  for (const floor of floors) {
    const cutY = Math.min(
      height,
      floor.y + Math.min(3, Math.max(2, Math.floor(floor.height * 0.75))),
    );
    addBand(cutY, (floor.name.split('.').pop() ?? floor.name).toUpperCase());
  }
  if (byY.size === 0) for (let y = 4; y < height; y += 5) addBand(y, 'BAND');
  const cuts = [...byY.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(0, 3)
    .map(([cutY, names]) => ({ label: `${names.join('+')} (Y<${cutY})`, cutY }));
  if (cuts.length === 0 || cuts[cuts.length - 1]!.cutY < height)
    cuts.push({ label: `ROOF (Y<${height})`, cutY: height });
  return cuts;
};
