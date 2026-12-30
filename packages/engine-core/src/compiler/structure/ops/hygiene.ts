import type { TypedDesign } from '../../../project/program/syntax/schemas';
import type { StructureOp, ResolvedStructureUnit } from '../../../project/structure/contract';
import { markPaletteReference, type EvalState } from './evalState';
import { previewCameraAliases } from '../../../project/directory/previewDecl';
import { BLOCK_FACE_FIELDS } from '../tiles';
import { failEval } from '../spatial';

// --- Static hygiene & prefab resolution ---

const addDefined = (keys: Set<string>, items: readonly (string | undefined)[]): void => {
  for (const item of items) if (item) keys.add(item);
};

const markAliases = (imports: Set<string>, ...refs: (string | undefined)[]) => {
  for (const ref of refs) if (ref?.includes('.')) imports.add(ref.split('.')[0]!);
};

const collectFacadeRefs = (op: Extract<StructureOp, { op: 'facade' }>, keys: Set<string>): void => {
  for (const o of op.openings)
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
};

const collectWeatherRefs = (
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
  for (const c of op.chimneys ?? []) keys.add(c.block);
  for (const d of op.dormers ?? []) if (d.windowBlock) keys.add(d.windowBlock);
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
    markAliases(imports, op.interior?.dna?.mood);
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
  else if (op.op === 'weathering') collectWeatherRefs(op, keys);
  else collectSimpleOpRefs(op, keys, imports, prefabs);
};

export const markStaticRefs = (
  state: EvalState,
  ownerPath: string,
  ops: readonly StructureOp[],
  prefabIds = new Set<string>(),
): void => {
  const keys = new Set<string>();
  const imports = new Set<string>();
  for (const op of ops) collectOpStaticRefs(op, keys, imports, prefabIds);
  const unit = state.units.get(ownerPath)!;
  const localPrefabs = prefabIds.size ? new Map(unit.prefabs.map((p) => [p.id, p])) : undefined;
  for (const id of prefabIds) {
    const prefab = localPrefabs?.get(id);
    if (!prefab) continue;
    state.usedPrefabs.get(ownerPath)?.add(id);
    for (const op of prefab.ops) collectOpStaticRefs(op, keys, imports, prefabIds);
  }
  for (const key of keys) markPaletteReference(state, ownerPath, key);
  for (const alias of imports) state.usedImports.get(ownerPath)?.add(alias);
};

const markRecordAliases = (imports: Set<string>, record: TypedDesign) => {
  if (record.schema === 'support_rule') markAliases(imports, record.value.contact);
  if (record.schema === 'room_program')
    markAliases(imports, record.value.finish?.floor, record.value.finish?.wall);
  if (record.schema === 'structure_style') {
    const { mood, floor_pattern, baseboard, wainscot, molding, ceiling, truss } = record.value;
    markAliases(imports, mood, floor_pattern, baseboard, wainscot, molding, ceiling, truss);
  }
  if (record.schema === 'asset_ref') imports.add(record.value.source);
  if (record.schema === 'surface_texture' || record.schema === 'leaf_cluster')
    markAliases(imports, record.value.profile);
  if (record.schema === 'material_family')
    markAliases(imports, record.value.weather, record.value.pigment);
  if (record.schema === 'surface') {
    const { texture, side, border } = record.value;
    markAliases(
      imports,
      texture,
      side,
      border,
      record.value.material,
      record.value.pigment,
      record.value.substrate,
      record.value.finish,
      record.value.relief_pattern,
      record.value.contact,
    );
  }
  if (record.schema === 'block') {
    const { value } = record;
    markAliases(imports, value.surface, ...BLOCK_FACE_FIELDS.map((key) => value[key]));
    for (const box of [...value.boxes, ...value.alternate_boxes]) markAliases(imports, box.surface);
  }
};

const checkUnitHygiene = (
  state: EvalState,
  filePath: string,
  unit: ResolvedStructureUnit,
): void => {
  const imports = new Set([
    ...state.usedImports.get(filePath)!,
    ...previewCameraAliases(unit.previews),
    ...(unit.hookAliases ?? []),
  ]);
  for (const rule of unit.support ?? []) markAliases(imports, rule.id);
  for (const record of Object.values(unit.records ?? {})) markRecordAliases(imports, record);
  if (unit.look?.preset.kind === 'design') imports.add(unit.look.preset.alias);
  const badImport = unit.imports.find((imp) => !imports.has(imp.alias));
  if (badImport)
    failEval(filePath, 'structure.unused-import', `Unused import "${badImport.alias}"`);
  const paletteKeys = state.usedPaletteKeys.get(filePath)!;
  const badKey = Object.keys(unit.palette).find((key) => !paletteKeys.has(key));
  if (badKey) failEval(filePath, 'structure.unused-palette', `Unused palette key "${badKey}"`);
  const prefabs = state.usedPrefabs.get(filePath)!;
  const badPrefab = unit.prefabs.find(
    (p) => !prefabs.has(p.id) && (filePath === state.rootPath || !p.exported),
  );
  if (badPrefab) failEval(filePath, 'structure.unused-prefab', `Unused prefab "${badPrefab.id}"`);
};

const collectReachableUnits = (state: EvalState): ReadonlySet<string> => {
  const reachable = new Set<string>();
  const stack = [state.rootPath];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (reachable.has(cur)) continue;
    reachable.add(cur);
    for (const imp of state.units.get(cur)?.imports ?? []) {
      const target = state.relative(cur, imp.path);
      if (state.units.get(target)?.kind === 'module' && !reachable.has(target)) stack.push(target);
    }
  }
  return reachable;
};

export const verifyReachableHygiene = (state: EvalState): void => {
  const reachable = collectReachableUnits(state);
  for (const path of reachable) {
    if (path === state.rootPath) continue;
    const exports = new Set<string>();
    for (const prefab of state.units.get(path)!.prefabs)
      if (prefab.exported) exports.add(prefab.id);
    markStaticRefs(state, path, [], exports);
  }
  for (const [filePath, unit] of state.units)
    if (reachable.has(filePath)) checkUnitHygiene(state, filePath, unit);
};
