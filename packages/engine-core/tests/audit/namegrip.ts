import * as axis from '../../src/audit/model/weaponGripAxis';
import {
  evaluateHandheldGripGate,
  evaluateNoBakedHandheldWeaponsGate,
} from '../../src/audit/model/weaponGrip';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import { poseBonesAt, rotateVec } from '../../src/audit/model/poseObb';
import { worldPointOf, IDENTITY_WORLD } from '../../src/animation/worldPose';
import type { CompiledModel } from '../../src/model/compiled';
import type { AssetAuthoringTelemetry } from '../../src/model/telemetry';
import { observe } from './namecapture';

function frameRule(
  sockets: readonly axis.HandheldSocket[],
  aim: string | null,
  contract: string | undefined,
  anchor: string | undefined,
) {
  if (sockets.length) return 'handheld';
  if (aim) return 'weapon';
  return contract ?? anchor ?? 'origin';
}
// A backwards rest orientation makes a selected clip observable even when
// the authored pose passes the gate. Exercise the gate's own clip selection.
function stanceClips(
  model: CompiledModel,
  sockets: readonly axis.HandheldSocket[],
  aim: string | null,
) {
  if (!aim) return [];
  const joint = model.scene.nodes[aim];
  if (joint?.kind !== 'bone') return [];
  const backwards = {
    ...joint,
    parentId: null,
    transform: { ...joint.transform, rotation: [0, 180, 0] as const },
  };
  const scene = { ...model.scene, nodes: { [aim]: backwards } };
  return Object.values(model.animations)
    .filter((clip) => {
      const animations = { [clip.id]: { ...clip, channels: {} } };
      return (
        axis.checkWeaponForwardInStanceClips({ ...model, scene, animations }, sockets) !== null
      );
    })
    .map((c) => c.name);
}
function gripFrame(
  model: CompiledModel,
  sockets: readonly axis.HandheldSocket[],
  telemetry: AssetAuthoringTelemetry,
) {
  const rest = poseBonesAt(model.scene.nodes, new Map(), 0);
  const aim = axis.findWeaponAimBoneId(model, sockets);
  const primary = axis.isPrimaryAxisMainHandWeapon(model, sockets, telemetry);
  const joint = sockets[0]?.bone.id ?? aim;
  const rig = telemetry.rigSockets?.find((s) => s.id === 'grip' || s.contract === 'HandGrip');
  const anchor = telemetry.anchors?.find((a) => a.id === 'grip');
  if (!joint && !primary && !rig && !anchor) return null;
  const id = joint ?? rig?.jointId ?? anchor?.jointId;
  const pose = rest.get(id ?? '') ?? IDENTITY_WORLD;
  const offset = joint ? undefined : (rig?.origin ?? anchor?.offset);
  const z = joint ? undefined : rig?.zAxis;
  const direction = rotateVec(pose.quat, z ? [-z[0], -z[1], -z[2]] : [0, 0, -1]);
  return {
    rule: frameRule(sockets, aim, rig?.contract, anchor?.id),
    id,
    primary,
    stance: stanceClips(model, sockets, aim),
    axis: primary || aim ? direction : null,
    origin: offset ? worldPointOf(pose, offset) : pose.pos,
    jointRotation: pose.quat,
    frame: joint ? null : rig,
    ports: sockets.map((s) => [s.bone.id, s.fromPort, s.toPort, rest.get(s.bone.id)]),
  };
}

export function grip(model: CompiledModel, telemetry: AssetAuthoringTelemetry) {
  const scene = analyzeSceneGeometry(model.scene, model.textures);
  let frame: ReturnType<typeof gripFrame> = null;
  const check = observe(
    axis,
    'checkStandaloneWeaponAxis',
    (original) =>
      (...args) => {
        frame = gripFrame(model, args[1], telemetry);
        return original(...args);
      },
    () => evaluateHandheldGripGate(model, scene, telemetry),
  );
  const baked = evaluateNoBakedHandheldWeaponsGate(model, scene, telemetry);
  return { frame, alignment: check.targets, baked: baked.targets };
}
