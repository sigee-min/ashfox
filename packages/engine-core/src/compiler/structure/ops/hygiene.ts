import { previewCameraAliases } from '../../../project/directory/previewDecl';
import { stateLiteral, type BlockState } from '../../../project/structure/block';
import type {
  CardinalFacing,
  IntVec3,
  StructureOp,
  ResolvedStructureUnit,
} from '../../../project/structure/contract';
import type { StructureCustomPlacement } from '../contract';

export const buildCustomPlacementsFromTags = (
  size: IntVec3,
  voxels: Int32Array,
  states: readonly import('../tiles/blocks').GridState[],
  customTags: readonly (string | null)[],
  parseFacing: (state: BlockState) => CardinalFacing,
): readonly StructureCustomPlacement[] => {
  const [w, _h, d] = size;
  const placements: StructureCustomPlacement[] = [];
  for (let idx = 0; idx < customTags.length; idx += 1) {
    const alias = customTags[idx];
    if (!alias) continue;
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    const state = states[voxels[idx]!]!;
    placements.push({
      x,
      y,
      z,
      assetAlias: alias,
      fallbackState: stateLiteral(state),
      facing: parseFacing(state),
    });
  }
  return placements;
};

const addDefined = (keys: Set<string>, items: readonly (string | undefined)[]): void => {
  for (const item of items) if (item) keys.add(item);
};

const collectFacadeRefs = (op: Extract<StructureOp, { op: 'facade' }>, keys: Set<string>): void => {
  for (const o of op.openings) {
    addDefined(keys, [
      o.block,
      o.glass,
      o.frame,
      o.sill,
      o.shutter,
      o.lintel,
      o.porch?.floor,
      o.porch?.pillars,
      o.porch?.lamps,
      o.porch?.steps,
    ]);
  }
};

const collectWeatheringRefs = (
  op: Extract<StructureOp, { op: 'weathering' }>,
  keys: Set<string>,
): void => {
  for (const r of op.rules) {
    if ('target' in r && r.target) keys.add(r.target);
    if ('into' in r && r.into) keys.add(r.into);
    if ('corners' in r) keys.add(r.corners);
    if ('rubble' in r && r.rubble) keys.add(r.rubble);
    if ('shard' in r && r.shard) keys.add(r.shard);
  }
};

const collectRoofRefs = (op: Extract<StructureOp, { op: 'roof' }>, keys: Set<string>): void => {
  addDefined(keys, [op.stair, op.ridge, op.trim, op.gable]);
  for (const chimney of op.chimneys ?? []) keys.add(chimney.block);
  for (const dormer of op.dormers ?? []) if (dormer.windowBlock) keys.add(dormer.windowBlock);
};

const collectSimpleOpRefs = (
  op: StructureOp,
  keys: Set<string>,
  imports: Set<string>,
  prefabs: Set<string>,
): void => {
  if (op.op === 'place') {
    const [head, tail] = op.prefab.split('.');
    if (tail) imports.add(head!);
    else prefabs.add(head!);
  } else if (op.op === 'roof') {
    collectRoofRefs(op, keys);
  } else if (op.op === 'room') {
    if (op.program) imports.add(op.program.split('.')[0]!);
    addDefined(keys, [op.plinth, op.floor, op.wall, op.frame, op.ceiling]);
  } else if (op.op === 'staircase') addDefined(keys, [op.stair, op.landing, op.rail]);
  else if ('block' in op && typeof op.block === 'string') keys.add(op.block);
};

const collectOpStaticRefs = (
  op: StructureOp,
  keys: Set<string>,
  imports: Set<string>,
  prefabs: Set<string>,
): void => {
  if (op.op === 'repeat' || op.op === 'mirror' || op.op === 'floor') {
    for (const child of op.ops) collectOpStaticRefs(child, keys, imports, prefabs);
  } else if (op.op === 'facade') collectFacadeRefs(op, keys);
  else if (op.op === 'weathering') collectWeatheringRefs(op, keys);
  else collectSimpleOpRefs(op, keys, imports, prefabs);
};

interface ReferenceState {
  readonly units: ReadonlyMap<string, ResolvedStructureUnit>;
  readonly rootPath: string;
  readonly usedPaletteKeys: ReadonlyMap<string, Set<string>>;
  readonly usedImports: ReadonlyMap<string, Set<string>>;
}

// Static references follow the same unit fallback and asset ownership as live writes.
export const markPaletteReference = (state: ReferenceState, ownerPath: string, key: string) => {
  const owner = key in state.units.get(ownerPath)!.palette ? ownerPath : state.rootPath;
  const entry = state.units.get(owner)!.palette[key];
  if (entry) state.usedPaletteKeys.get(owner)?.add(key);
  if (entry?.kind === 'asset') state.usedImports.get(owner)?.add(entry.alias);
  return owner;
};

// A skipped group and an uncalled module export have the same static dependencies.
export const markStaticRefs = (
  state: ReferenceState & { readonly usedPrefabs: ReadonlyMap<string, Set<string>> },
  ownerPath: string,
  ops: readonly StructureOp[],
  prefabIds = new Set<string>(),
): void => {
  const keys = new Set<string>();
  const imports = new Set<string>();
  for (const op of ops) collectOpStaticRefs(op, keys, imports, prefabIds);
  const unit = state.units.get(ownerPath)!;
  const localPrefabs = prefabIds.size ? new Map(unit.prefabs.map((p) => [p.id, p])) : undefined;
  // Set iteration visits ids added mid-loop exactly once, so nested and cyclic refs terminate.
  for (const id of prefabIds) {
    const prefab = localPrefabs?.get(id);
    if (!prefab) continue;
    state.usedPrefabs.get(ownerPath)?.add(id);
    for (const op of prefab.ops) collectOpStaticRefs(op, keys, imports, prefabIds);
  }
  for (const key of keys) markPaletteReference(state, ownerPath, key);
  for (const alias of imports) state.usedImports.get(ownerPath)?.add(alias);
};

const checkStructureUnitHygiene = (
  filePath: string,
  rootPath: string,
  unit: ResolvedStructureUnit,
  usedImports: ReadonlyMap<string, Set<string>>,
  usedPaletteKeys: ReadonlyMap<string, Set<string>>,
  usedPrefabs: ReadonlyMap<string, Set<string>>,
  fail: (file: string, code: string, message: string) => never,
): void => {
  const imports = new Set([
    ...usedImports.get(filePath)!,
    ...previewCameraAliases(unit.previews),
    ...(unit.hookAliases ?? []),
  ]);
  for (const record of Object.values(unit.records ?? {})) {
    if (record.schema === 'asset_ref') imports.add(record.value.source);
    if (record.schema === 'surface' && record.value.texture.includes('.'))
      imports.add(record.value.texture.split('.')[0]!);
  }
  if (unit.look?.preset.kind === 'design') imports.add(unit.look.preset.alias);
  const paletteKeys = usedPaletteKeys.get(filePath)!;

  const badImport = unit.imports.find((imp) => !imports.has(imp.alias));
  if (badImport) fail(filePath, 'structure.unused-import', `Unused import "${badImport.alias}"`);
  const badKey = Object.keys(unit.palette).find((key) => !paletteKeys.has(key));
  if (badKey) fail(filePath, 'structure.unused-palette', `Unused palette key "${badKey}"`);
  const prefabs = usedPrefabs.get(filePath)!;
  const badPrefab = unit.prefabs.find(
    (p) => !prefabs.has(p.id) && (filePath === rootPath || !p.exported),
  );
  if (badPrefab) fail(filePath, 'structure.unused-prefab', `Unused prefab "${badPrefab.id}"`);
};

export const resolveStructurePrefab = (
  units: ReadonlyMap<string, ResolvedStructureUnit>,
  relative: (owner: string, spec: string) => string,
  ownerPath: string,
  ref: string,
  usedImports: ReadonlyMap<string, Set<string>>,
  usedPrefabs: ReadonlyMap<string, Set<string>>,
  fail: (file: string, code: string, msg: string) => never,
): { readonly targetPath: string; readonly ops: readonly StructureOp[] } => {
  const dot = ref.indexOf('.');
  if (dot === -1) {
    const found = units.get(ownerPath)?.prefabs.find((p) => p.id === ref);
    if (!found) return fail(ownerPath, 'structure.unknown-prefab', `Unknown prefab "${ref}"`);
    usedPrefabs.get(ownerPath)?.add(found.id);
    return { targetPath: ownerPath, ops: found.ops };
  }
  const alias = ref.slice(0, dot);
  const name = ref.slice(dot + 1);
  const imp = units.get(ownerPath)?.imports.find((i) => i.alias === alias);
  if (!imp) return fail(ownerPath, 'structure.unknown-import', `Unknown import alias "${alias}"`);
  usedImports.get(ownerPath)?.add(alias);
  const targetPath = relative(ownerPath, imp.path);
  const found = units.get(targetPath)?.prefabs.find((p) => p.id === name && p.exported);
  if (!found)
    return fail(ownerPath, 'structure.unknown-prefab', `Unknown exported prefab "${ref}"`);
  usedPrefabs.get(targetPath)?.add(found.id);
  return { targetPath, ops: found.ops };
};

const collectReachableUnits = (
  rootPath: string,
  units: ReadonlyMap<string, ResolvedStructureUnit>,
  relative: (owner: string, spec: string) => string,
): ReadonlySet<string> => {
  const visited = new Set<string>();
  const stack = [rootPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const unit = units.get(cur);
    if (!unit) continue;
    for (const imp of unit.imports) {
      const target = relative(cur, imp.path);
      const targetUnit = units.get(target);
      if (targetUnit && targetUnit.kind === 'module' && !visited.has(target)) stack.push(target);
    }
  }
  return visited;
};

export const verifyReachableHygiene = (
  rootPath: string,
  units: ReadonlyMap<string, ResolvedStructureUnit>,
  relative: (owner: string, spec: string) => string,
  usedImports: ReadonlyMap<string, Set<string>>,
  usedPaletteKeys: ReadonlyMap<string, Set<string>>,
  usedPrefabs: ReadonlyMap<string, Set<string>>,
  fail: (owner: string, code: string, message: string) => never,
): void => {
  const reachable = collectReachableUnits(rootPath, units, relative);
  // Finish collecting root fallback keys before checking any unit.
  for (const path of reachable) {
    if (path === rootPath) continue;
    const unit = units.get(path)!;
    const exports = new Set<string>();
    for (const prefab of unit.prefabs) if (prefab.exported) exports.add(prefab.id);
    markStaticRefs(
      { units, rootPath, usedImports, usedPaletteKeys, usedPrefabs },
      path,
      [],
      exports,
    );
  }
  for (const [filePath, unit] of units) {
    if (reachable.has(filePath))
      checkStructureUnitHygiene(
        filePath,
        rootPath,
        unit,
        usedImports,
        usedPaletteKeys,
        usedPrefabs,
        fail,
      );
  }
};

export const parseFacingOf = (state: BlockState): CardinalFacing => state.facing ?? 'north';
