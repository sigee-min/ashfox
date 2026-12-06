import type { AssetBuildIdentity } from '../../../project/asset';
import type { ExportAdaptedDocument } from '../../adapter';
import { type ExportBundle } from '../../contract';
import { assertValidatedExportTargetDocument, validateExportTarget } from '../../pipeline/validate';
import { compileGltfAnimations } from './animation/animation';
import { assembleGltfDocument, modelPathInfo } from './assemble';
import { GltfBinaryWriter } from './mesh/binary';
import type { CompiledGltf, GltfBuildOptions } from './build';
import { createGltfBundle } from './bundle';
import { bakeModelCrowdBat } from './animation/crowdBat';
import { appendHooksToGltfDocument } from './hooksEmit';
import { attachModelLods } from './lod/lodEmit';
import {
  compressGltfWithMeshopt,
  compressGltfWithMeshoptSync,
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
  assertValidatedExportTargetDocument(document, ['glb', 'gltf']);
  const profile = document.formatProfile;
  if (profile.id !== 'gltf.2') throw new Error('Project does not use the gltf.2 profile.');
  const writer = new GltfBinaryWriter({ deferVertexCache: options.deferVertexCache });
  const autoOpt = profile.imageStorage === 'embedded';
  const { modelFileName, textureDirectory } = modelPathInfo(profile.modelPath);
  const textures = orderedTextures(document);
  const texOpts = { ...options, packMegaAtlas: options.packMegaAtlas ?? autoOpt };
  const compiledTex = compileGltfTextures(
    document,
    textures,
    textureDirectory,
    profile.imageStorage,
    writer,
    texOpts,
  );
  const scene = compileGltfScene(document, {
    writer,
    materialByTextureId: compiledTex.materialByTextureId,
    singleSidedMaterialByTextureId: compiledTex.singleSidedMaterialByTextureId,
    normalMaterialIndices: collectNormalMaterialIndices(compiledTex.materials),
    uvRectByTextureId: compiledTex.uvRectByTextureId,
    optimized: options.optimized ?? autoOpt,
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
    modelFileName,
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
    textureFiles: compiledTex.textureFiles,
    atlasMeta: {
      materialByTextureId: compiledTex.materialByTextureId,
      singleSidedMaterialByTextureId: compiledTex.singleSidedMaterialByTextureId,
      uvRectByTextureId: compiledTex.uvRectByTextureId,
    },
  };
};

export const exportGltf = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
): ExportBundle => {
  const validation = validateExportTarget(document, {
    profileId: 'gltf.2',
    errorMessage: 'glTF 2.0 export validation failed.',
  });
  const validatedDocument = validation.document;
  const deferVertexCache =
    validation.profile.imageStorage === 'embedded' && isMeshoptEncoderReady();
  const withLod = attachModelLods(
    buildGltf(validatedDocument, { deferVertexCache }),
    validatedDocument,
    { deferVertexCache },
  );
  const compiled = compressGltfWithMeshoptSync({
    ...withLod,
    document: appendHooksToGltfDocument(withLod.document, undefined, {
      unitScale: GLTF_UNIT_SCALE,
    }),
  });
  const crowdBat = bakeModelCrowdBat(validatedDocument, compiled);
  return createGltfBundle(validatedDocument, build, compiled, validation.findings, crowdBat);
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
  const profile = validation.profile;
  const embedded = profile.imageStorage === 'embedded';
  if (embedded) await waitForMeshoptEncoder();
  const deferVertexCache = embedded && isMeshoptEncoderReady();
  const resolvedTextures =
    profile.imageStorage === 'external'
      ? undefined
      : await resolveGltfTextures(validatedDocument, options.resolveBlob);
  const plain = buildGltf(validatedDocument, {
    resolvedTextures,
    packMegaAtlas: embedded,
    optimized: true,
    deferVertexCache,
  });
  const withLod =
    options.includeLods === false
      ? plain
      : attachModelLods(plain, validatedDocument, { deferVertexCache });
  const withHooks: CompiledGltf = {
    ...withLod,
    document: appendHooksToGltfDocument(withLod.document, options.hooks, {
      unitScale: GLTF_UNIT_SCALE,
    }),
  };
  const crowdBat = bakeModelCrowdBat(validatedDocument, withHooks);
  const compiled = await compressGltfWithMeshopt(withHooks);
  return createGltfBundle(validatedDocument, build, compiled, validation.findings, crowdBat);
};
