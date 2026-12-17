import {
  assertFloraCanvas,
  assertFloraCapacity,
  FLORA_CATALOG_PATH,
  floraSourcePaths,
  standardFloraCellIds,
  standardFloraPathMap,
  type FloraCellId,
} from '../../project/directory/worldFlora';
import { readCanvasDims } from '../../project/sprite/readLayer';
import { resolveImportPath } from '../../project/stdlib/resolve';
import { isArmorPieceMetaSchema } from '../../hooks/armor/contract';
import type {
  CompiledAnchor,
  HookFloorFrame,
  HookRoomBounds,
  HooksDocument,
  HookTransformContext,
} from '../../hooks/contract';
import {
  buildHooksBoneContext,
  compileHooksForWorkspaceFile,
  emptyHooksDocument,
} from '../../hooks/resolve';
import { extractEulerDegrees, propagateHooksTransforms } from '../../hooks/transform';
import { deepFreeze } from '../../immutable';
import {
  measureModelParts,
  measureModelPhysics,
  type ModelColliderSet,
} from '../../model/collider';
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
import {
  selectCustomEntry,
  sliceWorkspacePackages,
  withStandardAssets,
  workspaceManifest,
} from '../../project/directory/slice';
import type { AssetSourceParseResult } from '../../project/program/asset/contract';
import { parseAssetSource } from '../../project/program/asset/parse';
import {
  emitModelVariants,
  planModelVariants,
  type ElaboratedVariantSource,
  type VariantPlan,
} from '../../project/program/asset/variants';
import type {
  AshfoxBareStmt,
  AshfoxExpr,
  AshfoxNamedBlock,
  AshfoxStatement,
} from '../../project/program/syntax/blockAst';
import { collectBlockAssigns } from '../../project/program/syntax/blockLowering';
import { lowerDesignValue } from '../../project/program/syntax/designBuiltins';
import { resolveCrossModuleDesignGraph } from '../../project/program/syntax/designResolve';
import { programTopKind } from '../../project/program/syntax/lex';
import {
  inputFailures,
  parseFailureError,
  SourceFailureError,
  workspaceFailures,
  type SourceFailure,
} from '../../project/source/failure';
import { copySourceSpans } from '../../project/source/spans';
import { SpriteInputError } from '../../project/sprite/contract';
import { parseSpriteSource, type SpriteSourceUnit } from '../../project/sprite/source';
import { INDEX_PATH, standardPath, structureDefaults } from '../../project/stdlib/defaults';
import { createRecordScope } from '../../project/stdlib/records';
import { isStdLibraryLogicalPath, virtualLibraryLogicalPath } from '../../project/stdlib/resolve';
import {
  parseStructureSource,
  StructureInputError,
  type StructureSourceUnit,
} from '../../project/structure';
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
import type { AuthoredAssetWorkspace, WorkspaceEntrySelector } from '../../project/workspace';
import {
  prepareCompilationSnapshot,
  resolveCompilationEntries,
} from '../../project/workspace/graph';
import { sha256Digest } from '../../provenance/digest';
import { ownedCopy, publishReadonly } from '../../readonlyBuffer';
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
import type { ResolvedCamera } from '../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import {
  assetProfileId,
  buildAssetProfile,
  createPropMeasure,
  FootprintBudget,
} from '../assets/assetProfile';
import type { AssetProfile } from '../assets/contract';
import { attachPreviewCameras, resolveCameraViews } from '../camera/views';
import { createLookDesignReader, createPresetLookResolver, resolveLook } from '../look/resolve';
import { compileAssetWorkspaceEntry } from '../program/asset/compile';
import { compileWorkspaceCandidate } from '../program/asset/compile';
import { countNonEmptySourceLines } from '../sourceLines';
import { compileSpriteDocument } from '../sprite/compile';
import type { SpriteProduct } from '../sprite/contract';
import {
  compileStructureDesignVariants,
  compileStructureUnits,
  type StructureAuditEvaluator,
  type StructureProduct,
} from '../structure';
import {
  qualifyCustomAssetKey,
  type EvaluatedStructureResult,
  type StructureGrid,
} from '../structure/contract';
import { resolveStructureCatalog } from '../structure/tiles/catalog';
import { assetImportResolver, ImportDepth } from './imports';
import {
  buildModuleAliasMap,
  collectHookModuleClosure,
  createSpriteWorkspaceCache,
  entryKey,
  hookSourceFailure,
  previewCamera,
  readUnit,
  resolveDirectoryHooks,
  type CachedCustomModel,
  type DirectoryEntry,
  type DirectoryResources,
  type DirectoryWorkspaceCache,
  type FilesByPath,
  type SpriteModuleLookup,
  type SpriteWorkspaceCache,
} from './workspace';

// ============================================================================
// 1. Models, variants, rig frames and compiled authority
// ============================================================================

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
    hooks: Object.freeze({ ...base, anchors: Object.freeze([...placed.anchors, ...base.anchors]) }),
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
  checkedProducts: ReturnType<typeof compileWorkspaceCandidate> & { readonly ok: true },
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
  const workspace = { files: expanded.files, manifest: workspaceManifest(packages) };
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

// ============================================================================
// 2. Structure compilation and imported custom models
// ============================================================================

export const resolveStructureImportPath = assetImportResolver(
  'structure.import',
  StructureInputError,
);

const parseAssetCached = (
  filePath: string,
  source: string,
  assetUnits?: Map<string, AssetSourceParseResult>,
): AssetSourceParseResult => {
  const cached = assetUnits?.get(filePath);
  if (cached) return cached;
  const parsed = parseAssetSource(source, filePath);
  assetUnits?.set(filePath, parsed);
  return parsed;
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
    const parsed = file ? parseAssetCached(current, file.source, assetUnits) : null;
    if (!parsed?.unit) continue;
    for (const imp of parsed.unit.imports) {
      const target = resolveWorkspaceImport(config.packages, current, imp.path, true);
      if (target && !reachable.has(target)) stack.push(target);
    }
  }
  return new Set([...structureCustomPaths].filter((p) => !reachable.has(p)));
};

const collectModelClosure = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  collected: Map<string, DirectoryFile>,
  packages: DirectoryWorkspace['packages'],
  assetUnits?: Map<string, AssetSourceParseResult>,
): void => {
  if (collected.has(entryPath)) return;
  const source = readSource(entryPath);
  if (source === undefined) throw new Error(`Missing custom model source: ${entryPath}`);
  const parsed = parseAssetCached(entryPath, source, assetUnits);
  if (!parsed.unit || parsed.diagnostics.length > 0) {
    throw parseFailureError(entryPath, parsed.diagnostics);
  }
  collected.set(entryPath, { path: entryPath, source });
  for (const imp of parsed.unit.imports) {
    const target = resolveWorkspaceImport(packages, entryPath, imp.path, true);
    if (target) collectModelClosure(target, readSource, collected, packages, assetUnits);
  }
};

export const compileImportedModel = (
  modelPath: string,
  packages: DirectoryWorkspace['packages'],
  readSource: (path: string) => string | undefined,
  cache: Map<string, CachedCustomModel>,
  touched: Set<string>,
  assetUnits?: Map<string, AssetSourceParseResult>,
): CachedCustomModel => {
  const cached = cache.get(modelPath);
  if (cached) {
    for (const p of cached.closurePaths) touched.add(p);
    return cached;
  }
  const closure = new Map<string, DirectoryFile>();
  collectModelClosure(modelPath, readSource, closure, packages, assetUnits);
  const closurePaths = Object.freeze([...closure.keys()]);
  for (const p of closurePaths) touched.add(p);
  const entryUnit = parseAssetCached(modelPath, closure.get(modelPath)!.source, assetUnits).unit!;
  const selected = selectCustomEntry(
    withStandardAssets(packages, closurePaths),
    modelPath,
    entryUnit.id,
    closurePaths,
  );
  const entry = { packageName: selected.packageName, entryName: selected.entryName };
  const compiled = compileAssetWorkspaceEntry(
    { manifest: workspaceManifest(selected.packages), files: [...closure.values()] },
    entry,
  );
  if (!compiled.ok) {
    throw new SourceFailureError(workspaceFailures(compiled.diagnostics, modelPath));
  }
  if (entryUnit.kind !== 'asset') throw new Error('Expected model entry: ' + modelPath);
  const { model } = compiled;
  const resolved = resolveDirectoryHooks(
    modelPath,
    closure,
    undefined,
    buildHooksBoneContext(model.scene.nodes),
    buildModuleAliasMap({ packages }),
  );
  if (resolved.failure) throw new SourceFailureError(resolved.failure.diagnostics);
  const profile = buildAssetProfile(
    assetProfileId(entry),
    entryUnit.traits,
    {
      kind: 'model',
      file: modelPath,
      parts: measureModelParts(model.scene),
      budget: new FootprintBudget(),
    },
    resolved.hooks,
  );
  const result = Object.freeze({ model, profile, closurePaths });
  cache.set(modelPath, result);
  return result;
};

interface StructureGraphState {
  readonly packages: DirectoryWorkspace['packages'];
  readonly filesByPath: FilesByPath;
  readonly entryPath: string;
  readonly units: Map<string, StructureSourceUnit>;
  readonly parsedUnitCache: Map<string, StructureSourceUnit>;
  readonly topKinds: Map<string, string | undefined>;
  readonly assetUnits: Map<string, AssetSourceParseResult>;
  readonly depth: ImportDepth;
  readonly customModels: Record<string, CompiledModel>;
  readonly profiles: Map<string, CachedCustomModel['profile']>;
  readonly modelCache: Map<string, CachedCustomModel>;
  readonly customModelPaths: Set<string>;
}

const parseStructureCached = (
  state: StructureGraphState,
  filePath: string,
  source: string,
): StructureSourceUnit => {
  let unit = state.parsedUnitCache.get(filePath);
  if (!unit) {
    const parsed = parseStructureSource(source, filePath);
    const index = state.filesByPath.get(INDEX_PATH);
    unit =
      index && filePath === standardPath(() => index.source, 'structure_surfaces')
        ? { ...parsed, imports: [] }
        : parsed;
    state.parsedUnitCache.set(filePath, unit);
  }
  return unit;
};

const visitStructureUnit = (
  state: StructureGraphState,
  filePath: string,
  alias?: string,
  ownerPath?: string,
): void => {
  const file = state.filesByPath.get(filePath);
  if (!file) throw new Error(`Missing or ignored source: ${filePath}`);
  const topKind = state.topKinds.has(filePath)
    ? state.topKinds.get(filePath)
    : (() => {
        const k = programTopKind(file.source);
        state.topKinds.set(filePath, k);
        return k;
      })();
  if (topKind === 'model') {
    if (!alias || !ownerPath || filePath === state.entryPath) {
      throw new Error(`Unexpected model entry: ${filePath}`);
    }
    const key = qualifyCustomAssetKey(ownerPath, alias);
    const { model, profile } = compileImportedModel(
      filePath,
      state.packages,
      (path) => state.filesByPath.get(path)?.source,
      state.modelCache,
      state.customModelPaths,
      state.assetUnits,
    );
    state.customModels[key] = model;
    state.profiles.set(key, profile);
    return;
  }
  state.depth.visit(filePath, () => {
    const unit = parseStructureCached(state, filePath, file.source);
    if (filePath !== state.entryPath && unit.kind !== 'module') {
      throw new Error(`Structure import must refer to a module or asset: ${filePath}`);
    }
    state.units.set(filePath, unit);
    for (const dep of unit.imports) {
      visitStructureUnit(
        state,
        resolveStructureImportPath(filePath, dep, state.filesByPath),
        dep.alias,
        filePath,
      );
    }
  });
};

const resolveDirectoryStructureHooks = (
  entryPath: string,
  filesByPath: FilesByPath,
  grid: StructureGrid,
  onPaths: (paths: readonly string[]) => void,
): HooksDocument => {
  const floors: Record<string, HookFloorFrame> = {};
  for (const fl of grid.floors) floors[fl.name] = { id: fl.name, y: fl.y, height: fl.height };
  const rooms: Record<string, HookRoomBounds> = {};
  for (const r of grid.rooms) rooms[r.name] = { id: r.name, min: r.from, max: r.to };
  const res = compileHooksForWorkspaceFile(entryPath, filesByPath, { floors, rooms });
  if (!res.ok) {
    throw new SourceFailureError(
      res.diagnostics.filter((d) => d.severity === 'error').map(hookSourceFailure),
    );
  }
  onPaths([...res.referencedPaths]);
  return res.document;
};

export const compileDirectoryStructure = (
  filesByPath: FilesByPath,
  entryPath: string,
  evaluateAudit: StructureAuditEvaluator,
  packages: DirectoryWorkspace['packages'],
  cache?: DirectoryWorkspaceCache,
  profileId = entryPath,
) => {
  const evaluatedGrids: Map<string, EvaluatedStructureResult> | undefined = cache?.evaluatedGrids;
  const state: StructureGraphState = {
    filesByPath,
    packages,
    entryPath,
    units: new Map(),
    parsedUnitCache: cache?.structureUnits ?? new Map(),
    topKinds: cache?.topKinds ?? new Map(),
    assetUnits: cache?.assetUnits ?? new Map(),
    depth: new ImportDepth(
      (path) => new Error(`Structure import cycle: ${path}`),
      (_path, limit) => new Error(`Structure import depth exceeds ${limit}`),
    ),
    customModels: {},
    profiles: new Map(),
    modelCache: cache?.customModels ?? new Map(),
    customModelPaths: new Set(),
  };
  visitStructureUnit(state, entryPath);
  const rootUnit = state.units.get(entryPath)!;
  if (rootUnit.imports.length === 0 && rootUnit.prefabs.length >= 3) {
    const nonEmpty = countNonEmptySourceLines(filesByPath.get(entryPath)!.source);
    if (nonEmpty > 140) {
      throw new StructureInputError({
        code: 'structure.monolithic-entry',
        file: entryPath,
        pointer: 'build',
        expected: 'modular imports or fewer inline prefabs',
        actual: `${rootUnit.prefabs.length} inline prefabs across ${nonEmpty} non-empty lines`,
      });
    }
  }
  let hookPaths: readonly string[] = [];
  const resolveHooks = (grid: StructureGrid): HooksDocument =>
    resolveDirectoryStructureHooks(entryPath, filesByPath, grid, (paths) => {
      hookPaths = paths;
    });
  const index = filesByPath.get(INDEX_PATH);
  const defaults = index ? structureDefaults(index.source).map(virtualLibraryLogicalPath) : [];
  const catPaths = collectHookModuleClosure(
    [entryPath, ...defaults],
    filesByPath,
    buildModuleAliasMap({ packages }),
  );
  const catalog = {
    ...resolveStructureCatalog(
      createRecordScope(
        catPaths,
        (p) => filesByPath.get(p)?.source,
        undefined,
        cache?.recordModules,
      ).records,
    ),
    profiles: state.profiles,
  };
  const measureProp = cache?.measureProp ?? createPropMeasure();
  const structure: StructureProduct = compileStructureUnits(
    catalog,
    entryPath,
    state.units,
    state.customModels,
    resolveStructureImportPath,
    evaluateAudit,
    evaluatedGrids,
    resolveHooks,
    cache?.tileTextures,
    profileId,
    measureProp,
  );
  const variants: Readonly<Record<string, StructureProduct>> = Object.fromEntries(
    compileStructureDesignVariants(
      catalog,
      entryPath,
      state.units,
      state.customModels,
      resolveStructureImportPath,
      evaluateAudit,
      resolveHooks,
      cache?.tileTextures,
      profileId,
      measureProp,
    ),
  );
  const hookSet = hookPaths.filter((p) => !state.customModelPaths.has(p));
  return {
    structure,
    variants,
    rootUnit,
    structurePaths: [...new Set([...state.units.keys(), ...hookSet])],
    customPaths: [...state.customModelPaths],
  };
};

// ============================================================================
// 3. Sprites and exported module tiles
// ============================================================================

const spriteRelative = assetImportResolver('sprite.resolve', SpriteInputError);
const PATTERN_MAT_KEYS = [
  'to_material',
  'mortar_material',
  'edge_material',
  'crack_material',
] as const;

export type SpriteLookupCache = Pick<DirectoryWorkspaceCache, 'spriteLookups' | 'spriteSymbols'>;

type SpriteDeclKind = 'masks' | 'materials';
type SpriteDesignLookup = ReadonlyMap<
  string,
  Readonly<Record<string, Readonly<Record<string, unknown>>>>
>;

interface SpriteGraph extends SpriteLookupCache {
  readonly files: FilesByPath;
  readonly entry: string;
  readonly parsed: Map<string, SpriteSourceUnit>;
  readonly units: Map<string, SpriteSourceUnit>;
  readonly designsByUnit: Map<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>;
  readonly depth: ImportDepth;
  readonly usedImports: Map<string, Set<string>>;
  readonly usedDecls: Set<string>;
}

const spriteSyntaxError = (code: string, file: string, expected: string, actual: string) =>
  new SpriteInputError({ code, file, pointer: 'build', expected, actual });

const spriteSymbol = (path: string, id: unknown, cache: Map<string, string>): string => {
  const key = `${path}\u0000${String(id)}`;
  let computed = cache.get(key);
  if (!computed) {
    computed = 's' + sha256Digest(path + ':' + String(id)).slice(-32);
    cache.set(key, computed);
  }
  return computed;
};

const markSpriteImportUsed = (graph: SpriteGraph, path: string, alias: string): void => {
  const used = graph.usedImports.get(path) ?? new Set<string>();
  used.add(alias);
  graph.usedImports.set(path, used);
};

const visitSpriteUnit = (graph: SpriteGraph, path: string): void => {
  graph.depth.visit(path, () => {
    const file = graph.files.get(path);
    if (!file) throw new Error('Missing or ignored source: ' + path);
    const unit = graph.parsed.get(path) ?? parseSpriteSource(file.source, path);
    graph.parsed.set(path, unit);
    if (path !== graph.entry && unit.kind !== 'module') {
      throw new Error('Import must refer to a module: ' + path);
    }
    for (const dep of unit.imports) visitSpriteUnit(graph, spriteRelative(path, dep, graph.files));
    graph.units.set(path, unit);
    if (!graph.spriteLookups.has(path)) {
      const sym = graph.spriteSymbols;
      const lookup: SpriteModuleLookup = {
        importTargets: new Map(
          unit.imports.map((imp) => [imp.alias, spriteRelative(path, imp.path)]),
        ),
        declIds: {
          masks: new Set(unit.masks.map((d) => String(d.id))),
          materials: new Set(unit.materials.map((d) => String(d.id))),
        },
        exported: {
          masks: unit.masks.map((m) => ({ ...m, id: spriteSymbol(path, m.id, sym) })),
          materials: unit.materials.map((m) => ({ ...m, id: spriteSymbol(path, m.id, sym) })),
        },
      };
      graph.spriteLookups.set(path, lookup);
    }
  });
};

const resolveSpriteRef = (
  graph: SpriteGraph,
  path: string,
  reference: unknown,
  kind: SpriteDeclKind,
): string => {
  if (typeof reference !== 'string') throw new Error('Expected source reference');
  const parts = reference.split('.');
  let owner = path;
  let id = parts[0]!;
  if (parts.length === 2) {
    const targetPath = graph.spriteLookups.get(path)!.importTargets.get(parts[0]!);
    if (!targetPath) throw new Error('Unknown import alias ' + parts[0]);
    markSpriteImportUsed(graph, path, parts[0]!);
    owner = targetPath;
    id = parts[1]!;
  } else if (parts.length !== 1) {
    throw new Error('Expected local or alias.name reference');
  }
  if (!graph.spriteLookups.get(owner)!.declIds[kind].has(id)) {
    throw new Error(`Missing ${kind} declaration ${reference}`);
  }
  graph.usedDecls.add(`${owner}\u0000${kind}\u0000${id}`);
  return spriteSymbol(owner, id, graph.spriteSymbols);
};

const resolveSpriteDesignValue = (
  value: unknown,
  graph: SpriteGraph,
  unitPath: string,
  designs: SpriteDesignLookup,
): unknown => {
  if (typeof value === 'string') {
    const parts = value.split('.');
    if (parts.length !== 3) return value;
    const resolved = designs.get(parts[0]!)?.[parts[1]!]?.[parts[2]!];
    if (resolved === undefined) return value;
    markSpriteImportUsed(graph, unitPath, parts[0]!);
    return resolved;
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveSpriteDesignValue(item, graph, unitPath, designs));
  }
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = copySourceSpans(value, {});
  for (const [k, v] of Object.entries(value)) {
    out[k] = resolveSpriteDesignValue(v, graph, unitPath, designs);
  }
  return out;
};

const unitDesignLookup = (graph: SpriteGraph, unitPath: string): SpriteDesignLookup => {
  const map = new Map<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>();
  for (const [alias, targetPath] of graph.spriteLookups.get(unitPath)!.importTargets) {
    const designs = graph.designsByUnit.get(targetPath) ?? graph.units.get(targetPath)?.designs;
    if (designs) map.set(alias, designs);
  }
  return map;
};

const checkSpriteHygiene = (graph: SpriteGraph): void => {
  for (const [unitPath, unit] of graph.units) {
    const used = new Set(graph.usedImports.get(unitPath) ?? []);
    for (const alias of unit.hookAliases ?? []) used.add(alias);
    const dead = unit.imports.find((i) => !used.has(i.alias));
    if (dead) {
      throw spriteSyntaxError('sprite.unused-import', unitPath, 'referenced import', dead.alias);
    }
  }
  const root = graph.units.get(graph.entry)!;
  for (const kind of ['masks', 'materials'] as const) {
    const unused = root[kind].find(
      (decl) => !graph.usedDecls.has(`${graph.entry}\u0000${kind}\u0000${String(decl.id)}`),
    );
    if (unused) {
      throw spriteSyntaxError(
        'sprite.unused-declaration',
        graph.entry,
        'used declaration',
        String(unused.id),
      );
    }
  }
  const totalDecls = root.masks.length + root.materials.length;
  if (root.imports.length > 0 || totalDecls < 4) return;
  const nonEmptyLines = countNonEmptySourceLines(graph.files.get(graph.entry)!.source);
  if (nonEmptyLines > 120) {
    throw spriteSyntaxError(
      'sprite.monolithic-entry',
      graph.entry,
      'modular imports into sprite entry',
      `${totalDecls} inline declarations across ${nonEmptyLines} non-empty lines`,
    );
  }
};

const resolveSpriteGraph = (
  files: FilesByPath,
  entry: string,
  parsed: Map<string, SpriteSourceUnit>,
  cache: SpriteLookupCache = { spriteLookups: new Map(), spriteSymbols: new Map() },
  units: Map<string, SpriteSourceUnit> = new Map(),
): SpriteGraph => {
  const graph: SpriteGraph = {
    files,
    entry,
    parsed,
    units,
    designsByUnit: new Map(),
    spriteLookups: cache.spriteLookups,
    spriteSymbols: cache.spriteSymbols,
    depth: new ImportDepth(
      (path) => new Error('Sprite import cycle: ' + path),
      (_path, limit) => new Error(`Sprite import depth exceeds ${limit}`),
    ),
    usedImports: new Map(),
    usedDecls: new Set(),
  };
  visitSpriteUnit(graph, entry);
  const resolvedAst = resolveCrossModuleDesignGraph(
    graph.units,
    spriteRelative,
    (ownerPath, alias) => markSpriteImportUsed(graph, ownerPath, alias),
    (filePath, design, check) => {
      throw spriteSyntaxError(
        'sprite.syntax',
        filePath,
        `passing design check "${design}.${check}"`,
        'failed',
      );
    },
  );
  for (const [unitPath, designs] of resolvedAst) {
    const lowered: Record<string, Readonly<Record<string, unknown>>> = {};
    for (const [designName, fields] of Object.entries(designs)) {
      const rec: Record<string, unknown> = {};
      for (const [field, expr] of Object.entries(fields)) {
        const val = lowerDesignValue(expr);
        if (val !== undefined) rec[field] = val;
      }
      lowered[designName] = rec;
    }
    graph.designsByUnit.set(unitPath, lowered);
  }
  return graph;
};

const resolveSpritePatternRefs = (
  graph: SpriteGraph,
  entry: string,
  rawPattern: unknown,
): unknown => {
  if (!rawPattern || typeof rawPattern !== 'object' || Array.isArray(rawPattern)) return rawPattern;
  const next: Record<string, unknown> = { ...(rawPattern as Record<string, unknown>) };
  for (const key of PATTERN_MAT_KEYS) {
    if (key in next) next[key] = resolveSpriteRef(graph, entry, next[key], 'materials');
  }
  return copySourceSpans(rawPattern, next);
};

const buildRawSpriteDocument = (
  graph: SpriteGraph,
  entry: string,
  baseItem: Readonly<Record<string, unknown>>,
  checkHygiene: boolean,
) => {
  const designs = unitDesignLookup(graph, entry);
  const resolved =
    designs.size === 0
      ? baseItem
      : (resolveSpriteDesignValue(baseItem, graph, entry, designs) as Record<string, unknown>);
  const layers = (resolved.layers as readonly Record<string, unknown>[]).map((l) => {
    const next: Record<string, unknown> = { ...l };
    if ('material' in l) next.material = resolveSpriteRef(graph, entry, l.material, 'materials');
    if ('pattern' in l) next.pattern = resolveSpritePatternRefs(graph, entry, l.pattern);
    if (l.op === 'part') next.mask = resolveSpriteRef(graph, entry, l.mask, 'masks');
    return next;
  });
  const resolveDeclList = (kind: SpriteDeclKind) =>
    [...graph.units.keys()].flatMap((p) => {
      const base = graph.spriteLookups.get(p)!.exported[kind];
      const unitDesigns = unitDesignLookup(graph, p);
      return unitDesigns.size === 0
        ? base
        : base.map(
            (item) =>
              resolveSpriteDesignValue(item, graph, p, unitDesigns) as Record<string, unknown>,
          );
    });
  const masks = resolveDeclList('masks');
  const materials = resolveDeclList('materials');
  if (checkHygiene) checkSpriteHygiene(graph);
  const item: Record<string, unknown> = { ...resolved, layers };
  return { masks, materials, item };
};

const spriteFailureDetail = (entry: string, error: unknown) =>
  error instanceof SpriteInputError
    ? error.detail
    : {
        code: 'sprite.resolve',
        file: entry,
        expected: 'closed sprite source graph',
        actual: error instanceof Error ? error.message : String(error),
      };

const prepareDirectorySprite = (
  files: FilesByPath,
  entry: string,
  parsed: Map<string, SpriteSourceUnit>,
  cache?: SpriteLookupCache,
  tileId?: string,
) => {
  const units = new Map<string, SpriteSourceUnit>();
  try {
    const graph = resolveSpriteGraph(files, entry, parsed, cache, units);
    const root = graph.units.get(entry)!;
    const raw =
      tileId === undefined
        ? (() => {
            if (!root.item) throw new Error('Entry must declare sprite');
            return buildRawSpriteDocument(graph, entry, root.item, true);
          })()
        : (() => {
            const tile = root.tiles?.find((t) => t.id === tileId);
            if (!tile) throw new Error(`Missing exported tile "${tileId}" in ${entry}`);
            const { id, profile, canvas, layers } = tile;
            return buildRawSpriteDocument(graph, entry, { id, profile, canvas, layers }, false);
          })();
    return {
      ok: true as const,
      canvas: raw.item.canvas,
      compile: () => {
        try {
          return compileSpriteDocument(raw, entry);
        } catch (error) {
          return { ok: false as const, diagnostics: [spriteFailureDetail(entry, error)] };
        }
      },
      paths: [...units.keys()].sort(),
    };
  } catch (error) {
    return {
      ok: false as const,
      result: { ok: false as const, diagnostics: [spriteFailureDetail(entry, error)] },
      paths: [...units.keys()].sort(),
    };
  }
};

const resolveWorkspaceSprite = (
  files: FilesByPath,
  path: string,
  cache: SpriteWorkspaceCache,
  tileId?: string,
) => {
  const { spriteProducts, spriteUnits } = cache;
  const key = tileId === undefined ? path : `${path}#${tileId}`;
  const cached = spriteProducts.get(key);
  if (cached) {
    return {
      ok: true as const,
      canvas: cached.canvas,
      paths: cached.paths,
      compile: () => cached.result,
    };
  }
  const prepared = prepareDirectorySprite(files, path, spriteUnits, cache, tileId);
  if (!prepared.ok) return prepared;
  const { canvas, paths } = prepared;
  return {
    ...prepared,
    compile: () => {
      const painted = spriteProducts.get(key);
      if (painted) return painted.result;
      const result = prepared.compile();
      if (result.ok) spriteProducts.set(key, { result, paths, canvas });
      return result;
    },
  };
};

export const compileWorkspaceSprite = (...args: Parameters<typeof resolveWorkspaceSprite>) => {
  const prepared = resolveWorkspaceSprite(...args);
  return { result: prepared.ok ? prepared.compile() : prepared.result, paths: prepared.paths };
};

export const compileExportedModuleTile = (
  files: FilesByPath,
  modulePath: string,
  tileId: string,
  parsed: Map<string, SpriteSourceUnit> = new Map(),
  cache?: SpriteLookupCache,
): {
  readonly product: SpriteProduct;
  readonly roughness: number;
  readonly metallic: number;
  readonly normalStrength: number;
} => {
  const graph = resolveSpriteGraph(files, modulePath, parsed, cache);
  const tile = graph.units.get(modulePath)!.tiles?.find((t) => t.id === tileId);
  if (!tile) throw new Error(`Missing exported tile "${tileId}" in ${modulePath}`);
  const { id, profile, canvas, layers } = tile;
  const raw = buildRawSpriteDocument(graph, modulePath, { id, profile, canvas, layers }, false);
  const built = compileSpriteDocument(raw, modulePath);
  if (!built.ok) throw new SourceFailureError(built.diagnostics.flatMap(inputFailures));
  return {
    product: built.products[0]!,
    roughness: tile.roughness,
    metallic: tile.metallic,
    normalStrength: tile.normalStrength,
  };
};

// ============================================================================
// 4. VFX compilation and cross-module recipe assembly
// ============================================================================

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
      return { ...expr, steps: expr.steps.map((s) => ({ ...s, value: visit(s.value) })) };
    case 'call':
      return { ...expr, args: expr.args.map((a) => visit(a)) };
    case 'member':
      return { ...expr, object: visit(expr.object) };
    case 'tuple':
    case 'list':
      return { ...expr, elements: expr.elements.map((e) => visit(e)) };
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
        { imports: u.imports, rawDesigns: u.designs, designChecks: u.designChecks },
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

// --- World flora sprites ---

const projectFloraCells = (files: FilesByPath) => {
  const cells = new Map<FloraCellId, string>();
  const file = files.get(FLORA_CATALOG_PATH);
  if (!file) return cells;
  const catalog = parseSpriteSource(file.source, file.path);
  const invalid =
    catalog.kind !== 'module' ||
    catalog.materials.length > 0 ||
    catalog.masks.length > 0 ||
    Boolean(
      catalog.tiles ||
      catalog.designs ||
      catalog.rawDesigns ||
      catalog.hookAliases ||
      catalog.designChecks,
    ) ||
    catalog.outputs.length > 0 ||
    catalog.previews.length > 0;
  if (invalid) throw new Error(`${file.path} must be an import-only flora module`);
  for (const { alias, path } of catalog.imports) {
    const target = resolveImportPath(file.path, path);
    if (!target || !files.has(target)) {
      throw new Error(`Unresolved flora sprite ${path} in ${file.path}`);
    }
    if (standardFloraCellIds().includes(alias)) {
      throw new Error(`Duplicate flora cell ${alias} in ${file.path}`);
    }
    cells.set(alias, target);
  }
  return cells;
};

const floraSourceOf = (
  id: FloraCellId,
  spritePath: string,
  filesByPath: FilesByPath,
  stdPaths: ReadonlyMap<FloraCellId, string>,
): readonly [string, string | undefined] | null => {
  if (filesByPath.has(spritePath)) return [spritePath, undefined];
  const stdPath = stdPaths.get(id);
  return stdPath && filesByPath.has(stdPath) ? [stdPath, id] : null;
};

const prepareFloraBatch = (
  sources: ReadonlyMap<FloraCellId, string>,
  filesByPath: FilesByPath,
  stdPaths: ReadonlyMap<FloraCellId, string>,
  cache: SpriteWorkspaceCache,
  paths: string[],
) => {
  const pending = new Map<
    string,
    Extract<ReturnType<typeof resolveWorkspaceSprite>, { ok: true }>
  >();
  for (const [id, spritePath] of sources) {
    const target = floraSourceOf(id, spritePath, filesByPath, stdPaths);
    if (!target) continue;
    const [path, tileId] = target;
    const key = tileId ? `${path}#${tileId}` : path;
    if (pending.has(key)) continue;
    const prepared = resolveWorkspaceSprite(filesByPath, path, cache, tileId);
    if (!prepared.ok) {
      throw new Error(
        `Failed to compile flora sprite ${path}: ${prepared.result.diagnostics[0]?.actual}`,
      );
    }
    assertFloraCanvas(path, ...readCanvasDims(path, prepared.canvas));
    pending.set(key, prepared);
    paths.push(...prepared.paths);
  }
  return pending;
};

export const resolveWorldFloraSprites = (
  filesByPath: FilesByPath,
  cache: SpriteWorkspaceCache = createSpriteWorkspaceCache(),
): {
  readonly floraSprites: ReadonlyMap<FloraCellId, SpriteProduct>;
  readonly paths: readonly string[];
} => {
  const sources = floraSourcePaths(projectFloraCells(filesByPath));
  assertFloraCapacity(sources.size);
  const stdPaths = standardFloraPathMap();
  const paths: string[] = filesByPath.has(FLORA_CATALOG_PATH) ? [FLORA_CATALOG_PATH] : [];
  const pending = prepareFloraBatch(sources, filesByPath, stdPaths, cache, paths);
  const floraSprites = new Map<FloraCellId, SpriteProduct>();
  for (const [id, spritePath] of sources) {
    const target = floraSourceOf(id, spritePath, filesByPath, stdPaths);
    if (!target) continue;
    const [path, tileId] = target;
    const result = pending.get(tileId ? `${path}#${tileId}` : path)!.compile();
    if (!result.ok) {
      throw new Error(
        `Failed to compile flora sprite ${path}: ${result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    }
    floraSprites.set(id, result.products[0]!);
  }
  return { floraSprites, paths };
};
