import * as THREE from 'three';
import {
  compileModelGlbBytes,
  publishReadonly,
  type CompileModelGlbOptions,
  type ProjectDocument,
  type TextureAsset,
} from '@ashfox/engine-core';
import { reviveTransportBytes } from '@ashfox/internal-contracts';
import {
  collectGltfExpressionVariants,
  clipAnimatedScaleNodeNames,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
} from './expressionPose';
import { captureNodeRests, disposeGlbTree, parseGlbBytes, restoreNodeRests } from './glbLoad';
import {
  alignEquipNodeToMount,
  applyAshfoxLoop,
  collectAnchors,
  isAshfoxLoopClip,
  prepareAshfoxTemplate,
  readAshfoxArmorMeta,
  readAshfoxRigMeta,
  resolveSocketMount,
  validateEquipBinding,
} from '../../../packages/library/sdk/three/adapters/v185';
import { glbLook } from './viewportEnvironment';
import { decorateAshfoxSceneOverlay } from './sceneOverlay';

type TexturePbrMapRaster = NonNullable<NonNullable<TextureAsset['pbr']>['baseColor']>;
const VOXEL_UNITS_PER_METER = 16;

export type ModelEquipmentInput =
  | { readonly kind: 'glb'; readonly bytes: Uint8Array }
  | {
      readonly kind: 'document';
      readonly document: ProjectDocument;
      readonly glbMeta?: Pick<CompileModelGlbOptions, 'hooks' | 'rigContract' | 'rigSockets'>;
    };

export type ModelGlbMetaOptions = Pick<
  CompileModelGlbOptions,
  'hooks' | 'rigContract' | 'rigSockets' | 'look'
>;

interface ModelGlbCompileOptions {
  readonly preservePartNodes?: boolean;
  readonly glbMeta?: ModelGlbMetaOptions;
}

interface ModelGlbSceneOptions {
  readonly showSkeleton?: boolean;
  readonly showTextures?: boolean;
  readonly showWireframe?: boolean;
  readonly untexturedColor?: string;
  readonly voxelScale?: boolean;
  readonly equipment?: Readonly<Record<string, ModelEquipmentInput>>;
}

export interface GlbModelHandle {
  readonly look: import('../../../packages/library/sdk/spec/look').ResolvedLook | undefined;
  readonly root: THREE.Group;
  readonly gltfRoot: THREE.Group;
  readonly selectable: THREE.Object3D[];
  readonly objectsByAshfoxId: ReadonlyMap<string, THREE.Object3D>;
  readonly clips: readonly THREE.AnimationClip[];
  poseAt(clipIdOrName: string | null, timeSeconds: number): void;
  dispose(): void;
}

const reviveRaster = (raster: TexturePbrMapRaster | undefined): TexturePbrMapRaster | undefined =>
  !raster || raster.rgba instanceof Uint8Array
    ? raster
    : {
        ...raster,
        rgba: publishReadonly(reviveTransportBytes(raster.rgba, raster.width * raster.height * 4)),
      };

const reviveTransportDocument = (document: ProjectDocument): ProjectDocument => {
  let changed = false;
  const textures: Record<string, TextureAsset> = {};
  for (const [id, tex] of Object.entries(document.textures)) {
    const pbr = tex.pbr;
    if (pbr) {
      const baseColor = reviveRaster(pbr.baseColor);
      const metallicRoughness = reviveRaster(pbr.metallicRoughness);
      const normal = reviveRaster(pbr.normal);
      if (
        baseColor !== pbr.baseColor ||
        metallicRoughness !== pbr.metallicRoughness ||
        normal !== pbr.normal
      ) {
        changed = true;
        textures[id] = {
          ...tex,
          pbr: {
            ...pbr,
            ...(baseColor ? { baseColor } : {}),
            ...(metallicRoughness ? { metallicRoughness } : {}),
            ...(normal ? { normal } : {}),
          },
        };
        continue;
      }
    }
    textures[id] = tex;
  }
  return changed ? { ...document, textures } : document;
};

/**
 * Revives wire-transported raster byte buffers on `document` and compiles it to canonical `.glb`.
 */
export const compileRenderModelGlb = async (
  document: ProjectDocument,
  { preservePartNodes }: Pick<ModelGlbCompileOptions, 'preservePartNodes'> = {},
): Promise<Uint8Array> =>
  compileModelGlbBytes(reviveTransportDocument(document), {
    includeLods: false,
    preservePartNodes,
  });

const mountModelEquipment = async (
  hostScene: THREE.Object3D,
  equipment: Readonly<Record<string, ModelEquipmentInput>>,
): Promise<void> => {
  const entries = Object.entries(equipment).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return;
  const hostAnchors = collectAnchors(hostScene);
  const hostRig = readAshfoxRigMeta(hostScene);
  for (const [slot] of entries) resolveSocketMount(hostAnchors, slot);
  const staged: {
    readonly mount: THREE.Object3D;
    readonly scene: THREE.Object3D;
    readonly anchors: Record<string, THREE.Object3D>;
  }[] = [];
  try {
    for (const [slot, source] of entries) {
      const bytes =
        source.kind === 'glb'
          ? reviveTransportBytes(source.bytes)
          : await compileModelGlbBytes(reviveTransportDocument(source.document), {
              includeLods: false,
              ...source.glbMeta,
            });
      const pieceGltf = await parseGlbBytes(bytes);
      prepareAshfoxTemplate(pieceGltf.scene);
      const mount = hostAnchors[slot]!;
      const anchors = collectAnchors(pieceGltf.scene);
      staged.push({ mount, scene: pieceGltf.scene, anchors });
      validateEquipBinding(
        hostAnchors,
        hostRig,
        slot,
        readAshfoxArmorMeta(pieceGltf.scene, undefined, slot),
      );
    }
  } catch (err) {
    for (const item of staged) disposeGlbTree(item.scene);
    throw err;
  }
  for (const item of staged) {
    item.mount.add(item.scene);
    alignEquipNodeToMount(item.scene, item.anchors);
  }
};

const loadCompiledModelScene = async (
  document: ProjectDocument,
  glbBytes: Uint8Array,
  options: ModelGlbSceneOptions,
): Promise<GlbModelHandle> => {
  const gltf = await parseGlbBytes(glbBytes);
  prepareAshfoxTemplate(gltf.scene);
  const voxelScale = options.voxelScale !== false;
  const root = new THREE.Group();
  root.name = 'ashfoxGlbModelRoot';
  if (voxelScale) gltf.scene.scale.setScalar(VOXEL_UNITS_PER_METER);
  root.add(gltf.scene);
  const rests = captureNodeRests(gltf.scene);
  const variants = collectGltfExpressionVariants(gltf.scene);
  resetGltfExpressionVariants(variants);
  if (options.equipment) {
    try {
      await mountModelEquipment(gltf.scene, options.equipment);
    } catch (err) {
      disposeGlbTree(gltf.scene);
      throw err;
    }
  }
  const overlay = decorateAshfoxSceneOverlay(gltf.scene, {
    document,
    showSkeleton: options.showSkeleton,
    showTextures: options.showTextures,
    showWireframe: options.showWireframe,
    untexturedColor: options.untexturedColor,
    helperScale: voxelScale ? 1 / VOXEL_UNITS_PER_METER : 1,
  });
  const objectsByAshfoxId = new Map<string, THREE.Object3D>();
  gltf.scene.traverse((obj) => {
    const id = obj.userData?.ashfoxId;
    if (typeof id === 'string' && id.length > 0 && !objectsByAshfoxId.has(id))
      objectsByAshfoxId.set(id, obj);
  });
  const clipsByKey = new Map<string, THREE.AnimationClip>();
  for (const clip of gltf.animations) if (clip.name) clipsByKey.set(clip.name, clip);
  for (const anim of Object.values(document.animations)) {
    const match = clipsByKey.get(anim.name) ?? clipsByKey.get(anim.id);
    if (match) clipsByKey.set(anim.id, match);
  }
  const mixer = new THREE.AnimationMixer(gltf.scene);
  root.updateMatrixWorld(true);
  return {
    root,
    gltfRoot: gltf.scene,
    look: glbLook(gltf),
    selectable: overlay.selectable,
    objectsByAshfoxId,
    clips: gltf.animations,
    poseAt(clipIdOrName, timeSeconds) {
      mixer.stopAllAction();
      restoreNodeRests(rests);
      resetGltfExpressionVariants(variants);
      const clip = clipIdOrName ? clipsByKey.get(clipIdOrName) : undefined;
      if (clip) {
        const action = mixer.clipAction(clip);
        const loop = isAshfoxLoopClip(clip);
        applyAshfoxLoop(action, loop);
        const dur = clip.duration;
        action.reset();
        action.play();
        mixer.setTime(
          loop && dur > 0
            ? ((timeSeconds % dur) + dur) % dur
            : Math.max(0, Math.min(timeSeconds, dur)),
        );
        resetUnanimatedExpressionVariants(variants, clipAnimatedScaleNodeNames(clip));
      }
      root.updateMatrixWorld(true);
    },
    dispose() {
      mixer.stopAllAction();
      mixer.uncacheRoot(gltf.scene);
      overlay.dispose();
      disposeGlbTree(gltf.scene);
    },
  };
};

/** Compiles once and returns a loader that parses independent, disposable scene instances. */
export const compileModelGlbScene = async (
  document: ProjectDocument,
  options: ModelGlbCompileOptions = {},
): Promise<(options: ModelGlbSceneOptions) => Promise<GlbModelHandle>> => {
  const resolvedDoc = reviveTransportDocument(document);
  const glbBytes = await compileModelGlbBytes(resolvedDoc, {
    includeLods: false,
    preservePartNodes: options.preservePartNodes,
    ...options.glbMeta,
  });
  return (sceneOptions) => loadCompiledModelScene(resolvedDoc, glbBytes, sceneOptions);
};

/** Builds one canonical GLB scene with optional equipment and presentation overlays. */
export const loadModelGlbScene = async (
  document: ProjectDocument,
  options: ModelGlbCompileOptions & ModelGlbSceneOptions = {},
): Promise<GlbModelHandle> => (await compileModelGlbScene(document, options))(options);
