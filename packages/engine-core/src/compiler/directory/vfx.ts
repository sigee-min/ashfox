import type {
  AshfoxBareStmt,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../../project/program/syntax/blockAst';
import { collectBlockAssigns } from '../../project/program/syntax/blockLowering';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import { VfxInputError, type VfxSourceUnit } from '../../project/vfx/contract';
import { recipeFields, type VfxDeclaration } from '../../project/vfx/declarations';
import { readVfxEmitter } from '../../project/vfx/emitters';
import { asName, failVfx, VFX_HEX, type VfxParamEnv } from '../../project/vfx/expr';
import {
  buildVfxRecipe,
  parseVfxSource,
  readPaletteBlockWithEnv,
  readVfxElement,
} from '../../project/vfx/source';
import { auditVfx } from '../../vfx/audit';
import { lowerBedrockParticles, type BedrockParticlePack } from '../../vfx/bedrock';
import { compileVfxRecipe, findVfxEmitterTimingIssue } from '../../vfx/compile';
import type {
  CompiledVfx,
  VfxElementSpec,
  VfxEmitterSpec,
  VfxPalette,
  VfxRecipe,
} from '../../vfx/contract';
import { emitVfxRuntimeSpec, type VfxRuntimeSpec } from '../../vfx/specEmit';
import { preflightVfxTextureBudget } from '../../vfx/texBudget';
import { assetImportResolver } from './imports';
import { readUnit, type FilesByPath } from './workspace';

const resolveVfxImportPath = assetImportResolver(
  'vfx.import',
  VfxInputError,
  'existing VFX module file',
);

interface VfxScope {
  readonly path: string;
  readonly unit: VfxSourceUnit;
  readonly imports: ReadonlyMap<string, string>;
  readonly designs: VfxParamEnv;
  readonly palettes: ReadonlyMap<string, VfxPalette>;
}

type VfxModuleIndex = ReadonlyMap<string, VfxScope>;
type BindExpr = (expr: AshfoxExpr) => AshfoxExpr;

interface VfxRecipeParts {
  readonly elements: VfxElementSpec[];
  readonly emitters: VfxEmitterSpec[];
  readonly props: Map<string, AshfoxExpr>;
  palette: { readonly owner: string; readonly env: VfxParamEnv };
}

const resolveVfxExport = (idx: VfxModuleIndex, owner: string, ref: string) => {
  const scope = idx.get(owner)!;
  const dot = ref.indexOf('.');
  if (dot < 0) return { scope, name: ref };
  const path = scope.imports.get(ref.slice(0, dot));
  return path === undefined ? undefined : { scope: idx.get(path)!, name: ref.slice(dot + 1) };
};

const mapVfxExprChildren = (expr: AshfoxExpr, visit: BindExpr): AshfoxExpr => {
  switch (expr.kind) {
    case 'unary':
      return { ...expr, operand: visit(expr.operand) };
    case 'binary':
      return { ...expr, left: visit(expr.left), right: visit(expr.right) };
    case 'range':
      return { ...expr, min: visit(expr.min), max: visit(expr.max) };
    case 'transition':
      return {
        ...expr,
        steps: expr.steps.map((s) => ({ ...s, value: visit(s.value) })),
      };
    case 'call':
      return { ...expr, args: expr.args.map((a) => visit(a)) };
    case 'member':
      return { ...expr, object: visit(expr.object) };
    case 'tuple':
    case 'list':
      return { ...expr, elements: expr.elements.map((e) => visit(e)) };
    case 'map':
      return {
        ...expr,
        entries: expr.entries.map((e) => ({ ...e, value: visit(e.value) })),
      };
    default:
      return expr;
  }
};

const bindVfxExpressions = (file: string, env: VfxParamEnv): BindExpr => {
  const resolved = new Map<string, AshfoxExpr>();
  const active = new Set<string>();
  const visit: BindExpr = (expr) => {
    if (expr.kind !== 'path') return mapVfxExprChildren(expr, visit);
    const name = expr.value;
    const cached = resolved.get(name);
    if (cached) return cached;
    const value = env.get(name);
    if (!value) {
      if (expr.segments.length > 1) return failVfx(file, expr.span, 'visible design field', name);
      return expr;
    }
    if (active.has(name) || active.size >= 17) {
      return failVfx(file, expr.span, 'bounded parameter expression', name);
    }
    active.add(name);
    const bound = visit(value);
    active.delete(name);
    resolved.set(name, bound);
    return bound;
  };
  return visit;
};

const substituteVfxStmt = (stmt: AshfoxStatement, bind: BindExpr): AshfoxStatement => {
  if (stmt.kind === 'assign') return { ...stmt, value: bind(stmt.value) };
  if (stmt.kind !== 'named-block') return stmt;
  return {
    ...stmt,
    block: {
      ...stmt.block,
      statements: stmt.block.statements.map((s) => substituteVfxStmt(s, bind)),
    },
  };
};

const ownVfxBlock = (blocks: Readonly<Record<string, AshfoxNamedBlock>>, name: string) =>
  Object.hasOwn(blocks, name) ? blocks[name] : undefined;

const addVfxBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  idx: VfxModuleIndex,
  env: VfxParamEnv,
  overrides: VfxParamEnv,
  parts: VfxRecipeParts,
): void => {
  const element = stmt.blockKind === 'element';
  const read = (decl: VfxDeclaration, params: VfxParamEnv) => {
    if (element) parts.elements.push(readVfxElement(decl, file, params));
    else parts.emitters.push(readVfxEmitter(decl, file, params));
  };
  if (!stmt.typeRef?.includes('.')) return read(stmt, env);
  const target = resolveVfxExport(idx, file, stmt.typeRef);
  const block =
    target &&
    ownVfxBlock(
      element ? target.scope.unit.elementBlocks : target.scope.unit.emitterBlocks,
      target.name,
    );
  if (!target || !block) {
    return failVfx(file, stmt.span, `exported VFX ${stmt.blockKind}`, stmt.typeRef);
  }
  const bind = bindVfxExpressions(file, env);
  const resolved: AshfoxNamedBlock = {
    ...stmt,
    block: {
      ...stmt.block,
      statements: stmt.block.statements.map((s) => substituteVfxStmt(s, bind)),
    },
  };
  read(
    {
      name: resolved.name ?? block.name,
      typeRef: block.typeRef,
      span: block.span,
      block: {
        kind: 'inherited',
        base: block.block,
        ownerPath: target.scope.path,
        override: resolved.block,
      },
    },
    new Map([...target.scope.designs, ...Object.entries(target.scope.unit.params), ...overrides]),
  );
};

const readVfxUseOverrides = (
  stmt: AshfoxBareStmt | AshfoxNamedBlock,
  params: Readonly<Record<string, AshfoxExpr>>,
  withRoot: boolean,
  file: string,
  entryEnv: VfxParamEnv,
): Map<string, AshfoxExpr> => {
  const overrides = new Map<string, AshfoxExpr>();
  if (stmt.kind === 'bare') return overrides;
  const allowed = [...Object.keys(params), ...(withRoot ? Object.keys(recipeFields) : [])];
  for (const child of stmt.block.statements) {
    if (child.kind === 'assign' && !allowed.includes(child.path)) {
      failVfx(file, child.span, 'declared param or root key', child.path, allowed);
    }
  }
  const bind = bindVfxExpressions(file, entryEnv);
  for (const [k, v] of collectBlockAssigns(stmt.block, file, failVfx, false)) {
    overrides.set(k, k === 'palette' ? v : bind(v));
  }
  return overrides;
};

const writeVfxRootProp = (
  parts: VfxRecipeParts,
  owner: string,
  env: VfxParamEnv,
  bind: BindExpr,
  key: string,
  value: AshfoxExpr,
): void => {
  if (parts.props.has(key)) return;
  if (key === 'palette') parts.palette = { owner, env };
  parts.props.set(key, key === 'palette' ? value : bind(value));
};

const expandVfxRecipeUse = (
  recipe: AshfoxNamedBlock,
  owner: string,
  idx: VfxModuleIndex,
  env: VfxParamEnv,
  overrides: VfxParamEnv,
  parts: VfxRecipeParts,
): void => {
  const bindOwner = bindVfxExpressions(owner, env);
  for (const child of recipe.block.statements) {
    if (child.kind === 'assign') {
      writeVfxRootProp(parts, owner, env, bindOwner, child.path, child.value);
    } else if (
      child.kind === 'named-block' &&
      (child.blockKind === 'element' || child.blockKind === 'emitter')
    ) {
      addVfxBlock(child, owner, idx, env, overrides, parts);
    } else {
      failVfx(
        owner,
        child.span,
        'recipe statement',
        child.kind === 'named-block' ? child.blockKind : child.kind,
        ['element', 'emitter'],
      );
    }
  }
};

const applyVfxUse = (
  stmt: AshfoxBareStmt | AshfoxNamedBlock,
  file: string,
  idx: VfxModuleIndex,
  entryEnv: VfxParamEnv,
  parts: VfxRecipeParts,
): void => {
  const first = stmt.kind === 'bare' ? stmt.items[0] : undefined;
  const ref =
    stmt.kind === 'named-block' && stmt.name
      ? stmt.name
      : first?.kind === 'expr' && first.value.kind === 'path'
        ? first.value.value
        : failVfx(file, stmt.span, 'use <module.recipe|element|emitter>', 'invalid use');
  const target = resolveVfxExport(idx, file, ref);
  if (!target) return failVfx(file, stmt.span, 'exported recipe, element, or emitter', ref);
  const { scope, name } = target;
  const recipe = ownVfxBlock(scope.unit.recipeBlocks, name);
  const block =
    recipe ??
    ownVfxBlock(scope.unit.elementBlocks, name) ??
    ownVfxBlock(scope.unit.emitterBlocks, name);
  if (!block) return failVfx(file, stmt.span, 'exported recipe, element, or emitter', ref);
  const overrides = readVfxUseOverrides(stmt, scope.unit.params, Boolean(recipe), file, entryEnv);
  const env = new Map([...scope.designs, ...Object.entries(scope.unit.params), ...overrides]);
  if (!recipe) return addVfxBlock(block, scope.path, idx, env, overrides, parts);
  expandVfxRecipeUse(recipe, scope.path, idx, env, overrides, parts);
  for (const [k, v] of overrides) {
    if (!Object.hasOwn(recipeFields, k)) continue;
    parts.props.set(k, v);
    if (k === 'palette') parts.palette = { owner: file, env: entryEnv };
  }
};

const collectVfxModules = (
  entryPath: string,
  unit: VfxSourceUnit,
  files: FilesByPath,
  paths: Set<string>,
  parsed?: Map<string, VfxSourceUnit>,
) => {
  const bindings = new Map<string, ReadonlyMap<string, string>>();
  const units = new Map([[entryPath, unit]]);
  for (const [owner, source] of units) {
    const imports = new Map<string, string>();
    for (const imp of source.imports) {
      if (imports.has(imp.alias)) {
        throw new VfxInputError({
          code: 'vfx.import',
          file: owner,
          span: imp.pathSpan,
          pointer: 'import',
          expected: 'unique import alias',
          actual: imp.alias,
        });
      }
      const path = resolveVfxImportPath(owner, imp, files);
      imports.set(imp.alias, path);
      if (units.has(path)) continue;
      paths.add(path);
      units.set(path, readUnit(parsed, parseVfxSource, files.get(path)!.source, path));
    }
    bindings.set(owner, imports);
  }
  return { units, bindings };
};

const buildVfxDesignEnv = (
  source: VfxSourceUnit,
  imports: ReadonlyMap<string, string>,
  units: ReadonlyMap<string, VfxSourceUnit>,
): Map<string, AshfoxExpr> => {
  const designs = new Map<string, AshfoxExpr>();
  for (const [dName, fields] of Object.entries(source.designs ?? {})) {
    for (const [f, expr] of Object.entries(fields)) designs.set(`${dName}.${f}`, expr);
  }
  for (const [alias, targetPath] of imports) {
    for (const [dName, fields] of Object.entries(units.get(targetPath)?.designs ?? {})) {
      for (const [f, expr] of Object.entries(fields)) {
        designs.set(`${alias}.${dName}.${f}`, expr);
      }
    }
  }
  return designs;
};

const buildVfxModuleIndex = (
  unit: VfxSourceUnit,
  entryPath: string,
  files: FilesByPath,
  paths: Set<string>,
  parsed?: Map<string, VfxSourceUnit>,
): VfxModuleIndex => {
  const { units, bindings } = collectVfxModules(entryPath, unit, files, paths, parsed);
  const resolved = resolveCrossModuleDesignGraph(
    new Map(
      [...units].map(([p, u]) => [
        p,
        {
          imports: u.imports,
          rawDesigns: u.designs,
          designChecks: u.designChecks,
        },
      ]),
    ),
    resolveVfxImportPath,
    undefined,
    (file, design, check) => {
      throw new VfxInputError({
        code: 'vfx.syntax',
        file,
        pointer: design,
        expected: `passing design check "${design}.${check}"`,
        actual: 'failed',
      });
    },
  );
  for (const [unitPath, u] of units) {
    const designs = resolved.get(unitPath);
    if (designs && Object.keys(designs).length > 0) units.set(unitPath, { ...u, designs });
  }
  const scopes = new Map<string, VfxScope>();
  for (const [path, source] of units) {
    const imports = bindings.get(path)!;
    const designs = buildVfxDesignEnv(source, imports, units);
    const palettes = new Map(Object.entries(source.palettes));
    for (const [name, block] of Object.entries(source.paletteBlocks ?? {})) {
      palettes.set(name, readPaletteBlockWithEnv(block, path, designs));
    }
    scopes.set(path, { path, unit: source, imports, designs, palettes });
  }
  return scopes;
};

const lookupVfxPalette = (
  props: ReadonlyMap<string, AshfoxExpr>,
  idx: VfxModuleIndex,
  entryPath: string,
  env: VfxParamEnv,
  fallback: VfxPalette | null,
  paletteOwner = entryPath,
): VfxPalette => {
  const paletteRef = props.has('palette') ? asName(props.get('palette')!, entryPath, env) : null;
  if (!paletteRef) {
    if (fallback) return fallback;
    throw new VfxInputError({
      code: 'vfx.palette',
      file: entryPath,
      pointer: 'palette',
      expected: 'palette declaration or palette = <name>',
      actual: 'missing',
    });
  }
  const target = resolveVfxExport(idx, paletteOwner, paletteRef);
  let resolved = target?.scope.palettes.get(target.name);
  if (!resolved && target) {
    const fields = target.scope.unit.designs?.[target.name];
    const core = fields?.core;
    const mid = fields?.mid;
    const edge = fields?.edge ?? fields?.outer;
    const smoke = fields?.smoke;
    if (
      core?.kind === 'color' &&
      mid?.kind === 'color' &&
      edge?.kind === 'color' &&
      smoke?.kind === 'color'
    ) {
      resolved = {
        name: paletteRef,
        core: core.value,
        mid: mid.value,
        edge: edge.value,
        smoke: smoke.value,
      };
    }
  }
  if (!resolved) {
    throw new VfxInputError({
      code: 'vfx.palette',
      file: entryPath,
      pointer: 'palette',
      expected: 'known or imported palette name',
      actual: paletteRef,
    });
  }
  const translucent = [resolved.core, resolved.mid, resolved.edge, resolved.smoke].find(
    (hex) => !VFX_HEX.test(hex),
  );
  if (translucent) {
    throw new VfxInputError({
      code: 'vfx.palette',
      file: entryPath,
      pointer: 'palette',
      expected: 'palette of opaque #rrggbb colors',
      actual: `${paletteRef} has ${translucent}`,
    });
  }
  return resolved;
};

const assembleVfxRecipe = (
  unit: VfxSourceUnit,
  entryPath: string,
  idx: VfxModuleIndex,
): VfxRecipe => {
  const firstDeferredName = Object.keys(unit.paletteBlocks ?? {})[0];
  const fallbackPalette =
    unit.recipe?.palette ??
    Object.values(unit.palettes)[0] ??
    (firstDeferredName ? idx.get(entryPath)!.palettes.get(firstDeferredName) : undefined) ??
    null;
  if (unit.recipe) {
    return {
      ...unit.recipe,
      palette: lookupVfxPalette(
        new Map(Object.entries(unit.props)),
        idx,
        entryPath,
        new Map(Object.entries(unit.params)),
        unit.recipe.palette,
        entryPath,
      ),
    };
  }
  const entryParams = new Map(Object.entries(unit.params));
  const env = new Map([...idx.get(entryPath)!.designs, ...entryParams]);
  const parts: VfxRecipeParts = {
    elements: [],
    emitters: [],
    props: new Map(),
    palette: { owner: entryPath, env },
  };
  for (const stmt of unit.uses) applyVfxUse(stmt, entryPath, idx, env, parts);
  for (const el of unit.entryElements) addVfxBlock(el, entryPath, idx, env, entryParams, parts);
  for (const em of unit.entryEmitters) addVfxBlock(em, entryPath, idx, env, entryParams, parts);
  const bind = bindVfxExpressions(entryPath, env);
  for (const [k, v] of Object.entries(unit.props)) {
    if (k === 'palette') parts.palette = { owner: entryPath, env };
    parts.props.set(k, k === 'palette' ? v : bind(v));
  }
  const palette = lookupVfxPalette(
    parts.props,
    idx,
    entryPath,
    parts.palette.env,
    fallbackPalette,
    parts.palette.owner,
  );
  return buildVfxRecipe(unit.id, parts.props, palette, parts.elements, parts.emitters, entryPath);
};

export const compileDirectoryVfx = (
  files: FilesByPath,
  entryPath: string,
  parsed?: Map<string, VfxSourceUnit>,
): {
  readonly unit: VfxSourceUnit;
  readonly recipe: VfxRecipe;
  readonly compiled: CompiledVfx;
  readonly spec: VfxRuntimeSpec;
  readonly bedrock: BedrockParticlePack;
  readonly paths: ReadonlySet<string>;
} => {
  const entry = files.get(entryPath);
  if (!entry) {
    throw new VfxInputError({
      code: 'vfx.entry',
      file: entryPath,
      pointer: 'entry',
      expected: 'vfx source file',
      actual: 'missing',
    });
  }
  const unit = readUnit(parsed, parseVfxSource, entry.source, entryPath);
  if (unit.kind !== 'vfx') {
    throw new VfxInputError({
      code: 'vfx.entry',
      file: entryPath,
      pointer: 'vfx',
      expected: 'vfx top declaration',
      actual: unit.kind,
    });
  }
  const paths = new Set<string>([entryPath]);
  const idx = buildVfxModuleIndex(unit, entryPath, files, paths, parsed);
  const recipe = assembleVfxRecipe(unit, entryPath, idx);
  const timing = findVfxEmitterTimingIssue(recipe.emitters, recipe.durationSeconds, recipe.loop);
  if (timing) throw new VfxInputError({ code: 'vfx.timing', file: entryPath, ...timing });
  const textureBudget = preflightVfxTextureBudget(recipe.elements);
  if (textureBudget) {
    throw new VfxInputError({
      code: 'vfx.audit',
      file: entryPath,
      pointer: 'budget',
      expected: 'texture bytes within the effect atlas budget',
      actual: textureBudget,
    });
  }
  const compiled = compileVfxRecipe(recipe);
  const audit = auditVfx(compiled);
  if (!audit.passed) {
    throw new VfxInputError({
      code: 'vfx.audit',
      file: entryPath,
      pointer: 'budget',
      expected: `passing VFX audit (score=${audit.score})`,
      actual: audit.hardGateFailures.join('; ') || `score ${audit.score}`,
    });
  }
  return {
    unit,
    recipe,
    compiled,
    spec: emitVfxRuntimeSpec(compiled),
    bedrock: lowerBedrockParticles(recipe),
    paths,
  };
};

export const vfxExportWarnings = (product: {
  readonly sourcePath: string;
  readonly vfx: { readonly name: string };
  readonly bedrock: BedrockParticlePack;
}): readonly {
  readonly severity: 'warning';
  readonly code: string;
  readonly file: string;
  readonly message: string;
  readonly hint: string;
}[] =>
  product.bedrock.losses.length === 0
    ? []
    : [
        {
          severity: 'warning',
          code: 'vfx.bedrock.unsupported',
          file: product.sourcePath,
          message: `Bedrock .particle.json for VFX "${product.vfx.name}" cannot express: ${product.bedrock.losses
            .map((loss) => `${loss.subject} ${loss.feature} (${loss.detail})`)
            .join('; ')}.`,
          hint: 'The GLB and flipbook keep this behaviour; Bedrock playback will differ.',
        },
      ];
