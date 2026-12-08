import type { CompiledAnchor, HooksDocument } from '../../../hooks/contract';
import {
  ARMOR_PIECE_RIG_NAME,
  type ModelArmorMeta,
  type ModelRigMeta,
} from '../../../hooks/armor/contract';
import { emptyHooksDocument } from '../../../hooks/resolve';
import type { ModelHitZone } from '../../../model/hitzone';
import type { RigSocketAuthoringTelemetry } from '../../../model/telemetry';
import { isIdentityRotation } from '../../../math/vec3';
import type { GltfDocument, GltfNode } from './contract';
import { identityMat4, multiplyMat4, trsMat4, type Mat4 } from './mesh/transform';
import { quaternionFromEuler } from './spatial';
import {
  attachNodeChild,
  collectAutoHumanoidAnchors,
  collectRigSocketAnchors,
  ensureArmorMountAnchor,
  isHumanoidRig,
  localPoseUnderBone,
  resolveArmorExtras,
  resolveRigExtras,
  type BoneLocalPose,
} from './hooksRigEmit';

interface AppendHooksGltfOptions {
  readonly unitScale: number;
  readonly offset?: readonly [number, number, number];
  readonly rigContract?: string;
  readonly rigSockets?: readonly RigSocketAuthoringTelemetry[];
}

const buildBoneIndexMap = (nodes: readonly GltfNode[]): ReadonlyMap<string, number> => {
  const byId = new Map<string, number>();
  nodes.forEach((node, index) => {
    const id = node.extras?.ashfoxId;
    if (node.extras?.ashfoxKind === undefined || node.extras.ashfoxKind === 'bone') {
      if (id) byId.set(id, index);
      if (node.name && !byId.has(node.name)) byId.set(node.name, index);
    }
  });
  return byId;
};

const computeWorldMatrices = (nodes: readonly GltfNode[], roots: readonly number[]): Mat4[] => {
  const world: Mat4[] = nodes.map(() => identityMat4());
  const stack: { idx: number; parent: Mat4 }[] = roots.map((idx) => ({
    idx,
    parent: identityMat4(),
  }));
  while (stack.length > 0) {
    const { idx, parent } = stack.pop()!;
    const node = nodes[idx];
    if (!node) continue;
    const local = trsMat4(
      node.translation ?? [0, 0, 0],
      node.rotation ?? [0, 0, 0, 1],
      node.scale ?? [1, 1, 1],
    );
    const mat = multiplyMat4(parent, local);
    world[idx] = mat;
    for (const child of node.children ?? []) stack.push({ idx: child, parent: mat });
  }
  return world;
};

const localPoseForAnchor = (
  anchor: CompiledAnchor,
  unitScale: number,
  offset: readonly [number, number, number],
  boneWorldMat: Mat4 | undefined,
): BoneLocalPose => {
  const worldRot: [number, number, number] = [
    anchor.rotation[0],
    anchor.rotation[1],
    anchor.rotation[2],
  ];
  return localPoseUnderBone(
    [
      anchor.position[0] * unitScale,
      anchor.position[1] * unitScale,
      anchor.position[2] * unitScale,
    ],
    isIdentityRotation(worldRot) ? undefined : quaternionFromEuler(worldRot),
    offset,
    boneWorldMat,
  );
};

const createAnchorEmptyNode = (
  anchor: CompiledAnchor,
  unitScale: number,
  offset: readonly [number, number, number],
  boneWorldMat: Mat4 | undefined,
): GltfNode => {
  const pose = localPoseForAnchor(anchor, unitScale, offset, boneWorldMat);
  const hasTranslation = pose.translation.some((v) => Math.abs(v) > 1e-6);
  return {
    name: `anchor_${anchor.id}`,
    ...(hasTranslation ? { translation: pose.translation } : {}),
    ...(pose.rotation ? { rotation: pose.rotation } : {}),
    extras: {
      ashfox: {
        hook: {
          kind: 'anchor',
          id: anchor.id,
          schema: anchor.schema,
          ...(anchor.bone ? { bone: anchor.bone } : {}),
          normal: anchor.normal,
          ...(anchor.mcBlock ? { mcBlock: anchor.mcBlock } : {}),
          props: anchor.props,
        },
      },
    },
  };
};

const resolveWeaponExtras = (
  hooks: HooksDocument | undefined,
  nodes: readonly GltfNode[],
): Readonly<Record<string, unknown>> | undefined => {
  const meta = hooks?.meta.find((m) => m.schema.endsWith('WeaponMeta') || m.id === 'weapon');
  if (!meta) return undefined;
  const hands = Number(meta.props.hands ?? 1);
  const hasOffhandGrip = nodes.some((n) => n.name === 'anchor_offhand_grip');
  return {
    ...meta.props,
    hands,
    twoHanded: hands >= 2 || hasOffhandGrip,
    hasOffhandGrip,
  };
};

interface RootAshfoxExtras {
  readonly hooks?: HooksDocument;
  readonly weapon?: Readonly<Record<string, unknown>>;
  readonly rig?: ModelRigMeta;
  readonly armor?: ModelArmorMeta;
}

const attachSceneAshfoxExtras = (
  scenes: GltfDocument['scenes'],
  rig: ModelRigMeta | undefined,
  armor: ModelArmorMeta | undefined,
): void => {
  if (!rig && !armor) return;
  const scene = scenes[0];
  if (!scene) return;
  scenes[0] = {
    ...scene,
    extras: {
      ...(scene.extras ?? {}),
      ashfox: {
        ...(scene.extras?.ashfox ?? {}),
        ...(rig ? { rig } : {}),
        ...(armor ? { armor } : {}),
      },
    },
  };
};

const attachRootHooksExtras = (
  nodes: GltfNode[],
  scenes: GltfDocument['scenes'],
  extra: RootAshfoxExtras,
): void => {
  if (!extra.hooks && !extra.rig && !extra.armor) return;
  const rootIdx = scenes[0]?.nodes[0];
  const rootNode = rootIdx !== undefined ? nodes[rootIdx] : undefined;
  if (!rootNode || rootIdx === undefined) return;
  nodes[rootIdx] = {
    ...rootNode,
    extras: {
      ...(rootNode.extras ?? {}),
      ashfox: {
        ...(rootNode.extras?.ashfox ?? {}),
        ...(extra.hooks ? { hooks: extra.hooks } : {}),
        ...(extra.weapon ? { weapon: extra.weapon } : {}),
        ...(extra.rig ? { rig: extra.rig } : {}),
        ...(extra.armor ? { armor: extra.armor } : {}),
      },
    },
  };
};

/**
 * Hitzone nodes carry the zone pose under their bone: the model-space center becomes
 * a bone-local translation and the rotation keeps the zone axis-aligned in model space
 * at rest, so `size` stays in model axes on rest-rotated bone chains.
 */
const createHitZoneEmptyNode = (
  hz: ModelHitZone,
  offset: readonly [number, number, number],
  boneWorldMat: Mat4 | undefined,
): GltfNode => {
  const pose = localPoseUnderBone(hz.center, undefined, offset, boneWorldMat);
  const hasPos = pose.translation.some((v) => Math.abs(v) > 1e-6);
  return {
    name: `hitzone_${hz.id}`,
    ...(hasPos ? { translation: pose.translation } : {}),
    ...(pose.rotation ? { rotation: pose.rotation } : {}),
    extras: {
      ashfox: {
        hitzone: {
          id: hz.id,
          bone: hz.bone,
          shape: hz.shape,
          multiplier: hz.multiplier,
          tag: hz.tag,
          ...(hz.size ? { size: [...hz.size] } : {}),
          ...(hz.radius !== undefined ? { radius: hz.radius } : {}),
          ...(hz.height !== undefined ? { height: hz.height } : {}),
        },
      },
    },
  };
};

const hasGlbHookItems = (hooks: HooksDocument | undefined): hooks is HooksDocument =>
  Boolean(
    hooks &&
    (hooks.schemas.length > 0 ||
      hooks.anchors.length > 0 ||
      hooks.volumes.length > 0 ||
      hooks.cues.length > 0 ||
      hooks.meta.length > 0 ||
      hooks.zones.length > 0 ||
      (hooks.colliders?.hitzones?.length ?? 0) > 0 ||
      hooks.damageState !== undefined),
  );

const mergeFinalHooks = (
  hooks: HooksDocument | undefined,
  autoAnchors: readonly CompiledAnchor[],
): HooksDocument | undefined => {
  if (autoAnchors.length === 0) return hooks;
  if (!hooks) return { ...emptyHooksDocument('asset'), anchors: autoAnchors };
  return { ...hooks, anchors: [...hooks.anchors, ...autoAnchors] };
};

const appendExplicitHookNodes = (
  nodes: GltfNode[],
  scenes: GltfDocument['scenes'],
  boneMap: ReadonlyMap<string, number>,
  worldMats: readonly Mat4[],
  hooks: HooksDocument | undefined,
  unitScale: number,
  offset: readonly [number, number, number],
): void => {
  for (const anchor of hooks?.anchors ?? []) {
    const boneIdx = anchor.bone ? boneMap.get(anchor.bone) : undefined;
    const node = createAnchorEmptyNode(
      anchor,
      unitScale,
      offset,
      boneIdx === undefined ? undefined : worldMats[boneIdx],
    );
    attachNodeChild(nodes, scenes, boneIdx, nodes.push(node) - 1);
  }
  for (const hz of hooks?.colliders?.hitzones ?? []) {
    const boneIdx = boneMap.get(hz.bone);
    const node = createHitZoneEmptyNode(
      hz,
      offset,
      boneIdx === undefined ? undefined : worldMats[boneIdx],
    );
    attachNodeChild(nodes, scenes, boneIdx, nodes.push(node) - 1);
  }
};

const mergeAshfoxHooksExtras = <T extends GltfDocument>(
  document: T,
  extra: RootAshfoxExtras,
): T['extras'] => {
  if (!extra.hooks && !extra.rig && !extra.armor) return document.extras;
  return {
    ...(document.extras ?? {}),
    ashfox: {
      ...(document.extras?.ashfox ?? {}),
      ...(extra.hooks ? { hooks: extra.hooks } : {}),
      ...(extra.weapon ? { weapon: extra.weapon } : {}),
      ...(extra.rig ? { rig: extra.rig } : {}),
      ...(extra.armor ? { armor: extra.armor } : {}),
    },
  };
};

/**
 * Append `anchor_<id>` Empty Nodes and canonical `extras.ashfox` metadata to a glTF document.
 * Emits all compiled `rigSockets` as bone-parented empty nodes, falling back to
 * `AUTO_HUMANOID_SOCKETS` only when `rigSockets` is absent.
 */
export const appendHooksToGltfDocument = <T extends GltfDocument>(
  document: T,
  hooks: HooksDocument | undefined,
  options: AppendHooksGltfOptions,
): T => {
  const boneMap = buildBoneIndexMap(document.nodes);
  const hasRigSockets = (options.rigSockets?.length ?? 0) > 0;
  const hasRigContract = Boolean(options.rigContract);
  if (!hasGlbHookItems(hooks) && !hasRigSockets && !hasRigContract && !isHumanoidRig(boneMap)) {
    return document;
  }
  const nodes = document.nodes.map((n) => ({
    ...n,
    ...(n.children ? { children: [...n.children] } : {}),
  }));
  const scenes = document.scenes.map((s) => ({ ...s, nodes: [...s.nodes] }));
  const worldMats = computeWorldMatrices(nodes, scenes[0]?.nodes ?? []);
  const offset = options.offset ?? [0, 0, 0];
  appendExplicitHookNodes(nodes, scenes, boneMap, worldMats, hooks, options.unitScale, offset);
  const existingHookAnchorIds = new Set((hooks?.anchors ?? []).map((a) => a.id));
  const socketAnchors =
    options.rigSockets !== undefined
      ? collectRigSocketAnchors(
          nodes,
          scenes,
          boneMap,
          worldMats,
          options.rigSockets,
          options.unitScale,
          offset,
          existingHookAnchorIds,
        )
      : collectAutoHumanoidAnchors(nodes, scenes, boneMap, worldMats, options.unitScale, offset);
  const armor = resolveArmorExtras(hooks);
  const mountAnchors = ensureArmorMountAnchor(
    nodes,
    scenes,
    boneMap,
    worldMats,
    options.unitScale,
    offset,
    armor !== undefined || options.rigContract === ARMOR_PIECE_RIG_NAME,
  );
  const finalHooks = mergeFinalHooks(hooks, [...socketAnchors, ...mountAnchors]);
  const weapon = resolveWeaponExtras(finalHooks, nodes);
  const rig = resolveRigExtras(options.rigContract, finalHooks);
  const rootExtras: RootAshfoxExtras = { hooks: finalHooks, weapon, rig, armor };
  attachSceneAshfoxExtras(scenes, rig, armor);
  attachRootHooksExtras(nodes, scenes, rootExtras);
  return {
    ...document,
    scenes,
    nodes,
    extras: mergeAshfoxHooksExtras(document, rootExtras),
  };
};
