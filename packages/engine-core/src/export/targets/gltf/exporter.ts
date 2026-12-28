import { hasHooksContent } from '../../../hooks/resolve';
import type { ProjectDocument } from '../../../model';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { ExportAdapterInput } from '../../../project/exportInput';
import type { Sha256Digest } from '../../../project/workspace/contract';
import type { ExportBundle } from '../../contract';
import {
  assertValidatedExportTargetDocument,
  type ValidatedExportTarget,
  gltfValidationTarget,
  validateExportTarget,
} from '../../targetValidate';
import { canonicalTextureBytes } from '../../bundle';
import { bakeModelCrowdBat } from './animation/crowdBat';
import type { CompiledGltf } from './contract';
import {
  buildGltf,
  createGltfBundle,
  GLTF_UNIT_SCALE,
  withCameraExtras,
  withLookExtras,
} from './gltfDocument';
import { appendHooksToGltfDocument } from './hooksEmit';
import { attachModelLods } from './lod/lodEmit';
import {
  resolveGltfTextures,
  type GltfResolvedExportOptions,
  type GltfExportMetadata,
} from './material/textures';
import { compressGltfWithMeshopt, waitForMeshoptEncoder } from './mesh/meshopt';

import { modelOwners, packedTargets } from './ownership';

const exportMetadata = (options: GltfResolvedExportOptions): GltfExportMetadata => {
  const product = options.compiledModel;
  if (product === undefined) return options;
  return {
    camera: product.camera,
    look: product.look,
    ...(hasHooksContent(product.hooks) ? { hooks: product.hooks } : {}),
    rigContract: product.telemetry?.rigContract,
    rigSockets: product.telemetry?.rigSockets,
  };
};

const selectedDocument = (
  document: ProjectDocument,
  actions: GltfResolvedExportOptions['actions'],
): ProjectDocument => {
  if (!actions) return document;
  const selected = new Map<string, string[]>();
  for (const [action, id] of Object.entries(actions)) {
    const clip = document.animations[id];
    if (
      !clip?.actions?.includes(action) ||
      !Object.values(clip.channels).some((channel) => channel.keys.length)
    )
      throw new Error('Missing animated action ' + action);
    const aliases = selected.get(id) ?? [];
    aliases.push(action);
    selected.set(id, aliases);
  }
  const animations = Object.fromEntries(
    [...selected].map(([id, names]) => [id, { ...document.animations[id]!, actions: names }]),
  );
  return { ...document, animations };
};

export const exportGltfResolved = async (
  document: ProjectDocument,
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity,
  options: GltfResolvedExportOptions,
): Promise<ExportBundle> => {
  return exportValidatedGltf(
    validateExportTarget(selectedDocument(document, options.actions), adapter, gltfValidationTarget)
      .validation,
    build,
    options,
  );
};

function placementJoints(document: ProjectDocument, options: GltfResolvedExportOptions) {
  if (!options.regionalTargets) return;
  const ids = new Set<string>();
  for (const node of Object.values(document.scene.nodes))
    if (node.kind === 'bone' && node.leaf) ids.add(node.id);
  if (!ids.size) return;
  if (options.actions || !options.compiledModel?.hooks?.colliders)
    throw new Error('Placement leaves require model solids and cannot be actor actions');
  return ids;
}

export const exportValidatedGltf = async (
  validation: ValidatedExportTarget<'gltf.2'>,
  build: AssetBuildIdentity,
  options: GltfResolvedExportOptions,
): Promise<ExportBundle> => {
  const validatedDocument = validation.document;
  assertValidatedExportTargetDocument(validatedDocument, 'glb');
  await waitForMeshoptEncoder();
  const deferVertexCache = true;
  const resolvedTextures = await resolveGltfTextures(validatedDocument, options.resolveBlob);
  const bindings =
    options.regionalTargets && options.compiledModel
      ? modelOwners(options.compiledModel)
      : undefined;
  const leaves = placementJoints(validatedDocument, options);
  // Placement owns these joints. Keep action clips on standalone exports only.
  const plain = buildGltf(validatedDocument, {
    leaves,
    owners: bindings?.owners,
    resolvedTextures,
    preservePartNodes: options.preservePartNodes,
    deferVertexCache,
  });
  const withLod =
    options.includeLods === false
      ? plain
      : attachModelLods(plain, validatedDocument, {
          deferVertexCache,
          budget: options.compiledModel?.budget,
        });
  const metadata = exportMetadata(options);
  const withHooks: CompiledGltf = {
    ...withLod,
    document: withLookExtras(
      withCameraExtras(
        appendHooksToGltfDocument(withLod.document, metadata.hooks, {
          unitScale: GLTF_UNIT_SCALE,
          ...(metadata.rigContract !== undefined ? { rigContract: metadata.rigContract } : {}),
          ...(metadata.rigSockets !== undefined ? { rigSockets: metadata.rigSockets } : {}),
        }),
        metadata.camera,
      ),
      metadata.look,
    ),
  };
  const crowdBat = leaves
    ? undefined
    : bakeModelCrowdBat(validatedDocument, withHooks, { force: !!options.actions });
  if (options.actions && Object.keys(options.actions).length && !crowdBat)
    throw new Error('Animated world actor requires a skinned model.');
  const compiled = await compressGltfWithMeshopt(withHooks);
  if (bindings) {
    const targets = packedTargets(compiled.document, 'exterior', bindings.keys);
    for (const owner of bindings.owners.values()) {
      const t = targets.find((t) => t.key === owner.key)!;
      if ((owner.emits && !t.faces.length) || (owner.exclude && !t.exclude.length))
        throw new Error(validatedDocument.name + ' missing emitter geometry ' + t.key);
    }
    options.regionalTargets!.push(...targets);
  }
  return createGltfBundle(
    validatedDocument,
    build,
    { ...plain, ...compiled },
    validation.findings,
    validation.animationCapabilities,
    crowdBat,
  );
};

const ZERO_SHA256 =
  'sha256:0000000000000000000000000000000000000000000000000000000000000000' as Sha256Digest;

const PREVIEW_BUILD_IDENTITY: AssetBuildIdentity = Object.freeze({
  packageName: 'preview',
  entryName: 'model',
  path: 'model.ashfox',
  workspaceHash: ZERO_SHA256,
  closureHash: ZERO_SHA256,
  buildKey: ZERO_SHA256,
  compilerFingerprint: 'preview',
  productHash: ZERO_SHA256,
});

export interface CompileModelGlbOptions extends GltfExportMetadata {
  readonly includeLods?: boolean;
  readonly preservePartNodes?: boolean;
}

/** Compiles a concrete `ProjectDocument` into canonical GLB bytes for observation/preview. */
export const compileModelGlbBytes = async (
  document: ProjectDocument,
  options: CompileModelGlbOptions = {},
): Promise<Uint8Array> => {
  const { canonical, validation } = validateExportTarget(
    document,
    {
      target: 'glb',
      modelPath: document.name || 'model',
    },
    gltfValidationTarget,
  );
  const texturesByKey = new Map(Object.values(canonical.textures).map((t) => [t.source.key, t]));
  const bundle = await exportValidatedGltf(validation, PREVIEW_BUILD_IDENTITY, {
    includeLods: options.includeLods ?? false,
    preservePartNodes: options.preservePartNodes,
    hooks: options.hooks,
    camera: options.camera,
    look: options.look,
    rigContract: options.rigContract,
    rigSockets: options.rigSockets,
    resolveBlob: async (ref) => {
      const tex = texturesByKey.get(ref.key);
      if (!tex?.raster) return null;
      return { bytes: canonicalTextureBytes(canonical, tex), contentType: 'image/png' };
    },
  });
  const modelFile = bundle.files.find((f) => f.kind === 'binary' && f.role === 'model');
  if (!modelFile || modelFile.kind !== 'binary') {
    throw new Error('Canonical GLB compilation produced no model binary.');
  }
  return modelFile.data;
};
