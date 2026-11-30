import { compareText } from '@ashfox/internal-contracts';
import { dot3 } from '../math/vec3';
import type { CompiledModel } from '../model/compiled';
import type { BoneNode, SceneNode } from '../model/scene';
import type { AssetAuthoringTelemetry } from '../model/telemetry';
import { boneIsOrDescendsFrom, pointDistanceToObb } from './anatomy';
import type { AuditGateResult } from './contract';
import type { AuditObb, AuditSceneGeometry } from './geometry';
import {
  buildChannelLookup,
  collectClipSampleTimes,
  poseBonesAt,
  rotateVec,
  transformObb,
  type PosedTransform,
} from './poseObb';
import { obbPenetrationDepth } from './silhouette';

const SOCKET_TAG_PREFIX = 'socket:';
const HANDHELD_PORTS = new Set(['grip', 'mount', 'off_hand']);
const HANDHELD_PARENT_RE =
  /(?:^|[/_])(?:weapon|weapon_mount|hand_l|hand_r|left_hand|right_hand|left_forearm|right_forearm)$/i;
const HANDHELD_PORT_RE =
  /(?:hand|grip|weapon|gun|bow|smg|rifle|staff|wand|blade|sword|bomb|shield)/i;
const NON_HANDHELD_PORT_RE = /(?:head|cape|hair|chest|paul|boot|leg|wing|tail|back|core|pylon)/i;
const HANDLE_PART_RE =
  /(?:^|[/_])(?:grip|pistol_grip|hilt|handle|grip_wrap|handle_stem|grip_bar|staff)(?:$|[/_])/i;
const CORE_BODY_RE =
  /(?:^|[/_])(?:root|pelvis|spine|chest|neck|torso|head|left_leg|right_leg|left_shin|right_shin|left_foot|right_foot|chest_plate|gob_head|ponytail)(?:$|[/_])/i;
const ARM_OR_HOLD_RE =
  /(?:^|[/_])(?:left_arm|right_arm|left_forearm|right_forearm|left_hand|right_hand|arm_l|arm_r|hand_l|hand_r|weapon|weapon_mount|mag|bolt|paul_l|paul_r|shield|buckler)(?:$|[/_])/i;

interface HandheldSocket {
  readonly bone: BoneNode;
  readonly fromPort: string;
  readonly toPort: string;
}

const parseSocketTag = (
  bone: BoneNode,
): { readonly fromPort: string; readonly toPort: string } | null => {
  const tag = bone.tags?.find((t) => t.startsWith(SOCKET_TAG_PREFIX));
  if (!tag) return null;
  const body = tag.slice(SOCKET_TAG_PREFIX.length);
  const arrow = body.indexOf('->');
  if (arrow <= 0) return null;
  return { fromPort: body.slice(0, arrow), toPort: body.slice(arrow + 2) };
};

const isHandheldSocket = (
  bone: BoneNode,
  socketByBone: ReadonlyMap<string, { readonly fromPort: string; readonly toPort: string }>,
): HandheldSocket | null => {
  const parsed = socketByBone.get(bone.id) ?? parseSocketTag(bone);
  if (!parsed || !HANDHELD_PORTS.has(parsed.toPort)) return null;
  if (NON_HANDHELD_PORT_RE.test(parsed.fromPort)) return null;
  const parentMatch = bone.parentId !== null && HANDHELD_PARENT_RE.test(bone.parentId);
  if (!parentMatch && !HANDHELD_PORT_RE.test(parsed.fromPort)) return null;
  return { bone, fromPort: parsed.fromPort, toPort: parsed.toPort };
};

const collectHandheldSockets = (
  nodes: Readonly<Record<string, SceneNode>>,
  rawTelemetry?: AssetAuthoringTelemetry,
): readonly HandheldSocket[] => {
  const socketByBone = new Map(
    (rawTelemetry?.sockets ?? []).map((s) => [
      s.boneId,
      { fromPort: s.fromPort, toPort: s.toPort },
    ]),
  );
  return Object.values(nodes)
    .filter((n): n is BoneNode => n.kind === 'bone')
    .map((bone) => isHandheldSocket(bone, socketByBone))
    .filter((item): item is HandheldSocket => item !== null)
    .sort((a, b) => compareText(a.bone.id, b.bone.id));
};

const resolveHandOwnerId = (
  bone: BoneNode,
  nodes: Readonly<Record<string, SceneNode>>,
  solids: readonly AuditObb[],
): string | null => {
  let cur = bone.parentId;
  while (cur !== null) {
    if (solids.some((s) => s.parentId === cur)) return cur;
    const parent = nodes[cur];
    if (!parent || parent.kind !== 'bone') break;
    cur = parent.parentId;
  }
  return null;
};

const checkHandleAndHandAlignment = (
  socket: HandheldSocket,
  nodes: Readonly<Record<string, SceneNode>>,
  solids: readonly AuditObb[],
  boneParents: ReadonlyMap<string, string | null> | undefined,
  restWorld: ReadonlyMap<string, PosedTransform>,
): string | null => {
  const { bone } = socket;
  const weaponSolids = solids.filter((s) => boneIsOrDescendsFrom(s.parentId, bone.id, boneParents));
  if (weaponSolids.length === 0) return null;
  const socketPos = restWorld.get(bone.id)?.pos ?? bone.transform.pivot;
  const handleSolids = weaponSolids.filter((s) => HANDLE_PART_RE.test(s.nodeId));
  const targetSolids = handleSolids.length > 0 ? handleSolids : weaponSolids;
  const minHandleDist = Math.min(...targetSolids.map((s) => pointDistanceToObb(socketPos, s)));
  if (minHandleDist > 0.35) {
    return `${bone.id}: grip origin is ${minHandleDist.toFixed(2)}u from handle solid (max 0.35u).`;
  }
  const handOwner = resolveHandOwnerId(bone, nodes, solids);
  if (handOwner !== null) {
    const handSolids = solids.filter((s) => s.parentId === handOwner);
    const minHandDist = Math.min(...handSolids.map((s) => pointDistanceToObb(socketPos, s)));
    if (minHandDist > 0.75) {
      return `${bone.id}: socket origin is ${minHandDist.toFixed(2)}u from hand solid "${handOwner}" (max 0.75u).`;
    }
  }
  const childPose = restWorld.get(bone.id);
  const parentPose = bone.parentId ? restWorld.get(bone.parentId) : undefined;
  if (childPose && parentPose) {
    const upAlign = dot3(
      rotateVec(childPose.quat, [0, 1, 0]),
      rotateVec(parentPose.quat, [0, 1, 0]),
    );
    if (upAlign < 0.5) {
      return `${bone.id}: handheld socket dorsal +Y is rolled sideways relative to hand (${upAlign.toFixed(2)} < 0.50).`;
    }
  }
  return null;
};

const isCoreBodySolid = (
  obb: AuditObb,
  weaponRootIds: ReadonlySet<string>,
  boneParents: ReadonlyMap<string, string | null> | undefined,
): boolean => {
  if (obb.parentId === null) return false;
  for (const id of weaponRootIds) {
    if (boneIsOrDescendsFrom(obb.parentId, id, boneParents)) return false;
  }
  if (
    boneIsOrDescendsFrom(obb.parentId, 'mag', boneParents) ||
    boneIsOrDescendsFrom(obb.parentId, 'bolt', boneParents)
  ) {
    return false;
  }
  return CORE_BODY_RE.test(obb.parentId) && !ARM_OR_HOLD_RE.test(obb.parentId);
};

const worstPoseClearanceViolation = (
  label: string,
  weaponObbs: readonly AuditObb[],
  bodyObbs: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
  posedWorld: ReadonlyMap<string, PosedTransform>,
  maxAllowed: number,
): string | null => {
  const posedBody = bodyObbs.map((b) => transformObb(b, restWorld, posedWorld));
  for (const w of weaponObbs) {
    const pw = transformObb(w, restWorld, posedWorld);
    for (const b of posedBody) {
      const depth = obbPenetrationDepth(pw, b);
      if (depth > maxAllowed) {
        return `${w.nodeId} pierces ${b.nodeId} by ${depth.toFixed(2)}u at ${label} (max ${maxAllowed.toFixed(2)}u).`;
      }
    }
  }
  return null;
};

const checkWeaponBodyClearance = (
  model: CompiledModel,
  sockets: readonly HandheldSocket[],
  solids: readonly AuditObb[],
  boneParents: ReadonlyMap<string, string | null> | undefined,
  restWorld: ReadonlyMap<string, PosedTransform>,
): string | null => {
  const weaponRootIds = new Set(sockets.map((s) => s.bone.id));
  const weaponObbs = solids.filter((s) =>
    [...weaponRootIds].some((id) => boneIsOrDescendsFrom(s.parentId, id, boneParents)),
  );
  const bodyObbs = solids.filter((s) => isCoreBodySolid(s, weaponRootIds, boneParents));
  if (weaponObbs.length === 0 || bodyObbs.length === 0) return null;
  const restHit = worstPoseClearanceViolation(
    'rest',
    weaponObbs,
    bodyObbs,
    restWorld,
    restWorld,
    0.45,
  );
  if (restHit) return restHit;
  for (const clip of Object.values(model.animations)) {
    const chMap = buildChannelLookup(clip);
    for (const t of collectClipSampleTimes(clip)) {
      const posed = poseBonesAt(model.scene.nodes, chMap, t);
      const hit = worstPoseClearanceViolation(
        `${clip.name}@${t.toFixed(2)}s`,
        weaponObbs,
        bodyObbs,
        restWorld,
        posed,
        1.0,
      );
      if (hit) return hit;
    }
  }
  return null;
};

/** Verify handheld grip/mount socket origins intersect handle solids and clear core body in rest & motion. */
export const evaluateHandheldGripGate = (
  model: CompiledModel | undefined,
  scene: AuditSceneGeometry,
  rawTelemetry?: AssetAuthoringTelemetry,
): AuditGateResult => {
  if (!model) {
    return {
      id: 'handheld_grip_alignment',
      passed: true,
      message: 'Handheld grip alignment skipped (no compiled model metadata).',
      targets: [],
      fix: '',
    };
  }
  const sockets = collectHandheldSockets(model.scene.nodes, rawTelemetry);
  if (sockets.length === 0) {
    return {
      id: 'handheld_grip_alignment',
      passed: true,
      message: 'No handheld weapon/item sockets declared.',
      targets: [],
      fix: '',
    };
  }
  const solids = scene.obbs.filter((o) => !o.isPlane);
  const restWorld = poseBonesAt(model.scene.nodes, new Map(), 0);
  const issues: string[] = [];
  for (const socket of sockets) {
    const alignIssue = checkHandleAndHandAlignment(
      socket,
      model.scene.nodes,
      solids,
      scene.boneParents,
      restWorld,
    );
    if (alignIssue) issues.push(alignIssue);
  }
  const clearanceIssue = checkWeaponBodyClearance(
    model,
    sockets,
    solids,
    scene.boneParents,
    restWorld,
  );
  if (clearanceIssue) issues.push(clearanceIssue);
  const passed = issues.length === 0;
  return {
    id: 'handheld_grip_alignment',
    passed,
    message: passed
      ? `${sockets.length} handheld socket(s) align with handle geometry and clear core body.`
      : issues[0]!,
    targets: issues.slice(0, 6),
    fix: 'Center handheld weapon grip at (0u,0u,0u) with -Z forward and +Y up, align hand socket to palm center, and keep weapon clear of torso/head in rest and motion.',
  };
};
