import type { TextureAsset } from '../../../model';
import type { ExportAdaptedDocument } from '../../adapter';
import type { compileGltfAnimations } from './animation/animation';
import type { GltfBinaryWriter } from './mesh/binary';
import type { GltfDocument } from './contract';
import type { compileGltfScene } from './scene';
import type { CompiledGltfTextures } from './material/textureCompile';

export const modelPathInfo = (modelPath: string) => {
  const segments = modelPath.split('/');
  const modelFileName = segments[segments.length - 1];
  const modelDirectory = segments.slice(0, -1).join('/');
  return {
    modelFileName,
    textureDirectory: modelDirectory.length > 0 ? `${modelDirectory}/textures` : 'textures',
  };
};

const bufferFields = (
  profile: Extract<ExportAdaptedDocument['formatProfile'], { id: 'gltf.2' }>,
  modelFileName: string,
  writer: GltfBinaryWriter,
  binary: Uint8Array,
): Partial<GltfDocument> =>
  binary.byteLength > 0
    ? {
        buffers: [
          {
            byteLength: binary.byteLength,
            ...(profile.container === 'gltf' ? { uri: `${modelFileName}.bin` } : {}),
          },
        ],
        bufferViews: writer.state.bufferViews,
        accessors: writer.state.accessors,
      }
    : {};

/** Assemble the canonical glTF 2.0 JSON document from compiled scene, texture, and animation tables. */
export const assembleGltfDocument = (
  document: ExportAdaptedDocument,
  profile: Extract<ExportAdaptedDocument['formatProfile'], { id: 'gltf.2' }>,
  modelFileName: string,
  writer: GltfBinaryWriter,
  binary: Uint8Array,
  textures: readonly TextureAsset[],
  compiledTextures: CompiledGltfTextures,
  scene: ReturnType<typeof compileGltfScene>,
  animations: ReturnType<typeof compileGltfAnimations>,
): GltfDocument => {
  const usesUnlit = compiledTextures.materials.some(
    (m) => m.extensions?.KHR_materials_unlit !== undefined,
  );
  const extensionsUsed: GltfDocument['extensionsUsed'] = [
    ...(writer.state.usesMeshQuantization ? (['KHR_mesh_quantization'] as const) : []),
    ...(usesUnlit ? (['KHR_materials_unlit'] as const) : []),
  ];
  return {
    asset: {
      version: profile.version,
      generator: 'ashfox engine core',
      ...(profile.copyright ? { copyright: profile.copyright } : {}),
    },
    ...(extensionsUsed.length > 0 ? { extensionsUsed } : {}),
    ...(writer.state.usesMeshQuantization
      ? { extensionsRequired: ['KHR_mesh_quantization' as const] }
      : {}),
    scene: 0,
    scenes: [{ name: document.name, nodes: scene.rootNodeIndices }],
    nodes: scene.nodes,
    ...bufferFields(profile, modelFileName, writer, binary),
    ...(scene.meshes.length > 0 ? { meshes: scene.meshes } : {}),
    ...(scene.skins.length > 0 ? { skins: scene.skins } : {}),
    ...(textures.length > 0
      ? {
          images: compiledTextures.images,
          samplers: compiledTextures.samplers,
          textures: compiledTextures.gltfTextures,
          materials: compiledTextures.materials,
        }
      : {}),
    ...(animations.length > 0 ? { animations } : {}),
  };
};
