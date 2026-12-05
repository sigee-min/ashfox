import type { CompiledAnchor, HooksDocument } from '../../../hooks/contract';
import { emptyHooksDocument } from '../../../hooks/resolve';
import type { ModelHitZone } from '../../../model/hitzone';
import type { GltfDocument, GltfNode } from './contract';
import { isIdentityRotation } from '../../../math/vec3';
import { quatFromMat4 } from '../../../animation/quat';
import { identityMat4, invertAffineMat4, multiplyMat4, trsMat4, type Mat4 } from './mesh/transform';
import { quaternionFromEuler } from './spatial';

interface AppendHooksGltfOptions {
  readonly unitScale: number;
  readonly offset?: readonly [number, number, number];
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

interface BoneLocalPose {
  readonly translation: [number, number, number];
  readonly rotation?: [number, number, number, number];
}

/**
 * The one bone-local pose rule for hook nodes (anchors and hitzones): a model-space
 * meter pose is re-expressed as `inverse(boneWorld) * world`. Without a bone the pose
 * is placed at the scene root with the export offset.
 */
const localPoseUnderBone = (
  worldPos: readonly [number, number, number],
  worldRot: [number, number, number, number] | undefined,
  offset: readonly [number, number, number],
  boneWorldMat: Mat4 | undefined,
): BoneLocalPose => {
  if (!boneWorldMat) {
    return {
      translation: [worldPos[0] + offset[0], worldPos[1] + offset[1], worldPos[2] + offset[2]],
      ...(worldRot ? { rotation: worldRot } : {}),
    };
  }
  const worldMat = trsMat4(worldPos, worldRot ?? [0, 0, 0, 1], [1, 1, 1]);
  const localMat = multiplyMat4(invertAffineMat4(boneWorldMat), worldMat);
  const quat = quatFromMat4(localMat);
  const hasRot = Math.abs(quat[0]) + Math.abs(quat[1]) + Math.abs(quat[2]) > 1e-6;
  return {
    translation: [localMat[12]!, localMat[13]!, localMat[14]!],
    ...(hasRot ? { rotation: [quat[0], quat[1], quat[2], quat[3]] } : {}),
  };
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
          normal: anchor.normal,
          ...(anchor.mcBlock ? { mcBlock: anchor.mcBlock } : {}),
          props: anchor.props,
        },
      },
    },
  };
};

const attachNodeChild = (
  nodes: GltfNode[],
  scenes: GltfDocument['scenes'],
  parentIdx: number | undefined,
  childIdx: number,
): void => {
  if (parentIdx !== undefined && nodes[parentIdx]) {
    const parent = nodes[parentIdx]!;
    nodes[parentIdx] = { ...parent, children: [...(parent.children ?? []), childIdx] };
    return;
  }
  const primaryRoot = scenes[0]?.nodes[0];
  if (primaryRoot !== undefined && nodes[primaryRoot]) {
    const root = nodes[primaryRoot]!;
    nodes[primaryRoot] = { ...root, children: [...(root.children ?? []), childIdx] };
    return;
  }
  if (scenes[0]) scenes[0] = { ...scenes[0], nodes: [...scenes[0].nodes, childIdx] };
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

const attachRootHooksExtras = (
  nodes: GltfNode[],
  scenes: GltfDocument['scenes'],
  hooks: HooksDocument,
  weapon: Readonly<Record<string, unknown>> | undefined,
): void => {
  const rootIdx = scenes[0]?.nodes[0];
  const rootNode = rootIdx !== undefined ? nodes[rootIdx] : undefined;
  if (!rootNode || rootIdx === undefined) return;
  nodes[rootIdx] = {
    ...rootNode,
    extras: {
      ...(rootNode.extras ?? {}),
      ashfox: {
        ...(rootNode.extras?.ashfox ?? {}),
        hooks,
        ...(weapon ? { weapon } : {}),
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

interface AutoHumanoidSocketSpec {
  readonly id: string;
  readonly contract: string;
  readonly bones: readonly string[];
  readonly offsets: Readonly<Record<string, readonly [number, number, number]>>;
}

const AUTO_HUMANOID_SOCKETS: readonly AutoHumanoidSocketSpec[] = [
  {
    id: 'main_hand',
    contract: 'HandGrip',
    bones: ['weapon', 'right_hand'],
    offsets: { weapon: [0, 0, 0], right_hand: [0, -1.5, -1] },
  },
  {
    id: 'off_hand',
    contract: 'HandGrip',
    bones: ['left_hand'],
    offsets: { left_hand: [0, -1.5, -1] },
  },
  {
    id: 'back_mount',
    contract: 'CapeMount',
    bones: ['chest'],
    offsets: { chest: [0, 5.5, 2.2] },
  },
  {
    id: 'head_mount',
    contract: 'HeadMount',
    bones: ['head'],
    offsets: { head: [0, 7, 0] },
  },
];

const isHumanoidRig = (boneMap: ReadonlyMap<string, number>): boolean =>
  boneMap.has('right_hand') &&
  boneMap.has('left_hand') &&
  boneMap.has('chest') &&
  boneMap.has('head');

const buildAutoSocketEmptyNode = (
  spec: AutoHumanoidSocketSpec,
  boneName: string,
  unitScale: number,
): GltfNode => {
  const local = spec.offsets[boneName] ?? [0, 0, 0];
  const translation: [number, number, number] = [
    local[0] * unitScale,
    local[1] * unitScale,
    local[2] * unitScale,
  ];
  const hasPos = translation.some((v) => Math.abs(v) > 1e-6);
  return {
    name: `anchor_${spec.id}`,
    ...(hasPos ? { translation } : {}),
    extras: {
      ashfox: {
        hook: {
          kind: 'anchor',
          id: spec.id,
          schema: 'rig.socket',
          normal: [0, 1, 0],
          props: { contract: spec.contract },
        },
      },
    },
  };
};

const computeAutoAnchorPos = (
  mat: Mat4 | undefined,
  local: readonly [number, number, number],
  unitScale: number,
  offset: readonly [number, number, number],
): readonly [number, number, number] => {
  if (!mat) return local;
  const inv = unitScale > 0 ? 1 / unitScale : 1;
  return [
    (mat[12]! - offset[0]) * inv + local[0],
    (mat[13]! - offset[1]) * inv + local[1],
    (mat[14]! - offset[2]) * inv + local[2],
  ];
};

const collectAutoHumanoidAnchors = (
  nodes: GltfNode[],
  scenes: GltfDocument['scenes'],
  boneMap: ReadonlyMap<string, number>,
  worldMats: readonly Mat4[],
  unitScale: number,
  offset: readonly [number, number, number],
): readonly CompiledAnchor[] => {
  if (!isHumanoidRig(boneMap)) return [];
  const existing = new Set(nodes.map((n) => n.name).filter((n): n is string => Boolean(n)));
  const added: CompiledAnchor[] = [];
  for (const spec of AUTO_HUMANOID_SOCKETS) {
    if (existing.has(`anchor_${spec.id}`)) continue;
    const boneName = spec.bones.find((b) => boneMap.has(b));
    if (!boneName) continue;
    const boneIdx = boneMap.get(boneName)!;
    attachNodeChild(
      nodes,
      scenes,
      boneIdx,
      nodes.push(buildAutoSocketEmptyNode(spec, boneName, unitScale)) - 1,
    );
    existing.add(`anchor_${spec.id}`);
    const local = spec.offsets[boneName] ?? [0, 0, 0];
    added.push({
      id: spec.id,
      schema: 'rig.socket',
      position: computeAutoAnchorPos(worldMats[boneIdx], local, unitScale, offset),
      normal: [0, 1, 0],
      rotation: [0, 0, 0],
      space: '3d',
      parent: { kind: 'bone', id: boneName },
      bone: boneName,
      props: { contract: spec.contract },
    });
  }
  return added;
};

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
  finalHooks: HooksDocument | undefined,
  weapon: ReturnType<typeof resolveWeaponExtras>,
): T['extras'] => {
  if (!finalHooks) return document.extras;
  return {
    ...(document.extras ?? {}),
    ashfox: {
      ...(document.extras?.ashfox ?? {}),
      hooks: finalHooks,
      ...(weapon ? { weapon } : {}),
    },
  };
};

/**
 * Append `anchor_<id>` Empty Nodes and canonical `extras.ashfox.hooks` to a glTF document.
 * Auto-emits humanoid equipment sockets (`anchor_main_hand`, `anchor_off_hand`,
 * `anchor_back_mount`, `anchor_head_mount`) when missing on humanoid rigs.
 */
export const appendHooksToGltfDocument = <T extends GltfDocument>(
  document: T,
  hooks: HooksDocument | undefined,
  options: AppendHooksGltfOptions,
): T => {
  const nodes = document.nodes.map((n) => ({
    ...n,
    ...(n.children ? { children: [...n.children] } : {}),
  }));
  const boneMap = buildBoneIndexMap(nodes);
  if (!hasGlbHookItems(hooks) && !isHumanoidRig(boneMap)) return document;
  const scenes = document.scenes.map((s) => ({ ...s, nodes: [...s.nodes] }));
  const worldMats = computeWorldMatrices(nodes, scenes[0]?.nodes ?? []);
  const offset = options.offset ?? [0, 0, 0];
  appendExplicitHookNodes(nodes, scenes, boneMap, worldMats, hooks, options.unitScale, offset);
  const finalHooks = mergeFinalHooks(
    hooks,
    collectAutoHumanoidAnchors(nodes, scenes, boneMap, worldMats, options.unitScale, offset),
  );
  const weapon = resolveWeaponExtras(finalHooks, nodes);
  if (finalHooks) attachRootHooksExtras(nodes, scenes, finalHooks, weapon);
  return {
    ...document,
    scenes,
    nodes,
    extras: mergeAshfoxHooksExtras(document, finalHooks, weapon),
  };
};
