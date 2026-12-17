import type { SoundProduct } from '@ashfox/audio-core';
import { compareText, diagnosticDetails } from '@ashfox/internal-contracts';
import type { ResolvedCamera } from '../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import { canonicalJsonString } from '../../canonicalJson';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import { validateAssetDeclarations } from '../../project/directory/declarations';
import { inputFailures } from '../../project/source/failure';
import { createRecordScope } from '../../project/stdlib/records';
import {
  collectModelCueTarget,
  validateDirectoryCueLinks,
  type Sha256Digest,
  type WorkspaceCueModelTarget,
} from '../../project/workspace';
import { sha256Digest } from '../../provenance/digest';
import type { AshfoxSettingsOverride } from '../../settings';
import type { BedrockParticlePack } from '../../vfx/bedrock';
import type { CompiledVfx, VfxRecipe } from '../../vfx/contract';
import type { VfxRuntimeSpec } from '../../vfx/specEmit';
import { assetProfileId } from '../assets/assetProfile';
import { attachPreviewCameras, resolveCameraViews } from '../camera/views';
import { createPresetLookResolver, resolveLook } from '../look/resolve';
import type { SpriteProduct } from '../sprite/contract';
import type { StructureAuditEvaluator, StructureProduct } from '../structure/contract';
import { compileModels, type ModelCompileFailure, type ModelCompileProduct } from './models';
import { compileWorkspaceSprite } from './sprite';
import { compileDirectoryStructure } from './structure';
import { compileDirectoryVfx, vfxExportWarnings } from './vfx';
import { compilePreparedSound, prepareSoundGraph } from './sound';
import {
  assertSoundWorkspaceBudget,
  buildModuleAliasMap,
  cameraPath,
  collectHookModuleClosure,
  compileFailure,
  computeDirectoryBuildIdentity,
  createDirectoryWorkspaceCache,
  createSpriteWorkspaceCache,
  directoryCompilationExportsCheck,
  entryKey,
  entryTopKind,
  prepareWorkspaceInputs,
  previewCamera,
  resolveDirectoryHooks,
  sortDirectoryProducts,
  type DirectoryCompilationOf,
  type DirectoryEntry,
  type DirectoryFailure,
  type DirectoryResources,
  type DirectoryWarning,
  type EntryProductBase,
  type FilesByPath,
} from './workspace';

export { computeDirectoryBuildIdentity };

export type NonWorldDirectoryProduct = EntryProductBase &
  (
    | { readonly kind: 'sprite'; readonly sprite: SpriteProduct }
    | ModelCompileProduct
    | { readonly kind: 'sound'; readonly sounds: readonly SoundProduct[] }
    | {
        readonly kind: 'structure';
        readonly structure: StructureProduct;
        readonly assetProfile: StructureProduct['assetProfile'];
        readonly camera: ResolvedCamera;
        readonly look: ResolvedLook;
        readonly variants: Readonly<Record<string, StructureProduct>>;
        readonly closureHash: Sha256Digest;
      }
    | {
        readonly kind: 'vfx';
        readonly vfx: CompiledVfx;
        readonly recipe: VfxRecipe;
        readonly spec: VfxRuntimeSpec;
        readonly bedrock: BedrockParticlePack;
      }
  );

export interface WorldPipelineHooks<TW extends EntryProductBase & { readonly kind: 'world' }> {
  readonly planEntry: (
    entry: DirectoryEntry,
    prep: ReturnType<typeof prepareWorkspaceInputs>,
  ) => { readonly product: TW; readonly paths: ReadonlySet<string> };
  readonly compileModelsWithWorlds: (
    config: DirectoryWorkspace,
    files: readonly DirectoryFile[],
    filesByPath: FilesByPath,
    output: EntryLoopOutput<TW>,
    resources: DirectoryResources,
  ) => ModelCompileFailure | null;
}

type PreparedSound = Parameters<typeof compilePreparedSound>[0];

interface EntryLoopOutput<TW extends EntryProductBase & { readonly kind: 'world' } = never> {
  readonly products: (NonWorldDirectoryProduct | TW)[];
  readonly nonModelPaths: Set<string>;
  readonly structureCustomPaths: Set<string>;
  readonly modelEntries: DirectoryEntry[];
}

const structureClosureHash = (
  filesByPath: FilesByPath,
  entryPath: string,
  paths: readonly string[],
): Sha256Digest => {
  const files = [...new Set([entryPath, ...paths])].sort(compareText).map((path) => {
    const file = filesByPath.get(path);
    if (!file) throw new Error(`Structure closure file is undeclared: ${path}`);
    return { path, source: file.source };
  });
  return sha256Digest(
    canonicalJsonString({ format: 'ashfox-structure-closure', files }),
  ) as Sha256Digest;
};

const prepareSoundEntries = (
  entries: readonly DirectoryEntry[],
  kinds: ReadonlyMap<string, string | undefined>,
  filesByPath: FilesByPath,
  cache: ReturnType<typeof prepareWorkspaceInputs>['cache'],
): ReadonlyMap<string, PreparedSound> => {
  const prepared = new Map<string, PreparedSound>();
  const total = { outputFrames: 0, eventFrames: 0, weightedFrames: 0 };
  for (const e of entries) {
    if (kinds.get(e.path) !== 'sound') continue;
    const { unit, recipe, soundPaths } = prepareSoundGraph(cache?.soundUnits, filesByPath, e.path);
    prepared.set(e.path, { unit, recipe, soundPaths });
    total.outputFrames += recipe.budget.outputFrames;
    total.eventFrames += recipe.budget.eventFrames;
    total.weightedFrames += recipe.budget.weightedFrames;
    assertSoundWorkspaceBudget(e.path, prepared.size, total);
  }
  return prepared;
};

const validateEntryDeclarations = (
  kind: 'sprite' | 'sound' | 'structure' | 'vfx' | 'world',
  id: string,
  outputs: Parameters<typeof validateAssetDeclarations>[1],
  previews: Parameters<typeof validateAssetDeclarations>[2],
  entry: DirectoryEntry,
  filesByPath: FilesByPath,
) => {
  if (id !== entry.entry.entryName) {
    throw new Error(`Entry name must match ${kind} id: ${entry.path}`);
  }
  return validateAssetDeclarations(
    kind,
    outputs,
    previews,
    entry.path,
    createPresetLookResolver(entry.path, (p) => filesByPath.get(p)?.source),
  );
};

const finishSimpleEntry = <TW extends EntryProductBase & { readonly kind: 'world' }>(
  kind: 'sprite' | 'sound',
  id: string,
  outputs: Parameters<typeof validateAssetDeclarations>[1],
  previews: Parameters<typeof validateAssetDeclarations>[2],
  entry: DirectoryEntry,
  filesByPath: FilesByPath,
  paths: Iterable<string>,
  payload:
    | { readonly kind: 'sprite'; readonly sprite: SpriteProduct }
    | { readonly kind: 'sound'; readonly sounds: readonly SoundProduct[] },
  output: EntryLoopOutput<TW>,
): DirectoryFailure | null => {
  const declarations = validateEntryDeclarations(kind, id, outputs, previews, entry, filesByPath);
  const resolvedHooks = resolveDirectoryHooks(entry.path, filesByPath, output.nonModelPaths);
  if (resolvedHooks.failure) return resolvedHooks.failure;
  output.products.push({
    ...payload,
    entry: entry.entry,
    sourcePath: entry.path,
    declarations,
    ...(resolvedHooks.hooks ? { hooks: resolvedHooks.hooks } : {}),
  });
  for (const p of paths) output.nonModelPaths.add(p);
  return null;
};

const compileSpriteOrSound = <TW extends EntryProductBase & { readonly kind: 'world' }>(
  kind: 'sprite' | 'sound',
  entry: DirectoryEntry,
  prep: ReturnType<typeof prepareWorkspaceInputs>,
  preparedSounds: ReadonlyMap<string, PreparedSound>,
  output: EntryLoopOutput<TW>,
): DirectoryFailure | null => {
  const { filesByPath, cache } = prep;
  if (kind === 'sprite') {
    const spriteCache = cache ?? createSpriteWorkspaceCache();
    const { result, paths } = compileWorkspaceSprite(filesByPath, entry.path, spriteCache);
    if (!result.ok)
      return {
        ok: false,
        diagnostics: result.diagnostics.flatMap(inputFailures),
      };
    const sprite = result.products[0]!;
    const unit = spriteCache.spriteUnits.get(entry.path)!;
    return finishSimpleEntry(
      'sprite',
      sprite.id,
      unit.outputs,
      unit.previews,
      entry,
      filesByPath,
      paths,
      { kind: 'sprite', sprite },
      output,
    );
  }
  const compiled = compilePreparedSound(preparedSounds.get(entry.path)!, entry.path);
  return finishSimpleEntry(
    'sound',
    compiled.unit.id,
    compiled.unit.outputs,
    compiled.unit.previews,
    entry,
    filesByPath,
    compiled.soundPaths,
    { kind: 'sound', sounds: compiled.sounds },
    output,
  );
};

const compileStructureOrWorld = <TW extends EntryProductBase & { readonly kind: 'world' }>(
  kind: 'structure' | 'world',
  entry: DirectoryEntry,
  prep: ReturnType<typeof prepareWorkspaceInputs>,
  evaluateStructureAudit: StructureAuditEvaluator,
  output: EntryLoopOutput<TW>,
  worldHooks?: WorldPipelineHooks<TW>,
): void => {
  const { filesByPath, config, cache } = prep;
  if (kind === 'structure') {
    const result = compileDirectoryStructure(
      filesByPath,
      entry.path,
      evaluateStructureAudit,
      config.packages,
      cache,
      assetProfileId(entry.entry),
    );
    const { look, paths: lookPaths } = resolveLook(
      result.rootUnit.look!,
      entry.path,
      (p) => filesByPath.get(p)?.source,
    );
    const cameraResolver = previewCamera(
      prep,
      { filesByPath, packages: config.packages },
      entry.path,
      result.rootUnit,
    );
    const cameraViews = resolveCameraViews(
      cameraResolver,
      'structure',
      look,
      result.rootUnit.previews,
      entry.path,
    );
    const declarations = attachPreviewCameras(
      validateEntryDeclarations(
        'structure',
        result.structure.id,
        result.rootUnit.outputs,
        result.rootUnit.previews,
        entry,
        filesByPath,
      ),
      cameraViews,
    );
    const closureHash = structureClosureHash(filesByPath, entry.path, [
      cameraPath(filesByPath),
      ...lookPaths,
      ...result.structurePaths,
      ...result.customPaths,
    ]);
    output.products.push({
      kind: 'structure',
      entry: entry.entry,
      sourcePath: entry.path,
      structure: result.structure,
      assetProfile: result.structure.assetProfile,
      camera: cameraViews.camera,
      look,
      variants: result.variants,
      closureHash,
      declarations,
    });
    for (const p of result.structurePaths) output.nonModelPaths.add(p);
    for (const p of result.customPaths) output.structureCustomPaths.add(p);
    return;
  }
  const planned = worldHooks!.planEntry(entry, prep);
  output.products.push(planned.product);
  for (const p of planned.paths) output.nonModelPaths.add(p);
};

const compileNonModelEntry = <TW extends EntryProductBase & { readonly kind: 'world' }>(
  kind: 'sprite' | 'sound' | 'structure' | 'vfx' | 'world',
  entry: DirectoryEntry,
  prep: ReturnType<typeof prepareWorkspaceInputs>,
  evaluateStructureAudit: StructureAuditEvaluator,
  preparedSounds: ReadonlyMap<string, PreparedSound>,
  output: EntryLoopOutput<TW>,
  worldHooks?: WorldPipelineHooks<TW>,
): DirectoryFailure | null => {
  if (kind === 'sprite' || kind === 'sound') {
    return compileSpriteOrSound(kind, entry, prep, preparedSounds, output);
  }
  if (kind === 'vfx') {
    const bundle = compileDirectoryVfx(prep.filesByPath, entry.path, prep.cache?.vfxUnits);
    const declarations = validateEntryDeclarations(
      'vfx',
      bundle.compiled.name,
      bundle.unit.outputs,
      bundle.unit.previews,
      entry,
      prep.filesByPath,
    );
    output.products.push({
      kind: 'vfx',
      entry: entry.entry,
      sourcePath: entry.path,
      vfx: bundle.compiled,
      recipe: bundle.recipe,
      spec: bundle.spec,
      bedrock: bundle.bedrock,
      declarations,
    });
    for (const p of bundle.paths) output.nonModelPaths.add(p);
    return null;
  }
  compileStructureOrWorld(kind, entry, prep, evaluateStructureAudit, output, worldHooks);
  return null;
};

const evaluateCueLinks = <TW extends EntryProductBase & { readonly kind: 'world' }>(
  config: DirectoryWorkspace,
  products: readonly (NonWorldDirectoryProduct | TW)[],
): { readonly ok: true; readonly warnings: readonly DirectoryWarning[] } | DirectoryFailure => {
  const sounds: string[] = [];
  const vfx: string[] = [];
  const models: WorkspaceCueModelTarget[] = [];
  for (const p of products) {
    if (p.kind === 'sound') sounds.push(p.entry.entryName);
    else if (p.kind === 'vfx') vfx.push(p.vfx.name, p.entry.entryName);
    else if (p.kind === 'model') {
      models.push(
        collectModelCueTarget(
          p.entry.entryName,
          p.sourcePath,
          p.model,
          p.hooks,
          p.telemetry?.anchors?.map((a) => a.id),
        ),
      );
    }
  }
  const diagnostics = validateDirectoryCueLinks(config, {
    sounds,
    vfx,
    models,
  });
  const mapCue = (d: (typeof diagnostics)[number]) => ({
    ...diagnosticDetails(d),
    code: d.code,
    file: d.source?.path ?? '.ashfoxworkspace',
    message: d.message,
    ...(d.hint !== undefined ? { hint: d.hint } : {}),
  });
  const errors = diagnostics.filter((d) => d.severity === 'error');
  if (errors.length > 0) return { ok: false, diagnostics: errors.map(mapCue) };
  return {
    ok: true,
    warnings: diagnostics.map((d) => ({
      severity: 'warning' as const,
      ...mapCue(d),
    })),
  };
};

const runNonModelEntries = <TW extends EntryProductBase & { readonly kind: 'world' }>(
  prep: ReturnType<typeof prepareWorkspaceInputs>,
  evaluateStructureAudit: StructureAuditEvaluator,
  worldHooks?: WorldPipelineHooks<TW>,
): EntryLoopOutput<TW> | DirectoryFailure => {
  const { config, filesByPath, entries, cache } = prep;
  const kinds = new Map(entries.map((e) => [e.path, entryTopKind(e.path, filesByPath, cache)]));
  const output: EntryLoopOutput<TW> = {
    products: [],
    nonModelPaths: new Set(),
    structureCustomPaths: new Set(),
    modelEntries: [],
  };
  const preparedSounds = prepareSoundEntries(entries, kinds, filesByPath, cache);
  const aliases = buildModuleAliasMap(config);
  for (const e of entries) {
    const raw = kinds.get(e.path);
    const kind =
      raw === 'sprite' || raw === 'sound' || raw === 'structure' || raw === 'vfx' || raw === 'world'
        ? raw
        : undefined;
    if (kind !== 'world' && kind !== 'structure') {
      createRecordScope(
        collectHookModuleClosure([e.path], filesByPath, aliases),
        (p) => filesByPath.get(p)?.source,
        undefined,
        cache?.recordModules,
      );
    }
    if (!kind) {
      output.modelEntries.push(e);
      continue;
    }
    if (kind === 'world' && !worldHooks) {
      throw new Error(`World entries require the world build entry: ${e.path}`);
    }
    const failure = compileNonModelEntry(
      kind,
      e,
      prep,
      evaluateStructureAudit,
      preparedSounds,
      output,
      worldHooks,
    );
    if (failure) return failure;
  }
  return output;
};

export const compileDirectoryPipeline = <
  TW extends EntryProductBase & { readonly kind: 'world' } = never,
>(
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache: boolean,
  worldHooks?: WorldPipelineHooks<TW>,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): DirectoryCompilationOf<NonWorldDirectoryProduct | TW> => {
  const prep = prepareWorkspaceInputs(
    configuration,
    files,
    useCache ? createDirectoryWorkspaceCache() : undefined,
    virtualLibraries,
    settings,
  );
  if (prep.failure) return prep.failure;
  const output = runNonModelEntries(prep, evaluateStructureAudit, worldHooks);
  if ('ok' in output) return output;
  const { config, effectiveSettings, effectiveFiles, filesByPath } = prep;
  const modelFailure = worldHooks
    ? worldHooks.compileModelsWithWorlds(config, effectiveFiles, filesByPath, output, prep)
    : compileModels(config, effectiveFiles, filesByPath, output, prep);
  if (modelFailure) return modelFailure;
  const productsByEntry = new Map(output.products.map((p) => [entryKey(p.entry), p]));
  directoryCompilationExportsCheck(config, productsByEntry, (entry) => {
    const p = productsByEntry.get(entryKey(entry));
    return p?.kind === 'sound' ? p.sounds : undefined;
  });
  const products = sortDirectoryProducts(output.products);
  const cueCheck = evaluateCueLinks(config, products);
  if (!cueCheck.ok) return cueCheck;
  const { sourceHash, buildKey } = computeDirectoryBuildIdentity(
    config,
    effectiveFiles,
    products.some((p) => p.kind === 'world') ? effectiveSettings.world : undefined,
  );
  const warnings = [
    ...cueCheck.warnings,
    ...products.flatMap((p) => (p.kind === 'vfx' ? vfxExportWarnings(p) : [])),
  ];
  return {
    ok: true,
    config,
    sourceHash,
    buildKey,
    products: Object.freeze(products),
    ...(warnings.length > 0 ? { warnings: Object.freeze(warnings) } : {}),
  };
};

export const compileNonWorldDirectoryWorkspace = (
  configuration: string,
  files: readonly DirectoryFile[],
  evaluateStructureAudit: StructureAuditEvaluator,
  useCache = true,
  virtualLibraries?: ReadonlyMap<string, string>,
  settings?: AshfoxSettingsOverride,
): DirectoryCompilationOf<NonWorldDirectoryProduct> => {
  try {
    return compileDirectoryPipeline<never>(
      configuration,
      files,
      evaluateStructureAudit,
      useCache,
      undefined,
      virtualLibraries,
      settings,
    );
  } catch (error) {
    return compileFailure(error);
  }
};
