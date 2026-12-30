import type { SoundProduct } from '@ashfox/audio-core';
import { compareText, diagnosticDetails } from '@ashfox/internal-contracts';
import type { ResolvedCamera } from '../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import { canonicalJsonString } from '../../canonicalJson';
import { joinPackagePath } from '../../project/directory/closure';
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
import { readWorldPackImports } from '../../project/world/intent';
import { sha256Digest } from '../../provenance/digest';
import type { AshfoxSettingsOverride } from '../../settings';
import type { BedrockParticlePack } from '../../vfx/bedrock';
import type { CompiledVfx, VfxRecipe } from '../../vfx/contract';
import type { VfxRuntimeSpec } from '../../vfx/specEmit';
import { assetProfileId } from '../assets/assetProfile';
import { attachPreviewCameras, resolveCameraViews } from '../camera/views';
import { createPresetLookResolver, resolveCapture } from '../look/resolve';
import type { SpriteProduct } from '../sprite/contract';
import type { StructureAuditEvaluator, StructureProduct } from '../structure/contract';
import { compileModels, type ModelCompileFailure, type ModelCompileProduct } from './models';
import { readPackModule } from './packWorkspace';
import { compilePreparedSound, prepareDirectorySound } from './sound';
import { compileWorkspaceSprite } from './sprite';
import { compileDirectoryStructure } from './structure';
import { prepareDirectoryVfx, compilePreparedVfx, vfxExportWarnings } from './vfx';
import {
  SoundWorkspaceBudget,
  compileFailure,
  computeDirectoryBuildIdentity,
  createDirectoryWorkspaceCache,
  createSpriteWorkspaceCache,
  directoryCompilationExportsCheck,
  entryTopKind,
  prepareWorkspaceInputs,
  sortDirectoryProducts,
  type DirectoryCompilationOf,
  type DirectoryResources,
  type DirectoryWorkspaceCache,
  type DirectoryWarning,
  type EntryProductBase,
} from './workspace';
import { sourceReader } from '../../project/stdlib/defaults';
import { cameraPath, previewCamera } from './cameraLookup';
import { entryKey, type DirectoryEntry } from './units';
import {
  collectHookModuleClosure,
  resolveDirectoryHooks,
  type DirectoryFailure,
  type FilesByPath,
  type PreparedAssetModules,
} from './units';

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
        readonly capture: ReturnType<typeof resolveCapture>['capture'];
        readonly variants: Readonly<Record<string, StructureProduct>>;
        readonly closureHash: Sha256Digest;
      }
    | {
        readonly kind: 'vfx';
        readonly look: ResolvedLook;
        readonly vfx: CompiledVfx;
        readonly recipe: VfxRecipe;
        readonly spec: VfxRuntimeSpec;
        readonly bedrock: BedrockParticlePack;
      }
  );

interface WorldPipelineHooks<TW extends EntryProductBase & { readonly kind: 'world' }> {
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

interface EntryLoopOutput<TW extends EntryProductBase & { readonly kind: 'world' } = never> {
  readonly products: (NonWorldDirectoryProduct | TW)[];
  readonly nonModelPaths: Set<string>;
  readonly structureCustomPaths: Set<string>;
  readonly modelEntries: DirectoryEntry[];
  readonly extraFiles: Map<string, DirectoryFile>;
}

export const validateEntryDeclarations = (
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
    createPresetLookResolver(entry.path, sourceReader(filesByPath)),
  );
};

const checkEntryRecords = (
  entry: DirectoryEntry,
  files: FilesByPath,
  packages: DirectoryWorkspace['packages'],
  cache?: DirectoryWorkspaceCache,
) =>
  createRecordScope(
    collectHookModuleClosure([entry.path], files, packages),
    sourceReader(files),
    undefined,
    cache?.recordModules,
  );

export const prepareVfxEntry = (
  entry: DirectoryEntry,
  files: FilesByPath,
  packages: DirectoryWorkspace['packages'],
  cache?: DirectoryWorkspaceCache,
) => {
  checkEntryRecords(entry, files, packages, cache);
  const { unit, recipe, paths } = prepareDirectoryVfx(files, entry.path, cache);
  const declarations = validateEntryDeclarations(
    'vfx',
    unit.id,
    unit.outputs,
    unit.previews,
    entry,
    files,
  );
  const resolved = resolveCapture(entry.path, sourceReader(files));
  for (const path of resolved.paths) paths.add(path);
  return {
    prepared: {
      entry: entry.entry,
      sourcePath: entry.path,
      recipe,
      declarations,
      look: resolved.look,
    },
    paths,
  };
};

export type PreparedVfxEntry = ReturnType<typeof prepareVfxEntry>['prepared'];

export const compileVfxEntry = (prepared: PreparedVfxEntry) => ({
  ...prepared,
  kind: 'vfx' as const,
  ...compilePreparedVfx(prepared.recipe, prepared.sourcePath),
});

// The host-independent API exposes synchronous products. Validate each sound
// before returning, but keep only the most recently requested render alive.
const directorySoundReader = ({
  filesByPath,
  cache,
}: ReturnType<typeof prepareWorkspaceInputs>) => {
  let last: { path: string; result: ReturnType<typeof compilePreparedSound> } | undefined;
  return (path: string) => {
    if (last?.path !== path) {
      last = undefined;
      last = {
        path,
        result: compilePreparedSound(prepareDirectorySound(filesByPath, path, cache), path),
      };
    }
    return last.result;
  };
};

const compileNonModelProduct = <TW extends EntryProductBase & { readonly kind: 'world' }>(
  kind: NonModelKind,
  entry: DirectoryEntry,
  prep: ReturnType<typeof prepareWorkspaceInputs>,
  evaluateStructureAudit: StructureAuditEvaluator,
  output: EntryLoopOutput<TW>,
  readSound: ReturnType<typeof directorySoundReader>,
  worldHooks?: WorldPipelineHooks<TW>,
):
  | { readonly product: NonWorldDirectoryProduct | TW; readonly paths: Iterable<string> }
  | DirectoryFailure => {
  if (kind === 'world') return worldHooks!.planEntry(entry, prep);
  const { filesByPath, config, cache } = prep;
  const base = { entry: entry.entry, sourcePath: entry.path };
  if (kind === 'structure') {
    const result = compileDirectoryStructure(
      filesByPath,
      entry.path,
      evaluateStructureAudit,
      config.packages,
      cache,
      assetProfileId(entry.entry),
      prep.effectiveSettings.blocks,
    );
    const {
      look,
      paths: lookPaths,
      capture,
    } = resolveCapture(entry.path, sourceReader(filesByPath), {
      spec: result.rootUnit.look!,
      structure: result.structure,
    });
    const cameraViews = resolveCameraViews(
      previewCamera(prep, { filesByPath, packages: config.packages }, entry.path, result.rootUnit),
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
    for (const p of result.customPaths) output.structureCustomPaths.add(p);
    const closureFiles = [
      ...new Set([
        entry.path,
        ...[cameraPath(filesByPath, entry.path)].filter((p): p is string => !!p),
        ...lookPaths,
        ...result.structurePaths,
        ...result.customPaths,
      ]),
    ]
      .sort(compareText)
      .map((path) => {
        const file = filesByPath.get(path);
        if (!file) throw new Error(`Structure closure file is undeclared: ${path}`);
        return { path, source: file.source };
      });
    return {
      product: {
        ...base,
        kind: 'structure',
        structure: result.structure,
        assetProfile: result.structure.assetProfile,
        camera: cameraViews.camera,
        capture,
        look,
        variants: result.variants,
        closureHash: sha256Digest(
          canonicalJsonString({ format: 'ashfox-structure-closure', files: closureFiles }),
        ) as Sha256Digest,
        declarations,
      },
      paths: result.structurePaths,
    };
  }
  if (kind === 'vfx') {
    const { prepared, paths } = prepareVfxEntry(entry, filesByPath, config.packages, cache);
    return { product: compileVfxEntry(prepared), paths };
  }
  const resolvedHooks = resolveDirectoryHooks(entry.path, filesByPath, output.nonModelPaths);
  if (resolvedHooks.failure) return resolvedHooks.failure;
  const hooks = resolvedHooks.hooks ? { hooks: resolvedHooks.hooks } : {};
  if (kind === 'sprite') {
    const spriteCache = cache ?? createSpriteWorkspaceCache();
    const { result, paths } = compileWorkspaceSprite(filesByPath, entry.path, spriteCache);
    if (!result.ok) return { ok: false, diagnostics: result.diagnostics.flatMap(inputFailures) };
    const sprite = result.products[0]!;
    const unit = spriteCache.spriteUnits.get(entry.path)!;
    return {
      product: {
        ...base,
        kind: 'sprite',
        sprite,
        declarations: validateEntryDeclarations(
          'sprite',
          sprite.id,
          unit.outputs,
          unit.previews,
          entry,
          filesByPath,
        ),
        ...hooks,
      },
      paths,
    };
  }
  const { unit, soundPaths } = readSound(entry.path);
  return {
    product: {
      ...base,
      kind: 'sound',
      get sounds() {
        return readSound(entry.path).sounds;
      },
      declarations: validateEntryDeclarations(
        'sound',
        unit.id,
        unit.outputs,
        unit.previews,
        entry,
        filesByPath,
      ),
      ...hooks,
    },
    paths: soundPaths,
  };
};

/**
 * A declared pack module that no entry reached is not part of the model graph: the pack reader
 * checks it, and it is then the orphan that any unreached module is.
 */
const unreachedPacks = (
  prep: ReturnType<typeof prepareWorkspaceInputs>,
  reached: ReadonlySet<string>,
) =>
  prep.authored.packages.flatMap(({ name, root, manifest }) =>
    manifest.modules.flatMap(({ subpath, path }) => {
      const file = joinPackagePath(root, path);
      const source = prep.filesByPath.get(file)?.source;
      if (source === undefined || reached.has(file)) return [];
      return readWorldPackImports(source, file, prep.packModules)
        ? [{ file, id: `${name}:${subpath}` }]
        : [];
    }),
  );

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
  const diagnostics = validateDirectoryCueLinks(config, { sounds, vfx, models });
  const toFailure = (d: (typeof diagnostics)[number]) => ({
    ...diagnosticDetails(d),
    code: d.code,
    file: d.source?.path ?? '.ashfoxworkspace',
    message: d.message,
    ...(d.hint !== undefined ? { hint: d.hint } : {}),
  });
  const errors = diagnostics.filter((d) => d.severity === 'error');
  if (errors.length > 0) return { ok: false, diagnostics: errors.map(toFailure) };
  return {
    ok: true,
    warnings: diagnostics.map((d) => ({ severity: 'warning' as const, ...toFailure(d) })),
  };
};

type NonModelKind = 'sprite' | 'sound' | 'structure' | 'vfx' | 'world';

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
    extraFiles: new Map(),
  };
  const readSound = directorySoundReader(prep);
  const budget = new SoundWorkspaceBudget();
  for (const e of entries) {
    if (kinds.get(e.path) === 'sound')
      budget.charge(e.path, prepareDirectorySound(filesByPath, e.path, cache).budget);
  }
  for (const e of entries) {
    const raw = kinds.get(e.path);
    const kind: NonModelKind | undefined =
      raw === 'sprite' || raw === 'sound' || raw === 'structure' || raw === 'vfx' || raw === 'world'
        ? raw
        : undefined;
    if (kind !== 'world' && kind !== 'structure' && kind !== 'vfx')
      checkEntryRecords(e, filesByPath, config.packages, cache);
    if (!kind) {
      output.modelEntries.push(e);
      continue;
    }
    if (kind === 'world' && !worldHooks) {
      throw new Error(`World entries require the world build entry: ${e.path}`);
    }
    const built = compileNonModelProduct(
      kind,
      e,
      prep,
      evaluateStructureAudit,
      output,
      readSound,
      worldHooks,
    );
    if ('ok' in built) return built;
    output.products.push(built.product);
    for (const p of built.paths) output.nonModelPaths.add(p);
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
  assetModules?: PreparedAssetModules,
  designOverride?: DirectoryWorkspaceCache['designOverride'],
): DirectoryCompilationOf<NonWorldDirectoryProduct | TW> => {
  const prep = prepareWorkspaceInputs(
    configuration,
    files,
    useCache || designOverride
      ? createDirectoryWorkspaceCache(assetModules, designOverride)
      : undefined,
    virtualLibraries,
    settings,
  );
  if (prep.failure) return prep.failure;
  const output = runNonModelEntries(prep, evaluateStructureAudit, worldHooks);
  if ('ok' in output) return output;
  const { config, effectiveSettings, effectiveFiles, filesByPath } = prep;
  const orphans = unreachedPacks(
    prep,
    new Set([
      ...output.nonModelPaths,
      ...output.structureCustomPaths,
      ...collectHookModuleClosure(
        output.modelEntries.map((entry) => entry.path),
        filesByPath,
        config.packages,
      ),
    ]),
  );
  if (orphans.length > 0) {
    const source = { configuration, files, evaluateStructureAudit, settings };
    for (const { file } of orphans) {
      readPackModule({ ...source, virtualLibraries, packModules: prep.packModules }, file);
    }
    const diagnostics = orphans.map(({ file, id }) => ({
      code: 'workspace.module.orphan',
      file,
      message: `Declared module "${id}" is unreachable from every asset entry.`,
    }));
    return { ok: false, diagnostics };
  }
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
  const identityFiles =
    output.extraFiles.size > 0
      ? [...effectiveFiles, ...output.extraFiles.values()]
      : effectiveFiles;
  const { sourceHash, buildKey } = computeDirectoryBuildIdentity(
    config,
    identityFiles,
    effectiveSettings,
    products.some((p) => p.kind === 'world'),
    products.some((p) => p.kind === 'structure'),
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
  assetModules?: PreparedAssetModules,
  designOverride?: DirectoryWorkspaceCache['designOverride'],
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
      assetModules,
      designOverride,
    );
  } catch (error) {
    return compileFailure(error);
  }
};
