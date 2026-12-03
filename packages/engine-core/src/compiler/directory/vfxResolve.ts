import type {
  AshfoxBareStmt,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../../project/program/syntax/blockAst';
import { collectBlockAssigns } from '../../project/program/syntax/blockLowering';
import type { VfxSourceUnit } from '../../project/vfx/contract';
import { readVfxEmitter } from '../../project/vfx/emitters';
import { failVfx, type VfxParamEnv } from '../../project/vfx/expr';
import { assertUniqueVfxStatements, assertVfxKey, VFX_KEYS } from '../../project/vfx/keys';
import { buildVfxRecipe, readPaletteBlockWithEnv, readVfxElement } from '../../project/vfx/source';
import type { VfxElementSpec, VfxEmitterSpec, VfxPalette, VfxRecipe } from '../../vfx/contract';

export interface VfxModuleIndex {
  readonly palettes: Map<string, VfxPalette>;
  readonly palettesByOwner: Map<string, Map<string, VfxPalette>>;
  readonly deferredPalettesByOwner: Map<string, Map<string, VfxPalette>>;
  readonly paramsByAlias: Map<string, Readonly<Record<string, AshfoxExpr>>>;
  readonly designEnv: Map<string, AshfoxExpr>;
  readonly designEnvsByOwner: Map<string, ReadonlyMap<string, AshfoxExpr>>;
  readonly elements: Map<
    string,
    { readonly alias: string; readonly ownerPath: string; readonly block: AshfoxNamedBlock }
  >;
  readonly emitters: Map<
    string,
    { readonly alias: string; readonly ownerPath: string; readonly block: AshfoxNamedBlock }
  >;
  readonly recipes: Map<
    string,
    { readonly alias: string; readonly ownerPath: string; readonly block: AshfoxNamedBlock }
  >;
}

const mergeBlocks = (
  base: AshfoxNamedBlock,
  override: AshfoxNamedBlock,
  file: string,
): AshfoxNamedBlock => {
  // Merging collapses repeats last-wins; reject them first, as direct blocks do.
  assertUniqueVfxStatements(override.block, file);
  const mergedAssigns = new Map<string, AshfoxStatement>();
  const subBlocks = new Map<string, AshfoxNamedBlock>();
  const pushStmt = (stmt: AshfoxStatement) => {
    if (stmt.kind === 'assign') mergedAssigns.set(stmt.path, stmt);
    else if (stmt.kind === 'named-block') subBlocks.set(stmt.blockKind, stmt);
  };
  base.block.statements.forEach(pushStmt);
  override.block.statements.forEach(pushStmt);
  return {
    ...base,
    name: override.name ?? base.name,
    block: {
      ...base.block,
      statements: [...mergedAssigns.values(), ...subBlocks.values()],
    },
  };
};

const splitTargetRef = (ref: string): { readonly alias: string; readonly name: string } => {
  const dot = ref.lastIndexOf('.');
  return dot >= 0
    ? { alias: ref.slice(0, dot), name: ref.slice(dot + 1) }
    : { alias: '', name: ref };
};

const envForOwner = (
  idx: VfxModuleIndex,
  alias: string,
  ownerPath: string,
  extra?: ReadonlyMap<string, AshfoxExpr>,
): VfxParamEnv => {
  const merged = new Map<string, AshfoxExpr>();
  const ownerDesign = idx.designEnvsByOwner.get(ownerPath);
  if (ownerDesign) for (const [k, v] of ownerDesign) merged.set(k, v);
  for (const [k, v] of Object.entries(idx.paramsByAlias.get(alias) ?? {})) merged.set(k, v);
  if (extra) for (const [k, v] of extra) merged.set(k, v);
  return merged;
};

const useTargetName = (stmt: AshfoxBareStmt, file: string): string => {
  const first = stmt.items[0];
  if (!first || first.kind !== 'expr' || first.value.kind !== 'path') {
    return failVfx(file, stmt.span, 'use <module.recipe|element|emitter>', 'invalid use');
  }
  return first.value.value;
};

const substituteExprDesigns = (
  expr: AshfoxExpr,
  env: ReadonlyMap<string, AshfoxExpr>,
): AshfoxExpr => {
  switch (expr.kind) {
    case 'path':
      return env.get(expr.value) ?? expr;
    case 'unary':
      return { ...expr, operand: substituteExprDesigns(expr.operand, env) };
    case 'binary':
      return {
        ...expr,
        left: substituteExprDesigns(expr.left, env),
        right: substituteExprDesigns(expr.right, env),
      };
    case 'range':
      return {
        ...expr,
        min: substituteExprDesigns(expr.min, env),
        max: substituteExprDesigns(expr.max, env),
      };
    case 'transition':
      return {
        ...expr,
        steps: expr.steps.map((s) => ({ ...s, value: substituteExprDesigns(s.value, env) })),
      };
    case 'call':
      return { ...expr, args: expr.args.map((a) => substituteExprDesigns(a, env)) };
    case 'member':
      return { ...expr, object: substituteExprDesigns(expr.object, env) };
    case 'tuple':
    case 'list':
      return { ...expr, elements: expr.elements.map((e) => substituteExprDesigns(e, env)) };
    case 'map':
      return {
        ...expr,
        entries: expr.entries.map((e) => ({ ...e, value: substituteExprDesigns(e.value, env) })),
      };
    default:
      return expr;
  }
};

const substituteStmtDesigns = (
  stmt: AshfoxStatement,
  env: ReadonlyMap<string, AshfoxExpr>,
): AshfoxStatement => {
  if (stmt.kind === 'assign') return { ...stmt, value: substituteExprDesigns(stmt.value, env) };
  if (stmt.kind !== 'named-block') return stmt;
  return {
    ...stmt,
    block: {
      ...stmt.block,
      statements: stmt.block.statements.map((s) => substituteStmtDesigns(s, env)),
    },
  };
};

const substituteNamedBlockDesigns = (
  block: AshfoxNamedBlock,
  env: ReadonlyMap<string, AshfoxExpr>,
): AshfoxNamedBlock => ({
  ...block,
  block: {
    ...block.block,
    statements: block.block.statements.map((s) => substituteStmtDesigns(s, env)),
  },
});

const substituteOverridesDesigns = (
  overrides: ReadonlyMap<string, AshfoxExpr>,
  env: ReadonlyMap<string, AshfoxExpr>,
): Map<string, AshfoxExpr> => {
  const out = new Map<string, AshfoxExpr>();
  for (const [k, v] of overrides) out.set(k, substituteExprDesigns(v, env));
  return out;
};

const readUseOverrides = (
  stmt: AshfoxBareStmt,
  file: string,
  entryDesignEnv: ReadonlyMap<string, AshfoxExpr>,
): Map<string, AshfoxExpr> => {
  if (!stmt.block) return new Map();
  assertUniqueVfxStatements(stmt.block, file);
  return substituteOverridesDesigns(
    collectBlockAssigns(stmt.block, file, failVfx, false),
    entryDesignEnv,
  );
};

const assertUseOverrideKeys = (
  stmt: AshfoxBareStmt,
  params: Readonly<Record<string, AshfoxExpr>>,
  withRoot: boolean,
  file: string,
): void => {
  const allowed = [...Object.keys(params), ...(withRoot ? VFX_KEYS.root : [])];
  for (const child of stmt.block?.statements ?? []) {
    if (child.kind === 'assign' && !allowed.includes(child.path)) {
      failVfx(file, child.span, 'declared param or root key', child.path, allowed);
    }
  }
};

const inheritRecipeAssign = (
  stmt: Extract<AshfoxStatement, { readonly kind: 'assign' }>,
  ownerPath: string,
  env: VfxParamEnv,
  inheritedProps: Map<string, AshfoxExpr>,
  paletteOwnerRef: { owner: string },
  file: string,
): void => {
  assertVfxKey(stmt.path, 'root', file, stmt.span);
  if (stmt.path === 'palette') {
    if (!inheritedProps.has('palette')) {
      inheritedProps.set('palette', substituteExprDesigns(stmt.value, env));
      paletteOwnerRef.owner = ownerPath;
    }
    return;
  }
  if (!inheritedProps.has(stmt.path)) {
    inheritedProps.set(stmt.path, substituteExprDesigns(stmt.value, env));
  }
};

const addRecipeStatement = (
  stmt: AshfoxStatement,
  ownerPath: string,
  env: VfxParamEnv,
  file: string,
  elementsOut: VfxElementSpec[],
  emittersOut: VfxEmitterSpec[],
  inheritedProps: Map<string, AshfoxExpr>,
  paletteOwnerRef: { owner: string },
): void => {
  if (stmt.kind === 'assign') {
    inheritRecipeAssign(stmt, ownerPath, env, inheritedProps, paletteOwnerRef, file);
    return;
  }
  if (stmt.kind === 'named-block' && stmt.blockKind === 'element') {
    elementsOut.push(readVfxElement(stmt, file, env));
  } else if (stmt.kind === 'named-block' && stmt.blockKind === 'emitter') {
    emittersOut.push(readVfxEmitter(stmt, file, env));
  } else {
    const actual = stmt.kind === 'named-block' ? stmt.blockKind : stmt.kind;
    failVfx(file, stmt.span, 'recipe statement', actual, ['element', 'emitter']);
  }
};

const expandRecipeUse = (
  recipeBlock: AshfoxNamedBlock,
  alias: string,
  ownerPath: string,
  overrides: ReadonlyMap<string, AshfoxExpr>,
  idx: VfxModuleIndex,
  file: string,
  elementsOut: VfxElementSpec[],
  emittersOut: VfxEmitterSpec[],
  inheritedProps: Map<string, AshfoxExpr>,
  paletteOwnerRef: { owner: string },
): void => {
  const env = envForOwner(idx, alias, ownerPath, overrides);
  for (const stmt of recipeBlock.block.statements) {
    addRecipeStatement(
      stmt,
      ownerPath,
      env,
      file,
      elementsOut,
      emittersOut,
      inheritedProps,
      paletteOwnerRef,
    );
  }
  for (const [k, v] of overrides) {
    if ((VFX_KEYS.root as readonly string[]).includes(k)) {
      inheritedProps.set(k, v);
      if (k === 'palette') paletteOwnerRef.owner = file;
    }
  }
};

const resolveEntryElement = (
  stmt: AshfoxNamedBlock,
  idx: VfxModuleIndex,
  entryEnv: VfxParamEnv,
  entryDesignEnv: ReadonlyMap<string, AshfoxExpr>,
  entryParams: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): VfxElementSpec => {
  if (!stmt.typeRef?.includes('.')) return readVfxElement(stmt, file, entryEnv);
  const tpl = idx.elements.get(stmt.typeRef);
  if (!tpl) return failVfx(file, stmt.span, 'exported VFX element', stmt.typeRef);
  const resolvedStmt = substituteNamedBlockDesigns(stmt, entryDesignEnv);
  return readVfxElement(
    mergeBlocks(tpl.block, resolvedStmt, file),
    file,
    envForOwner(idx, tpl.alias, tpl.ownerPath, entryParams),
  );
};

const resolveEntryEmitter = (
  stmt: AshfoxNamedBlock,
  idx: VfxModuleIndex,
  entryEnv: VfxParamEnv,
  entryDesignEnv: ReadonlyMap<string, AshfoxExpr>,
  entryParams: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): VfxEmitterSpec => {
  if (!stmt.typeRef?.includes('.')) return readVfxEmitter(stmt, file, entryEnv);
  const tpl = idx.emitters.get(stmt.typeRef);
  if (!tpl) return failVfx(file, stmt.span, 'exported VFX emitter', stmt.typeRef);
  const resolvedStmt = substituteNamedBlockDesigns(stmt, entryDesignEnv);
  return readVfxEmitter(
    mergeBlocks(tpl.block, resolvedStmt, file),
    file,
    envForOwner(idx, tpl.alias, tpl.ownerPath, entryParams),
  );
};

export const buildDesignPalette = (
  fields: Readonly<Record<string, AshfoxExpr>>,
  name: string,
): VfxPalette | null => {
  const core = fields.core;
  const mid = fields.mid;
  const edge = fields.edge ?? fields.outer;
  if (core?.kind !== 'color' || mid?.kind !== 'color' || edge?.kind !== 'color') return null;
  const smoke = fields.smoke;
  return {
    name,
    core: core.value,
    mid: mid.value,
    edge: edge.value,
    smoke: smoke?.kind === 'color' ? smoke.value : '#22242c',
  };
};

const registerDesignPalette = (
  designName: string,
  fields: Readonly<Record<string, AshfoxExpr>>,
  prefix: string,
  idx: VfxModuleIndex,
): void => {
  const key = `${prefix}${designName}`;
  const pal = buildDesignPalette(fields, key);
  if (!pal) return;
  idx.palettes.set(key, pal);
  if (!idx.palettes.has(designName)) idx.palettes.set(designName, pal);
};

const indexUnitDesigns = (unit: VfxSourceUnit, idx: VfxModuleIndex, aliasPrefix?: string): void => {
  const prefix = aliasPrefix ? `${aliasPrefix}.` : '';
  for (const [designName, fields] of Object.entries(unit.designs ?? {})) {
    for (const [field, expr] of Object.entries(fields)) {
      idx.designEnv.set(`${prefix}${designName}.${field}`, expr);
    }
    registerDesignPalette(designName, fields, prefix, idx);
  }
};

export const resolveVfxDeferredPalettes = (
  unit: VfxSourceUnit,
  entryPath: string,
  idx: VfxModuleIndex,
  aliasPrefix?: string,
  designEnv: VfxParamEnv = idx.designEnv,
): void => {
  const ownerDeferred = idx.deferredPalettesByOwner.get(entryPath) ?? new Map<string, VfxPalette>();
  idx.deferredPalettesByOwner.set(entryPath, ownerDeferred);
  for (const [name, block] of Object.entries(unit.paletteBlocks ?? {})) {
    const pal = readPaletteBlockWithEnv(block, entryPath, designEnv);
    ownerDeferred.set(name, pal);
    const key = aliasPrefix ? `${aliasPrefix}.${name}` : name;
    idx.palettes.set(key, pal);
    if (!aliasPrefix || !idx.palettes.has(name)) idx.palettes.set(name, pal);
  }
};

export const indexUnitExports = (
  unit: VfxSourceUnit,
  idx: VfxModuleIndex,
  aliasPrefix?: string,
  ownerPath = '',
): void => {
  if (aliasPrefix) idx.paramsByAlias.set(aliasPrefix, unit.params);
  indexUnitDesigns(unit, idx, aliasPrefix);
  for (const [name, pal] of Object.entries(unit.palettes)) {
    const key = aliasPrefix ? `${aliasPrefix}.${name}` : name;
    idx.palettes.set(key, pal);
    if (!idx.palettes.has(name)) idx.palettes.set(name, pal);
  }
  const register = <T>(
    map: Map<string, { readonly alias: string; readonly ownerPath: string; readonly block: T }>,
    items: Readonly<Record<string, T>>,
  ) => {
    for (const [name, block] of Object.entries(items)) {
      const alias = aliasPrefix ?? '';
      const key = aliasPrefix ? `${aliasPrefix}.${name}` : name;
      map.set(key, { alias, ownerPath, block });
      if (!map.has(name)) map.set(name, { alias, ownerPath, block });
    }
  };
  register(idx.elements, unit.elementBlocks);
  register(idx.emitters, unit.emitterBlocks);
  register(idx.recipes, unit.recipeBlocks);
};

const applyUseStatement = (
  useStmt: AshfoxBareStmt,
  entryPath: string,
  idx: VfxModuleIndex,
  entryDesignEnv: ReadonlyMap<string, AshfoxExpr>,
  elements: VfxElementSpec[],
  emitters: VfxEmitterSpec[],
  inheritedProps: Map<string, AshfoxExpr>,
  rootEnv: Map<string, AshfoxExpr>,
  paletteOwnerRef: { owner: string },
): void => {
  const target = useTargetName(useStmt, entryPath);
  const overrides = readUseOverrides(useStmt, entryPath, entryDesignEnv);
  const rec = idx.recipes.get(target);
  const owner = rec ?? idx.elements.get(target) ?? idx.emitters.get(target);
  if (owner) {
    assertUseOverrideKeys(useStmt, idx.paramsByAlias.get(owner.alias) ?? {}, !!rec, entryPath);
  }
  if (rec) {
    for (const [k, v] of envForOwner(idx, rec.alias, rec.ownerPath, overrides)) rootEnv.set(k, v);
    expandRecipeUse(
      rec.block,
      rec.alias,
      rec.ownerPath,
      overrides,
      idx,
      entryPath,
      elements,
      emitters,
      inheritedProps,
      paletteOwnerRef,
    );
    return;
  }
  const el = idx.elements.get(target);
  if (el) {
    elements.push(
      readVfxElement(el.block, entryPath, envForOwner(idx, el.alias, el.ownerPath, overrides)),
    );
    return;
  }
  const em = idx.emitters.get(target);
  if (em) {
    emitters.push(
      readVfxEmitter(em.block, entryPath, envForOwner(idx, em.alias, em.ownerPath, overrides)),
    );
    return;
  }
  const { name } = splitTargetRef(target);
  failVfx(entryPath, useStmt.span, 'exported recipe, element, or emitter', name);
};

export const assembleVfxRecipeFromGraph = (
  unit: VfxSourceUnit,
  entryPath: string,
  idx: VfxModuleIndex,
  resolvePalette: (
    props: ReadonlyMap<string, AshfoxExpr>,
    env: VfxParamEnv,
    paletteOwner: string,
  ) => VfxPalette,
): VfxRecipe => {
  const entryDesignEnv = idx.designEnvsByOwner.get(entryPath) ?? idx.designEnv;
  const entryParams = new Map<string, AshfoxExpr>(Object.entries(unit.params));
  const entryEnv = new Map<string, AshfoxExpr>([...entryDesignEnv.entries(), ...entryParams]);
  const rootEnv = new Map<string, AshfoxExpr>(entryDesignEnv.entries());
  const inheritedProps = new Map<string, AshfoxExpr>();
  const paletteOwnerRef = { owner: entryPath };
  const elements: VfxElementSpec[] = [];
  const emitters: VfxEmitterSpec[] = [];
  for (const useStmt of unit.uses) {
    applyUseStatement(
      useStmt,
      entryPath,
      idx,
      entryDesignEnv,
      elements,
      emitters,
      inheritedProps,
      rootEnv,
      paletteOwnerRef,
    );
  }
  for (const [k, v] of entryEnv) rootEnv.set(k, v);
  for (const el of unit.entryElements)
    elements.push(resolveEntryElement(el, idx, entryEnv, entryDesignEnv, entryParams, entryPath));
  for (const em of unit.entryEmitters)
    emitters.push(resolveEntryEmitter(em, idx, entryEnv, entryDesignEnv, entryParams, entryPath));
  const mergedProps = new Map<string, AshfoxExpr>(inheritedProps);
  for (const [k, v] of Object.entries(unit.props)) mergedProps.set(k, v);
  if (Object.hasOwn(unit.props, 'palette')) paletteOwnerRef.owner = entryPath;
  const palette = resolvePalette(mergedProps, rootEnv, paletteOwnerRef.owner);
  return buildVfxRecipe(unit.id, mergedProps, palette, elements, emitters, entryPath, rootEnv);
};
