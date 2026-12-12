import { readUnit } from './cache';
import type { DirectoryFile } from '../../project/directory/contract';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import { isVirtualLibrarySpecifier, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { VfxInputError, type VfxSourceUnit } from '../../project/vfx/contract';
import { asName, VFX_HEX, type VfxParamEnv } from '../../project/vfx/expr';
import { parseVfxSource } from '../../project/vfx/source';
import { auditVfx } from '../../vfx/audit';
import { preflightVfxTextureBudget } from '../../vfx/texBudget';
import { compileVfxRecipe, findVfxEmitterTimingIssue } from '../../vfx/compile';
import type { CompiledVfx, VfxPalette, VfxRecipe } from '../../vfx/contract';
import { VFX_PALETTES } from '../../vfx/presets';
import { lowerBedrockParticles, type BedrockParticlePack } from '../../vfx/bedrock';
import { emitVfxRuntimeSpec, type VfxRuntimeSpec } from '../../vfx/specEmit';
import {
  buildDesignPalette,
  indexUnitExports,
  resolveVfxDeferredPalettes,
  type VfxModuleIndex,
} from './vfxIndex';
import { assembleVfxRecipeFromGraph } from './vfxResolve';

interface CompiledVfxBundle {
  readonly unit: VfxSourceUnit;
  readonly recipe: VfxRecipe;
  readonly compiled: CompiledVfx;
  readonly spec: VfxRuntimeSpec;
  readonly bedrock: BedrockParticlePack;
  readonly paths: ReadonlySet<string>;
}

const resolveImportPath = (ownerPath: string, specifier: string): string => {
  if (isVirtualLibrarySpecifier(specifier)) return virtualLibraryLogicalPath(specifier);
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return specifier;
  const parts = ownerPath.split('/').slice(0, -1);
  for (const segment of specifier.split('/')) {
    if (segment === '.' || segment === '') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
};

const unitDesignEnv = (
  unit: VfxSourceUnit,
  unitPath: string,
  unitsByPath: ReadonlyMap<string, VfxSourceUnit>,
): Map<string, AshfoxExpr> => {
  const env = new Map<string, AshfoxExpr>();
  for (const [designName, fields] of Object.entries(unit.designs ?? {})) {
    for (const [field, expr] of Object.entries(fields)) {
      env.set(`${designName}.${field}`, expr);
    }
  }
  for (const imp of unit.imports) {
    const target = unitsByPath.get(resolveImportPath(unitPath, imp.path));
    for (const [designName, fields] of Object.entries(target?.designs ?? {})) {
      for (const [field, expr] of Object.entries(fields)) {
        env.set(`${imp.alias}.${designName}.${field}`, expr);
      }
    }
  }
  return env;
};

const registerUnitPalettesInto = (
  unit: VfxSourceUnit,
  unitPath: string,
  prefix: string,
  out: Map<string, VfxPalette>,
  deferredByOwner: ReadonlyMap<string, ReadonlyMap<string, VfxPalette>>,
): void => {
  for (const [designName, fields] of Object.entries(unit.designs ?? {})) {
    const key = `${prefix}${designName}`;
    const pal = buildDesignPalette(fields, key);
    if (pal) out.set(key, pal);
  }
  for (const [name, pal] of Object.entries(unit.palettes)) out.set(`${prefix}${name}`, pal);
  for (const [name, pal] of deferredByOwner.get(unitPath) ?? []) {
    out.set(`${prefix}${name}`, pal);
  }
};

const populateUnitOwnerPalettes = (
  unit: VfxSourceUnit,
  unitPath: string,
  unitsByPath: ReadonlyMap<string, VfxSourceUnit>,
  idx: VfxModuleIndex,
): void => {
  const out = new Map<string, VfxPalette>();
  registerUnitPalettesInto(unit, unitPath, '', out, idx.deferredPalettesByOwner);
  for (const imp of unit.imports) {
    const targetPath = resolveImportPath(unitPath, imp.path);
    const target = unitsByPath.get(targetPath);
    if (!target) continue;
    registerUnitPalettesInto(target, targetPath, `${imp.alias}.`, out, idx.deferredPalettesByOwner);
  }
  idx.palettesByOwner.set(unitPath, out);
};

interface CollectedVfxEntry {
  readonly path: string;
  readonly aliasPrefix?: string;
}

const collectModules = (
  entryPath: string,
  files: ReadonlyMap<string, DirectoryFile>,
  paths: Set<string>,
  seen: Set<string>,
  unitsByPath: Map<string, VfxSourceUnit>,
  preOrder: CollectedVfxEntry[],
  postOrder: CollectedVfxEntry[],
  parsed: Map<string, VfxSourceUnit> | undefined,
  aliasPrefix?: string,
): void => {
  if (seen.has(entryPath)) return;
  seen.add(entryPath);
  paths.add(entryPath);
  const file = files.get(entryPath);
  if (!file) {
    throw new VfxInputError({
      code: 'vfx.import',
      file: entryPath,
      pointer: 'import',
      expected: 'existing VFX module file',
      actual: 'missing',
    });
  }
  const unit = readUnit(parsed, parseVfxSource, file.source, entryPath);
  unitsByPath.set(entryPath, unit);
  preOrder.push({ path: entryPath, aliasPrefix });
  for (const imp of unit.imports) {
    collectModules(
      resolveImportPath(entryPath, imp.path),
      files,
      paths,
      seen,
      unitsByPath,
      preOrder,
      postOrder,
      parsed,
      imp.alias,
    );
  }
  postOrder.push({ path: entryPath, aliasPrefix });
};

const resolveVfxGraphDesigns = (unitsByPath: Map<string, VfxSourceUnit>): void => {
  const inputs = new Map(
    [...unitsByPath].map(([p, u]) => [
      p,
      { imports: u.imports, rawDesigns: u.designs, designChecks: u.designChecks },
    ]),
  );
  const resolved = resolveCrossModuleDesignGraph(
    inputs,
    resolveImportPath,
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
  for (const [unitPath, unit] of unitsByPath) {
    const designs = resolved.get(unitPath);
    if (designs && Object.keys(designs).length > 0) unitsByPath.set(unitPath, { ...unit, designs });
  }
};

const createModuleIndex = (
  unit: VfxSourceUnit,
  entryPath: string,
  files: ReadonlyMap<string, DirectoryFile>,
  paths: Set<string>,
  parsed?: Map<string, VfxSourceUnit>,
): VfxModuleIndex => {
  const idx: VfxModuleIndex = {
    palettes: new Map<string, VfxPalette>(Object.entries(VFX_PALETTES)),
    palettesByOwner: new Map(),
    deferredPalettesByOwner: new Map(),
    paramsByAlias: new Map(),
    designEnv: new Map(),
    designEnvsByOwner: new Map(),
    elements: new Map(),
    emitters: new Map(),
    recipes: new Map(),
  };
  const unitsByPath = new Map<string, VfxSourceUnit>([[entryPath, unit]]);
  const preOrder: CollectedVfxEntry[] = [{ path: entryPath }];
  const postOrder: CollectedVfxEntry[] = [];
  const seen = new Set<string>([entryPath]);
  for (const imp of unit.imports) {
    collectModules(
      resolveImportPath(entryPath, imp.path),
      files,
      paths,
      seen,
      unitsByPath,
      preOrder,
      postOrder,
      parsed,
      imp.alias,
    );
  }
  postOrder.push({ path: entryPath });
  resolveVfxGraphDesigns(unitsByPath);
  for (const { path, aliasPrefix } of preOrder) {
    indexUnitExports(unitsByPath.get(path)!, idx, aliasPrefix, path);
  }
  for (const { path, aliasPrefix } of postOrder) {
    const resolvedUnit = unitsByPath.get(path)!;
    const ownerDesignEnv = unitDesignEnv(resolvedUnit, path, unitsByPath);
    idx.designEnvsByOwner.set(path, ownerDesignEnv);
    resolveVfxDeferredPalettes(resolvedUnit, path, idx, aliasPrefix, ownerDesignEnv);
    populateUnitOwnerPalettes(resolvedUnit, path, unitsByPath, idx);
  }
  return idx;
};

const lookupPalette = (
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
  const ownerPalettes = idx.palettesByOwner.get(paletteOwner);
  const resolved =
    ownerPalettes?.get(paletteRef) ??
    (!paletteRef.includes('.') ? idx.palettes.get(paletteRef) : undefined);
  if (!resolved) {
    throw new VfxInputError({
      code: 'vfx.palette',
      file: entryPath,
      pointer: 'palette',
      expected: 'known or imported palette name',
      actual: paletteRef,
    });
  }
  // Design-derived palettes may carry #rrggbbaa; VFX palettes are opaque (alpha curves own alpha).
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

const defaultVfxFallbackPalette = (
  unit: VfxSourceUnit,
  entryPath: string,
  idx: VfxModuleIndex,
): VfxPalette | null => {
  const firstDeferredName = Object.keys(unit.paletteBlocks ?? {})[0];
  const firstDeferredPalette = firstDeferredName
    ? (idx.palettesByOwner.get(entryPath)?.get(firstDeferredName) ??
      idx.palettes.get(firstDeferredName))
    : undefined;
  return unit.recipe?.palette ?? Object.values(unit.palettes)[0] ?? firstDeferredPalette ?? null;
};

const resolveDirectoryVfxRecipe = (
  unit: VfxSourceUnit,
  entryPath: string,
  idx: VfxModuleIndex,
): VfxRecipe => {
  const fallbackPalette = defaultVfxFallbackPalette(unit, entryPath, idx);
  return unit.recipe
    ? {
        ...unit.recipe,
        palette: lookupPalette(
          new Map(Object.entries(unit.props)),
          idx,
          entryPath,
          new Map(Object.entries(unit.params)),
          unit.recipe.palette,
          entryPath,
        ),
      }
    : assembleVfxRecipeFromGraph(unit, entryPath, idx, (props, env, paletteOwner) =>
        lookupPalette(props, idx, entryPath, env, fallbackPalette, paletteOwner),
      );
};

/** Timing, pre-bake texture budget, compile and audit gates, failing closed in that order. */
const compileGatedVfx = (recipe: VfxRecipe, entryPath: string): CompiledVfx => {
  const timing = findVfxEmitterTimingIssue(recipe.emitters, recipe.durationSeconds, recipe.loop);
  if (timing) throw new VfxInputError({ code: 'vfx.timing', file: entryPath, ...timing });
  const textureBudget = preflightVfxTextureBudget(recipe.elements);
  if (textureBudget) {
    throw new VfxInputError({
      code: 'vfx.audit',
      file: entryPath,
      pointer: 'budget',
      expected: 'texture estimate within the VFX GLB budget',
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
  return compiled;
};

export const compileDirectoryVfx = (
  files: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
  parsed?: Map<string, VfxSourceUnit>,
): CompiledVfxBundle => {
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
  const idx = createModuleIndex(unit, entryPath, files, paths, parsed);
  const recipe = resolveDirectoryVfxRecipe(unit, entryPath, idx);
  const compiled = compileGatedVfx(recipe, entryPath);
  const spec = emitVfxRuntimeSpec(compiled);
  const bedrock = lowerBedrockParticles(recipe);
  return { unit, recipe, compiled, spec, bedrock, paths };
};

/**
 * The single authority for what a VFX product reports about its Bedrock export: authored
 * behaviour the `.particle.json` lowering cannot express. Check and build both read it.
 */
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
