import * as THREE from 'three';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { compileModelGlbBytes, type ProjectDocument, type TextureAsset } from '@ashfox/engine-core';

type TexturePbrMaterial = NonNullable<TextureAsset['pbr']>;
type TexturePbrMapRaster = NonNullable<TexturePbrMaterial['baseColor']>;
import { reviveTransportBytes } from '@ashfox/internal-contracts';
import {
  collectGltfExpressionVariants,
  clipAnimatedScaleNodeNames,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
} from './expressionPose';
import { applyAshfoxLoop, isAshfoxLoopClip, prepareAshfoxScene } from './glbPrepare';
import { registerMsftLod } from './msftLod';
import { decorateAshfoxSceneOverlay } from './sceneOverlay';
import { registerSharedTextures } from './sharedTextures';
import { isThreeTexture } from './threeGuards';

const VOXEL_UNITS_PER_METER = 16;

type MeshoptDecoderType = Parameters<GLTFLoader['setMeshoptDecoder']>[0] & {
  ready?: Promise<void>;
};

const meshoptDecoder =
  (MeshoptModule as { MeshoptDecoder?: MeshoptDecoderType }).MeshoptDecoder ?? null;

interface LoadModelGlbOptions {
  readonly showSkeleton?: boolean;
  readonly showTextures?: boolean;
  readonly showWireframe?: boolean;
  readonly untexturedColor?: string;
  readonly preservePartNodes?: boolean;
  readonly voxelScale?: boolean;
}

export interface GlbModelHandle {
  readonly root: THREE.Group;
  readonly gltfRoot: THREE.Group;
  readonly selectable: THREE.Object3D[];
  readonly objectsByAshfoxId: ReadonlyMap<string, THREE.Object3D>;
  readonly clips: readonly THREE.AnimationClip[];
  poseAt(clipIdOrName: string | null, timeSeconds: number): void;
  dispose(): void;
}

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

const createModelGlbLoader = (): GLTFLoader => {
  const needsNodeImageStub =
    typeof Image === 'undefined' && typeof createImageBitmap === 'undefined';
  const manager = needsNodeImageStub ? new THREE.LoadingManager() : undefined;
  if (manager) {
    manager.addHandler(/^(blob:|data:|.*\.png)/i, new NodeStubTextureLoader(manager));
  }
  const loader = new GLTFLoader(manager);
  if (meshoptDecoder) loader.setMeshoptDecoder(meshoptDecoder);
  return registerSharedTextures(registerMsftLod(loader));
};

const parseGlbBuffer = async (bytes: Uint8Array): Promise<GLTF> => {
  const g = globalThis as { self?: typeof globalThis };
  if (!g.self) g.self = globalThis;
  await meshoptDecoder?.ready;
  const exact = new Uint8Array(bytes.byteLength);
  exact.set(bytes);
  return createModelGlbLoader().parseAsync(exact.buffer, '');
};

const captureRestTransforms = (root: THREE.Object3D): NodeRestTransform[] => {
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

const restoreRestTransforms = (rests: readonly NodeRestTransform[]): void => {
  for (const entry of rests) {
    entry.object.position.copy(entry.position);
    entry.object.quaternion.copy(entry.quaternion);
    entry.object.scale.copy(entry.scale);
  }
};

const indexObjectsByAshfoxId = (root: THREE.Object3D): Map<string, THREE.Object3D> => {
  const map = new Map<string, THREE.Object3D>();
  root.traverse((obj) => {
    const id = obj.userData?.ashfoxId;
    if (typeof id === 'string' && id.length > 0 && !map.has(id)) map.set(id, obj);
  });
  return map;
};

const disposeSceneTree = (root: THREE.Object3D): void => {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    mesh.geometry?.dispose();
    const mats = Array.isArray(mesh.material)
      ? mesh.material
      : mesh.material
        ? [mesh.material]
        : [];
    for (const mat of mats) {
      for (const key of [
        'map',
        'roughnessMap',
        'metalnessMap',
        'normalMap',
        'aoMap',
        'emissiveMap',
      ] as const) {
        const tex = Reflect.get(mat, key);
        if (isThreeTexture(tex)) tex.dispose();
      }
      mat.dispose();
    }
  });
};

const indexClips = (
  document: ProjectDocument,
  animations: readonly THREE.AnimationClip[],
): Map<string, THREE.AnimationClip> => {
  const byKey = new Map<string, THREE.AnimationClip>();
  for (const clip of animations) {
    if (clip.name) byKey.set(clip.name, clip);
  }
  for (const anim of Object.values(document.animations)) {
    const match = byKey.get(anim.name) ?? byKey.get(anim.id);
    if (match) byKey.set(anim.id, match);
  }
  return byKey;
};

const evaluateClipPose = (
  mixer: THREE.AnimationMixer,
  clip: THREE.AnimationClip,
  timeSeconds: number,
  variants: ReturnType<typeof collectGltfExpressionVariants>,
): void => {
  const action = mixer.clipAction(clip);
  const loop = isAshfoxLoopClip(clip);
  applyAshfoxLoop(action, loop);
  const dur = clip.duration;
  const t =
    loop && dur > 0 ? ((timeSeconds % dur) + dur) % dur : Math.max(0, Math.min(timeSeconds, dur));
  action.reset();
  action.play();
  mixer.setTime(t);
  resetUnanimatedExpressionVariants(variants, clipAnimatedScaleNodeNames(clip));
};

const reviveRaster = (raster: TexturePbrMapRaster | undefined): TexturePbrMapRaster | undefined => {
  if (!raster || raster.rgba instanceof Uint8Array) return raster;
  return {
    ...raster,
    rgba: reviveTransportBytes(raster.rgba, raster.width * raster.height * 4),
  };
};

const revivePbr = (pbr: TexturePbrMaterial | undefined): TexturePbrMaterial | undefined => {
  if (!pbr) return undefined;
  const baseColor = reviveRaster(pbr.baseColor);
  const metallicRoughness = reviveRaster(pbr.metallicRoughness);
  const normal = reviveRaster(pbr.normal);
  if (
    baseColor === pbr.baseColor &&
    metallicRoughness === pbr.metallicRoughness &&
    normal === pbr.normal
  ) {
    return pbr;
  }
  return {
    ...pbr,
    ...(baseColor ? { baseColor } : {}),
    ...(metallicRoughness ? { metallicRoughness } : {}),
    ...(normal ? { normal } : {}),
  };
};

const reviveTexture = (texture: TextureAsset): TextureAsset => {
  const pbr = revivePbr(texture.pbr);
  return pbr === texture.pbr ? texture : { ...texture, pbr };
};

const reviveTransportDocument = (document: ProjectDocument): ProjectDocument => {
  let changed = false;
  const textures: Record<string, TextureAsset> = {};
  for (const [id, tex] of Object.entries(document.textures)) {
    const revived = reviveTexture(tex);
    if (revived !== tex) changed = true;
    textures[id] = revived;
  }
  return changed ? { ...document, textures } : document;
};

/**
 * Revives wire-transported raster byte buffers on `document` and compiles it to canonical `.glb`.
 */
export const compileRenderModelGlb = async (
  document: ProjectDocument,
  options: Pick<LoadModelGlbOptions, 'preservePartNodes'> = {},
): Promise<Uint8Array> =>
  compileModelGlbBytes(reviveTransportDocument(document), {
    includeLods: false,
    preservePartNodes: options.preservePartNodes,
  });

/**
 * Compiles `document` through canonical `.glb` (`compileModelGlbBytes` -> `GLTFLoader` ->
 * `prepareAshfoxScene`), applies optional debug overlays, and drives clips via `THREE.AnimationMixer`.
 */
export const loadModelGlbScene = async (
  document: ProjectDocument,
  options: LoadModelGlbOptions = {},
): Promise<GlbModelHandle> => {
  const resolvedDoc = reviveTransportDocument(document);
  const glbBytes = await compileModelGlbBytes(resolvedDoc, {
    includeLods: false,
    preservePartNodes: options.preservePartNodes,
  });
  const gltf = await parseGlbBuffer(glbBytes);
  prepareAshfoxScene(gltf.scene);
  const voxelScale = options.voxelScale !== false;
  const root = new THREE.Group();
  root.name = 'ashfoxGlbModelRoot';
  if (voxelScale) gltf.scene.scale.setScalar(VOXEL_UNITS_PER_METER);
  root.add(gltf.scene);

  const rests = captureRestTransforms(gltf.scene);
  const variants = collectGltfExpressionVariants(gltf.scene);
  resetGltfExpressionVariants(variants);
  const overlay = decorateAshfoxSceneOverlay(gltf.scene, {
    document: resolvedDoc,
    showSkeleton: options.showSkeleton,
    showTextures: options.showTextures,
    showWireframe: options.showWireframe,
    untexturedColor: options.untexturedColor,
    helperScale: voxelScale ? 1 / VOXEL_UNITS_PER_METER : 1,
  });
  const objectsByAshfoxId = indexObjectsByAshfoxId(gltf.scene);
  const mixer = new THREE.AnimationMixer(gltf.scene);
  const clipsByKey = indexClips(resolvedDoc, gltf.animations);
  root.updateMatrixWorld(true);

  return {
    root,
    gltfRoot: gltf.scene,
    selectable: overlay.selectable,
    objectsByAshfoxId,
    clips: gltf.animations,
    poseAt: (clipIdOrName, timeSeconds) => {
      mixer.stopAllAction();
      restoreRestTransforms(rests);
      resetGltfExpressionVariants(variants);
      const clip = clipIdOrName ? clipsByKey.get(clipIdOrName) : undefined;
      if (clip) evaluateClipPose(mixer, clip, timeSeconds, variants);
      root.updateMatrixWorld(true);
    },
    dispose: () => {
      mixer.stopAllAction();
      mixer.uncacheRoot(gltf.scene);
      overlay.dispose();
      disposeSceneTree(gltf.scene);
    },
  };
};
