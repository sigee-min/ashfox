import type { ResolvedCamera } from '../../../../../library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../library/sdk/spec/look';
import type { CameraResolver } from '../camera/resolve';
import { CAMERA_PATH, type DirectoryResources } from './resources';
import { attachPreviewCameras, resolveCameraViews } from '../camera/views';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import { createLookDesignReader } from '../look/design';
import { resolveLook } from '../look/resolve';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import { sliceWorkspace } from '../../project/directory/slice';
import { isStdLibraryLogicalPath } from '../../project/stdlib/resolve';
import { elaborateModelVariants } from '../../project/program/asset/variants';
import { collectStructureOnlyCustomPaths } from './structureCustom';
import type { DirectoryWorkspaceCache } from './cache';
import {
  prepareCompilationSnapshot,
  validateCompilationSnapshot,
} from '../../project/workspace/graph';
import { sealWorkspaceCandidate } from '../../project/workspace/seal';
import type { WorkspaceDiagnostic } from '../../project/workspace/diagnostic';
import {
  SourceFailureError,
  workspaceFailures,
  type SourceFailure,
} from '../../project/source/failure';
import {
  ASHFOX_LOCK_FORMAT,
  ASHFOX_LOCK_VERSION,
  DEFAULT_WORKSPACE_LIMITS,
  ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
  type AuthoredAssetWorkspace,
  type WorkspaceEntrySelector,
} from '../../project/workspace';
import type { HooksDocument } from '../../hooks/contract';
import type { CompiledModel } from '../../model/compiled';
import { deepFreeze } from '../../immutable';
import { ownedCopy, publishReadonly } from '../../readonlyBuffer';
import type { TextureAsset, TexturePbrMapRaster } from '../../model/texture';
import type { AssetBuildIdentity } from '../../project/asset';
import type { ModelDamageStateMeta } from '../../model/hitzone';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import { compileWorkspaceCandidate } from '../program/asset/workspaceCompile';
import { computeModelColliders } from '../../model/collider';
import { buildHooksBoneContext, emptyHooksDocument } from '../../hooks/resolve';
import { buildModuleAliasMap, collectHookModuleClosure, resolveDirectoryHooks } from './hooks';
import { mergeRigFrames } from './rigFrames';

interface ModelCompileFailure {
  readonly ok: false;
  readonly diagnostics: readonly SourceFailure[];
}

interface ModelCompileEntry {
  readonly entry: WorkspaceEntrySelector;
  readonly path: string;
}

const modelProductBrand: unique symbol = Symbol('compiled-directory-model');

export interface ModelCompileProduct {
  readonly [modelProductBrand]: true;
  readonly kind: 'model';
  readonly entry: WorkspaceEntrySelector;
  readonly sourcePath: string;
  readonly model: CompiledModel;
  readonly workspace: AuthoredAssetWorkspace;
  readonly declarations: AssetDeclarations;
  readonly camera: ResolvedCamera;
  readonly look: ResolvedLook;
  readonly hooks?: HooksDocument;
  readonly telemetry?: AssetAuthoringTelemetry;
}

interface CompiledModelAuthority {
  readonly workspace: AuthoredAssetWorkspace;
  readonly model: CompiledModel;
  readonly build: AssetBuildIdentity;
}

// Keep the original hashed model, not a delivery-time variant metadata overlay.
const compiledModelAuthorities = new WeakMap<ModelCompileProduct, CompiledModelAuthority>();

const copyPbrRaster = (raster: TexturePbrMapRaster): TexturePbrMapRaster =>
  Object.freeze({ ...raster, rgba: publishReadonly(ownedCopy(raster.rgba)) });

const copyTextureRasterBytes = (texture: TextureAsset): TextureAsset => {
  const pbr = texture.pbr;
  if (!pbr?.baseColor && !pbr?.metallicRoughness && !pbr?.normal) return texture;
  return deepFreeze({
    ...texture,
    pbr: {
      ...pbr,
      ...(pbr.baseColor ? { baseColor: copyPbrRaster(pbr.baseColor) } : {}),
      ...(pbr.metallicRoughness ? { metallicRoughness: copyPbrRaster(pbr.metallicRoughness) } : {}),
      ...(pbr.normal ? { normal: copyPbrRaster(pbr.normal) } : {}),
    },
  });
};

// Published typed arrays retain native backing storage. Isolate the raster bytes,
// retaining the compiler's sealed geometry, texture recipes, motions and provenance.
const copyModelRasterBytes = (model: CompiledModel): CompiledModel => {
  const entries = Object.entries(model.textures);
  const textures = entries.map(([key, texture]) => [key, copyTextureRasterBytes(texture)] as const);
  if (textures.every(([, texture], index) => texture === entries[index]![1])) return model;
  return deepFreeze({ ...model, textures: Object.fromEntries(textures) });
};

export const readCompiledModelAuthority = (
  product: ModelCompileProduct,
): CompiledModelAuthority | undefined => {
  const authority = compiledModelAuthorities.get(product);
  return authority && { ...authority, model: copyModelRasterBytes(authority.model) };
};

const sealModelProduct = (
  projection: Omit<ModelCompileProduct, typeof modelProductBrand>,
  build: AssetBuildIdentity,
  model: CompiledModel,
): ModelCompileProduct => {
  const product = Object.freeze({
    ...projection,
    [modelProductBrand]: true as const,
    model: copyModelRasterBytes(projection.model),
  });
  compiledModelAuthorities.set(
    product,
    Object.freeze({ workspace: projection.workspace, model, build }),
  );
  return product;
};

interface ModelWorkspaceSelection {
  readonly nonModelPaths: Set<string>;
  readonly structureCustomPaths: Set<string>;
  readonly modelEntries: ModelCompileEntry[];
}

interface ModelCompileOutput extends ModelWorkspaceSelection {
  readonly products: { push: (product: ModelCompileProduct) => number };
}

type Files = ReadonlyMap<string, DirectoryFile>;

const joinPath = (root: string, path: string): string => [root, path].filter(Boolean).join('/');
const entryKey = (entry: WorkspaceEntrySelector): string =>
  JSON.stringify([entry.packageName, entry.entryName]);

const mergeModelHooks = (
  model: CompiledModel,
  resolved: HooksDocument | undefined,
  telemetry?: AssetAuthoringTelemetry,
  damageState?: ModelDamageStateMeta,
): HooksDocument | undefined => {
  const colliders = computeModelColliders(model, telemetry);
  const effectiveDamageState = damageState ?? model.damageState;
  const hasExtra = colliders.colliders.length > 0 || effectiveDamageState !== undefined;
  if (!hasExtra) return resolved;
  const baseHooks = resolved ?? emptyHooksDocument(model.name);
  return {
    ...baseHooks,
    ...(colliders.colliders.length > 0 ? { colliders } : {}),
    ...(effectiveDamageState ? { damageState: effectiveDamageState } : {}),
  };
};

const attachWeaponMetaTelemetry = (
  telemetry: AssetAuthoringTelemetry | undefined,
  hooks: HooksDocument | undefined,
): AssetAuthoringTelemetry | undefined => {
  if (telemetry === undefined) return undefined;
  const meta = hooks?.meta.find(
    (m) => m.schema === 'WeaponMeta' || m.schema.endsWith('.WeaponMeta'),
  );
  if (!meta) return telemetry;
  return {
    ...telemetry,
    weaponMeta: { kind: String(meta.props.kind ?? ''), socket: String(meta.props.socket ?? '') },
  };
};

const duplicateRigFrameFailure = (duplicate: string, file: string): ModelCompileFailure => ({
  ok: false,
  diagnostics: [
    {
      code: 'hooks.duplicate-rig-frame',
      file,
      message: `Hook anchor "${duplicate}" reuses a rig anchor/socket id; rename the hook anchor.`,
    },
  ],
});

const modelLookReader = ({ packages }: DirectoryWorkspace) =>
  createLookDesignReader((owner, spec) => resolveWorkspaceImport(packages, owner, spec, true));

const pushModelProducts = (
  checkedProducts: ReturnType<typeof compileWorkspaceCandidate> & { readonly ok: true },
  expanded: ExpandedVariantModels,
  moduleAliases: ReadonlyMap<string, string>,
  output: ModelCompileOutput,
  cameraResolver: CameraResolver,
): ModelCompileFailure | null => {
  const { modelEntries, filesByPath, originPaths, damageStates } = expanded;
  const modelSources = new Map(modelEntries.map((e) => [entryKey(e.entry), e.path]));
  const wsFiles = new Map(checkedProducts.workspace.files.map((f) => [f.path, f.source]));
  const readLookDesign = modelLookReader(expanded.config);
  const readLook = (p: string) => wsFiles.get(p) ?? filesByPath.get(p)?.source;
  for (const result of checkedProducts.products) {
    const key = entryKey(result.entry);
    const virtualPath = modelSources.get(key)!;
    const sourcePath = originPaths.get(key) ?? virtualPath;
    const damageState = damageStates.get(key);
    const model = damageState ? Object.freeze({ ...result.model, damageState }) : result.model;
    const boneContext = buildHooksBoneContext(model.scene.nodes);
    const resolvedHooks = resolveDirectoryHooks(
      virtualPath,
      filesByPath,
      undefined,
      boneContext,
      moduleAliases,
    );
    if (resolvedHooks.failure) return resolvedHooks.failure;
    const framed = mergeRigFrames(model.name, resolvedHooks.hooks, result.telemetry, boneContext);
    if (framed.duplicate !== undefined) {
      return duplicateRigFrameFailure(framed.duplicate, sourcePath);
    }
    const hooks = mergeModelHooks(model, framed.hooks, result.telemetry, damageState);
    const telemetry = attachWeaponMetaTelemetry(result.telemetry, hooks);
    const cameraViews = resolveCameraViews(cameraResolver, 'model', 0, result.previews, sourcePath);
    const { look } = resolveLook(result.look, sourcePath, readLook, readLookDesign);
    const declarations = attachPreviewCameras(
      validateAssetDeclarations('model', result.outputs, result.previews, sourcePath),
      cameraViews,
    );
    output.products.push(
      sealModelProduct(
        {
          kind: 'model',
          entry: result.entry,
          sourcePath,
          model,
          workspace: checkedProducts.workspace,
          camera: cameraViews.camera,
          look,
          declarations,
          ...(hooks ? { hooks } : {}),
          ...(telemetry !== undefined ? { telemetry } : {}),
        },
        result.build,
        result.model,
      ),
    );
  }
  return null;
};

interface ExpandedVariantModels {
  readonly config: DirectoryWorkspace;
  readonly files: readonly DirectoryFile[];
  readonly filesByPath: Files;
  readonly modelEntries: readonly ModelCompileEntry[];
  readonly originPaths: ReadonlyMap<string, string>;
  readonly damageStates: ReadonlyMap<string, ModelDamageStateMeta>;
}

const variantRelPath = (pkgRoot: string, fullPath: string, modelId: string): string => {
  const rel =
    pkgRoot && fullPath.startsWith(`${pkgRoot}/`) ? fullPath.slice(pkgRoot.length + 1) : fullPath;
  const slash = rel.lastIndexOf('/');
  const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
  return `${dir}__variant_${modelId}.ashfox`;
};

const applyVariantEntries = (
  config: DirectoryWorkspace,
  filesByPath: Files,
  modelEntries: readonly ModelCompileEntry[],
  expandedByOrigin: ReadonlyMap<string, ReturnType<typeof elaborateModelVariants>>,
): ExpandedVariantModels => {
  const replacedPaths = new Set<string>();
  const nextEntries: ModelCompileEntry[] = [];
  const nextFilesMap = new Map(filesByPath);
  const originPaths = new Map<string, string>();
  const damageStates = new Map<string, ModelDamageStateMeta>();
  const extraPkgEntries = new Map<string, { readonly name: string; readonly path: string }[]>();
  const removedPkgEntries = new Set<string>();

  for (const entry of modelEntries) {
    const key = entryKey(entry.entry);
    const variants = expandedByOrigin.get(key);
    if (!variants) {
      nextEntries.push(entry);
      continue;
    }
    replacedPaths.add(entry.path);
    removedPkgEntries.add(key);
    const pkg = config.packages.find((p) => p.name === entry.entry.packageName)!;
    const added = extraPkgEntries.get(pkg.name) ?? [];
    for (const v of variants) {
      const rel = variantRelPath(pkg.root, entry.path, v.modelId);
      const fullPath = joinPath(pkg.root, rel);
      const selector = { packageName: pkg.name, entryName: v.modelId };
      const selectorKey = entryKey(selector);
      nextEntries.push({ entry: selector, path: fullPath });
      nextFilesMap.set(fullPath, { path: fullPath, source: v.source });
      originPaths.set(selectorKey, entry.path);
      if (v.damageState) damageStates.set(selectorKey, v.damageState);
      added.push({ name: v.modelId, path: rel });
    }
    extraPkgEntries.set(pkg.name, added);
  }
  for (const p of replacedPaths) nextFilesMap.delete(p);
  const nextConfig = rebuildConfigWithVariants(config, removedPkgEntries, extraPkgEntries);
  return {
    config: nextConfig,
    files: [...nextFilesMap.values()],
    filesByPath: nextFilesMap,
    modelEntries: nextEntries,
    originPaths,
    damageStates,
  };
};

const rebuildConfigWithVariants = (
  config: DirectoryWorkspace,
  removedPkgEntries: ReadonlySet<string>,
  extraPkgEntries: ReadonlyMap<string, readonly { readonly name: string; readonly path: string }[]>,
): DirectoryWorkspace => ({
  ...config,
  packages: config.packages.map((p) => ({
    ...p,
    manifest: {
      ...p.manifest,
      entries: [
        ...p.manifest.entries.filter(
          (e) => !removedPkgEntries.has(entryKey({ packageName: p.name, entryName: e.name })),
        ),
        ...(extraPkgEntries.get(p.name) ?? []),
      ],
    },
  })),
});

const expandVariantModels = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: Files,
  modelEntries: readonly ModelCompileEntry[],
): ExpandedVariantModels => {
  const expandedByOrigin = new Map<string, ReturnType<typeof elaborateModelVariants>>();
  for (const entry of modelEntries) {
    const src = filesByPath.get(entry.path)?.source;
    if (!src || !/\bvariant\b/.test(src)) continue;
    const variants = elaborateModelVariants(src, entry.path);
    if (variants.length > 0) expandedByOrigin.set(entryKey(entry.entry), variants);
  }
  if (expandedByOrigin.size === 0) {
    return {
      config,
      files,
      filesByPath,
      modelEntries,
      originPaths: new Map(),
      damageStates: new Map(),
    };
  }
  return applyVariantEntries(config, filesByPath, modelEntries, expandedByOrigin);
};

const mapModelDiagnostics = (diagnostics: readonly WorkspaceDiagnostic[]): ModelCompileFailure => ({
  ok: false,
  diagnostics: workspaceFailures(diagnostics),
});

const buildModelWorkspace = (
  expanded: ExpandedVariantModels,
  output: ModelWorkspaceSelection,
  cache?: DirectoryWorkspaceCache,
) => {
  const entryPaths = expanded.modelEntries.map((e) => e.path);
  const excludedCustom = collectStructureOnlyCustomPaths(
    expanded.config,
    entryPaths,
    output.structureCustomPaths,
    expanded.filesByPath,
    cache?.assetUnits,
  );
  const moduleAliases = buildModuleAliasMap(expanded.config);
  const modelReachable = collectHookModuleClosure(entryPaths, expanded.filesByPath, moduleAliases);
  const effectiveOutput: ModelWorkspaceSelection = {
    ...output,
    modelEntries: [...expanded.modelEntries],
    nonModelPaths: new Set([...output.nonModelPaths].filter((p) => !modelReachable.has(p))),
  };
  const sources = expanded.files.filter(
    (f) =>
      !effectiveOutput.nonModelPaths.has(f.path) &&
      (!excludedCustom.has(f.path) || modelReachable.has(f.path)) &&
      (!isStdLibraryLogicalPath(f.path) || modelReachable.has(f.path)),
  );
  const { manifest } = sliceWorkspace({
    config: expanded.config,
    keepEntryPaths: new Set(effectiveOutput.modelEntries.map((e) => e.path)),
    keepModulePaths: new Set(sources.map((f) => f.path)),
  });
  const lock = {
    format: ASHFOX_LOCK_FORMAT,
    version: ASHFOX_LOCK_VERSION,
    compilerFingerprint: ASHFOX_WORKSPACE_COMPILER_FINGERPRINT,
    packages: [],
  };
  return { sources, manifest, lock, moduleAliases };
};

const prepareModelWorkspace = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: Files,
  selection: ModelWorkspaceSelection,
  cache?: DirectoryWorkspaceCache,
) => {
  const expanded = expandVariantModels(config, files, filesByPath, selection.modelEntries);
  const { sources, manifest, lock, moduleAliases } = buildModelWorkspace(
    expanded,
    selection,
    cache,
  );
  const sealed = sealWorkspaceCandidate(
    { files: [], manifest, lock },
    sources,
    manifest,
    DEFAULT_WORKSPACE_LIMITS,
  );
  return { expanded, moduleAliases, sealed };
};

/** Validates a model-only directory slice with the compiler's sealed graph, without building products. */
export const validateDirectoryModelGraph = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
): void => {
  const modelEntries = config.packages.flatMap((pkg) =>
    pkg.manifest.entries.map((entry) => ({
      entry: { packageName: pkg.name, entryName: entry.name },
      path: joinPath(pkg.root, entry.path),
    })),
  );
  const selection = {
    modelEntries,
    nonModelPaths: new Set<string>(),
    structureCustomPaths: new Set<string>(),
  };
  const filesByPath = new Map(files.map((file) => [file.path, file]));
  const { sealed } = prepareModelWorkspace(config, files, filesByPath, selection);
  if (!sealed.ok) throw new SourceFailureError(workspaceFailures(sealed.diagnostics));
  const prepared = prepareCompilationSnapshot(sealed.value, {});
  if (!prepared.ok) throw new SourceFailureError(workspaceFailures(prepared.diagnostics));
  const diagnostics = validateCompilationSnapshot(prepared.value);
  if (diagnostics.length > 0) throw new SourceFailureError(workspaceFailures(diagnostics));
};

/** Seals the non-sprite sources as one model workspace and compiles every model entry. */
export const compileModels = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: Files,
  output: ModelCompileOutput,
  { cache, cameraFor }: DirectoryResources,
): ModelCompileFailure | null => {
  if (!output.modelEntries.length) {
    const orphan = files.some(
      (f) =>
        !output.nonModelPaths.has(f.path) &&
        !output.structureCustomPaths.has(f.path) &&
        !isStdLibraryLogicalPath(f.path),
    );
    if (orphan) throw new Error('Every declared module must be reachable');
    return null;
  }
  const { expanded, moduleAliases, sealed } = prepareModelWorkspace(
    config,
    files,
    filesByPath,
    output,
    cache,
  );
  if (!sealed.ok) return mapModelDiagnostics(sealed.diagnostics);
  const checked = compileWorkspaceCandidate(sealed.value, {}, true);
  if (!checked.ok) return mapModelDiagnostics(checked.diagnostics);
  const source = checked.workspace.files.find((file) => file.path === CAMERA_PATH)?.source;
  return pushModelProducts(checked, expanded, moduleAliases, output, cameraFor(source));
};
