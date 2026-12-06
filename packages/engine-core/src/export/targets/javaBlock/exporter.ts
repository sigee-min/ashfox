import { compareText } from '@ashfox/internal-contracts';
import { add3, sub3 } from '../../../math/vec3';
import {
  CUBE_FACE_DIRECTIONS,
  type CubeFaceDirection,
  type CubeNode,
  type PlaneNode,
} from '../../../model';
import type { ExportAdaptedDocument } from '../../adapter';
import type { AssetBuildIdentity } from '../../../project/asset';
import { effectivelyVisibleSceneNodeIds } from '../../../sceneVisibility';
import { exportTargetDescriptorForPreset } from '../../compatibility';
import { createCompactJsonExportFile } from '../../json';
import { createTextureCopy, minecraftTextureBinding } from '../../minecraft';
import { javaPlaneBox, lowerJavaPlaneFace } from '../../minecraft/javaPlane';
import { createExportBundle } from '../../pipeline/bundle';
import { assertValidatedExportTargetDocument, validateExportTarget } from '../../pipeline/validate';
import type { ExportBundle } from '../../contract';
import { buildMinecraftJavaBlockState, buildMinecraftJavaPackMetadata } from './pack';

interface MinecraftJavaFace {
  uv: [number, number, number, number];
  texture: string;
  rotation?: 90 | 180 | 270;
  cullface?: CubeFaceDirection;
  tintindex?: number;
}

interface MinecraftJavaAxisRotation {
  origin: [number, number, number];
  axis: 'x' | 'y' | 'z';
  angle: number;
  rescale?: boolean;
}

interface MinecraftJavaEulerRotation {
  origin: [number, number, number];
  x?: number;
  y?: number;
  z?: number;
  rescale?: boolean;
}

interface MinecraftJavaElement {
  name?: string;
  from: [number, number, number];
  to: [number, number, number];
  rotation?: MinecraftJavaAxisRotation | MinecraftJavaEulerRotation;
  shade?: boolean;
  light_emission?: number;
  faces: Partial<Record<CubeFaceDirection, MinecraftJavaFace>>;
}

interface MinecraftJavaModel {
  parent?: string;
  ambientocclusion?: boolean;
  gui_light?: 'front';
  texture_size?: [number, number];
  textures: Record<string, string>;
  elements: MinecraftJavaElement[];
}

/** Full block light: Java's only per-element stand-in for an emissive surface. */
const EMISSIVE_LIGHT_EMISSION = 15;

const usesEmissiveTexture = (
  document: ExportAdaptedDocument,
  faces: readonly { enabled: boolean; textureId: string | null }[],
): boolean =>
  faces.some(
    (face) =>
      face.enabled &&
      face.textureId !== null &&
      document.textures[face.textureId]?.renderMode === 'emissive',
  );

const elementLightEmission = (
  document: ExportAdaptedDocument,
  authored: number | undefined,
  faces: readonly { enabled: boolean; textureId: string | null }[],
): number | undefined =>
  authored ? authored : usesEmissiveTexture(document, faces) ? EMISSIVE_LIGHT_EMISSION : undefined;

const compileJavaRotation = (
  cube: CubeNode,
): MinecraftJavaAxisRotation | MinecraftJavaEulerRotation | undefined => {
  const rotation = cube.transform.rotation;
  const activeAxes = rotation
    .map((angle, index) => ({ angle, index }))
    .filter(({ angle }) => Math.abs(angle) > 0.000001);

  if (activeAxes.length === 0 && !cube.rescale) return undefined;

  const origin = [...add3(cube.transform.pivot, cube.transform.position)] as [
    number,
    number,
    number,
  ];
  const primary = activeAxes[0] ?? { angle: 0, index: 1 };
  const canUseAxisRotation = activeAxes.length <= 1 && Math.abs(primary.angle) <= 45;

  if (canUseAxisRotation) {
    const axes = ['x', 'y', 'z'] as const;
    return {
      origin,
      axis: axes[primary.index],
      angle: primary.angle,
      ...(cube.rescale ? { rescale: true } : {}),
    };
  }

  return {
    origin,
    ...(Math.abs(rotation[0]) > 0.000001 ? { x: rotation[0] } : {}),
    ...(Math.abs(rotation[1]) > 0.000001 ? { y: rotation[1] } : {}),
    ...(Math.abs(rotation[2]) > 0.000001 ? { z: rotation[2] } : {}),
    ...(cube.rescale ? { rescale: true } : {}),
  };
};

const compileJavaFace = (
  document: ExportAdaptedDocument,
  face: CubeNode['faces'][CubeFaceDirection],
): MinecraftJavaFace | undefined => {
  if (!face.enabled || face.textureId === null || !face.uv) return undefined;
  const binding = minecraftTextureBinding(document.textures[face.textureId]);
  const resolution = document.settings.textureResolution;
  const uv: [number, number, number, number] = [
    (face.uv[0] * 16) / resolution.width,
    (face.uv[1] * 16) / resolution.height,
    (face.uv[2] * 16) / resolution.width,
    (face.uv[3] * 16) / resolution.height,
  ];
  return {
    uv,
    texture: `#${binding.key}`,
    ...(face.rotation ? { rotation: face.rotation } : {}),
    ...(face.cullFace ? { cullface: face.cullFace } : {}),
    ...(face.tintIndex !== undefined ? { tintindex: face.tintIndex } : {}),
  };
};

const compileJavaElement = (
  document: ExportAdaptedDocument,
  cube: CubeNode,
): MinecraftJavaElement => {
  if (cube.geometryMode !== 'axis-box') {
    throw new RangeError('Minecraft Java block export does not accept oriented entity boxes.');
  }
  const pad = [cube.inflate, cube.inflate, cube.inflate] as const;
  const from = [...sub3(add3(cube.bounds.from, cube.transform.position), pad)] as [
    number,
    number,
    number,
  ];
  const to = [...add3(add3(cube.bounds.to, cube.transform.position), pad)] as [
    number,
    number,
    number,
  ];

  const faces: Partial<Record<CubeFaceDirection, MinecraftJavaFace>> = {};
  for (const direction of CUBE_FACE_DIRECTIONS) {
    const compiled = compileJavaFace(document, cube.faces[direction]);
    if (compiled !== undefined) faces[direction] = compiled;
  }
  const rotation = compileJavaRotation(cube);
  const lightEmission = elementLightEmission(
    document,
    cube.lightEmission,
    CUBE_FACE_DIRECTIONS.map((direction) => cube.faces[direction]),
  );

  return {
    ...(cube.name !== 'cube' ? { name: cube.name } : {}),
    from,
    to,
    ...(rotation ? { rotation } : {}),
    ...(cube.shade === false ? { shade: false } : {}),
    ...(lightEmission ? { light_emission: lightEmission } : {}),
    faces,
  };
};

const compileJavaPlaneRotation = (
  plane: PlaneNode,
): MinecraftJavaAxisRotation | MinecraftJavaEulerRotation | undefined => {
  const rotation = plane.transform.rotation;
  const activeAxes = rotation
    .map((angle, index) => ({ angle, index }))
    .filter(({ angle }) => Math.abs(angle) > 0.000001);
  if (activeAxes.length === 0) return undefined;
  const origin = [...add3(plane.transform.pivot, plane.transform.position)] as [
    number,
    number,
    number,
  ];
  const primary = activeAxes[0]!;
  if (activeAxes.length <= 1) {
    const axes = ['x', 'y', 'z'] as const;
    return { origin, axis: axes[primary.index]!, angle: primary.angle };
  }
  return {
    origin,
    ...(Math.abs(rotation[0]) > 0.000001 ? { x: rotation[0] } : {}),
    ...(Math.abs(rotation[1]) > 0.000001 ? { y: rotation[1] } : {}),
    ...(Math.abs(rotation[2]) > 0.000001 ? { z: rotation[2] } : {}),
  };
};

const compileJavaPlaneElement = (
  document: ExportAdaptedDocument,
  plane: PlaneNode,
): MinecraftJavaElement => {
  const box = javaPlaneBox(plane);
  const faces: Partial<Record<CubeFaceDirection, MinecraftJavaFace>> = {};
  for (const side of ['front', 'back'] as const) {
    const face = plane.faces[side];
    if (face.textureId === null) continue;
    const lowered = lowerJavaPlaneFace(plane, box, side);
    if (lowered === undefined) continue;
    const binding = minecraftTextureBinding(document.textures[face.textureId]);
    const resolution = document.settings.textureResolution;
    faces[lowered.direction] = {
      uv: [
        (lowered.uv[0] * 16) / resolution.width,
        (lowered.uv[1] * 16) / resolution.height,
        (lowered.uv[2] * 16) / resolution.width,
        (lowered.uv[3] * 16) / resolution.height,
      ],
      texture: `#${binding.key}`,
      ...(lowered.rotation ? { rotation: lowered.rotation } : {}),
      ...(face.tintIndex !== undefined ? { tintindex: face.tintIndex } : {}),
    };
  }
  // A basis-carrying plane is already in model space; its transform rotation
  // is a basis-less hint that must not be applied twice (same rule as glTF).
  const rotation = plane.basis === undefined ? compileJavaPlaneRotation(plane) : undefined;
  const lightEmission = elementLightEmission(document, undefined, [
    plane.faces.front,
    plane.faces.back,
  ]);
  return {
    ...(plane.name !== 'plane' ? { name: plane.name } : {}),
    from: box.from,
    to: box.to,
    ...(rotation ? { rotation } : {}),
    ...(lightEmission ? { light_emission: lightEmission } : {}),
    faces,
  };
};

const compileTextureMap = (document: ExportAdaptedDocument): Record<string, string> => {
  const textures: Record<string, string> = {};
  const orderedTextures = Object.values(document.textures).sort((left, right) =>
    compareText(left.id, right.id),
  );
  for (const texture of orderedTextures) {
    const binding = minecraftTextureBinding(texture);
    textures[binding.key] = `${binding.resource.namespace}:${binding.resource.path}`;
    if (binding.particle) {
      textures.particle = `#${binding.key}`;
    }
  }
  return textures;
};

export const buildMinecraftJavaModel = (document: ExportAdaptedDocument): MinecraftJavaModel => {
  assertValidatedExportTargetDocument(document, 'java_block');
  const profile = document.formatProfile;
  if (profile.id !== 'minecraft.java_block') {
    throw new Error('Project does not use the minecraft.java_block profile.');
  }

  const visibleNodeIds = effectivelyVisibleSceneNodeIds(document);
  const cubes = Object.values(document.scene.nodes)
    .filter((node): node is CubeNode => node.kind === 'cube' && visibleNodeIds.has(node.id))
    .sort((left, right) => compareText(left.id, right.id));
  const planes = Object.values(document.scene.nodes)
    .filter((node): node is PlaneNode => node.kind === 'plane' && visibleNodeIds.has(node.id))
    .sort((left, right) => compareText(left.id, right.id));
  const model: MinecraftJavaModel = {
    ...(profile.parent ? { parent: profile.parent } : {}),
    ...(profile.ambientOcclusion === false ? { ambientocclusion: false } : {}),
    ...(profile.guiLight === 'front' ? { gui_light: 'front' as const } : {}),
    ...(document.settings.textureResolution.width !== 16 ||
    document.settings.textureResolution.height !== 16
      ? {
          texture_size: [
            document.settings.textureResolution.width,
            document.settings.textureResolution.height,
          ] as [number, number],
        }
      : {}),
    textures: compileTextureMap(document),
    elements: [
      ...cubes.map((cube) => compileJavaElement(document, cube)),
      ...planes.map((plane) => compileJavaPlaneElement(document, plane)),
    ],
  };
  return model;
};

export const exportMinecraftJavaBlock = (
  document: ExportAdaptedDocument,
  build: AssetBuildIdentity,
): ExportBundle => {
  const validation = validateExportTarget(document, {
    profileId: 'minecraft.java_block',
    errorMessage: 'Minecraft Java export validation failed.',
  });
  const validatedDocument = validation.document;
  const profile = validation.profile;
  const packMetadataPath = 'pack.mcmeta';
  const modelPath = `assets/${profile.namespace}/models/block/${profile.modelPath}.json`;
  const blockstatePath = `assets/${profile.namespace}/blockstates/${profile.modelPath}.json`;
  const itemModelPath = `assets/${profile.namespace}/models/item/${profile.modelPath}.json`;
  const itemDefinitionPath = `assets/${profile.namespace}/items/${profile.modelPath}.json`;
  const blockModelId = `${profile.namespace}:block/${profile.modelPath}`;
  const model = buildMinecraftJavaModel(validatedDocument);
  const textureFiles = Object.values(validatedDocument.textures)
    .sort((left, right) => compareText(left.id, right.id))
    .map((texture) => createTextureCopy(validatedDocument, texture, 'java'));

  return createExportBundle(validatedDocument, build, validation.findings, {
    target: exportTargetDescriptorForPreset('java_block').target,
    rootPath: 'resource-pack',
    entrypoints: [packMetadataPath, blockstatePath, modelPath, itemDefinitionPath],
    files: [
      createCompactJsonExportFile(
        'manifest',
        packMetadataPath,
        buildMinecraftJavaPackMetadata(validatedDocument),
      ),
      createCompactJsonExportFile(
        'blockstate',
        blockstatePath,
        buildMinecraftJavaBlockState(validatedDocument),
      ),
      createCompactJsonExportFile('model', modelPath, model),
      // The block item (pointer files, so the block model stays the one primary model):
      // legacy packs read models/item, 1.21.4+ packs read items/.
      createCompactJsonExportFile('manifest', itemModelPath, { parent: blockModelId }),
      createCompactJsonExportFile('manifest', itemDefinitionPath, {
        model: { type: 'minecraft:model', model: blockModelId },
      }),
      ...textureFiles,
    ],
  });
};
