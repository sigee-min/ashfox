import type { ExportAdapterInput } from '../../../project/exportInput';
import { withCameraExtras } from './cameraExtras';
import { withLookExtras } from './lookExtras';
import { hasHooksContent } from '../../../hooks/resolve';
import type { ProjectDocument } from '../../../model';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { Sha256Digest } from '../../../project/workspace/contract';
import { type ExportBundle } from '../../contract';
import { canonicalTextureBytes } from '../../texture';
import {
  assertValidatedExportTargetDocument,
  type ValidatedExportTarget,
  gltfValidationTarget,
  validateExportTarget,
} from '../../pipeline/validate';
import type { CompiledGltf } from './build';
import { createGltfBundle } from './bundle';
import { bakeModelCrowdBat } from './animation/crowdBat';
import { appendHooksToGltfDocument } from './hooksEmit';
import { attachModelLods } from './lod/lodEmit';
import {
  compressGltfWithMeshopt,
  isMeshoptEncoderReady,
  waitForMeshoptEncoder,
} from './mesh/meshopt';
import {
  resolveGltfTextures,
  type GltfResolvedExportOptions,
  type GltfExportMetadata,
} from './material/textures';
import { buildGltf, GLTF_UNIT_SCALE } from './gltfDocument';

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

export const exportGltfResolved = async (
  document: ProjectDocument,
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity,
  options: GltfResolvedExportOptions,
): Promise<ExportBundle> => {
  return exportValidatedGltf(
    validateExportTarget(document, adapter, gltfValidationTarget).validation,
    build,
    options,
  );
};

export const exportValidatedGltf = async (
  validation: ValidatedExportTarget<'gltf.2'>,
  build: AssetBuildIdentity,
  options: GltfResolvedExportOptions,
): Promise<ExportBundle> => {
  const validatedDocument = validation.document;
  assertValidatedExportTargetDocument(validatedDocument, 'glb');
  await waitForMeshoptEncoder();
  const deferVertexCache = isMeshoptEncoderReady();
  const resolvedTextures = await resolveGltfTextures(validatedDocument, options.resolveBlob);
  const plain = buildGltf(validatedDocument, {
    resolvedTextures,
    preservePartNodes: options.preservePartNodes,
    deferVertexCache,
  });
  const withLod =
    options.includeLods === false
      ? plain
      : attachModelLods(plain, validatedDocument, { deferVertexCache });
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
  const crowdBat = bakeModelCrowdBat(validatedDocument, withHooks);
  const compiled = await compressGltfWithMeshopt(withHooks);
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
