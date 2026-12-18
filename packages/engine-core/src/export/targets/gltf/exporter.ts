import { hasHooksContent } from '../../../hooks/resolve';
import type { ProjectDocument } from '../../../model';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { ExportAdapterInput } from '../../../project/exportInput';
import type { Sha256Digest } from '../../../project/workspace/contract';
import {
  canonicalTextureBytes,
  createExportBundle,
  type ExportBundleEmission,
  type ExportContentFile,
} from '../../bundle';
import type { ExportBundle } from '../../contract';
import { resolveExportTargetPlan, type ValidatedExportPlan } from '../../targetPlan';
import { bakeModelCrowdBat } from './animation/crowdBat';
import type { CompiledGltf } from './contract';
import {
  buildCrowdBatFiles,
  buildGltf,
  createGlbEmission,
  GLTF_UNIT_SCALE,
  withCameraExtras,
  withLookExtras,
} from './gltfDocument';
import { appendHooksToGltfDocument } from './hooksEmit';
import { attachModelLods } from './lod/lodEmit';
import {
  resolveGltfTextures,
  type GltfExportMetadata,
  type GltfResolvedExportOptions,
} from './material/textures';
import {
  compressGltfWithMeshopt,
  isMeshoptEncoderReady,
  waitForMeshoptEncoder,
} from './mesh/meshopt';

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

export const emitGltfPlan = async (
  plan: ValidatedExportPlan<'glb'>,
  options: GltfResolvedExportOptions,
): Promise<ExportBundleEmission<ExportContentFile>> => {
  const { document, profile, orderedTextures, visibleNodeIds } = plan;
  await waitForMeshoptEncoder();
  const deferVertexCache = isMeshoptEncoderReady();
  const resolvedTextures = await resolveGltfTextures(
    document,
    options.resolveBlob,
    orderedTextures,
  );
  const plain = buildGltf(document, {
    resolvedTextures,
    preservePartNodes: options.preservePartNodes,
    deferVertexCache,
    orderedTextures,
    visibleNodeIds,
  });
  const withLod =
    options.includeLods === false
      ? plain
      : attachModelLods(plain, document, { deferVertexCache, visibleNodeIds });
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
  const crowdBat = bakeModelCrowdBat(document, withHooks, { visibleNodeIds });
  const compiled = await compressGltfWithMeshopt(withHooks);
  return createGlbEmission(
    profile.modelPath,
    { ...plain, ...compiled },
    buildCrowdBatFiles(profile.modelPath, crowdBat),
  );
};

export const exportGltfResolved = async (
  document: ProjectDocument,
  adapter: ExportAdapterInput,
  build: AssetBuildIdentity | ((canonical: ProjectDocument) => AssetBuildIdentity),
  options: GltfResolvedExportOptions & {
    readonly snapshot?: { readonly path: string; readonly errorMessage: string };
  },
): Promise<ExportBundle> => {
  const plan = resolveExportTargetPlan(document, adapter, build, {
    expectedTarget: 'glb',
    snapshot: options.snapshot,
  });
  return createExportBundle(plan, await emitGltfPlan(plan, options));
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
  const plan = resolveExportTargetPlan(
    document,
    { target: 'glb', modelPath: document.name || 'model' },
    PREVIEW_BUILD_IDENTITY,
    { expectedTarget: 'glb' },
  );
  const texturesByKey = new Map(
    Object.values(plan.canonical.textures).map((t) => [t.source.key, t]),
  );
  const bundle = createExportBundle(
    plan,
    await emitGltfPlan(plan, {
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
        return { bytes: canonicalTextureBytes(plan.canonical, tex), contentType: 'image/png' };
      },
    }),
  );
  const modelFile = bundle.files.find((f) => f.kind === 'binary' && f.role === 'model');
  if (!modelFile || modelFile.kind !== 'binary') {
    throw new Error('Canonical GLB compilation produced no model binary.');
  }
  return modelFile.data;
};
