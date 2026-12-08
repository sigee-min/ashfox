import { compareText } from '@ashfox/internal-contracts';
import type { CompiledAnchor, HooksDocument } from '../../../hooks/contract';
import {
  isArmorPieceMetaSchema,
  type ModelArmorMeta,
  type ModelRigMeta,
} from '../../../hooks/armor/contract';
import { extractEulerDegrees } from '../../../hooks/transform';
import type { RigSocketAuthoringTelemetry } from '../../../model/telemetry';
import { isIdentityRotation } from '../../../math/vec3';
import { quatFromMat4 } from '../../../animation/quat';
import type { GltfDocument, GltfNode } from './contract';
import { invertAffineMat4, multiplyMat4, trsMat4, type Mat4 } from './mesh/transform';
import { quaternionFromEuler } from './spatial';

export interface BoneLocalPose {
  readonly translation: [number, number, number];
  readonly rotation?: [number, number, number, number];
}

/**
 * The one bone-local pose rule for hook nodes (anchors and hitzones): a model-space
 * meter pose is re-expressed as `inverse(boneWorld) * world`. Without a bone the pose
 * is placed at the scene root with the export offset.
 */
export const localPoseUnderBone = (
  worldPos: readonly [number, number, number],
  worldRot: readonly [number, number, number, number] | undefined,
  offset: readonly [number, number, number],
  boneWorldMat: Mat4 | undefined,
): BoneLocalPose => {
  if (!boneWorldMat) {
    return {
      translation: [worldPos[0] + offset[0], worldPos[1] + offset[1], worldPos[2] + offset[2]],
      ...(worldRot ? { rotation: [worldRot[0], worldRot[1], worldRot[2], worldRot[3]] } : {}),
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

export const attachNodeChild = (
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

export const isHumanoidRig = (boneMap: ReadonlyMap<string, number>): boolean =>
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
          bone: boneName,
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

export const collectAutoHumanoidAnchors = (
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

const buildRigSocketEmptyNode = (
  socket: RigSocketAuthoringTelemetry,
  boneWorldMat: Mat4 | undefined,
  unitScale: number,
  offset: readonly [number, number, number],
): { readonly node: GltfNode; readonly worldRotDeg: readonly [number, number, number] } => {
  const localPos: [number, number, number] = [
    socket.origin[0] * unitScale,
    socket.origin[1] * unitScale,
    socket.origin[2] * unitScale,
  ];
  const localRotDeg = extractEulerDegrees([
    socket.xAxis ?? [1, 0, 0],
    socket.upAxis ?? [0, 1, 0],
    socket.zAxis ?? [0, 0, 1],
  ]);
  const localQuat = isIdentityRotation(localRotDeg) ? undefined : quaternionFromEuler(localRotDeg);
  const worldMat = boneWorldMat
    ? multiplyMat4(boneWorldMat, trsMat4(localPos, localQuat ?? [0, 0, 0, 1], [1, 1, 1]))
    : undefined;
  const pose = worldMat
    ? localPoseUnderBone(
        [worldMat[12]!, worldMat[13]!, worldMat[14]!],
        quatFromMat4(worldMat),
        offset,
        boneWorldMat,
      )
    : localPoseUnderBone(localPos, localQuat, offset, undefined);
  const hasPos = pose.translation.some((v) => Math.abs(v) > 1e-6);
  return {
    worldRotDeg: localRotDeg,
    node: {
      name: `anchor_${socket.id}`,
      ...(hasPos ? { translation: pose.translation } : {}),
      ...(pose.rotation ? { rotation: pose.rotation } : {}),
      extras: {
        ashfox: {
          hook: {
            kind: 'anchor',
            id: socket.id,
            schema: 'rig.socket',
            bone: socket.jointId,
            normal: [0, 1, 0],
            props: { contract: socket.contract },
          },
        },
      },
    },
  };
};

export const collectRigSocketAnchors = (
  nodes: GltfNode[],
  scenes: GltfDocument['scenes'],
  boneMap: ReadonlyMap<string, number>,
  worldMats: readonly Mat4[],
  rigSockets: readonly RigSocketAuthoringTelemetry[],
  unitScale: number,
  offset: readonly [number, number, number],
): readonly CompiledAnchor[] => {
  const existing = new Set(nodes.map((n) => n.name).filter((n): n is string => Boolean(n)));
  const added: CompiledAnchor[] = [];
  for (const socket of rigSockets) {
    if (existing.has(`anchor_${socket.id}`)) continue;
    const boneIdx = boneMap.get(socket.jointId);
    if (boneIdx === undefined) continue;
    const built = buildRigSocketEmptyNode(socket, worldMats[boneIdx], unitScale, offset);
    attachNodeChild(nodes, scenes, boneIdx, nodes.push(built.node) - 1);
    existing.add(`anchor_${socket.id}`);
    added.push({
      id: socket.id,
      schema: 'rig.socket',
      position: computeAutoAnchorPos(worldMats[boneIdx], socket.origin, unitScale, offset),
      normal: [0, 1, 0],
      rotation: built.worldRotDeg,
      space: '3d',
      parent: { kind: 'bone', id: socket.jointId },
      bone: socket.jointId,
      props: { contract: socket.contract },
    });
  }
  return added;
};

export const ensureArmorMountAnchor = (
  nodes: GltfNode[],
  scenes: GltfDocument['scenes'],
  boneMap: ReadonlyMap<string, number>,
  worldMats: readonly Mat4[],
  unitScale: number,
  offset: readonly [number, number, number],
  needsMount: boolean,
): readonly CompiledAnchor[] => {
  if (!needsMount || nodes.some((n) => n.name === 'anchor_mount')) return [];
  const rootIdx = boneMap.get('root');
  if (rootIdx === undefined) return [];
  const node: GltfNode = {
    name: 'anchor_mount',
    extras: {
      ashfox: {
        hook: {
          kind: 'anchor',
          id: 'mount',
          schema: 'rig.anchor',
          bone: 'root',
          normal: [0, 1, 0],
          props: {},
        },
      },
    },
  };
  attachNodeChild(nodes, scenes, rootIdx, nodes.push(node) - 1);
  return [
    {
      id: 'mount',
      schema: 'rig.anchor',
      position: computeAutoAnchorPos(worldMats[rootIdx], [0, 0, 0], unitScale, offset),
      normal: [0, 1, 0],
      rotation: [0, 0, 0],
      space: '3d',
      parent: { kind: 'bone', id: 'root' },
      bone: 'root',
      props: {},
    },
  ];
};

export const resolveArmorExtras = (
  hooks: HooksDocument | undefined,
): ModelArmorMeta | undefined => {
  const meta = hooks?.meta.find((m) => !m.target && isArmorPieceMetaSchema(m.schema));
  if (!meta) return undefined;
  const rig = typeof meta.props.rig === 'string' ? meta.props.rig : '';
  const slot = typeof meta.props.slot === 'string' ? meta.props.slot : '';
  const clearanceU = meta.props.clearance_u;
  if (!rig || !slot || typeof clearanceU !== 'number' || !Number.isFinite(clearanceU)) {
    return undefined;
  }
  const setId = typeof meta.props.set_id === 'string' && meta.props.set_id ? meta.props.set_id : '';
  return { rig, slot, clearanceU, ...(setId ? { setId } : {}) };
};

export const resolveRigExtras = (
  rigContract: string | undefined,
  rigSockets: readonly RigSocketAuthoringTelemetry[] | undefined,
  finalHooks: HooksDocument | undefined,
): ModelRigMeta | undefined => {
  if (!rigContract) return undefined;
  const slotSet = new Set<string>();
  for (const s of rigSockets ?? []) slotSet.add(s.id);
  for (const a of finalHooks?.anchors ?? []) {
    if (a.schema === 'rig.socket') slotSet.add(a.id);
  }
  return { contract: rigContract, slots: [...slotSet].sort(compareText) };
};
