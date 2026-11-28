import type { AssetBuildIdentity } from '../../../project/asset';
import type { ExportAdaptedDocument } from '../../adapter';
import { type ExportBundle } from '../../contract';
import { assertValidatedExportTargetDocument, validateExportTarget } from '../../pipeline/validate';
import { compileGltfAnimations } from './animation';
import { assembleGltfDocument, modelPathInfo } from './assemble';
import { GltfBinaryWriter } from './binary';
import type { CompiledGltf, GltfBuildOptions } from './build';
import { createGltfBundle } from './bundle';
import { appendHooksToGltfDocument } from './hooksEmit';
import { attachModelLods } from './lodEmit';
import { compressGltfWithMeshopt } from './meshopt';
import { compileGltfScene } from './scene';
import { compileGltfTextures } from './textureCompile';
import { orderedTextures, resolveGltfTextures, type GltfResolvedExportOptions } from './textures';

export type { CompiledGltf, GltfBuildOptions } from './build';
export type { GltfResolvedExportOptions } from './textures';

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
  if (profile.id !== 'gltf.2') {
    throw new Error('Project does not use the gltf.2 profile.');
  }
  const writer = new GltfBinaryWriter(options.quantize ?? true);
  const { modelFileName, textureDirectory } = modelPathInfo(profile.modelPath);
  const textures = orderedTextures(document);
  const compiledTextures = compileGltfTextures(
    document,
    textures,
    textureDirectory,
    profile.imageStorage,
    writer,
    options,
  );
  const scene = compileGltfScene(document, {
    writer,
    materialByTextureId: compiledTextures.materialByTextureId,
    singleSidedMaterialByTextureId: compiledTextures.singleSidedMaterialByTextureId,
    normalMaterialIndices: collectNormalMaterialIndices(compiledTextures.materials),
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
  const gltfDocument = assembleGltfDocument(
    document,
    profile,
    modelFileName,
    writer,
    binary,
    textures,
    compiledTextures,
    scene,
    animations,
  );
  return { document: gltfDocument, binary, textureFiles: compiledTextures.textureFiles };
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
  const compiled = attachModelLods(buildGltf(validatedDocument), validatedDocument);
  return createGltfBundle(validatedDocument, build, compiled, validation.findings);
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
  const encoding = options.encoding ?? 'optimized';
  if (encoding !== 'portable' && encoding !== 'optimized')
    throw new TypeError('Unknown glTF encoding');
  const resolvedTextures =
    profile.imageStorage === 'external'
      ? undefined
      : await resolveGltfTextures(validatedDocument, options.resolveBlob);
  const quantize = encoding !== 'portable';
  const plain = buildGltf(validatedDocument, {
    resolvedTextures,
    quantize,
  });
  const withLod =
    options.includeLods === false ? plain : attachModelLods(plain, validatedDocument, { quantize });
  const withHooks: CompiledGltf = {
    ...withLod,
    document: appendHooksToGltfDocument(withLod.document, options.hooks, {
      unitScale: GLTF_UNIT_SCALE,
    }),
  };
  const compiled = encoding === 'portable' ? withHooks : await compressGltfWithMeshopt(withHooks);
  return createGltfBundle(validatedDocument, build, compiled, validation.findings);
};
