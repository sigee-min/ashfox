import type {
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../../project/program/syntax/blockAst';
import type { VfxSourceUnit } from '../../project/vfx/contract';
import { type VfxParamEnv } from '../../project/vfx/expr';
import type { VfxDeclaration } from '../../project/vfx/keys';
import type { VfxPalette } from '../../vfx/contract';

export interface VfxScope {
  readonly path: string;
  readonly unit: VfxSourceUnit;
  readonly imports: ReadonlyMap<string, string>;
  readonly designs: VfxParamEnv;
  readonly palettes: ReadonlyMap<string, VfxPalette>;
}

export type VfxModuleIndex = ReadonlyMap<string, VfxScope>;

/** A qualified name crosses one import edge in its declaring unit. */
export const resolveExport = (idx: VfxModuleIndex, owner: string, ref: string) => {
  const scope = idx.get(owner)!;
  const dot = ref.indexOf('.');
  if (dot < 0) return { scope, name: ref };
  const path = scope.imports.get(ref.slice(0, dot));
  return path === undefined ? undefined : { scope: idx.get(path)!, name: ref.slice(dot + 1) };
};

/** Keep both source bodies intact until the domain reader knows the concrete schema. */
export const inheritVfx = (
  template: { readonly block: AshfoxNamedBlock; readonly ownerPath: string },
  override: AshfoxNamedBlock,
): VfxDeclaration => ({
  name: override.name ?? template.block.name,
  typeRef: template.block.typeRef,
  span: template.block.span,
  block: {
    kind: 'inherited',
    base: template.block.block,
    ownerPath: template.ownerPath,
    override: override.block,
  },
});

/** Builds a parameter environment combining owner design values, module defaults, and overrides. */
export const envForOwner = (scope: VfxScope, extra: ReadonlyMap<string, AshfoxExpr>): VfxParamEnv =>
  new Map([...scope.designs, ...Object.entries(scope.unit.params), ...extra]);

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
