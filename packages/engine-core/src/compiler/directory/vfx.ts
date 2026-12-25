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
import type { DirectoryWorkspaceCache } from './workspace';
import type { VfxTextureLookup, VfxTextureCache } from '../../project/vfx/texture';
import { defaultPaths, INDEX_PATH } from '../../project/stdlib/defaults';
import { auditVfx } from '../../vfx/audit';
import { lowerBedrockParticles, type BedrockParticlePack } from '../../vfx/bedrock';
import { compileVfxRecipe, findVfxEmitterTimingIssue } from '../../vfx/compile';
import type { VfxElementSpec, VfxEmitterSpec, VfxPalette, VfxRecipe } from '../../vfx/contract';
import { emitVfxRuntimeSpec } from '../../vfx/specEmit';
import { preflightVfxTextureBudget } from '../../vfx/texBudget';
import { assetImportResolver } from './imports';
import { readUnit, type FilesByPath } from './units';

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

interface VfxBuild {
  readonly idx: VfxModuleIndex;
  readonly textures: VfxTextureLookup;
}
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
      return { ...expr, steps: expr.steps.map((s) => ({ ...s, value: visit(s.value) })) };
    case 'call':
      return { ...expr, args: expr.args.map(visit) };
    case 'member':
      return { ...expr, object: visit(expr.object) };
    case 'tuple':
    case 'list':
      return { ...expr, elements: expr.elements.map(visit) };
    case 'map':
      return { ...expr, entries: expr.entries.map((e) => ({ ...e, value: visit(e.value) })) };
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

const substituteVfxStmt = (stmt: AshfoxStatement, bind: BindExpr): AshfoxStatement =>
  stmt.kind === 'assign'
    ? { ...stmt, value: bind(stmt.value) }
    : stmt.kind !== 'named-block'
      ? stmt
      : {
          ...stmt,
          block: {
            ...stmt.block,
            statements: stmt.block.statements.map((s) => substituteVfxStmt(s, bind)),
          },
        };

/**
 * A qualified name follows the writing unit's import. A bare name resolves in that unit,
 * then in the texture module the standard index offers.
 */
const vfxTextureLookup =
  (
    files: FilesByPath,
    paths: Set<string>,
    parsed: Map<string, VfxSourceUnit>,
    resolved?: VfxTextureCache,
  ): VfxTextureLookup =>
  (ref, owner) => {
    const unitAt = (path: string) =>
      parsed.get(path) ?? readUnit(parsed, parseVfxSource, files.get(path)!.source, path);
    const dot = ref.indexOf('.');
    const name = ref.slice(dot + 1);
    const offers = (path: string) =>
      files.has(path) && Object.hasOwn(unitAt(path).textureBlocks, name);
    let path: string | undefined = owner;
    if (dot >= 0) {
      const imported = unitAt(owner).imports.find((imp) => imp.alias === ref.slice(0, dot));
      if (!imported) return null;
      path = resolveVfxImportPath(owner, imported, files);
    } else if (!offers(owner)) {
      path = defaultPaths((from) => files.get(from)?.source, 'vfx').find(offers);
      paths.add(INDEX_PATH);
    }
    if (!path || !offers(path)) return null;
    paths.add(path);
    const { textureBlocks, params } = unitAt(path);
    return { block: textureBlocks[name]!, file: path, params, resolved };
  };

const addVfxBlock = (
  stmt: AshfoxNamedBlock,
  file: string,
  build: VfxBuild,
  env: VfxParamEnv,
  overrides: VfxParamEnv,
  parts: VfxRecipeParts,
): void => {
  const { idx } = build;
  const element = stmt.blockKind === 'element';
  const read = (decl: VfxDeclaration, params: VfxParamEnv) => {
    // The workspace lookup never defers, so every element is complete here.
    if (element) parts.elements.push(readVfxElement(decl, file, build.textures, params)!);
    else parts.emitters.push(readVfxEmitter(decl, file, params));
  };
  if (!stmt.typeRef?.includes('.')) return read(stmt, env);
  const target = resolveVfxExport(idx, file, stmt.typeRef);
  const blocks =
    target && (element ? target.scope.unit.elementBlocks : target.scope.unit.emitterBlocks);
  const block = blocks && Object.hasOwn(blocks, target.name) ? blocks[target.name] : undefined;
  if (!target || !block) {
    return failVfx(file, stmt.span, `exported VFX ${stmt.blockKind}`, stmt.typeRef);
  }
  const bind = bindVfxExpressions(file, env);
  read(
    {
      name: stmt.name ?? block.name,
      typeRef: block.typeRef,
      span: block.span,
      block: {
        kind: 'inherited',
        base: block.block,
        ownerPath: target.scope.path,
        override: {
          ...stmt.block,
          statements: stmt.block.statements.map((s) => substituteVfxStmt(s, bind)),
        },
      },
    },
    new Map([...target.scope.designs, ...Object.entries(target.scope.unit.params), ...overrides]),
  );
};

const writeVfxRootProp = (
  parts: VfxRecipeParts,
  owner: string,
  env: VfxParamEnv,
  key: string,
  value: AshfoxExpr,
  overwrite = false,
): void => {
  if (!overwrite && parts.props.has(key)) return;
  if (key === 'palette') parts.palette = { owner, env };
  parts.props.set(key, value);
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

const applyVfxUse = (
  stmt: AshfoxBareStmt | AshfoxNamedBlock,
  file: string,
  build: VfxBuild,
  entryEnv: VfxParamEnv,
  parts: VfxRecipeParts,
): void => {
  const { idx } = build;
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
  const own = (b: Readonly<Record<string, AshfoxNamedBlock>>) =>
    Object.hasOwn(b, name) ? b[name] : undefined;
  const recipe = own(scope.unit.recipeBlocks);
  const block = recipe ?? own(scope.unit.elementBlocks) ?? own(scope.unit.emitterBlocks);
  if (!block) return failVfx(file, stmt.span, 'exported recipe, element, or emitter', ref);
  const overrides = readVfxUseOverrides(stmt, scope.unit.params, Boolean(recipe), file, entryEnv);
  const env = new Map([...scope.designs, ...Object.entries(scope.unit.params), ...overrides]);
  if (!recipe) return addVfxBlock(block, scope.path, build, env, overrides, parts);
  const bindOwner = bindVfxExpressions(scope.path, env);
  for (const child of recipe.block.statements) {
    if (child.kind === 'assign') {
      writeVfxRootProp(
        parts,
        scope.path,
        env,
        child.path,
        child.path === 'palette' ? child.value : bindOwner(child.value),
      );
    } else if (
      child.kind === 'named-block' &&
      (child.blockKind === 'element' || child.blockKind === 'emitter')
    ) {
      addVfxBlock(child, scope.path, build, env, overrides, parts);
    } else {
      failVfx(
        scope.path,
        child.span,
        'recipe statement',
        child.kind === 'named-block' ? child.blockKind : child.kind,
        ['element', 'emitter'],
      );
    }
  }
  for (const [k, v] of overrides) {
    if (Object.hasOwn(recipeFields, k)) writeVfxRootProp(parts, file, entryEnv, k, v, true);
  }
};

const buildVfxModuleIndex = (
  unit: VfxSourceUnit,
  entryPath: string,
  files: FilesByPath,
  paths: Set<string>,
  parsed?: Map<string, VfxSourceUnit>,
): VfxModuleIndex => {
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
  const resolved = resolveCrossModuleDesignGraph(
    new Map(
      [...units].map(([p, u]) => [
        p,
        { imports: u.imports, rawDesigns: u.designs, designChecks: u.designChecks },
      ]),
    ),
    resolveVfxImportPath,
    undefined,
    (file, design, check) =>
      vfxErr('vfx.syntax', file, design, `passing design check "${design}.${check}"`, 'failed'),
  );
  const scopes = new Map<string, VfxScope>();
  for (const [path, source] of units) {
    const imports = bindings.get(path)!;
    const designs = new Map<string, AshfoxExpr>();
    for (const [prefix, unitPath] of [
      ['', path],
      ...[...imports].map(([alias, targetPath]) => [`${alias}.`, targetPath] as const),
    ]) {
      const r = resolved.get(unitPath);
      const src = r && Object.keys(r).length > 0 ? r : units.get(unitPath)?.designs;
      for (const [dName, fields] of Object.entries(src ?? {})) {
        for (const [f, expr] of Object.entries(fields)) designs.set(`${prefix}${dName}.${f}`, expr);
      }
    }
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
    vfxErr(
      'vfx.palette',
      entryPath,
      'palette',
      'palette declaration or palette = <name>',
      'missing',
    );
  }
  const target = resolveVfxExport(idx, paletteOwner, paletteRef!);
  let resolved = target?.scope.palettes.get(target.name);
  if (!resolved && target) {
    const fields = target.scope.unit.designs?.[target.name];
    const [core, mid, edge, smoke] = [
      fields?.core,
      fields?.mid,
      fields?.edge ?? fields?.outer,
      fields?.smoke,
    ];
    if (
      core?.kind === 'color' &&
      mid?.kind === 'color' &&
      edge?.kind === 'color' &&
      smoke?.kind === 'color'
    ) {
      resolved = {
        name: paletteRef!,
        core: core.value,
        mid: mid.value,
        edge: edge.value,
        smoke: smoke.value,
      };
    }
  }
  if (!resolved) {
    vfxErr('vfx.palette', entryPath, 'palette', 'known or imported palette name', paletteRef!);
  }
  const translucent = [resolved!.core, resolved!.mid, resolved!.edge, resolved!.smoke].find(
    (hex) => !VFX_HEX.test(hex),
  );
  if (translucent) {
    vfxErr(
      'vfx.palette',
      entryPath,
      'palette',
      'palette of opaque #rrggbb colors',
      `${paletteRef} has ${translucent}`,
    );
  }
  return resolved!;
};

const assembleVfxRecipe = (unit: VfxSourceUnit, entryPath: string, build: VfxBuild): VfxRecipe => {
  const { idx } = build;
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
  const firstDeferredName = Object.keys(unit.paletteBlocks ?? {})[0];
  const fallbackPalette =
    Object.values(unit.palettes)[0] ??
    (firstDeferredName ? idx.get(entryPath)!.palettes.get(firstDeferredName) : undefined) ??
    null;
  const entryParams = new Map(Object.entries(unit.params));
  const env = new Map([...idx.get(entryPath)!.designs, ...entryParams]);
  const parts: VfxRecipeParts = {
    elements: [],
    emitters: [],
    props: new Map(),
    palette: { owner: entryPath, env },
  };
  for (const stmt of unit.uses) applyVfxUse(stmt, entryPath, build, env, parts);
  for (const el of unit.entryElements) addVfxBlock(el, entryPath, build, env, entryParams, parts);
  for (const em of unit.entryEmitters) addVfxBlock(em, entryPath, build, env, entryParams, parts);
  const bind = bindVfxExpressions(entryPath, env);
  for (const [k, v] of Object.entries(unit.props)) {
    writeVfxRootProp(parts, entryPath, env, k, k === 'palette' ? v : bind(v), true);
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

const vfxErr = (
  code: string,
  file: string,
  pointer: string,
  expected: string,
  actual: string,
): never => {
  throw new VfxInputError({ code, file, pointer, expected, actual });
};

/** A pack texture whose samples are not finite is reported on the entry that used it. */
const compileSamples = (recipe: VfxRecipe, entryPath: string) => {
  try {
    return compileVfxRecipe(recipe);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return vfxErr('vfx.texture', entryPath, 'texture', 'finite texture samples', error.message);
  }
};

export const prepareDirectoryVfx = (
  files: FilesByPath,
  entryPath: string,
  cache?: DirectoryWorkspaceCache,
) => {
  const parsed = cache?.vfxUnits ?? new Map<string, VfxSourceUnit>();
  const entry = files.get(entryPath);
  if (!entry) vfxErr('vfx.entry', entryPath, 'entry', 'vfx source file', 'missing');
  const unit = readUnit(parsed, parseVfxSource, entry!.source, entryPath);
  if (unit.kind !== 'vfx') vfxErr('vfx.entry', entryPath, 'vfx', 'vfx top declaration', unit.kind);
  const paths = new Set<string>([entryPath]);
  const idx = buildVfxModuleIndex(unit, entryPath, files, paths, parsed);
  const textures = vfxTextureLookup(files, paths, parsed, cache?.textures);
  // A standalone parse that could not see a texture left no recipe; the workspace assembles it.
  const recipe = assembleVfxRecipe(unit, entryPath, { idx, textures });
  const timing = findVfxEmitterTimingIssue(recipe.emitters, recipe.durationSeconds, recipe.loop);
  if (timing) throw new VfxInputError({ code: 'vfx.timing', file: entryPath, ...timing });
  const textureBudget = preflightVfxTextureBudget(recipe.elements);
  if (textureBudget) {
    vfxErr(
      'vfx.audit',
      entryPath,
      'budget',
      'texture bytes within the effect atlas budget',
      textureBudget,
    );
  }
  return { unit, paths, recipe };
};

export const compilePreparedVfx = (recipe: VfxRecipe, entryPath: string) => {
  const compiled = compileSamples(recipe, entryPath);
  const audit = auditVfx(compiled);
  if (!audit.passed) {
    vfxErr(
      'vfx.audit',
      entryPath,
      'budget',
      `passing VFX audit (score=${audit.score})`,
      audit.hardGateFailures.join('; ') || `score ${audit.score}`,
    );
  }
  return {
    vfx: compiled,
    spec: emitVfxRuntimeSpec(compiled),
    bedrock: lowerBedrockParticles(recipe),
  };
};

export const vfxExportWarnings = (product: {
  readonly sourcePath: string;
  readonly vfx: { readonly name: string };
  readonly bedrock: BedrockParticlePack;
}) =>
  product.bedrock.losses.length === 0
    ? []
    : [
        {
          severity: 'warning' as const,
          code: 'vfx.bedrock.unsupported',
          file: product.sourcePath,
          message: `Bedrock .particle.json for VFX "${product.vfx.name}" cannot express: ${product.bedrock.losses
            .map((loss) => `${loss.subject} ${loss.feature} (${loss.detail})`)
            .join('; ')}.`,
          hint: 'The GLB and flipbook keep this behaviour; Bedrock playback will differ.',
        },
      ];
