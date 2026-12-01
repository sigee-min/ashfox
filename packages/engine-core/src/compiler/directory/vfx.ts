import type { DirectoryFile } from '../../project/directory/contract';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { isVirtualLibrarySpecifier, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import { VfxInputError, type VfxSourceUnit } from '../../project/vfx/contract';
import { asName, type VfxParamEnv } from '../../project/vfx/expr';
import { parseVfxSource } from '../../project/vfx/source';
import { auditVfx } from '../../vfx/audit';
import { compileVfxRecipe } from '../../vfx/compile';
import type { CompiledVfx, VfxPalette, VfxRecipe } from '../../vfx/contract';
import { emitVfxGlb } from '../../export/targets/gltf/vfxGltf';
import { VFX_PALETTES } from '../../vfx/presets';
import {
  emitBedrockParticleSpecs,
  emitVfxRuntimeSpec,
  type BedrockParticleSpec,
  type VfxRuntimeSpec,
} from '../../vfx/specEmit';
import {
  assembleVfxRecipeFromGraph,
  indexUnitExports,
  resolveVfxDeferredPalettes,
  type VfxModuleIndex,
} from './vfxResolve';

export interface CompiledVfxBundle {
  readonly recipe: VfxRecipe;
  readonly compiled: CompiledVfx;
  readonly glb: Uint8Array;
  readonly spec: VfxRuntimeSpec;
  readonly particles: readonly BedrockParticleSpec[];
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

const collectModules = (
  entryPath: string,
  files: ReadonlyMap<string, DirectoryFile>,
  paths: Set<string>,
  idx: VfxModuleIndex,
  seen: Set<string>,
  unitsByPath: Map<string, VfxSourceUnit>,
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
  const unit = parseVfxSource(file.source, entryPath);
  unitsByPath.set(entryPath, unit);
  indexUnitExports(unit, idx, aliasPrefix, entryPath);
  for (const imp of unit.imports) {
    collectModules(
      resolveImportPath(entryPath, imp.path),
      files,
      paths,
      idx,
      seen,
      unitsByPath,
      imp.alias,
    );
  }
  const ownerDesignEnv = unitDesignEnv(unit, entryPath, unitsByPath);
  idx.designEnvsByOwner.set(entryPath, ownerDesignEnv);
  resolveVfxDeferredPalettes(unit, entryPath, idx, aliasPrefix, ownerDesignEnv);
};

const createModuleIndex = (
  unit: VfxSourceUnit,
  entryPath: string,
  files: ReadonlyMap<string, DirectoryFile>,
  paths: Set<string>,
): VfxModuleIndex => {
  const idx: VfxModuleIndex = {
    palettes: new Map<string, VfxPalette>(
      Object.entries(VFX_PALETTES)
        .map(([, p]) => [p.name, p] as const)
        .concat(Object.entries(VFX_PALETTES)),
    ),
    paramsByAlias: new Map(),
    designEnv: new Map(),
    designEnvsByOwner: new Map(),
    elements: new Map(),
    emitters: new Map(),
    recipes: new Map(),
  };
  const unitsByPath = new Map<string, VfxSourceUnit>([[entryPath, unit]]);
  indexUnitExports(unit, idx, undefined, entryPath);
  const seen = new Set<string>([entryPath]);
  for (const imp of unit.imports) {
    collectModules(
      resolveImportPath(entryPath, imp.path),
      files,
      paths,
      idx,
      seen,
      unitsByPath,
      imp.alias,
    );
  }
  const entryDesignEnv = unitDesignEnv(unit, entryPath, unitsByPath);
  idx.designEnvsByOwner.set(entryPath, entryDesignEnv);
  resolveVfxDeferredPalettes(unit, entryPath, idx, undefined, entryDesignEnv);
  return idx;
};

const lookupPalette = (
  props: ReadonlyMap<string, AshfoxExpr>,
  idx: VfxModuleIndex,
  entryPath: string,
  env: VfxParamEnv,
  fallback: VfxPalette,
): VfxPalette => {
  const paletteRef = props.has('palette') ? asName(props.get('palette')!, entryPath, env) : null;
  if (!paletteRef) return fallback;
  const resolved =
    idx.palettes.get(paletteRef) ?? idx.palettes.get(paletteRef.split('.').pop() ?? '');
  if (!resolved) {
    throw new VfxInputError({
      code: 'vfx.palette',
      file: entryPath,
      pointer: 'palette',
      expected: 'known or imported palette name',
      actual: paletteRef,
    });
  }
  return resolved;
};

const defaultVfxFallbackPalette = (unit: VfxSourceUnit, idx: VfxModuleIndex): VfxPalette => {
  const firstDeferredName = Object.keys(unit.paletteBlocks ?? {})[0];
  const firstDeferredPalette = firstDeferredName ? idx.palettes.get(firstDeferredName) : undefined;
  return (
    unit.recipe?.palette ??
    Object.values(unit.palettes)[0] ??
    firstDeferredPalette ??
    VFX_PALETTES.EmberSolar
  );
};

export const compileDirectoryVfx = (
  files: ReadonlyMap<string, DirectoryFile>,
  entryPath: string,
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
  const unit = parseVfxSource(entry.source, entryPath);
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
  const idx = createModuleIndex(unit, entryPath, files, paths);
  const fallbackPalette = defaultVfxFallbackPalette(unit, idx);
  const recipe: VfxRecipe = unit.recipe
    ? {
        ...unit.recipe,
        palette: lookupPalette(
          new Map(Object.entries(unit.props)),
          idx,
          entryPath,
          new Map(Object.entries(unit.params)),
          unit.recipe.palette,
        ),
      }
    : assembleVfxRecipeFromGraph(unit, entryPath, idx, (props, env) =>
        lookupPalette(props, idx, entryPath, env, fallbackPalette),
      );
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
  const glb = emitVfxGlb(compiled);
  const spec = emitVfxRuntimeSpec(compiled);
  const particles = emitBedrockParticleSpecs(recipe);
  return { recipe, compiled, glb, spec, particles, paths };
};
