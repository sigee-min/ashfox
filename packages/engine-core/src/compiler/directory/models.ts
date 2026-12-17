import { isArmorPieceMetaSchema } from '../../hooks/armor/contract';
import type { CompiledAnchor, HooksDocument, HookTransformContext } from '../../hooks/contract';
import { buildHooksBoneContext, emptyHooksDocument } from '../../hooks/resolve';
import { extractEulerDegrees, propagateHooksTransforms } from '../../hooks/transform';
import { deepFreeze } from '../../immutable';
import { measureModelPhysics, type ModelColliderSet } from '../../model/collider';
import type { CompiledModel } from '../../model/compiled';
import type { ModelDamageStateMeta } from '../../model/hitzone';
import type { Vec3 } from '../../model/identity';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import type { TextureAsset, TexturePbrMapRaster } from '../../model/texture';
import type { AssetBuildIdentity } from '../../project/asset';
import {
  joinPackagePath,
  resolveWorkspaceImport,
  workspaceEntryDeclarations,
} from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import { sliceWorkspacePackages, workspaceManifest } from '../../project/directory/slice';
import type { AssetSourceParseResult } from '../../project/program/asset/contract';
import { parseAssetSource } from '../../project/program/asset/parse';
import {
  emitModelVariants,
  planModelVariants,
  type ElaboratedVariantSource,
  type VariantPlan,
} from '../../project/program/asset/variants';
import {
  SourceFailureError,
  workspaceFailures,
  type SourceFailure,
} from '../../project/source/failure';
import { isStdLibraryLogicalPath } from '../../project/stdlib/resolve';
import type { AuthoredAssetWorkspace, WorkspaceEntrySelector } from '../../project/workspace';
import {
  prepareCompilationSnapshot,
  resolveCompilationEntries,
} from '../../project/workspace/graph';
import { ownedCopy, publishReadonly } from '../../readonlyBuffer';
import type { ResolvedCamera } from '../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import { assetProfileId, buildAssetProfile, FootprintBudget } from '../assets/assetProfile';
import type { AssetProfile } from '../assets/contract';
import { attachPreviewCameras, resolveCameraViews } from '../camera/views';
import { createLookDesignReader, createPresetLookResolver, resolveLook } from '../look/resolve';
import { compileWorkspaceCandidate } from '../program/asset/compile';
import {
  buildModuleAliasMap,
  collectHookModuleClosure,
  entryKey,
  previewCamera,
  readUnit,
  resolveDirectoryHooks,
  type DirectoryEntry,
  type DirectoryResources,
  type DirectoryWorkspaceCache,
  type FilesByPath,
} from './workspace';

const RIG_ANCHOR_SCHEMA = 'rig.anchor';
const RIG_SOCKET_SCHEMA = 'rig.socket';
const UP: Vec3 = Object.freeze([0, 1, 0]);

const frameAnchor = (
  id: string,
  schema: string,
  joint: string,
  origin: Vec3,
  rotation: Vec3,
  props: CompiledAnchor['props'],
): CompiledAnchor =>
  Object.freeze({
    id,
    schema,
    position: origin,
    normal: UP,
    rotation,
    space: '3d',
    parent: Object.freeze({ kind: 'bone', id: joint }),
    bone: joint,
    props: Object.freeze(props),
  });

const mergeRigFrames = (
  assetId: string,
  hooks: HooksDocument | undefined,
  telemetry: AssetAuthoringTelemetry | undefined,
  context: HookTransformContext,
): { readonly hooks?: HooksDocument; readonly duplicate?: string } => {
  const frames: readonly CompiledAnchor[] = telemetry
    ? [
        ...(telemetry.anchors ?? []).map((a) =>
          frameAnchor(a.id, RIG_ANCHOR_SCHEMA, a.jointId, a.offset, [0, 0, 0], {}),
        ),
        ...(telemetry.rigSockets ?? []).map((s) =>
          frameAnchor(
            s.id,
            RIG_SOCKET_SCHEMA,
            s.jointId,
            s.origin,
            extractEulerDegrees([s.xAxis ?? [1, 0, 0], s.upAxis ?? UP, s.zAxis ?? [0, 0, 1]]),
            { contract: s.contract },
          ),
        ),
      ]
    : [];
  if (frames.length === 0) return hooks ? { hooks } : {};
  const base = hooks ?? emptyHooksDocument(assetId);
  const authored = new Set(base.anchors.map((a) => a.id));
  const duplicate = frames.find((f) => authored.has(f.id));
  if (duplicate) return { duplicate: duplicate.id };
  const placed = propagateHooksTransforms(
    { ...emptyHooksDocument(assetId), anchors: frames },
    context,
  );
  return {
    hooks: Object.freeze({
      ...base,
      anchors: Object.freeze([...placed.anchors, ...base.anchors]),
    }),
  };
};

export interface ModelCompileFailure {
  readonly ok: false;
  readonly diagnostics: readonly SourceFailure[];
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
  readonly modelEntries: DirectoryEntry[];
}

interface ModelCompileOutput extends ModelWorkspaceSelection {
  readonly products: { push: (product: ModelCompileProduct) => number };
}

const mergeModelHooks = (
  model: CompiledModel,
  resolved: HooksDocument | undefined,
  colliders: ModelColliderSet,
): HooksDocument | undefined => {
  const effectiveDamageState = model.damageState;
  if (colliders.colliders.length === 0 && effectiveDamageState === undefined) return resolved;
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

const resolvePlacement = (
  model: CompiledModel,
  authored: AssetAuthoringTelemetry | undefined,
  virtualPath: string,
  sourcePath: string,
  files: FilesByPath,
  aliases: ReadonlyMap<string, string>,
) => {
  const bones = buildHooksBoneContext(model.scene.nodes);
  const resolved = resolveDirectoryHooks(virtualPath, files, undefined, bones, aliases);
  if (resolved.failure) return { failure: resolved.failure };
  const framed = mergeRigFrames(model.name, resolved.hooks, authored, bones);
  if (framed.duplicate !== undefined) {
    return {
      failure: {
        ok: false as const,
        diagnostics: [
          {
            code: 'hooks.duplicate-rig-frame',
            file: sourcePath,
            message: `Hook anchor "${framed.duplicate}" reuses a rig anchor/socket id; rename the hook anchor.`,
          },
        ],
      },
    };
  }
  const { parts, colliders } = measureModelPhysics(model, authored);
  const hooks = mergeModelHooks(model, framed.hooks, colliders);
  return { parts, hooks, telemetry: attachEquipment(authored, hooks) };
};

interface ExpandedVariantModels {
  readonly config: DirectoryWorkspace;
  readonly files: readonly DirectoryFile[];
  readonly filesByPath: FilesByPath;
  readonly modelEntries: readonly DirectoryEntry[];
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
  filesByPath: FilesByPath,
  modelEntries: readonly DirectoryEntry[],
  retained: readonly DirectoryFile[],
  expandedByOrigin: ReadonlyMap<string, readonly ElaboratedVariantSource[]>,
): ExpandedVariantModels => {
  const sources = [...retained];
  const nextEntries: DirectoryEntry[] = [];
  const nextFilesMap = new Map(filesByPath);
  const originPaths = new Map<string, string>();
  const damageStates = new Map<string, ModelDamageStateMeta>();
  const extraPkgEntries = new Map<string, { readonly name: string; readonly path: string }[]>();
  const removedPkgEntries = new Set<string>();
  for (const entry of modelEntries) {
    const variants = expandedByOrigin.get(entry.path);
    if (!variants) {
      nextEntries.push(entry);
      continue;
    }
    nextFilesMap.delete(entry.path);
    removedPkgEntries.add(entryKey(entry.entry));
    const pkg = config.packages.find((p) => p.name === entry.entry.packageName)!;
    const added = extraPkgEntries.get(pkg.name) ?? [];
    for (const v of variants) {
      const rel = variantRelPath(pkg.root, entry.path, v.modelId);
      const fullPath = joinPackagePath(pkg.root, rel);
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
  const nextConfig: DirectoryWorkspace = {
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
  };
  return {
    config: nextConfig,
    files: sources,
    filesByPath: nextFilesMap,
    modelEntries: nextEntries,
    originPaths,
    damageStates,
  };
};

const expandVariantModels = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: FilesByPath,
  modelEntries: readonly DirectoryEntry[],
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
  return applyVariantEntries(
    config,
    filesByPath,
    modelEntries,
    retained,
    emitModelVariants(plans, retained, modelEntries.length - plans.size),
  );
};

const pushModelProducts = (
  checkedProducts: ReturnType<typeof compileWorkspaceCandidate> & {
    readonly ok: true;
  },
  expanded: ExpandedVariantModels,
  moduleAliases: ReadonlyMap<string, string>,
  output: ModelCompileOutput,
  resources: DirectoryResources,
): ModelCompileFailure | null => {
  const { filesByPath, originPaths, damageStates } = expanded;
  const { workspace } = checkedProducts;
  const modelSources = new Map(expanded.modelEntries.map((e) => [entryKey(e.entry), e.path]));
  const wsFiles = new Map(workspace.files.map((f) => [f.path, f.source]));
  const readLookDesign = createLookDesignReader(
    (owner, spec) => resolveWorkspaceImport(expanded.config.packages, owner, spec, true),
    resources.cache?.recordModules,
  );
  const readLook = (p: string) => wsFiles.get(p) ?? filesByPath.get(p)?.source;
  const sources = { filesByPath, packages: expanded.config.packages };
  const budget = new FootprintBudget();
  for (const result of checkedProducts.products) {
    const { entry, traits } = result;
    const key = entryKey(entry);
    const virtualPath = modelSources.get(key)!;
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
    const { look } = resolveLook(result.look, sourcePath, readLook, readLookDesign);
    const resolver = previewCamera(resources, sources, sourcePath, result);
    const views = resolveCameraViews(resolver, 'model', look, result.previews, sourcePath);
    const declarations = attachPreviewCameras(
      validateAssetDeclarations(
        'model',
        result.outputs,
        result.previews,
        sourcePath,
        createPresetLookResolver(sourcePath, readLook),
      ),
      views,
    );
    output.products.push(
      sealModelProduct(
        {
          kind: 'model',
          assetProfile: buildAssetProfile(
            assetProfileId(entry),
            traits,
            { kind: 'model', parts, file: sourcePath, budget },
            hooks,
          ),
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

const prepareModelWorkspace = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: FilesByPath,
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
  const packages = sliceWorkspacePackages(expanded.config.packages, {
    keepEntryPaths: new Set(expanded.modelEntries.map((e) => e.path)),
    keepModulePaths: new Set(expanded.files.map((f) => f.path)),
  });
  const workspace = {
    files: expanded.files,
    manifest: workspaceManifest(packages),
  };
  return { expanded, moduleAliases, workspace };
};

export const prepareDirectoryModelGraph = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  entryPaths: ReadonlySet<string>,
) => {
  const selection: ModelWorkspaceSelection = {
    modelEntries: workspaceEntryDeclarations(config).filter((e) => entryPaths.has(e.path)),
    nonModelPaths: new Set(),
    structureCustomPaths: new Set(),
  };
  const filesByPath = new Map(files.map((file) => [file.path, file]));
  const { workspace } = prepareModelWorkspace(config, files, filesByPath, selection);
  const prepared = prepareCompilationSnapshot(workspace, {});
  if (!prepared.ok) throw new SourceFailureError(workspaceFailures(prepared.diagnostics));
  return {
    workspaceHash: prepared.value.workspaceHash,
    validate() {
      const entries = resolveCompilationEntries(prepared.value);
      if (!entries.ok) throw new SourceFailureError(workspaceFailures(entries.diagnostics));
    },
  };
};

export const compileModels = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: FilesByPath,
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
  const { expanded, moduleAliases, workspace } = prepareModelWorkspace(
    config,
    files,
    filesByPath,
    output,
    resources.cache,
  );
  const checked = compileWorkspaceCandidate(workspace);
  if (!checked.ok) return { ok: false, diagnostics: workspaceFailures(checked.diagnostics) };
  return pushModelProducts(checked, expanded, moduleAliases, output, resources);
};

const collectStructureOnlyCustomPaths = (
  config: DirectoryWorkspace,
  modelEntryPaths: readonly string[],
  structureCustomPaths: ReadonlySet<string>,
  filesByPath: FilesByPath,
  assetUnits?: Map<string, AssetSourceParseResult>,
): ReadonlySet<string> => {
  if (structureCustomPaths.size === 0) return structureCustomPaths;
  const reachable = new Set<string>();
  const stack = [...modelEntryPaths];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (reachable.has(current)) continue;
    reachable.add(current);
    const file = filesByPath.get(current);
    const parsed = file ? readUnit(assetUnits, parseAssetSource, file.source, current) : null;
    if (!parsed?.unit) continue;
    for (const imp of parsed.unit.imports) {
      const target = resolveWorkspaceImport(config.packages, current, imp.path, true);
      if (target && !reachable.has(target)) stack.push(target);
    }
  }
  return new Set([...structureCustomPaths].filter((p) => !reachable.has(p)));
};
