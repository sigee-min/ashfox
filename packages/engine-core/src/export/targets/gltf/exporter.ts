import type { ResolvedCamera } from '../../../../../../library/sdk/spec/camera';
import { withCameraExtras } from './cameraExtras';
import type { HooksDocument } from '../../../hooks/contract';
import type { ProjectDocument } from '../../../model';
import type { RigSocketAuthoringTelemetry } from '../../../model/telemetry';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { Sha256Digest } from '../../../project/workspace/contract';
import { adaptProjectForExport, type ExportAdaptedDocument } from '../../adapter';
import { type ExportBundle } from '../../contract';
import { canonicalTextureBytes } from '../../texture';
import { assertValidatedExportTargetDocument, validateExportTarget } from '../../pipeline/validate';
import { compileGltfAnimations } from './animation/animation';
import { assembleGltfDocument } from './assemble';
import { GltfBinaryWriter } from './mesh/binary';
import type { CompiledGltf, GltfBuildOptions } from './build';
import { createGltfBundle } from './bundle';
import { bakeModelCrowdBat } from './animation/crowdBat';
import { appendHooksToGltfDocument } from './hooksEmit';
import { attachModelLods } from './lod/lodEmit';
import {
  compressGltfWithMeshopt,
  isMeshoptEncoderReady,
  waitForMeshoptEncoder,
} from './mesh/meshopt';
import { compileGltfScene } from './scene';
import { compileGltfTextures } from './material/textureCompile';
import {
  orderedTextures,
  resolveGltfTextures,
  type GltfResolvedExportOptions,
} from './material/textures';

const GLTF_UNIT_SCALE = 1 / 16;

const collectNormalMaterialIndices = (
  materials: ReturnType<typeof compileGltfTextures>['materials'],
): ReadonlySet<number> => {
  const indices = new Set<number>();
  materials.forEach((m, idx) => {
    if (m.normalTexture !== undefined) indices.add(idx);
  });
  return indices;
};

export const buildGltf = (
  document: ExportAdaptedDocument,
  options: GltfBuildOptions = {},
): CompiledGltf => {
  assertValidatedExportTargetDocument(document, ['glb']);
  const profile = document.formatProfile;
  if (profile.id !== 'gltf.2') throw new Error('Project does not use the gltf.2 profile.');
  const writer = new GltfBinaryWriter({ deferVertexCache: options.deferVertexCache });
  const textures = orderedTextures(document);
  const compiledTex = compileGltfTextures(document, textures, writer, options);
  const scene = compileGltfScene(document, {
    writer,
    materialByTextureId: compiledTex.materialByTextureId,
    singleSidedMaterialByTextureId: compiledTex.singleSidedMaterialByTextureId,
    normalMaterialIndices: collectNormalMaterialIndices(compiledTex.materials),
    uvRectByTextureId: compiledTex.uvRectByTextureId,
    preservePartNodes: options.preservePartNodes,
    unitScale: GLTF_UNIT_SCALE,
  });
  const animations = compileGltfAnimations(document, {
    writer,
    nodeIndexById: scene.nodeIndexById,
    restTranslationById: scene.restTranslationById,
    restRotationById: scene.restRotationById,
    restScaleById: scene.restScaleById,
    unitScale: GLTF_UNIT_SCALE,
  });
  const binary = writer.toUint8Array();
  const gltfDoc = assembleGltfDocument(
    document,
    profile,
    writer,
    binary,
    textures,
    compiledTex,
    scene,
    animations,
  );
  return {
    document: gltfDoc,
    binary,
    atlasMeta: {
      materialByTextureId: compiledTex.materialByTextureId,
      singleSidedMaterialByTextureId: compiledTex.singleSidedMaterialByTextureId,
      uvRectByTextureId: compiledTex.uvRectByTextureId,
    },
  };
};

export const exportGltfResolved = async (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
  options: GltfResolvedExportOptions,
): Promise<ExportBundle> => {
  const validation = validateExportTarget(document, {
    profileId: 'gltf.2',
    errorMessage: 'glTF 2.0 export validation failed.',
  });
  const validatedDocument = validation.document;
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
  const withHooks: CompiledGltf = {
    ...withLod,
    document: withCameraExtras(
      appendHooksToGltfDocument(withLod.document, options.hooks, {
        unitScale: GLTF_UNIT_SCALE,
        ...(options.rigContract !== undefined ? { rigContract: options.rigContract } : {}),
        ...(options.rigSockets !== undefined ? { rigSockets: options.rigSockets } : {}),
      }),
      options.camera,
    ),
  };
  const crowdBat = bakeModelCrowdBat(validatedDocument, withHooks);
  const compiled = await compressGltfWithMeshopt(withHooks);
  return createGltfBundle(
    validatedDocument,
    build,
    compiled,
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

export interface CompileModelGlbOptions {
  readonly includeLods?: boolean;
  readonly preservePartNodes?: boolean;
  readonly hooks?: HooksDocument;
  readonly camera?: ResolvedCamera;
  readonly rigContract?: string;
  readonly rigSockets?: readonly RigSocketAuthoringTelemetry[];
}

/** Compiles a concrete `ProjectDocument` into canonical GLB bytes for observation/preview. */
export const compileModelGlbBytes = async (
  document: ProjectDocument,
  options: CompileModelGlbOptions = {},
): Promise<Uint8Array> => {
  const adapted = adaptProjectForExport(document, {
    target: 'glb',
    modelPath: document.name || 'model',
  });
  const texturesByKey = new Map(Object.values(document.textures).map((t) => [t.source.key, t]));
  const bundle = await exportGltfResolved(adapted, PREVIEW_BUILD_IDENTITY, {
    includeLods: options.includeLods ?? false,
    preservePartNodes: options.preservePartNodes,
    hooks: options.hooks,
    camera: options.camera,
    rigContract: options.rigContract,
    rigSockets: options.rigSockets,
    resolveBlob: async (ref) => {
      const tex = texturesByKey.get(ref.key);
      if (!tex?.raster) return null;
      return { bytes: canonicalTextureBytes(document, tex), contentType: 'image/png' };
    },
  });
  const modelFile = bundle.files.find((f) => f.kind === 'binary' && f.role === 'model');
  if (!modelFile || modelFile.kind !== 'binary') {
    throw new Error('Canonical GLB compilation produced no model binary.');
  }
  return modelFile.data;
};
