import * as THREE from 'three';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  getWorldLighting,
  registerSharedTextures,
} from '../../../packages/library/sdk/three/adapters/v185';
import { isThreeInstancedMesh, isThreeTexture } from './threeGuards';
import { registerHeadlessImageSource } from './headlessImage';

type MeshoptDecoderType = Parameters<GLTFLoader['setMeshoptDecoder']>[0] & {
  ready?: Promise<void>;
  useWorkers?: (count: number) => void;
};

const meshoptDecoder =
  (MeshoptModule as { MeshoptDecoder?: MeshoptDecoderType }).MeshoptDecoder ?? null;

interface NodeRestTransform {
  readonly object: THREE.Object3D;
  readonly position: THREE.Vector3;
  readonly quaternion: THREE.Quaternion;
  readonly scale: THREE.Vector3;
}

class NodeStubTextureLoader extends THREE.TextureLoader {
  override load(
    _url: string,
    onLoad?: (texture: THREE.Texture<HTMLImageElement>) => void,
  ): THREE.Texture<HTMLImageElement> {
    const tex = new THREE.Texture<HTMLImageElement>();
    onLoad?.(tex);
    return tex;
  }
}

/** Creates a canonical Ashfox GLTFLoader with Meshopt decoder and shared-texture tracking. */
const createAshfoxGltfLoader = (): GLTFLoader => {
  const needsNodeImageStub =
    typeof Image === 'undefined' && typeof createImageBitmap === 'undefined';
  const manager = needsNodeImageStub ? new THREE.LoadingManager() : undefined;
  const loader = registerHeadlessImageSource(new GLTFLoader(manager));
  if (manager) {
    // Embedded images have no URI when Three selects the loader, so URL handlers miss them.
    loader.register((parser) => {
      parser.textureLoader = new NodeStubTextureLoader(manager);
      return { name: 'ashfox_node_texture_loader' };
    });
  }
  if (meshoptDecoder) loader.setMeshoptDecoder(meshoptDecoder);
  return registerSharedTextures(loader);
};

/** Parses raw `.glb` bytes through `GLTFLoader` + `MeshoptDecoder`. */
export const parseGlbBytes = async (bytes: Uint8Array): Promise<GLTF> => {
  await meshoptDecoder?.ready;
  const { buffer, byteOffset, byteLength } = bytes;
  const exact =
    buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength
      ? buffer
      : new Uint8Array(bytes).buffer;
  return createAshfoxGltfLoader().parseAsync(exact, '');
};

/** Snapshots rest transforms for every non-overlay node under `root`. */
export const captureNodeRests = (root: THREE.Object3D): NodeRestTransform[] => {
  const list: NodeRestTransform[] = [];
  root.traverse((obj) => {
    if (obj.userData?.overlay) return;
    list.push({
      object: obj,
      position: obj.position.clone(),
      quaternion: obj.quaternion.clone(),
      scale: obj.scale.clone(),
    });
  });
  return list;
};

/** Restores captured rest transforms prior to evaluating an AnimationMixer frame. */
export const restoreNodeRests = (rests: readonly NodeRestTransform[]): void => {
  for (const entry of rests) {
    entry.object.position.copy(entry.position);
    entry.object.quaternion.copy(entry.quaternion);
    entry.object.scale.copy(entry.scale);
  }
};

const TEXTURE_KEYS = [
  'map',
  'roughnessMap',
  'metalnessMap',
  'normalMap',
  'aoMap',
  'emissiveMap',
] as const;

/** Releases world lighting, chunk streamer state, and GPU resources owned by a scene tree. */
export const disposeGlbTree = (root: THREE.Object3D): void => {
  getWorldLighting(root)?.dispose();
  const streamer = (
    root.userData as { __ashfoxChunkStreamer?: { readonly dispose?: () => void } } | undefined
  )?.__ashfoxChunkStreamer;
  streamer?.dispose?.();
  const textures = new Set<THREE.Texture>();
  const disposeMaterialWithTextures = (mat: THREE.Material): void => {
    for (const key of TEXTURE_KEYS) {
      const tex = Reflect.get(mat, key);
      if (isThreeTexture(tex) && !textures.has(tex)) {
        textures.add(tex);
        tex.dispose();
      }
    }
    mat.dispose();
  };
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose();
    if (isThreeInstancedMesh(obj)) obj.dispose();
    if (Array.isArray(mesh.material)) mesh.material.forEach(disposeMaterialWithTextures);
    else if (mesh.material) disposeMaterialWithTextures(mesh.material);
  });
};
