import { compareText, round2 } from '@ashfox/internal-contracts';
import { dot3 } from '../../math/vec3';
import type { CompiledModel } from '../../model/compiled';
import type { Vec3 } from '../../model/identity';
import type { BoneNode, SceneNode } from '../../model/scene';
import type { AssetAuthoringTelemetry } from '../../model/telemetry';
import { boneIsOrDescendsFrom, closestPointOnObb, pointDistanceToObb } from './exprAudit';
import type { AuditGateResult } from '../contract';
import type { AuditSceneGeometry } from './geometry';
import type { AuditObb } from './primObb';
import {
  buildChannelLookup,
  collectClipSampleTimes,
  inverseObbOriginDelta,
  inversePoseDelta,
  poseBonesAt,
  prepareBonePoseSampler,
  rotateVec,
  transformObb,
  type PosedTransform,
} from './poseObb';
import { obbPenetrationDepth } from './shearedBox';
import {
  checkStandaloneWeaponAxis,
  checkWeaponForwardInStanceClips,
  findWeaponAimBoneId,
  isPrimaryAxisMainHandWeapon,
  type GripIssue,
  type HandheldSocket,
} from './weaponGripAxis';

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

const closestSolid = (
  point: Vec3,
  solids: readonly AuditObb[],
): { readonly obb: AuditObb; readonly dist: number } => {
  let best = solids[0]!;
  let minDist = pointDistanceToObb(point, best);
  for (let i = 1; i < solids.length; i += 1) {
    const d = pointDistanceToObb(point, solids[i]!);
    if (d < minDist) {
      minDist = d;
      best = solids[i]!;
    }
  }
  return { obb: best, dist: minDist };
};

const deltaTowardObb = (point: Vec3, obb: AuditObb): readonly [number, number, number] => {
  const near = closestPointOnObb(point, obb);
  return [round2(near[0] - point[0]), round2(near[1] - point[1]), round2(near[2] - point[2])];
};

const obbExtentAlong = (obb: AuditObb, ax: Vec3): number =>
  obb.half[0] * Math.abs(obb.ax[0] * ax[0] + obb.ax[1] * ax[1] + obb.ax[2] * ax[2]) +
  obb.half[1] * Math.abs(obb.ay[0] * ax[0] + obb.ay[1] * ax[1] + obb.ay[2] * ax[2]) +
  obb.half[2] * Math.abs(obb.az[0] * ax[0] + obb.az[1] * ax[1] + obb.az[2] * ax[2]);

const weaponSeparationDelta = (
  w: AuditObb,
  b: AuditObb,
  depth: number,
): readonly [number, number, number] => {
  const dx = w.center[0] - b.center[0];
  const dy = w.center[1] - b.center[1];
  const dz = w.center[2] - b.center[2];
  const axes: readonly Vec3[] = [w.ax, w.ay, w.az, b.ax, b.ay, b.az];
  let bestAxis: Vec3 = [1, 0, 0];
  let bestOverlap = Infinity;
  for (const ax of axes) {
    const overlap =
      obbExtentAlong(w, ax) +
      obbExtentAlong(b, ax) -
      Math.abs(dx * ax[0] + dy * ax[1] + dz * ax[2]);
    if (overlap > 0 && overlap < bestOverlap) {
      bestOverlap = overlap;
      bestAxis = ax;
    }
  }
  const sign = dx * bestAxis[0] + dy * bestAxis[1] + dz * bestAxis[2] >= 0 ? 1 : -1;
  const step = Number.isFinite(bestOverlap) ? bestOverlap : depth;
  return [
    round2(bestAxis[0] * sign * step),
    round2(bestAxis[1] * sign * step),
    round2(bestAxis[2] * sign * step),
  ];
};

const checkSocketHandTouch = (
  bone: BoneNode,
  socketPos: Vec3,
  nodes: Readonly<Record<string, SceneNode>>,
  solids: readonly AuditObb[],
  restWorld: ReadonlyMap<string, PosedTransform>,
): GripIssue | null => {
  const handOwner = resolveHandOwnerId(bone, nodes, solids);
  if (handOwner === null) return null;
  const handSolids = solids.filter((s) => s.parentId === handOwner);
  const handHit = handSolids.length > 0 ? closestSolid(socketPos, handSolids) : null;
  if (!handHit || handHit.dist <= 0.75) return null;
  const delta = inversePoseDelta(
    deltaTowardObb(socketPos, handHit.obb),
    bone.parentId ? restWorld.get(bone.parentId) : undefined,
  );
  return {
    message: `${bone.id}: socket origin is ${handHit.dist.toFixed(2)}u from hand solid "${handOwner}" (max 0.75u).`,
    suggestedFix: {
      target: bone.id,
      field: 'frame.origin',
      delta,
      hint: `Move socket "${bone.id}" frame.origin by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) toward hand "${handOwner}".`,
    },
  };
};

const checkSocketDorsalAlign = (
  bone: BoneNode,
  restWorld: ReadonlyMap<string, PosedTransform>,
): GripIssue | null => {
  const childPose = restWorld.get(bone.id);
  const parentPose = bone.parentId ? restWorld.get(bone.parentId) : undefined;
  if (!childPose || !parentPose) return null;
  const upAlign = dot3(rotateVec(childPose.quat, [0, 1, 0]), rotateVec(parentPose.quat, [0, 1, 0]));
  if (upAlign >= 0.5) return null;
  return {
    message: `${bone.id}: handheld socket dorsal +Y is rolled sideways relative to hand (${upAlign.toFixed(2)} < 0.50).`,
    suggestedFix: {
      target: bone.id,
      field: 'frame.y',
      delta: [0, 1, 0],
      hint: `Align socket "${bone.id}" frame.y with parent hand +Y (currently dot=${upAlign.toFixed(2)} < 0.50).`,
    },
  };
};

const checkHandleAndHandAlignment = (
  socket: HandheldSocket,
  nodes: Readonly<Record<string, SceneNode>>,
  solids: readonly AuditObb[],
  boneParents: ReadonlyMap<string, string | null> | undefined,
  restWorld: ReadonlyMap<string, PosedTransform>,
): GripIssue | null => {
  const { bone } = socket;
  const weaponSolids = solids.filter((s) => boneIsOrDescendsFrom(s.parentId, bone.id, boneParents));
  if (weaponSolids.length === 0) return null;
  const socketPos = restWorld.get(bone.id)?.pos ?? bone.transform.pivot;
  const handleSolids = weaponSolids.filter((s) => HANDLE_PART_RE.test(s.nodeId));
  const handleHit = closestSolid(socketPos, handleSolids.length > 0 ? handleSolids : weaponSolids);
  if (handleHit.dist > 0.35) {
    const worldToward = deltaTowardObb(socketPos, handleHit.obb);
    const ownerPose = restWorld.get(handleHit.obb.parentId ?? bone.id);
    const delta = inverseObbOriginDelta(
      [-worldToward[0], -worldToward[1], -worldToward[2]],
      handleHit.obb,
      ownerPose,
    );
    return {
      message: `${bone.id}: grip origin is ${handleHit.dist.toFixed(2)}u from handle solid (max 0.35u).`,
      suggestedFix: {
        target: handleHit.obb.nodeId,
        field: 'origin',
        delta,
        hint: `Shift handle "${handleHit.obb.nodeId}" origin by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) onto socket "${bone.id}".`,
      },
    };
  }
  return (
    checkSocketHandTouch(bone, socketPos, nodes, solids, restWorld) ??
    checkSocketDorsalAlign(bone, restWorld)
  );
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
): GripIssue | null => {
  const posedBody = bodyObbs.map((b) => transformObb(b, restWorld, posedWorld));
  for (const w of weaponObbs) {
    const pw = transformObb(w, restWorld, posedWorld);
    for (const b of posedBody) {
      const depth = obbPenetrationDepth(pw, b);
      if (depth > maxAllowed) {
        const worldDelta = weaponSeparationDelta(pw, b, depth);
        const delta = inverseObbOriginDelta(
          worldDelta,
          w,
          w.parentId ? posedWorld.get(w.parentId) : undefined,
        );
        return {
          message: `${w.nodeId} pierces ${b.nodeId} by ${depth.toFixed(2)}u at ${label} (max ${maxAllowed.toFixed(2)}u).`,
          suggestedFix: {
            target: w.nodeId,
            field: 'origin',
            delta,
            hint: `Shift "${w.nodeId}" by (${delta[0]}u, ${delta[1]}u, ${delta[2]}u) to clear "${b.nodeId}" at ${label}.`,
          },
        };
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
): GripIssue | null => {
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
    const samplePose = prepareBonePoseSampler(model.scene.nodes, buildChannelLookup(clip));
    for (const t of collectClipSampleTimes(clip)) {
      const posed = samplePose(t);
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
  model: CompiledModel,
  scene: AuditSceneGeometry,
  rawTelemetry?: AssetAuthoringTelemetry,
): AuditGateResult => {
  const sockets = collectHandheldSockets(model.scene.nodes, rawTelemetry);
  const solids = scene.obbs.filter((o) => !o.isPlane);
  const restWorld = poseBonesAt(model.scene.nodes, new Map(), 0);
  const issues: GripIssue[] = [];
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
  if (sockets.length > 0) {
    const clearanceIssue = checkWeaponBodyClearance(
      model,
      sockets,
      solids,
      scene.boneParents,
      restWorld,
    );
    if (clearanceIssue) issues.push(clearanceIssue);
  }
  const axisIssue = checkStandaloneWeaponAxis(model, sockets, solids, restWorld, rawTelemetry);
  if (axisIssue) issues.push(axisIssue);
  const aimIssue = checkWeaponForwardInStanceClips(model, sockets);
  if (aimIssue) issues.push(aimIssue);
  const weaponBone = findWeaponAimBoneId(model, sockets);
  if (
    sockets.length === 0 &&
    !isPrimaryAxisMainHandWeapon(model, sockets, rawTelemetry) &&
    !weaponBone
  ) {
    return {
      id: 'handheld_grip_alignment',
      passed: true,
      message: 'No handheld weapon/item sockets declared.',
      targets: [],
      fix: '',
    };
  }
  const passed = issues.length === 0;
  return {
    id: 'handheld_grip_alignment',
    passed,
    message: passed
      ? `${Math.max(1, sockets.length)} handheld grip/weapon check(s) align with canonical -Z orientation.`
      : issues[0]!.message,
    targets: issues.slice(0, 6).map((i) => i.message),
    fix: 'Center handheld weapon grip at (0u,0u,0u) with -Z forward and +Y up, align hand socket to palm center, and keep weapon tip forward (dir.z <= +0.20) in stance/cast/aim.',
    ...(passed ? {} : { suggestedFix: issues[0]!.suggestedFix }),
  };
};

const BAKED_WEAPON_SOLID_RE =
  /(?:^|[^a-z])(?:sword|blade|hilt|guard|pommel|maul|hammer|axe|cleaver|halberd|spear|pike|lance|bow|crossbow|xbow|arrow|bolt|rifle|smg|gun|pistol|shotgun|mortar|bomb|staff|wand|totem|club|mallet|shield|buckler)(?:$|[^a-z])/i;
const HAND_BONE_RE = /(?:^|[/_])(?:left_hand|right_hand|left_forearm|right_forearm|weapon)$/i;

const isHumanoidCharacter = (model: CompiledModel): boolean => {
  if (model.profile === 'prop') return false;
  const boneIds = new Set(
    Object.values(model.scene.nodes)
      .filter((n): n is BoneNode => n.kind === 'bone')
      .map((n) => n.id),
  );
  return (
    boneIds.has('right_hand') &&
    boneIds.has('left_hand') &&
    boneIds.has('chest') &&
    boneIds.has('head') &&
    boneIds.has('pelvis')
  );
};

const isBakedWeaponSolid = (
  obb: AuditObb,
  boneParents: ReadonlyMap<string, string | null>,
  nodes: CompiledModel['scene']['nodes'],
): boolean => {
  if (obb.parentId === null) return false;
  if (boneIsOrDescendsFrom(obb.parentId, 'weapon', boneParents)) return true;
  if (!HAND_BONE_RE.test(obb.parentId)) return false;
  const nodeName = nodes[obb.nodeId]?.name ?? obb.nodeId;
  return BAKED_WEAPON_SOLID_RE.test(nodeName) || BAKED_WEAPON_SOLID_RE.test(obb.nodeId);
};

/** Reject humanoids carrying socket-connected or hard-baked handheld weapons. */
export const evaluateNoBakedHandheldWeaponsGate = (
  model: CompiledModel,
  scene: AuditSceneGeometry,
  rawTelemetry?: AssetAuthoringTelemetry,
): AuditGateResult => {
  if (!isHumanoidCharacter(model)) {
    return {
      id: 'no_baked_handheld_weapons',
      passed: true,
      message: 'Not a humanoid character model.',
      targets: [],
      fix: '',
    };
  }
  const sockets = collectHandheldSockets(model.scene.nodes, rawTelemetry);
  const parents = scene.boneParents ?? new Map<string, string | null>();
  const bakedSolids = scene.obbs
    .filter((o) => !o.isPlane && isBakedWeaponSolid(o, parents, model.scene.nodes))
    .map((o) => model.scene.nodes[o.nodeId]?.name ?? o.nodeId);
  const targets = [
    ...sockets.map((s) => `socket:${s.fromPort}->${s.toPort}@${s.bone.id}`),
    ...bakedSolids,
  ].slice(0, 6);
  const passed = targets.length === 0;
  return {
    id: 'no_baked_handheld_weapons',
    passed,
    message: passed
      ? 'Humanoid carries no baked handheld weapons; ready for runtime socket equip.'
      : `Humanoid still contains baked/connected handheld weapon geometry (${targets.join(', ')}).`,
    targets,
    fix: 'Remove handheld weapons from the character asset into standalone weapon models and equip them at runtime via actor.equip("main_hand", weaponAsset).',
  };
};
