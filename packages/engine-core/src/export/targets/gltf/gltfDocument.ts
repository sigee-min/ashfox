import {
  readResolvedCamera,
  type ResolvedCamera,
} from '../../../../../../packages/library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../../packages/library/sdk/spec/look';
import { readResolvedLook } from '../../../../../../packages/library/sdk/spec/lookWire';
import type { ProjectAnimationCapabilityReport } from '../../../animation/capability/types';
import { PBR_MAP_KEYS } from '../../../model/texture';
import type { AssetBuildIdentity } from '../../../project/asset';
import type { InvariantFinding } from '../../../validation/contract';
import { type ExportAdaptedDocument } from '../../adapter';
import { exportTargetDescriptorForPreset } from '../../compatibility';
import type { BinaryExportFile, ExportBundle, ExportFile } from '../../contract';
import { createCompactJsonExportFile } from '../../json';
import { encodeOwnedGlb } from '../../owned';
import { createExportBundle } from '../../pipeline/bundle';
import { assertValidatedExportTargetDocument } from '../../pipeline/validate';
import { compileGltfAnimations } from './animation/animation';
import type { BakedCrowdBat } from './animation/crowdBat';
import { GltfBinaryWriter } from './mesh/binary';
import type {
  BoundGltf,
  GltfBuildOptions,
  GltfDocument,
  GltfMaterial,
  MaterialImageBinding,
  MaterialImages,
} from './contract';
import { compileGltfScene } from './scene';
import { compileGltfTextures } from './material/textureCompile';
import { orderedTextures } from './material/textures';

export const GLTF_UNIT_SCALE = 1 / 16;

type MaterialTable = Pick<GltfDocument, 'images' | 'textures' | 'materials'>;

/** Writes the compiler-owned camera record without replacing other Ashfox extras. */
export const withCameraExtras = (
  document: GltfDocument,
  camera: ResolvedCamera | undefined,
): GltfDocument =>
  camera === undefined
    ? document
    : {
        ...document,
        extras: {
          ...document.extras,
          ashfox: { ...document.extras?.ashfox, camera: readResolvedCamera(camera) },
        },
      };

/** Writes the compiler-owned look record without replacing other Ashfox extras. */
export const withLookExtras = (
  document: GltfDocument,
  look: ResolvedLook | undefined,
): GltfDocument =>
  look === undefined
    ? document
    : {
        ...document,
        extras: {
          ...document.extras,
          ashfox: { ...document.extras?.ashfox, look: readResolvedLook(look) },
        },
      };

const imageReference = (document: MaterialTable, textureIndex: number) => {
  const imageIndex = document.textures?.[textureIndex]?.source;
  if (
    !Number.isSafeInteger(textureIndex) ||
    imageIndex === undefined ||
    !Number.isSafeInteger(imageIndex) ||
    !document.images?.[imageIndex]
  )
    throw new TypeError('Invalid GLB texture reference');
  return { textureIndex, imageIndex };
};

/** Material slots declare roles, even when several sources share an atlas. */
export const materialImages = (document: MaterialTable, material: GltfMaterial): MaterialImages => {
  const { baseColorTexture, metallicRoughnessTexture } = material.pbrMetallicRoughness;
  if (!baseColorTexture) throw new TypeError('Missing base material texture');
  return {
    baseColor: imageReference(document, baseColorTexture.index),
    metallicRoughness: metallicRoughnessTexture
      ? imageReference(document, metallicRoughnessTexture.index)
      : null,
    normal: material.normalTexture ? imageReference(document, material.normalTexture.index) : null,
  };
};

export const sameMaterialImages = (a: MaterialImages, b: MaterialImages): boolean =>
  PBR_MAP_KEYS.every((role) => {
    const left = a[role];
    const right = b[role];
    if (left === null || right === null) return left === right;
    return left.textureIndex === right.textureIndex && left.imageIndex === right.imageIndex;
  });

export const bindMaterialImages = (
  document: MaterialTable,
  materialByTextureId: ReadonlyMap<string, number>,
): Pick<BoundGltf, 'imageBindings' | 'materialByTextureId'> => {
  const byTexture = new Map<number, MaterialImages & { materialIndices: number[] }>();
  for (const [index, material] of (document.materials ?? []).entries()) {
    if (!material.pbrMetallicRoughness.baseColorTexture) continue;
    const slots = materialImages(document, material);
    const key = slots.baseColor.textureIndex;
    const group = byTexture.get(key);
    if (!group) {
      byTexture.set(key, { ...slots, materialIndices: [index] });
      continue;
    }
    if (!sameMaterialImages(group, slots))
      throw new TypeError(`Inconsistent material bindings for texture ${key}`);
    group.materialIndices.push(index);
  }
  const imageBindings = new Map<string, MaterialImageBinding>();
  for (const [id, index] of materialByTextureId) {
    const base = document.materials?.[index]?.pbrMetallicRoughness.baseColorTexture;
    const group = base && byTexture.get(base.index);
    if (!group) throw new TypeError(`Missing material for ${id}`);
    imageBindings.set(id, group);
  }
  return { materialByTextureId, imageBindings };
};

export const buildGltf = (
  document: ExportAdaptedDocument,
  options: GltfBuildOptions = {},
): BoundGltf => {
  assertValidatedExportTargetDocument(document, ['glb']);
  const profile = document.formatProfile;
  if (profile.id !== 'gltf.2') throw new Error('Project does not use the gltf.2 profile.');
  const writer = new GltfBinaryWriter({ deferVertexCache: options.deferVertexCache });
  const textures = orderedTextures(document);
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

const buildCrowdBatFiles = (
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

type GlbBundleContent = Pick<ExportBundle, 'target' | 'rootPath' | 'entrypoints'> &
  Pick<BoundGltf, 'imageBindings' | 'materialByTextureId'> & {
    readonly files: readonly [ReturnType<typeof encodeOwnedGlb>, ...ExportFile[]];
  };

export const glbBundleContent = (
  modelPath: string,
  compiled: BoundGltf,
  sidecars: readonly ExportFile[],
): GlbBundleContent => {
  const { target, artifact } = exportTargetDescriptorForPreset('glb');
  const modelFile = encodeOwnedGlb(
    {
      role: artifact.primaryRole,
      path: modelPath + artifact.primarySuffix,
      contentType: artifact.primaryContentType,
    },
    compiled,
  );
  return {
    target,
    imageBindings: compiled.imageBindings,
    materialByTextureId: compiled.materialByTextureId,
    rootPath: artifact.rootPath,
    entrypoints: [modelFile.path],
    files: [modelFile, ...sidecars],
  };
};

export const createGltfBundle = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
  compiled: BoundGltf,
  findings: readonly InvariantFinding[],
  animationCapabilities: ProjectAnimationCapabilityReport,
  crowdBat?: BakedCrowdBat | null,
): ExportBundle => {
  assertValidatedExportTargetDocument(document, ['glb']);
  const descriptor = exportTargetDescriptorForPreset('glb');
  const profile = document.formatProfile;
  if (profile.id !== descriptor.target.id) {
    throw new Error('Project does not use the gltf.2 profile.');
  }
  return createExportBundle(
    document,
    build,
    findings,
    glbBundleContent(profile.modelPath, compiled, buildCrowdBatFiles(profile.modelPath, crowdBat)),
    animationCapabilities,
  );
};
