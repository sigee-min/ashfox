import { compareText } from '@ashfox/internal-contracts';
import { sampleComposedNumericTransformChannel } from '../animation/numericChannel';
import {
  IDENTITY_QUAT,
  conjugateQuat,
  mulQuat,
  quatFromEulerXyzDeg,
  slerpQuat,
} from '../animation/quat';
import type { Quat } from '../animation/contract';
import { add3, dot3, mul3, sub3 } from '../math/vec3';
import type { CompiledModel } from '../model/compiled';
import type { Vec3 } from '../model/identity';
import type { AnimationClip, TransformChannel } from '../model/motion';
import type { BoneNode, SceneNode } from '../model/scene';
import type { AssetAuthoringTelemetry } from '../model/telemetry';
import { boneIsOrDescendsFrom, pointDistanceToObb } from './anatomy';
import type { AuditGateResult } from './contract';
import type { AuditObb, AuditSceneGeometry } from './geometry';

const SOCKET_TAG_PREFIX = 'socket:';
const HANDHELD_PORTS = new Set(['grip', 'mount', 'off_hand']);
const HANDHELD_PARENT_RE = /(?:^|[/_])(?:weapon|weapon_mount|hand_l|hand_r|left_hand|right_hand)$/i;
const HANDHELD_PORT_RE =
  /(?:hand|grip|weapon|gun|bow|smg|rifle|staff|wand|blade|sword|bomb|shield)/i;
const NON_HANDHELD_PORT_RE = /(?:head|cape|hair|chest|paul|boot|leg|wing|tail|back|core|pylon)/i;
const HANDLE_PART_RE =
  /(?:^|[/_])(?:grip|pistol_grip|hilt|handle|grip_wrap|handle_stem|grip_bar|staff)(?:$|[/_])/i;
const CORE_BODY_RE =
  /(?:^|[/_])(?:root|pelvis|torso|head|left_leg|right_leg|chest_plate|gob_head|ponytail)(?:$|[/_])/i;
const ARM_OR_HOLD_RE =
  /(?:^|[/_])(?:left_arm|right_arm|arm_l|arm_r|hand_l|hand_r|weapon|weapon_mount|paul_l|paul_r|shield|buckler)(?:$|[/_])/i;
const SAMPLE_STEPS = [-0.65, 0, 0.65] as const;
const MOTION_SAMPLE_STEPS = 8;

interface PosedTransform {
  readonly pos: Vec3;
  readonly quat: Quat;
  readonly scale: Vec3;
}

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

const rotateVec = (q: Quat, v: Vec3): Vec3 => {
  const [qx, qy, qz, qw] = q;
  const cx = qy * v[2] - qz * v[1];
  const cy = qz * v[0] - qx * v[2];
  const cz = qx * v[1] - qy * v[0];
  const sx = qy * cz - qz * cy;
  const sy = qz * cx - qx * cz;
  const sz = qx * cy - qy * cx;
  return [v[0] + 2 * (qw * cx + sx), v[1] + 2 * (qw * cy + sy), v[2] + 2 * (qw * cz + sz)];
};

const sampleComposedVec = (ch: TransformChannel | undefined, t: number, restValue: Vec3): Vec3 => {
  if (!ch || ch.keys.length === 0) return restValue;
  const sampled = sampleComposedNumericTransformChannel(ch, t, { restValue });
  return sampled ? [sampled[0], sampled[1], sampled[2]] : restValue;
};

const interpolateQuatKeys = (keys: TransformChannel['keys'], t: number): Quat => {
  if (t <= keys[0]!.timeSeconds) return keys[0]!.quaternion ?? IDENTITY_QUAT;
  for (let i = 0; i < keys.length - 1; i += 1) {
    const a = keys[i]!;
    const b = keys[i + 1]!;
    if (t > b.timeSeconds) continue;
    const qa = a.quaternion ?? IDENTITY_QUAT;
    if (a.interpolation === 'step' || b.timeSeconds <= a.timeSeconds) return qa;
    const qb = b.quaternion ?? IDENTITY_QUAT;
    const u = (t - a.timeSeconds) / (b.timeSeconds - a.timeSeconds);
    return slerpQuat(qa, qb, u);
  }
  return keys[keys.length - 1]!.quaternion ?? IDENTITY_QUAT;
};

const sampleQuatChannel = (ch: TransformChannel | undefined, t: number, restEuler: Vec3): Quat => {
  const restQ = quatFromEulerXyzDeg(restEuler);
  if (!ch || ch.keys.length === 0) return restQ;
  if (ch.keys.some((k) => k.quaternion !== undefined)) {
    return mulQuat(restQ, interpolateQuatKeys(ch.keys, t));
  }
  const sampled = sampleComposedNumericTransformChannel(ch, t, { restValue: restEuler });
  return sampled ? quatFromEulerXyzDeg([sampled[0], sampled[1], sampled[2]]) : restQ;
};

const buildChannelLookup = (clip: AnimationClip | null): ReadonlyMap<string, TransformChannel> => {
  const map = new Map<string, TransformChannel>();
  if (!clip) return map;
  for (const ch of Object.values(clip.channels)) {
    map.set(`${ch.targetNodeId}:${ch.property}`, ch);
  }
  return map;
};

const IDENTITY_POSE: PosedTransform = { pos: [0, 0, 0], quat: IDENTITY_QUAT, scale: [1, 1, 1] };

const nodeOrigin = (node: SceneNode): Vec3 => add3(node.transform.pivot, node.transform.position);

const resolveBoneWorld = (
  id: string,
  nodes: Readonly<Record<string, SceneNode>>,
  chMap: ReadonlyMap<string, TransformChannel>,
  t: number,
  world: Map<string, PosedTransform>,
  visiting: Set<string>,
): PosedTransform => {
  const cached = world.get(id);
  if (cached) return cached;
  const node = nodes[id];
  if (visiting.has(id) || !node || node.kind !== 'bone') return IDENTITY_POSE;
  visiting.add(id);
  const parentNode = node.parentId ? nodes[node.parentId] : undefined;
  const p = parentNode
    ? resolveBoneWorld(parentNode.id, nodes, chMap, t, world, visiting)
    : IDENTITY_POSE;
  const restLocalPos = parentNode
    ? sub3(nodeOrigin(node), nodeOrigin(parentNode))
    : nodeOrigin(node);
  const lPos = sampleComposedVec(chMap.get(`${id}:position`), t, restLocalPos);
  const lQuat = sampleQuatChannel(chMap.get(`${id}:rotation`), t, node.transform.rotation);
  const lScale = sampleComposedVec(chMap.get(`${id}:scale`), t, node.transform.scale);
  const out: PosedTransform = {
    pos: add3(p.pos, rotateVec(p.quat, mul3(lPos, p.scale))),
    quat: mulQuat(p.quat, lQuat),
    scale: mul3(p.scale, lScale),
  };
  visiting.delete(id);
  world.set(id, out);
  return out;
};

const poseBonesAt = (
  nodes: Readonly<Record<string, SceneNode>>,
  clip: AnimationClip | null,
  t: number,
): ReadonlyMap<string, PosedTransform> => {
  const chMap = buildChannelLookup(clip);
  const world = new Map<string, PosedTransform>();
  const visiting = new Set<string>();
  for (const n of Object.values(nodes)) {
    if (n.kind === 'bone') resolveBoneWorld(n.id, nodes, chMap, t, world, visiting);
  }
  return world;
};

const safeRatio = (posed: number, rest: number): number =>
  Math.abs(rest) <= 1e-6 ? 1 : posed / rest;

const transformBasisAxis = (
  axis: Vec3,
  half: number,
  invR: Quat,
  relScale: Vec3,
  posedQ: Quat,
): { readonly dir: Vec3; readonly half: number } => {
  const localVec = mul3(
    rotateVec(invR, [axis[0] * half, axis[1] * half, axis[2] * half]),
    relScale,
  );
  const worldVec = rotateVec(posedQ, localVec);
  const len = Math.hypot(worldVec[0], worldVec[1], worldVec[2]);
  if (len <= 1e-6) return { dir: axis, half: 0 };
  return { dir: [worldVec[0] / len, worldVec[1] / len, worldVec[2] / len], half: len };
};

const transformObb = (
  obb: AuditObb,
  restWorld: ReadonlyMap<string, PosedTransform>,
  posedWorld: ReadonlyMap<string, PosedTransform>,
): AuditObb => {
  if (!obb.parentId) return obb;
  const rw = restWorld.get(obb.parentId);
  const pw = posedWorld.get(obb.parentId);
  if (!rw || !pw) return obb;
  const invR = conjugateQuat(rw.quat);
  const relScale: Vec3 = [
    safeRatio(pw.scale[0], rw.scale[0]),
    safeRatio(pw.scale[1], rw.scale[1]),
    safeRatio(pw.scale[2], rw.scale[2]),
  ];
  const localCenter = mul3(rotateVec(invR, sub3(obb.center, rw.pos)), relScale);
  const ax = transformBasisAxis(obb.ax, obb.half[0], invR, relScale, pw.quat);
  const ay = transformBasisAxis(obb.ay, obb.half[1], invR, relScale, pw.quat);
  const az = transformBasisAxis(obb.az, obb.half[2], invR, relScale, pw.quat);
  return {
    ...obb,
    center: add3(pw.pos, rotateVec(pw.quat, localCenter)),
    half: [ax.half, ay.half, az.half],
    ax: ax.dir,
    ay: ay.dir,
    az: az.dir,
  };
};

const obbSamplePenetration = (weapon: AuditObb, body: AuditObb): number => {
  let maxDepth = 0;
  for (const sx of SAMPLE_STEPS) {
    for (const sy of SAMPLE_STEPS) {
      for (const sz of SAMPLE_STEPS) {
        const px =
          weapon.center[0] +
          sx * weapon.half[0] * weapon.ax[0] +
          sy * weapon.half[1] * weapon.ay[0] +
          sz * weapon.half[2] * weapon.az[0];
        const py =
          weapon.center[1] +
          sx * weapon.half[0] * weapon.ax[1] +
          sy * weapon.half[1] * weapon.ay[1] +
          sz * weapon.half[2] * weapon.az[1];
        const pz =
          weapon.center[2] +
          sx * weapon.half[0] * weapon.ax[2] +
          sy * weapon.half[1] * weapon.ay[2] +
          sz * weapon.half[2] * weapon.az[2];
        const dx = px - body.center[0];
        const dy = py - body.center[1];
        const dz = pz - body.center[2];
        const mx = body.half[0] - Math.abs(dot3([dx, dy, dz], body.ax));
        const my = body.half[1] - Math.abs(dot3([dx, dy, dz], body.ay));
        const mz = body.half[2] - Math.abs(dot3([dx, dy, dz], body.az));
        if (mx > 0 && my > 0 && mz > 0) maxDepth = Math.max(maxDepth, Math.min(mx, my, mz));
      }
    }
  }
  return maxDepth;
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
      const depth = obbSamplePenetration(pw, b);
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
    for (let i = 0; i <= MOTION_SAMPLE_STEPS; i += 1) {
      const t = (i / MOTION_SAMPLE_STEPS) * clip.durationSeconds;
      const posed = poseBonesAt(model.scene.nodes, clip, t);
      const hit = worstPoseClearanceViolation(
        `${clip.name}@${t.toFixed(2)}s`,
        weaponObbs,
        bodyObbs,
        restWorld,
        posed,
        0.55,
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
  const restWorld = poseBonesAt(model.scene.nodes, null, 0);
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
