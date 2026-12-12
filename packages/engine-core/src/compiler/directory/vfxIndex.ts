import type {
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from "../../project/program/syntax/blockAst";
import type { VfxSourceUnit } from "../../project/vfx/contract";
import { failVfx, type VfxParamEnv } from "../../project/vfx/expr";
import type { VfxDeclaration } from "../../project/vfx/keys";
import type { VfxPalette } from "../../vfx/contract";

export interface VfxScope {
  readonly path: string;
  readonly unit: VfxSourceUnit;
  readonly imports: ReadonlyMap<string, string>;
  readonly designs: VfxParamEnv;
  readonly palettes: ReadonlyMap<string, VfxPalette>;
}

export type VfxModuleIndex = ReadonlyMap<string, VfxScope>;

/** A qualified name crosses one import edge in its declaring unit. */
export const resolveExport = (
  idx: VfxModuleIndex,
  owner: string,
  ref: string,
) => {
  const scope = idx.get(owner)!;
  const dot = ref.indexOf(".");
  if (dot < 0) return { scope, name: ref };
  const path = scope.imports.get(ref.slice(0, dot));
  return path === undefined
    ? undefined
    : { scope: idx.get(path)!, name: ref.slice(dot + 1) };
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
    kind: "inherited",
    base: template.block.block,
    ownerPath: template.ownerPath,
    override: override.block,
  },
});

/** Builds a parameter environment combining owner design values, module defaults, and overrides. */
export const envForOwner = (
  scope: VfxScope,
  extra: ReadonlyMap<string, AshfoxExpr>,
): VfxParamEnv =>
  new Map([...scope.designs, ...Object.entries(scope.unit.params), ...extra]);

type BindExpr = (expr: AshfoxExpr) => AshfoxExpr;

/** Bind parameter chains before moving expressions across an import edge. */
export const bindVfxExpressions = (
  file: string,
  env: VfxParamEnv,
): BindExpr => {
  const resolved = new Map<string, AshfoxExpr>();
  const active = new Set<string>();
  const visit: BindExpr = (expr) => {
    if (expr.kind !== "path") return mapChildren(expr, visit);
    const name = expr.value;
    const cached = resolved.get(name);
    if (cached) return cached;
    const value = env.get(name);
    if (!value) {
      if (name.includes("."))
        return failVfx(file, expr.span, "visible design field", name);
      return expr;
    }
    if (active.has(name) || active.size >= 17) {
      return failVfx(file, expr.span, "bounded parameter expression", name);
    }
    active.add(name);
    const bound = visit(value);
    active.delete(name);
    resolved.set(name, bound);
    return bound;
  };
  return visit;
};

const mapChildren = (expr: AshfoxExpr, visit: BindExpr): AshfoxExpr => {
  switch (expr.kind) {
    case "unary":
      return { ...expr, operand: visit(expr.operand) };
    case "binary":
      return {
        ...expr,
        left: visit(expr.left),
        right: visit(expr.right),
      };
    case "range":
      return {
        ...expr,
        min: visit(expr.min),
        max: visit(expr.max),
      };
    case "transition":
      return {
        ...expr,
        steps: expr.steps.map((s) => ({ ...s, value: visit(s.value) })),
      };
    case "call":
      return { ...expr, args: expr.args.map((a) => visit(a)) };
    case "member":
      return { ...expr, object: visit(expr.object) };
    case "tuple":
    case "list":
      return { ...expr, elements: expr.elements.map((e) => visit(e)) };
    case "map":
      return {
        ...expr,
        entries: expr.entries.map((e) => ({ ...e, value: visit(e.value) })),
      };
    default:
      return expr;
  }
};

const substituteStmtDesigns = (
  stmt: AshfoxStatement,
  bind: BindExpr,
): AshfoxStatement => {
  if (stmt.kind === "assign") return { ...stmt, value: bind(stmt.value) };
  if (stmt.kind !== "named-block") return stmt;
  return {
    ...stmt,
    block: {
      ...stmt.block,
      statements: stmt.block.statements.map((s) =>
        substituteStmtDesigns(s, bind),
      ),
    },
  };
};

/** Substitutes design references across every statement inside a named block. */
export const substituteNamedBlockDesigns = (
  block: AshfoxNamedBlock,
  bind: BindExpr,
): AshfoxNamedBlock => ({
  ...block,
  block: {
    ...block.block,
    statements: block.block.statements.map((s) =>
      substituteStmtDesigns(s, bind),
    ),
  },
});

/** Extracts a 4-stop VFX palette from a design block when `core`, `mid`, and `edge`/`outer` are colors. */
export const buildDesignPalette = (
  fields: Readonly<Record<string, AshfoxExpr>>,
  name: string,
): VfxPalette | null => {
  const core = fields.core;
  const mid = fields.mid;
  const edge = fields.edge ?? fields.outer;
  if (core?.kind !== "color" || mid?.kind !== "color" || edge?.kind !== "color")
    return null;
  const smoke = fields.smoke;
  return {
    name,
    core: core.value,
    mid: mid.value,
    edge: edge.value,
    smoke: smoke?.kind === "color" ? smoke.value : "#22242c",
  };
};
