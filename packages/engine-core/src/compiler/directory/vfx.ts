import { readUnit } from './cache';
import type { DirectoryFile } from '../../project/directory/contract';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import { isVirtualLibrarySpecifier, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { VfxInputError, type VfxSourceUnit } from '../../project/vfx/contract';
import { asName, VFX_HEX, type VfxParamEnv } from '../../project/vfx/expr';
import { parseVfxSource, readPaletteBlockWithEnv } from '../../project/vfx/source';
import { auditVfx } from '../../vfx/audit';
import { preflightVfxTextureBudget } from '../../vfx/texBudget';
import { compileVfxRecipe, findVfxEmitterTimingIssue } from '../../vfx/compile';
import type { CompiledVfx, VfxPalette, VfxRecipe } from '../../vfx/contract';
import { VFX_PALETTES } from '../../vfx/presets';
import { lowerBedrockParticles, type BedrockParticlePack } from '../../vfx/bedrock';
import { emitVfxRuntimeSpec, type VfxRuntimeSpec } from '../../vfx/specEmit';
import { buildDesignPalette, type VfxScope, resolveExport, type VfxModuleIndex } from './vfxIndex';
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
  imports: ReadonlyMap<string, string>,
  unitsByPath: ReadonlyMap<string, VfxSourceUnit>,
): Map<string, AshfoxExpr> => {
  const env = new Map<string, AshfoxExpr>();
  for (const [designName, fields] of Object.entries(unit.designs ?? {})) {
    for (const [field, expr] of Object.entries(fields)) {
      env.set(`${designName}.${field}`, expr);
    }
  }
  for (const [alias, path] of imports) {
    const target = unitsByPath.get(path);
    for (const [designName, fields] of Object.entries(target?.designs ?? {})) {
      for (const [field, expr] of Object.entries(fields)) {
        env.set(`${alias}.${designName}.${field}`, expr);
      }
    }
  }
  return env;
};

const collectModules = (
  entryPath: string,
  unit: VfxSourceUnit,
  files: ReadonlyMap<string, DirectoryFile>,
  paths: Set<string>,
  parsed?: Map<string, VfxSourceUnit>,
) => {
  const bindings = new Map<string, ReadonlyMap<string, string>>();
  const units = new Map([[entryPath, unit]]);
  // Map iteration includes newly discovered paths. Each source is parsed only once.
  for (const [owner, source] of units) {
    const imports = new Map<string, string>();
    for (const imp of source.imports) {
      if (imports.has(imp.alias)) {
        throw new VfxInputError({
          code: 'vfx.import',
          file: owner,
          pointer: 'import',
          expected: 'unique import alias',
          actual: imp.alias,
        });
      }
      imports.set(imp.alias, resolveImportPath(owner, imp.path));
    }
    bindings.set(owner, imports);
    for (const path of imports.values()) {
      if (units.has(path)) continue;
      const file = files.get(path);
      if (!file) {
        throw new VfxInputError({
          code: 'vfx.import',
          file: path,
          pointer: 'import',
          expected: 'existing VFX module file',
          actual: 'missing',
        });
      }
      paths.add(path);
      units.set(path, readUnit(parsed, parseVfxSource, file.source, path));
    }
  }
  return { units, bindings };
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
  const { units, bindings } = collectModules(entryPath, unit, files, paths, parsed);
  resolveVfxGraphDesigns(units);
  const scopes = new Map<string, VfxScope>();
  for (const [path, source] of units) {
    const imports = bindings.get(path)!;
    const designs = unitDesignEnv(source, imports, units);
    const palettes = new Map(Object.entries(source.palettes));
    for (const [name, block] of Object.entries(source.paletteBlocks ?? {})) {
      palettes.set(name, readPaletteBlockWithEnv(block, path, designs));
    }
    scopes.set(path, { path, unit: source, imports, designs, palettes });
  }
  return scopes;
};

const presets = new Map(Object.entries(VFX_PALETTES));
const paletteForOwner = (
  idx: VfxModuleIndex,
  owner: string,
  ref: string,
): VfxPalette | undefined => {
  const target = resolveExport(idx, owner, ref);
  if (!target) return undefined;
  const { scope, name } = target;
  const palette = scope.palettes.get(name);
  if (palette) return palette;
  const fields = scope.unit.designs?.[name];
  const design = fields && buildDesignPalette(fields, ref);
  return design || (!ref.includes('.') ? presets.get(ref) : undefined);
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
  const resolved = paletteForOwner(idx, paletteOwner, paletteRef);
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
    ? idx.get(entryPath)!.palettes.get(firstDeferredName)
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
