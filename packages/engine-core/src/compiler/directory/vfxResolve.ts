import type {
  AshfoxBareStmt,
  AshfoxExpr,
  AshfoxNamedBlock,
} from "../../project/program/syntax/blockAst";
import { collectBlockAssigns } from "../../project/program/syntax/blockLowering";
import type { VfxSourceUnit } from "../../project/vfx/contract";
import { readVfxEmitter } from "../../project/vfx/emitters";
import { failVfx, type VfxParamEnv } from "../../project/vfx/expr";
import {
  assertVfxKey,
  VFX_KEYS,
  type VfxDeclaration,
} from "../../project/vfx/keys";
import { buildVfxRecipe, readVfxElement } from "../../project/vfx/source";
import type {
  VfxElementSpec,
  VfxEmitterSpec,
  VfxPalette,
  VfxRecipe,
} from "../../vfx/contract";
import {
  envForOwner,
  inheritVfx,
  resolveExport,
  bindVfxExpressions,
  substituteNamedBlockDesigns,
  type VfxModuleIndex,
} from "./vfxIndex";

const useTargetName = (stmt: AshfoxBareStmt, file: string): string => {
  const first = stmt.items[0];
  if (!first || first.kind !== "expr" || first.value.kind !== "path") {
    return failVfx(
      file,
      stmt.span,
      "use <module.recipe|element|emitter>",
      "invalid use",
    );
  }
  return first.value.value;
};

const readUseOverrides = (
  stmt: AshfoxBareStmt,
  file: string,
  entryEnv: VfxParamEnv,
): Map<string, AshfoxExpr> => {
  if (!stmt.block) return new Map();
  const bind = bindVfxExpressions(file, entryEnv);
  const overrides = collectBlockAssigns(stmt.block, file, failVfx, false);
  for (const [key, value] of overrides) {
    if (key !== "palette") overrides.set(key, bind(value));
  }
  return overrides;
};

const assertUseOverrideKeys = (
  stmt: AshfoxBareStmt,
  params: Readonly<Record<string, AshfoxExpr>>,
  withRoot: boolean,
  file: string,
): void => {
  const allowed = [...Object.keys(params), ...(withRoot ? VFX_KEYS.root : [])];
  for (const child of stmt.block?.statements ?? []) {
    if (child.kind === "assign" && !allowed.includes(child.path)) {
      failVfx(
        file,
        child.span,
        "declared param or root key",
        child.path,
        allowed,
      );
    }
  }
};

interface RecipeParts {
  readonly elements: VfxElementSpec[];
  readonly emitters: VfxEmitterSpec[];
  readonly props: Map<string, AshfoxExpr>;
  palette: { readonly owner: string; readonly env: VfxParamEnv };
}

// Palette names cross import edges via resolveExport, separately from design fields.
const rootWriter = (parts: RecipeParts, owner: string, env: VfxParamEnv) => {
  const bind = bindVfxExpressions(owner, env);
  return (key: string, value: AshfoxExpr) => {
    if (key === "palette") parts.palette = { owner, env };
    parts.props.set(key, key === "palette" ? value : bind(value));
  };
};

const ownBlock = (
  blocks: Readonly<Record<string, AshfoxNamedBlock>>,
  name: string,
) => (Object.hasOwn(blocks, name) ? blocks[name] : undefined);

const addBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  idx: VfxModuleIndex,
  env: VfxParamEnv,
  overrides: VfxParamEnv,
  parts: RecipeParts,
): void => {
  const element = stmt.blockKind === "element";
  const read = (decl: VfxDeclaration, params: VfxParamEnv) => {
    if (element) parts.elements.push(readVfxElement(decl, file, params));
    else parts.emitters.push(readVfxEmitter(decl, file, params));
  };
  if (!stmt.typeRef?.includes(".")) return read(stmt, env);
  const target = resolveExport(idx, file, stmt.typeRef);
  const block =
    target &&
    ownBlock(
      element
        ? target.scope.unit.elementBlocks
        : target.scope.unit.emitterBlocks,
      target.name,
    );
  if (!target || !block)
    return failVfx(
      file,
      stmt.span,
      `exported VFX ${stmt.blockKind}`,
      stmt.typeRef,
    );
  const resolved = substituteNamedBlockDesigns(
    stmt,
    bindVfxExpressions(file, env),
  );
  read(
    inheritVfx({ block, ownerPath: target.scope.path }, resolved),
    envForOwner(target.scope, overrides),
  );
};

const expandRecipeUse = (
  recipe: AshfoxNamedBlock,
  owner: string,
  idx: VfxModuleIndex,
  env: VfxParamEnv,
  overrides: VfxParamEnv,
  parts: RecipeParts,
): void => {
  const writeRoot = rootWriter(parts, owner, env);
  for (const stmt of recipe.block.statements) {
    if (stmt.kind === "assign") {
      assertVfxKey(stmt.path, "root", owner, stmt.span);
      if (!parts.props.has(stmt.path)) writeRoot(stmt.path, stmt.value);
    } else if (
      stmt.kind === "named-block" &&
      (stmt.blockKind === "element" || stmt.blockKind === "emitter")
    ) {
      addBlock(stmt, owner, idx, env, overrides, parts);
    } else {
      const actual = stmt.kind === "named-block" ? stmt.blockKind : stmt.kind;
      failVfx(owner, stmt.span, "recipe statement", actual, [
        "element",
        "emitter",
      ]);
    }
  }
};

const applyUseStatement = (
  stmt: AshfoxBareStmt,
  file: string,
  idx: VfxModuleIndex,
  entryEnv: VfxParamEnv,
  parts: RecipeParts,
): void => {
  const ref = useTargetName(stmt, file);
  const target = resolveExport(idx, file, ref);
  if (!target)
    return failVfx(
      file,
      stmt.span,
      "exported recipe, element, or emitter",
      ref,
    );
  const { scope, name } = target;
  const recipe = ownBlock(scope.unit.recipeBlocks, name);
  const block =
    recipe ??
    ownBlock(scope.unit.elementBlocks, name) ??
    ownBlock(scope.unit.emitterBlocks, name);
  if (!block)
    return failVfx(
      file,
      stmt.span,
      "exported recipe, element, or emitter",
      ref,
    );
  assertUseOverrideKeys(stmt, scope.unit.params, !!recipe, file);
  const overrides = readUseOverrides(stmt, file, entryEnv);
  const env = envForOwner(scope, overrides);
  if (!recipe) return addBlock(block, scope.path, idx, env, overrides, parts);
  expandRecipeUse(recipe, scope.path, idx, env, overrides, parts);
  for (const [key, value] of overrides) {
    if (!(VFX_KEYS.root as readonly string[]).includes(key)) continue;
    parts.props.set(key, value);
    if (key === "palette") parts.palette = { owner: file, env: entryEnv };
  }
};

/** Resolves `use` statements and entry elements/emitters to assemble one compiled VFX recipe. */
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
  const entryParams = new Map(Object.entries(unit.params));
  const env = new Map([...idx.get(entryPath)!.designs, ...entryParams]);
  const parts: RecipeParts = {
    elements: [],
    emitters: [],
    props: new Map(),
    palette: { owner: entryPath, env },
  };
  for (const stmt of unit.uses)
    applyUseStatement(stmt, entryPath, idx, env, parts);
  for (const el of unit.entryElements)
    addBlock(el, entryPath, idx, env, entryParams, parts);
  for (const em of unit.entryEmitters)
    addBlock(em, entryPath, idx, env, entryParams, parts);
  const writeRoot = rootWriter(parts, entryPath, env);
  for (const [key, value] of Object.entries(unit.props)) writeRoot(key, value);
  const palette = resolvePalette(
    parts.props,
    parts.palette.env,
    parts.palette.owner,
  );
  return buildVfxRecipe(
    unit.id,
    parts.props,
    palette,
    parts.elements,
    parts.emitters,
    entryPath,
  );
};
