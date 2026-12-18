import {
  readResolvedCamera,
  type ResolvedCamera,
} from '../../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../../packages/library/sdk/spec/look';
import { readResolvedLook } from '../../../../../../packages/library/sdk/spec/lookWire';
import {
  createCompactJsonExportFile,
  encodeOwnedGlb,
  type ExportBundleEmission,
  type ExportContentFile,
} from '../../bundle';
import type {
  BinaryExportFile,
  ExportAdaptedDocument,
  ExportFile,
  ExportTextureAsset,
} from '../../contract';
import { EXPORT_TARGET_BINDINGS } from '../../targetPlan';
import type { Gltf2ExportProfile } from '../../../model/exportFormat';
import { compileGltfAnimations } from './animation/animation';
import type { BakedCrowdBat } from './animation/crowdBat';
import type { BoundGltf, GltfBuildOptions, GltfDocument } from './contract';
import { compileGltfTextures } from './material/textureCompile';
import { orderedTextures as sortTextures } from './material/textures';
import { GltfBinaryWriter } from './mesh/binary';
import { compileGltfScene } from './scene';

export const GLTF_UNIT_SCALE = 1 / 16;

const withAshfoxExtra = <K extends 'camera' | 'look'>(
  document: GltfDocument,
  key: K,
  value: NonNullable<NonNullable<GltfDocument['extras']>['ashfox']>[K] | undefined,
): GltfDocument =>
  value === undefined
    ? document
    : {
        ...document,
        extras: { ...document.extras, ashfox: { ...document.extras?.ashfox, [key]: value } },
      };

/** Writes the compiler-owned camera record without replacing other Ashfox extras. */
export const withCameraExtras = (
  document: GltfDocument,
  camera: ResolvedCamera | undefined,
): GltfDocument => withAshfoxExtra(document, 'camera', camera && readResolvedCamera(camera));

/** Writes the compiler-owned look record without replacing other Ashfox extras. */
export const withLookExtras = (
  document: GltfDocument,
  look: ResolvedLook | undefined,
): GltfDocument => withAshfoxExtra(document, 'look', look && readResolvedLook(look));

export const buildGltf = (
  document: ExportAdaptedDocument<Gltf2ExportProfile>,
  options: GltfBuildOptions & {
    readonly orderedTextures?: readonly ExportTextureAsset[];
    readonly visibleNodeIds?: ReadonlySet<string>;
  } = {},
): BoundGltf => {
  const profile = document.formatProfile;
  const writer = new GltfBinaryWriter({ deferVertexCache: options.deferVertexCache });
  const textures = options.orderedTextures ?? sortTextures(document);
  const compiledTex = compileGltfTextures(document, textures, writer, options);
  const normalMaterialIndices = new Set<number>();
  compiledTex.materials.forEach((m, idx) => {
    if (m.normalTexture !== undefined) normalMaterialIndices.add(idx);
  });
  const scene = compileGltfScene(document, {
    writer,
    materialByTextureId: compiledTex.materialByTextureId,
    singleSidedMaterialByTextureId: compiledTex.singleSidedMaterialByTextureId,
    normalMaterialIndices,
    uvRectByTextureId: compiledTex.uvRectByTextureId,
    preservePartNodes: options.preservePartNodes,
    visibleNodeIds: options.visibleNodeIds,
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
  const compiled = writer.assembleDocument({
    name: document.name,
    version: profile.version,
    copyright: profile.copyright,
    rootNodes: scene.rootNodeIndices,
    nodes: scene.nodes,
    meshes: scene.meshes,
    skins: scene.skins,
    ...(textures.length > 0
      ? {
          images: compiledTex.images,
          samplers: compiledTex.samplers,
          textures: compiledTex.gltfTextures,
          materials: compiledTex.materials,
        }
      : {}),
    animations,
  });
  return {
    ...compiled,
    imageBindings: compiledTex.imageBindings,
    materialByTextureId: compiledTex.materialByTextureId,
    atlasMeta: {
      materialByTextureId: compiledTex.materialByTextureId,
      singleSidedMaterialByTextureId: compiledTex.singleSidedMaterialByTextureId,
      uvRectByTextureId: compiledTex.uvRectByTextureId,
    },
  };
};

export const buildCrowdBatFiles = (
  modelPath: string,
  crowdBat?: BakedCrowdBat | null,
): readonly ExportFile[] =>
  crowdBat
    ? [
        {
          kind: 'binary',
          role: 'buffer',
          path: `${modelPath}.bat.bin`,
          contentType: 'application/octet-stream',
          data: crowdBat.binary,
        } satisfies BinaryExportFile,
        createCompactJsonExportFile('animation', `${modelPath}.bat.json`, crowdBat.metadata),
      ]
    : [];

export const createGlbEmission = (
  modelPath: string,
  compiled: BoundGltf,
  sidecars: readonly ExportFile[],
): ExportBundleEmission<ExportContentFile> & {
  readonly primaryFile: ReturnType<typeof encodeOwnedGlb>;
} => {
  const { artifact } = EXPORT_TARGET_BINDINGS.glb;
  const primaryFile = encodeOwnedGlb(
    {
      role: artifact.primaryRole,
      path: modelPath + artifact.primarySuffix,
      contentType: artifact.primaryContentType,
    },
    compiled,
  );
  return {
    primaryFile,
    entrypoints: [primaryFile.path],
    files: [primaryFile, ...sidecars],
    imageBindings: compiled.imageBindings,
    materialByTextureId: compiled.materialByTextureId,
  };
};
