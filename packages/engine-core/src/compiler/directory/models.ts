import { isArmorPieceMetaSchema } from '../../hooks/armor/contract';
import { entryKey } from './checks';
import type { AssetProfile } from '../assets/contract';
import { assetProfileId, buildAssetProfile, FootprintBudget } from '../assets/assetProfile';
import type { ResolvedCamera } from '../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import { previewCamera, type DirectoryResources } from './resources';
import { attachPreviewCameras, resolveCameraViews } from '../camera/views';
import { resolveWorkspaceImport } from '../../project/directory/closure';
import { createLookDesignReader } from '../look/design';
import { resolveLook, createPresetLookResolver } from '../look/resolve';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import { sealModelWorkspace } from './modelWorkspace';
import { isStdLibraryLogicalPath } from '../../project/stdlib/resolve';
import {
  planModelVariants,
  emitModelVariants,
  type VariantPlan,
  type ElaboratedVariantSource,
} from '../../project/program/asset/variants';
import { collectStructureOnlyCustomPaths } from './structureCustom';
import type { DirectoryWorkspaceCache } from './cache';
import {
  prepareCompilationSnapshot,
  validateCompilationSnapshot,
} from '../../project/workspace/graph';
import type { WorkspaceDiagnostic } from '../../project/workspace/diagnostic';
import {
  SourceFailureError,
  workspaceFailures,
  type SourceFailure,
} from '../../project/source/failure';
import { type AuthoredAssetWorkspace, type WorkspaceEntrySelector } from '../../project/workspace';
import type { HooksDocument } from '../../hooks/contract';
import type { CompiledModel } from '../../model/compiled';
import { deepFreeze } from '../../immutable';
import { ownedCopy, publishReadonly } from '../../readonlyBuffer';
import type { TextureAsset, TexturePbrMapRaster } from '../../model/texture';
import type { AssetBuildIdentity } from '../../project/asset';
import type { ModelDamageStateMeta } from '../../model/hitzone';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import { compileWorkspaceCandidate } from '../program/asset/workspaceCompile';
import { measureModelPhysics, type ModelColliderSet } from '../../model/collider';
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
  readonly assetProfile: AssetProfile;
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
const mergeModelHooks = (
  model: CompiledModel,
  resolved: HooksDocument | undefined,
  colliders: ModelColliderSet,
): HooksDocument | undefined => {
  const effectiveDamageState = model.damageState;
  const hasExtra = colliders.colliders.length > 0 || effectiveDamageState !== undefined;
  if (!hasExtra) return resolved;
  const baseHooks = resolved ?? emptyHooksDocument(model.name);
  return {
    ...baseHooks,
    ...(colliders.colliders.length > 0 ? { colliders } : {}),
    ...(effectiveDamageState ? { damageState: effectiveDamageState } : {}),
  };
};

const attachEquipment = (
  telemetry: AssetAuthoringTelemetry | undefined,
  hooks: HooksDocument | undefined,
): AssetAuthoringTelemetry | undefined => {
  const grip = hooks?.anchors.find((a) => a.props.hand === 'main');
  if (!telemetry || !hooks) return telemetry;
  return {
    ...telemetry,
    armor: hooks.meta.some((m) => isArmorPieceMetaSchema(m.schema)),
    ...(grip && { grip: { origin: grip.position, normal: grip.normal } }),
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

const modelInputs = (
  expanded: ExpandedVariantModels,
  workspace: AuthoredAssetWorkspace,
  cache?: DirectoryWorkspaceCache,
) => {
  const { modelEntries, filesByPath } = expanded;
  const modelSources = new Map(modelEntries.map((e) => [entryKey(e.entry), e.path]));
  const wsFiles = new Map(workspace.files.map((f) => [f.path, f.source]));
  const readLookDesign = createLookDesignReader(
    (owner, spec) => resolveWorkspaceImport(expanded.config.packages, owner, spec, true),
    cache?.recordModules,
  );
  const readLook = (p: string) => wsFiles.get(p) ?? filesByPath.get(p)?.source;
  return { modelSources, readLookDesign, readLook };
};

const resolvePlacement = (
  model: CompiledModel,
  authored: AssetAuthoringTelemetry | undefined,
  virtualPath: string,
  sourcePath: string,
  files: Files,
  aliases: ReadonlyMap<string, string>,
) => {
  const bones = buildHooksBoneContext(model.scene.nodes);
  const resolved = resolveDirectoryHooks(virtualPath, files, undefined, bones, aliases);
  if (resolved.failure) return { failure: resolved.failure };
  const framed = mergeRigFrames(model.name, resolved.hooks, authored, bones);
  if (framed.duplicate !== undefined) {
    return { failure: duplicateRigFrameFailure(framed.duplicate, sourcePath) };
  }
  const { parts, colliders } = measureModelPhysics(model, authored);
  const hooks = mergeModelHooks(model, framed.hooks, colliders);
  const telemetry = attachEquipment(authored, hooks);
  return { parts, hooks, telemetry };
};

const pushModelProducts = (
  checkedProducts: ReturnType<typeof compileWorkspaceCandidate> & { readonly ok: true },
  expanded: ExpandedVariantModels,
  moduleAliases: ReadonlyMap<string, string>,
  output: ModelCompileOutput,
  resources: DirectoryResources,
): ModelCompileFailure | null => {
  const { filesByPath, originPaths, damageStates } = expanded;
  const { workspace } = checkedProducts;
  const inputs = modelInputs(expanded, workspace, resources.cache);
  const sources = { filesByPath, packages: expanded.config.packages };
  const budget = new FootprintBudget();
  for (const result of checkedProducts.products) {
    const { entry, traits } = result;
    const key = entryKey(entry);
    const virtualPath = inputs.modelSources.get(key)!;
    const sourcePath = originPaths.get(key) ?? virtualPath;
    const damageState = damageStates.get(key);
    const model = damageState ? Object.freeze({ ...result.model, damageState }) : result.model;
    const placement = resolvePlacement(
      model,
      result.telemetry,
      virtualPath,
      sourcePath,
      filesByPath,
      moduleAliases,
    );
    if (placement.failure) return placement.failure;
    const { parts, hooks, telemetry } = placement;
    const geometry = { kind: 'model', parts, file: sourcePath, budget } as const;
    const { look } = resolveLook(result.look, sourcePath, inputs.readLook, inputs.readLookDesign);
    const resolver = previewCamera(resources, sources, sourcePath, result);
    const views = resolveCameraViews(resolver, 'model', look, result.previews, sourcePath);
    const preset = createPresetLookResolver(sourcePath, inputs.readLook);
    const declarations = attachPreviewCameras(
      validateAssetDeclarations('model', result.outputs, result.previews, sourcePath, preset),
      views,
    );
    output.products.push(
      sealModelProduct(
        {
          kind: 'model',
          assetProfile: buildAssetProfile(assetProfileId(entry), traits, geometry, hooks),
          entry,
          sourcePath,
          model,
          workspace,
          camera: views.camera,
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
  retained: readonly DirectoryFile[],
  expandedByOrigin: ReadonlyMap<string, readonly ElaboratedVariantSource[]>,
): ExpandedVariantModels => {
  const sources = [...retained];
  const nextEntries: ModelCompileEntry[] = [];
  const nextFilesMap = new Map(filesByPath);
  const originPaths = new Map<string, string>();
  const damageStates = new Map<string, ModelDamageStateMeta>();
  const extraPkgEntries = new Map<string, { readonly name: string; readonly path: string }[]>();
  const removedPkgEntries = new Set<string>();

  for (const entry of modelEntries) {
    const key = entryKey(entry.entry);
    const variants = expandedByOrigin.get(entry.path);
    if (!variants) {
      nextEntries.push(entry);
      continue;
    }
    nextFilesMap.delete(entry.path);
    removedPkgEntries.add(key);
    const pkg = config.packages.find((p) => p.name === entry.entry.packageName)!;
    const added = extraPkgEntries.get(pkg.name) ?? [];
    for (const v of variants) {
      const rel = variantRelPath(pkg.root, entry.path, v.modelId);
      const fullPath = joinPath(pkg.root, rel);
      const selector = { packageName: pkg.name, entryName: v.modelId };
      const selectorKey = entryKey(selector);
      nextEntries.push({ entry: selector, path: fullPath });
      const file = { path: fullPath, source: v.source };
      sources.push(file);
      nextFilesMap.set(fullPath, file);
      originPaths.set(selectorKey, entry.path);
      if (v.damageState) damageStates.set(selectorKey, v.damageState);
      added.push({ name: v.modelId, path: rel });
    }
    extraPkgEntries.set(pkg.name, added);
  }
  const nextConfig = rebuildConfigWithVariants(config, removedPkgEntries, extraPkgEntries);
  return {
    config: nextConfig,
    files: sources,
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
  const plans = new Map<string, VariantPlan>();
  for (const entry of modelEntries) {
    const src = filesByPath.get(entry.path)?.source;
    if (!src || !/\bvariant\b/.test(src)) continue;
    const plan = planModelVariants(src, entry.path);
    if (plan) plans.set(entry.path, plan);
  }
  if (plans.size === 0) {
    return {
      config,
      files,
      filesByPath,
      modelEntries,
      originPaths: new Map(),
      damageStates: new Map(),
    };
  }
  const retained = files.filter((file) => !plans.has(file.path));
  const expandedByOrigin = emitModelVariants(plans, retained, modelEntries.length - plans.size);
  return applyVariantEntries(config, filesByPath, modelEntries, retained, expandedByOrigin);
};

const mapModelDiagnostics = (diagnostics: readonly WorkspaceDiagnostic[]): ModelCompileFailure => ({
  ok: false,
  diagnostics: workspaceFailures(diagnostics),
});

// Variants inherit their origin's imports and directory. Select the sealed slice once.
const prepareModelWorkspace = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: Files,
  output: ModelWorkspaceSelection,
  cache?: DirectoryWorkspaceCache,
) => {
  const entryPaths = output.modelEntries.map((e) => e.path);
  const excludedCustom = collectStructureOnlyCustomPaths(
    config,
    entryPaths,
    output.structureCustomPaths,
    filesByPath,
    cache?.assetUnits,
  );
  const moduleAliases = buildModuleAliasMap(config);
  const modelReachable = collectHookModuleClosure(entryPaths, filesByPath, moduleAliases);
  const nonModelPaths = new Set([...output.nonModelPaths].filter((p) => !modelReachable.has(p)));
  const sources = files.filter(
    (f) =>
      !nonModelPaths.has(f.path) &&
      (!excludedCustom.has(f.path) || modelReachable.has(f.path)) &&
      (!isStdLibraryLogicalPath(f.path) || modelReachable.has(f.path)),
  );
  const expanded = expandVariantModels(config, sources, filesByPath, output.modelEntries);
  const sealed = sealModelWorkspace(
    expanded.config.packages,
    expanded.files,
    new Set(expanded.modelEntries.map((e) => e.path)),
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
  resources: DirectoryResources,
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
    resources.cache,
  );
  if (!sealed.ok) return mapModelDiagnostics(sealed.diagnostics);
  const checked = compileWorkspaceCandidate(sealed.value, {}, true);
  if (!checked.ok) return mapModelDiagnostics(checked.diagnostics);
  return pushModelProducts(checked, expanded, moduleAliases, output, resources);
};
