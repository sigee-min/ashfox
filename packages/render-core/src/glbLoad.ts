import * as THREE from 'three';
import { attachMeshoptDecoder } from './meshoptDecoder';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import {
  isSharedTexture,
  registerSharedTextures,
  releaseSharedTextures,
} from '../../../packages/library/sdk/three/adapters/v185';
import { isThreeInstancedMesh, isThreeTexture } from './threeGuards';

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

/** Creates a canonical Ashfox GLTFLoader with headless image support and shared-texture tracking. */
const createAshfoxGltfLoader = (): GLTFLoader => {
  const needsNodeImageStub =
    typeof Image === 'undefined' && typeof createImageBitmap === 'undefined';
  const manager = needsNodeImageStub ? new THREE.LoadingManager() : undefined;
  const loader = new GLTFLoader(manager);
  // Three's GLTFParser reads self.URL synchronously when loading an image; limit the Node alias
  // to that lookup so WebGLRenderer does not treat self as an animation context.
  if (typeof self === 'undefined') {
    loader.register((parser) => {
      const loadImageSource = parser.loadImageSource.bind(parser);
      parser.loadImageSource = (sourceIndex, imageLoader) => {
        if (typeof self !== 'undefined') return loadImageSource(sourceIndex, imageLoader);
        const g = globalThis as { self?: typeof globalThis };
        const previous = Object.getOwnPropertyDescriptor(g, 'self');
        g.self = globalThis;
        try {
          return loadImageSource(sourceIndex, imageLoader);
        } finally {
          if (previous) Object.defineProperty(g, 'self', previous);
          else delete g.self;
        }
      };
      return { name: 'ashfox_headless_image_source' };
    });
  }
  if (manager) {
    // Embedded images have no URI when Three selects the loader, so URL handlers miss them.
    loader.register((parser) => {
      parser.textureLoader = new NodeStubTextureLoader(manager);
      return { name: 'ashfox_node_texture_loader' };
    });
  }
  return registerSharedTextures(loader);
};

/** Parses raw `.glb` bytes through `GLTFLoader` + `MeshoptDecoder`. */
export const parseGlbBytes = async (bytes: Uint8Array): Promise<GLTF> => {
  const loader = await attachMeshoptDecoder(createAshfoxGltfLoader());
  const { buffer, byteOffset, byteLength } = bytes;
  const exact =
    buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength
      ? buffer
      : new Uint8Array(bytes).buffer;
  return loader.parseAsync(exact, '');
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

export const disposeMaterialWithTextures = (
  mat: THREE.Material,
  seen?: Set<THREE.Texture>,
): void => {
  for (const key of TEXTURE_KEYS) {
    const tex = Reflect.get(mat, key);
    if (isThreeTexture(tex) && !seen?.has(tex) && !isSharedTexture(tex)) {
      seen?.add(tex);
      tex.dispose();
    }
  }
  const extraNormal = Reflect.get(mat.userData ?? {}, '__ashfoxNormalTex');
  if (isThreeTexture(extraNormal) && !seen?.has(extraNormal) && !isSharedTexture(extraNormal)) {
    seen?.add(extraNormal);
    extraNormal.dispose();
  }
  mat.dispose();
};

/** Releases GPU resources owned by a standalone GLB scene tree. */
export const disposeGlbTree = (root: THREE.Object3D): void => {
  const textures = new Set<THREE.Texture>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose();
    if (isThreeInstancedMesh(obj)) obj.dispose();
    if (Array.isArray(mesh.material))
      mesh.material.forEach((m) => disposeMaterialWithTextures(m, textures));
    else if (mesh.material) disposeMaterialWithTextures(mesh.material, textures);
  });
  releaseSharedTextures(root);
};
