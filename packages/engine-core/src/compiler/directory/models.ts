import { validSwitchBinding, validModelStates } from '../../../../library/sdk/spec/gameManifest';
import { isArmorPieceMetaSchema } from '../../hooks/armor/contract';
import type { CompiledAnchor, HooksDocument, PlacedVolumes } from '../../hooks/contract';
import { buildHooksBoneContext, emptyHooksDocument } from '../../hooks/resolve';
import { extractEulerDegrees, propagateHooksTransforms } from '../../hooks/transform';
import { isWeaponMeta } from '../../model/joint';
import { scale3 } from '../../math/vec3';
import { MODEL_UNIT_METERS, measureModelPhysics } from '../../model/collider';
import { resolveModelBudget, type ModelBudget, type CompiledModel } from '../../model/compiled';
import type { CompiledHitZone, ModelDamageStateMeta } from '../../model/hitzone';
import type { Vec3 } from '../../model/identity';
import {
  rigSocketBasis,
  rigSocketProps,
  type AssetAuthoringTelemetry,
} from '../../model/telemetry';
import type { TextureAsset, TexturePbrMapRaster } from '../../model/texture';
import type { AssetBuildIdentity } from '../../project/asset';
import { joinPackagePath, workspaceEntryDeclarations } from '../../project/directory/closure';
import type { DirectoryFile, DirectoryWorkspace } from '../../project/directory/contract';
import {
  validateAssetDeclarations,
  type AssetDeclarations,
} from '../../project/directory/declarations';
import { sliceWorkspacePackages, workspaceManifest } from '../../project/directory/slice';
import {
  emitModelVariants,
  planModelVariants,
  type VariantPlan,
} from '../../project/program/asset/variants';
import {
  SourceFailureError,
  workspaceFailures,
  type SourceFailure,
} from '../../project/source/failure';
import { parseAssetSource } from '../../project/program/asset/parse';
import { isLibraryLogicalPath } from '../../project/stdlib/resolve';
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
import { libraryPackages } from '../../project/workspace/graph/libraries';
import { sourceReader } from '../../project/stdlib/defaults';
import {
  createLookDesignReader,
  createPresetLookResolver,
  resolveAssetLook,
} from '../look/resolve';
import { compileWorkspaceCandidate } from '../program/asset/compile';
import { previewCamera, type ModelResources } from './cameraLookup';
import {
  readTopKind,
  readUnit,
  type PreparedAssetModules,
  type StructureCache,
  collectHookModuleClosure,
  entryKey,
  resolveCachedImport,
  resolveDirectoryHooks,
  type DirectoryEntry,
  type FilesByPath,
} from './units';

const UP: Vec3 = Object.freeze([0, 1, 0]);

function withRegions(model: CompiledModel, hooks: HooksDocument | undefined, file: string) {
  const regions: CompiledHitZone[] = [];
  const seen = new Set(model.hitzones?.map((z) => z.id));
  for (const { id, capability, min, max } of hooks?.volumes ?? []) {
    if (!capability) continue;
    if (seen.has(id))
      throw new SourceFailureError([
        { code: 'hooks.duplicate-id', file, message: 'Duplicate hit region ' + id },
      ]);
    seen.add(id);
    regions.push({
      id,
      bone: capability.target,
      tag: id,
      shape: 'box',
      multiplier: capability.multiplier,
      bounds: { min: scale3(min, MODEL_UNIT_METERS), max: scale3(max, MODEL_UNIT_METERS) },
    });
  }
  return regions.length ? { ...model, hitzones: [...(model.hitzones ?? []), ...regions] } : model;
}

const resolvePlacement = (
  model: CompiledModel,
  authored: AssetAuthoringTelemetry | undefined,
  placedVolumes: readonly PlacedVolumes[],
  virtualPath: string,
  sourcePath: string,
  files: FilesByPath,
  packages: DirectoryWorkspace['packages'],
) => {
  const bones = buildHooksBoneContext(model);
  const context = { ...bones, placedVolumes };
  const resolved = resolveDirectoryHooks(virtualPath, files, undefined, context, packages);
  if (resolved.failure) return { failure: resolved.failure };
  const frames: CompiledAnchor[] = [];
  const mk = (
    id: string,
    schema: string,
    joint: string,
    position: Vec3,
    rotation: Vec3,
    props: CompiledAnchor['props'],
  ): CompiledAnchor =>
    Object.freeze({
      id,
      schema,
      position,
      normal: UP,
      rotation,
      space: '3d',
      parent: Object.freeze({ kind: 'bone', id: joint }),
      bone: joint,
      props: Object.freeze(props),
    });
  for (const a of authored?.anchors ?? []) {
    frames.push(mk(a.id, 'rig.anchor', a.jointId, a.offset, [0, 0, 0], {}));
  }
  for (const s of authored?.rigSockets ?? []) {
    frames.push(
      mk(
        s.id,
        'rig.socket',
        s.jointId,
        s.origin,
        extractEulerDegrees(rigSocketBasis(s)),
        rigSocketProps(s),
      ),
    );
  }
  let framedHooks = resolved.hooks;
  if (frames.length > 0) {
    const base = resolved.hooks ?? emptyHooksDocument(model.name);
    const authoredIds = new Set(base.anchors.map((a) => a.id));
    const dup = frames.find((f) => authoredIds.has(f.id));
    if (dup) {
      return {
        failure: {
          ok: false as const,
          diagnostics: [
            {
              code: 'hooks.duplicate-rig-frame',
              file: sourcePath,
              message: `Hook anchor "${dup.id}" reuses a rig anchor/socket id; rename the hook anchor.`,
            },
          ],
        },
      };
    }
    const placed = propagateHooksTransforms(
      { ...emptyHooksDocument(model.name), anchors: frames },
      bones,
    );
    framedHooks = Object.freeze({
      ...base,
      anchors: Object.freeze([...placed.anchors, ...base.anchors]),
    });
  }
  const { parts, colliders } = measureModelPhysics(
    withRegions(model, framedHooks, sourcePath),
    authored,
  );
  const hooks = {
    ...(framedHooks ?? emptyHooksDocument(model.name)),
    colliders,
    ...(model.damageState ? { damageState: model.damageState } : {}),
  };
  if (
    model.states &&
    (!validModelStates(model.states) || !validSwitchBinding(model.states, hooks.anchors))
  )
    return {
      failure: {
        ok: false as const,
        diagnostics: [
          {
            code: 'model.invalid-states',
            file: sourcePath,
            message:
              'A stationary switch requires off = 0 and on = 1 with one light matching its initial state.',
          },
        ],
      },
    };
  const grip = hooks.anchors.find((a) => a.props.hand === 'main');
  if (
    model.explicitBudget?.kind === 'vehicle' &&
    (grip ||
      hooks.anchors.some(
        (a) => a.props.role === 'grip' || a.props.role === 'support' || a.props.role === 'armor',
      ) ||
      hooks.meta.some((m) => isWeaponMeta(m.schema) || isArmorPieceMetaSchema(m.schema)))
  )
    throw new SourceFailureError([
      {
        code: 'asset.ineligible-budget-profile',
        file: sourcePath,
        message: 'Vehicle models cannot declare handheld or armor equipment.',
      },
    ]);
  return {
    parts,
    hooks,
    telemetry: authored
      ? {
          ...authored,
          armor: hooks.meta.some((m) => isArmorPieceMetaSchema(m.schema)),
          ...(grip && { grip: { origin: grip.position, normal: grip.normal } }),
        }
      : authored,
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
  readonly budget: ModelBudget;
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

const copyModelRasterBytes = (model: CompiledModel): CompiledModel => {
  const copyMap = (r?: TexturePbrMapRaster) =>
    r && Object.freeze({ ...r, rgba: publishReadonly(ownedCopy(r.rgba)) });
  let changed = false;
  const entries = Object.entries(model.textures).map(([key, texture]): [string, TextureAsset] => {
    const pbr = texture.pbr;
    if (!pbr?.baseColor && !pbr?.metallicRoughness && !pbr?.normal) return [key, texture];
    changed = true;
    return [
      key,
      Object.freeze({
        ...texture,
        pbr: Object.freeze({
          ...pbr,
          ...(pbr.baseColor ? { baseColor: copyMap(pbr.baseColor) } : {}),
          ...(pbr.metallicRoughness ? { metallicRoughness: copyMap(pbr.metallicRoughness) } : {}),
          ...(pbr.normal ? { normal: copyMap(pbr.normal) } : {}),
        }),
      }),
    ];
  });
  return changed
    ? Object.freeze({ ...model, textures: Object.freeze(Object.fromEntries(entries)) })
    : model;
};

export const readCompiledModelAuthority = (
  product: ModelCompileProduct,
): CompiledModelAuthority | undefined => {
  const authority = compiledModelAuthorities.get(product);
  return authority && { ...authority, model: copyModelRasterBytes(authority.model) };
};

interface ModelWorkspaceSelection {
  readonly nonModelPaths: Set<string>;
  readonly structureCustomPaths: Set<string>;
  readonly modelEntries: DirectoryEntry[];
}

interface ModelCompileOutput extends ModelWorkspaceSelection {
  readonly products: { push: (product: ModelCompileProduct) => number };
}

const expandVariantModels = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: FilesByPath,
  modelEntries: readonly DirectoryEntry[],
) => {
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
      const stripped =
        pkg.root && entry.path.startsWith(`${pkg.root}/`)
          ? entry.path.slice(pkg.root.length + 1)
          : entry.path;
      const slash = stripped.lastIndexOf('/');
      const rel = `${slash >= 0 ? stripped.slice(0, slash + 1) : ''}__variant_${v.modelId}.ashfox`;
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

const prepareModelWorkspace = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  filesByPath: FilesByPath,
  output: ModelWorkspaceSelection,
) => {
  const modelReachable = collectHookModuleClosure(
    output.modelEntries.map((e) => e.path),
    filesByPath,
    config.packages,
  );
  const sources = files.filter(
    (f) =>
      modelReachable.has(f.path) ||
      (!output.nonModelPaths.has(f.path) &&
        !output.structureCustomPaths.has(f.path) &&
        !isLibraryLogicalPath(f.path)),
  );
  const expanded = expandVariantModels(config, sources, filesByPath, output.modelEntries);
  const packages = sliceWorkspacePackages(expanded.config.packages, {
    keepEntryPaths: new Set(expanded.modelEntries.map((e) => e.path)),
    keepModulePaths: new Set(expanded.files.map((f) => f.path)),
    dropEmptyPackages: true,
  });
  return {
    expanded,
    packages: config.packages,
    workspace: { files: expanded.files, manifest: workspaceManifest(packages) },
  };
};

export const prepareAssetModules = (
  files: readonly DirectoryFile[],
  cache: StructureCache,
): PreparedAssetModules =>
  files.flatMap(({ source, path }) => {
    // Metadata may already be on disk. Leave unrelated modules cold on a partial rebuild.
    if (!source.includes('grain') || readTopKind(path, source, cache.topKinds) !== 'module')
      return [];
    const parsed = readUnit(cache.assetUnits, parseAssetSource, source, path);
    return parsed.unit?.declarations.some((d) => d.kind === 'grain') ? [parsed] : [];
  });

export const prepareDirectoryModelGraph = (
  config: DirectoryWorkspace,
  files: readonly DirectoryFile[],
  entryPaths: ReadonlySet<string>,
) => {
  const { workspace } = prepareModelWorkspace(
    {
      ...config,
      packages: libraryPackages(
        config,
        files.map((f) => f.path),
      ),
    },
    files,
    new Map(files.map((file) => [file.path, file])),
    {
      modelEntries: workspaceEntryDeclarations(config).filter((e) => entryPaths.has(e.path)),
      nonModelPaths: new Set(),
      structureCustomPaths: new Set(),
    },
  );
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
  resources: ModelResources,
): ModelCompileFailure | null => {
  if (!output.modelEntries.length) {
    const orphan = files.some(
      (f) =>
        !output.nonModelPaths.has(f.path) &&
        !output.structureCustomPaths.has(f.path) &&
        !isLibraryLogicalPath(f.path),
    );
    if (orphan) throw new Error('Every declared module must be reachable');
    return null;
  }
  const { expanded, packages, workspace } = prepareModelWorkspace(
    config,
    files,
    filesByPath,
    output,
  );
  const checked = compileWorkspaceCandidate(workspace, (source, path) =>
    readUnit(resources.cache?.assetUnits, parseAssetSource, source, path),
  );
  if (!checked.ok) return { ok: false, diagnostics: workspaceFailures(checked.diagnostics) };
  const { filesByPath: expFiles, originPaths, damageStates } = expanded;
  const modelSources = new Map(expanded.modelEntries.map((e) => [entryKey(e.entry), e.path]));
  const readLookDesign = createLookDesignReader(
    (owner, spec) => resolveCachedImport(expanded.config.packages, owner, spec),
    resources.cache?.recordModules,
  );
  const readLook = sourceReader(expFiles, expanded.config.packages);
  const sources = {
    filesByPath: Object.assign(expFiles, { packages: expanded.config.packages }),
    packages: expanded.config.packages,
  };
  const budget = new FootprintBudget();
  for (const result of checked.products) {
    const { entry, traits } = result;
    const key = entryKey(entry);
    const virtualPath = modelSources.get(key)!;
    const sourcePath = originPaths.get(key) ?? virtualPath;
    const damageState = damageStates.get(key);
    const model = damageState ? Object.freeze({ ...result.model, damageState }) : result.model;
    const placement = resolvePlacement(
      model,
      result.telemetry,
      result.volumes,
      virtualPath,
      sourcePath,
      expFiles,
      packages,
    );
    if (placement.failure) return placement.failure;
    const { parts, hooks, telemetry } = placement;
    const { look } = resolveAssetLook(result.look, sourcePath, readLook, readLookDesign);
    const views = resolveCameraViews(
      previewCamera(resources, sources, sourcePath, result),
      'model',
      look,
      result.previews,
      sourcePath,
    );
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
    const product: ModelCompileProduct = Object.freeze({
      [modelProductBrand]: true as const,
      kind: 'model',
      budget: resolveModelBudget(model),
      assetProfile: buildAssetProfile(
        assetProfileId(entry),
        traits,
        { kind: 'model', parts, file: sourcePath, budget },
        hooks,
      ),
      entry,
      sourcePath,
      model,
      workspace: checked.workspace,
      camera: views.camera,
      look,
      declarations,
      ...(hooks ? { hooks } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
    });
    compiledModelAuthorities.set(
      product,
      Object.freeze({ workspace: checked.workspace, model: result.model, build: result.build }),
    );
    output.products.push(product);
  }
  return null;
};
