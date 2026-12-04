import type {
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../../project/program/syntax/blockAst';
import type { VfxSourceUnit } from '../../project/vfx/contract';
import { type VfxParamEnv } from '../../project/vfx/expr';
import { assertUniqueVfxStatements } from '../../project/vfx/keys';
import { readPaletteBlockWithEnv } from '../../project/vfx/source';
import type { VfxPalette } from '../../vfx/contract';

/** Cross-module lookup tables of exported VFX designs, palettes, elements, emitters, and recipes. */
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

/** Merges an override block over a base template block after rejecting duplicate keys. */
export const mergeBlocks = (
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

/** Builds a parameter environment combining owner design values, module defaults, and overrides. */
export const envForOwner = (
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

/** Replaces qualified design path references in an expression with resolved design values. */
export const substituteExprDesigns = (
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

/** Substitutes design references across every statement inside a named block. */
export const substituteNamedBlockDesigns = (
  block: AshfoxNamedBlock,
  env: ReadonlyMap<string, AshfoxExpr>,
): AshfoxNamedBlock => ({
  ...block,
  block: {
    ...block.block,
    statements: block.block.statements.map((s) => substituteStmtDesigns(s, env)),
  },
});

/** Substitutes design references in a map of `use` override expressions. */
export const substituteOverridesDesigns = (
  overrides: ReadonlyMap<string, AshfoxExpr>,
  env: ReadonlyMap<string, AshfoxExpr>,
): Map<string, AshfoxExpr> => {
  const out = new Map<string, AshfoxExpr>();
  for (const [k, v] of overrides) out.set(k, substituteExprDesigns(v, env));
  return out;
};

/** Extracts a 4-stop VFX palette from a design block when `core`, `mid`, and `edge`/`outer` are colors. */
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

/** Evaluates deferred palette blocks against a resolved design environment and indexes them. */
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

/** Indexes a VFX source unit's exported params, designs, palettes, elements, emitters, and recipes. */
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
