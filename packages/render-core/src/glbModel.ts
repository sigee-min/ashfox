import * as THREE from 'three';
import {
  compileModelGlbBytes,
  publishReadonly,
  type CompileModelGlbOptions,
  type ProjectDocument,
  type TextureAsset,
} from '@ashfox/engine-core';

type TexturePbrMaterial = NonNullable<TextureAsset['pbr']>;
type TexturePbrMapRaster = NonNullable<TexturePbrMaterial['baseColor']>;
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

type LoadModelGlbOptions = ModelGlbCompileOptions & ModelGlbSceneOptions;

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

const indexObjectsByAshfoxId = (root: THREE.Object3D): Map<string, THREE.Object3D> => {
  const map = new Map<string, THREE.Object3D>();
  root.traverse((obj) => {
    const id = obj.userData?.ashfoxId;
    if (typeof id === 'string' && id.length > 0 && !map.has(id)) map.set(id, obj);
  });
  return map;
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
    rgba: publishReadonly(reviveTransportBytes(raster.rgba, raster.width * raster.height * 4)),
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

const compileResolvedModelGlb = (
  document: ProjectDocument,
  options: ModelGlbCompileOptions,
): Promise<Uint8Array> =>
  compileModelGlbBytes(document, {
    includeLods: false,
    preservePartNodes: options.preservePartNodes,
    ...options.glbMeta,
  });

/**
 * Revives wire-transported raster byte buffers on `document` and compiles it to canonical `.glb`.
 */
export const compileRenderModelGlb = async (
  document: ProjectDocument,
  { preservePartNodes }: Pick<ModelGlbCompileOptions, 'preservePartNodes'> = {},
): Promise<Uint8Array> =>
  compileResolvedModelGlb(reviveTransportDocument(document), { preservePartNodes });

const loadEquipmentGlbBytes = async (input: ModelEquipmentInput): Promise<Uint8Array> =>
  input.kind === 'glb'
    ? reviveTransportBytes(input.bytes)
    : compileModelGlbBytes(reviveTransportDocument(input.document), {
        includeLods: false,
        ...input.glbMeta,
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
      const pieceGltf = await parseGlbBytes(await loadEquipmentGlbBytes(source));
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

const mountEquipmentOrDispose = async (
  scene: THREE.Object3D,
  equipment: Readonly<Record<string, ModelEquipmentInput>> | undefined,
): Promise<void> => {
  if (!equipment) return;
  try {
    await mountModelEquipment(scene, equipment);
  } catch (err) {
    disposeGlbTree(scene);
    throw err;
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
  await mountEquipmentOrDispose(gltf.scene, options.equipment);

  const overlay = decorateAshfoxSceneOverlay(gltf.scene, {
    document,
    showSkeleton: options.showSkeleton,
    showTextures: options.showTextures,
    showWireframe: options.showWireframe,
    untexturedColor: options.untexturedColor,
    helperScale: voxelScale ? 1 / VOXEL_UNITS_PER_METER : 1,
  });
  const objectsByAshfoxId = indexObjectsByAshfoxId(gltf.scene);
  const mixer = new THREE.AnimationMixer(gltf.scene);
  const clipsByKey = indexClips(document, gltf.animations);
  root.updateMatrixWorld(true);

  return {
    root,
    gltfRoot: gltf.scene,
    look: glbLook(gltf),
    selectable: overlay.selectable,
    objectsByAshfoxId,
    clips: gltf.animations,
    poseAt: (clipIdOrName, timeSeconds) => {
      mixer.stopAllAction();
      restoreNodeRests(rests);
      resetGltfExpressionVariants(variants);
      const clip = clipIdOrName ? clipsByKey.get(clipIdOrName) : undefined;
      if (clip) evaluateClipPose(mixer, clip, timeSeconds, variants);
      root.updateMatrixWorld(true);
    },
    dispose: () => {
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
  const glbBytes = await compileResolvedModelGlb(resolvedDoc, options);
  return (sceneOptions) => loadCompiledModelScene(resolvedDoc, glbBytes, sceneOptions);
};

/** Builds one canonical GLB scene with optional equipment and presentation overlays. */
export const loadModelGlbScene = async (
  document: ProjectDocument,
  options: LoadModelGlbOptions = {},
): Promise<GlbModelHandle> => {
  const load = await compileModelGlbScene(document, options);
  return load(options);
};
