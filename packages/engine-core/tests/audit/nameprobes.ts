import { isDeathCollapseClip, isBodySupportBone } from '../../src/animation/deathPin';
import { solveFloorSprawl, type SprawlFrameState } from '../../src/animation/deathSprawl';
import { retargetHumanoidClip } from '../../src/animation/retarget';
import { IDENTITY_QUAT, quatFromEulerXyzDeg } from '../../src/animation/quat';
import { IDENTITY_WORLD } from '../../src/animation/worldPose';
import { resolveRolePbrDefaults } from '../../src/compiler/program/asset/texture/rolePbr';
import { DEFAULT_CHART_PBR } from '../../src/compiler/program/asset/texture/pbr';
import type { BoneNode } from '../../src/model/scene';
import type { Vec3 } from '../../src/model/identity';
import type { AnimationClip } from '../../src/model/motion';
import type { CompiledModel } from '../../src/model/compiled';
import { buildObbFromBasisPoints } from '../../src/audit/model/primObb';
import { analyzeSceneGeometry } from '../../src/audit/model/geometry';
import {
  evaluateHandheldGripGate,
  evaluateNoBakedHandheldWeaponsGate,
} from '../../src/audit/model/weaponGrip';
import {
  checkWeaponForwardInStanceClips,
  isPrimaryAxisMainHandWeapon,
  checkStandaloneWeaponAxis,
} from '../../src/audit/model/weaponGripAxis';

type Roles = Parameters<typeof solveFloorSprawl>[2];
const bone = (
  id: string,
  parentId: string | null = null,
  position: Vec3 = [0, 0, 0],
): BoneNode => ({
  id,
  name: id,
  kind: 'bone',
  visible: true,
  parentId,
  transform: {
    position,
    rotation: [0, 0, 0],
    pivot: [0, 0, 0],
    scale: [1, 1, 1],
  },
});
const clip: AnimationClip = {
  id: 'a',
  name: 'idle',
  durationSeconds: 1,
  fps: 30,
  loop: 'once',
  channels: {},
  triggers: {},
};

// Perfectly vertical penetration forces the anatomical choice of lift axis.
function lift(id: string, roles: Roles) {
  const bones = [bone('root'), bone(id, 'root')];
  const frame: SprawlFrameState = {
    time: 1,
    collapseWeight: 1,
    localPos: new Map(),
    localScale: new Map(),
    localQuat: new Map([[id, IDENTITY_QUAT]]),
    world: new Map(bones.map((b) => [b.id, IDENTITY_WORLD])),
  };
  solveFloorSprawl(bones, new Map<string, Vec3[]>([[id, [[0, -2, 0]]]]), roles, [frame]);
  return [id, frame.localQuat.get(id)];
}

function proportions(alias: boolean, rig: string) {
  const joints = [
    'pelvis',
    'left_arm',
    'right_arm',
    'left_hand',
    'right_hand',
    'left_forearm',
    'right_forearm',
    'left_foot',
    'right_foot',
    'left_shin',
    'right_shin',
  ];
  const names = new Map(joints.map((name, i) => [name, alias ? 'j' + i : name]));
  const bones = joints.map((name, i) =>
    bone(names.get(name)!, null, i === 0 ? [0, 9, 0] : i < 3 ? [5 + i, 0, 0] : [0, 3 + i / 10, 0]),
  );
  const motion: AnimationClip = {
    ...clip,
    channels: Object.fromEntries(
      bones.slice(0, 3).map((b, i) => [
        b.id,
        {
          id: b.id,
          targetNodeId: b.id,
          property: i ? 'rotation' : 'position',
          keys: [
            {
              id: b.id,
              interpolation: 'linear',
              timeSeconds: 0,
              value: [50, 3, 4],
              quaternion: quatFromEulerXyzDeg([50, 3, 4]),
            },
          ],
        },
      ]),
    ),
  };
  return {
    rig,
    map: Object.fromEntries(names),
    channels: retargetHumanoidClip(motion, bones, alias ? names : new Map(), rig).channels,
  };
}

const box = (id: string, parent: string, x = 0) =>
  buildObbFromBasisPoints(
    id,
    parent,
    [x - 1, -1, -1],
    [x + 1, -1, -1],
    [x - 1, 1, -1],
    [x - 1, -1, 1],
    false,
    false,
    false,
    true,
  );
function sockets(model: CompiledModel) {
  const scene = analyzeSceneGeometry(model.scene, model.textures);
  function check(
    parent: string,
    from: string,
    to: string,
    body: string,
    handle: string,
    bodyParent: string | null = null,
  ) {
    const item = {
      ...bone('item', parent),
      tags: ['socket:' + from + '->' + to],
    };
    const nodes = {
      ...model.scene.nodes,
      [parent]: bone(parent),
      item,
      ...(bodyParent ? { [bodyParent]: bone(bodyParent) } : {}),
      [body]: bone(body, bodyParent),
    };
    const subject = {
      ...model,
      scene: { ...model.scene, nodes },
      animations: {},
    };
    const obbs = [box('solid', 'item'), box(handle, 'item', 4), box('body', body)];
    const boneParents = new Map([['item', parent]]);
    if (bodyParent) boneParents.set(body, bodyParent);
    const gate = evaluateHandheldGripGate(subject, { ...scene, obbs, boneParents });
    return [parent, from, to, body, handle, gate.targets];
  }
  const ports = ['grip', 'mount', 'off_hand', 'other'].map((to) =>
    check('left_hand', 'slot', to, 'chest', 'hilt'),
  );
  const from = ['staff', 'head_hand', 'slot'].map((name) =>
    check('joint', name, 'grip', 'chest', 'solid2'),
  );
  const bodies = ['pelvis', 'chest_left_arm', 'other'].map((id) =>
    check('right_hand', 'hand', 'mount', id, 'solid2'),
  );
  const ancestry = ['mag', 'bolt', 'neutral'].map((id) => [
    id,
    check('right_hand', 'hand', 'mount', 'chest', 'solid2', id),
  ]);
  const baked = ['left_hand', 'weapon', 'right_forearm', 'other'].flatMap((id) =>
    ['sword', 'plain'].map((name) => [
      id,
      name,
      evaluateNoBakedHandheldWeaponsGate(model, {
        ...scene,
        obbs: [box(name, id)],
      }).targets,
    ]),
  );
  return { ports, from, bodies, ancestry, baked };
}

function aim(model: CompiledModel) {
  const weapon = bone('weapon');
  const nodes = {
    ...model.scene.nodes,
    weapon: {
      ...weapon,
      transform: { ...weapon.transform, rotation: [0, 180, 0] as Vec3 },
    },
  };
  const names =
    'idle stance cast channel aim brace heal ready guard bow_idle shield_cast other'.split(' ');
  return names.map((name) => [
    name,
    checkWeaponForwardInStanceClips(
      {
        ...model,
        scene: { ...model.scene, nodes },
        animations: { a: { ...clip, name } },
      },
      [],
    )?.suggestedFix.target,
  ]);
}

function primaryKinds(prop: CompiledModel) {
  const kinds = 'staff onehand_melee twohand_melee crossbow rifle pistol bow'.split(' ');
  const meta = kinds.map((kind) => [
    kind,
    isPrimaryAxisMainHandWeapon(prop, [], {
      textures: {},
      weaponMeta: { kind, socket: 'main_hand' },
    }),
  ]);
  return meta;
}
function axes(model: CompiledModel) {
  const prop = { ...model, profile: 'prop' as const };
  const meta = primaryKinds(prop);
  const anchor = (id: string, z: number) => ({
    id,
    jointId: 'root',
    offset: [0, 0, z] as Vec3,
  });
  const ports = ['grip', 'other'].map((toPort) => [
    toPort,
    isPrimaryAxisMainHandWeapon(prop, [{ bone: bone('item'), fromPort: 'slot', toPort }], {
      textures: {},
      anchors: [anchor('tip', 4)],
    }),
  ]);
  const anchors = ['muzzle', 'tip', 'other'].map((id) => {
    const telemetry = {
      textures: {},
      anchors: [anchor(id, 4), anchor('grip', -4)],
    };
    return [
      id,
      checkStandaloneWeaponAxis(prop, [], [box('a', 'root')], new Map(), telemetry)?.message,
      isPrimaryAxisMainHandWeapon(prop, [], telemetry),
    ];
  });
  const rig = ['grip', 'alt', 'other'].map((id) => {
    const telemetry = {
      textures: {},
      rigSockets: [
        {
          id,
          contract: id === 'alt' ? 'HandGrip' : 'other',
          jointId: 'root',
          origin: [0, 0, 4] as Vec3,
          zAxis: [0, 0, -1] as Vec3,
        },
      ],
    };
    return [
      id,
      checkStandaloneWeaponAxis(prop, [], [box('a', 'root')], new Map(), telemetry)?.message,
    ];
  });
  return { meta, ports, anchors, rig };
}

export function probes(model: CompiledModel, roles: Roles) {
  const materials = 'steel eye strap cheek mane cloth plank other'
    .split(' ')
    .map((id) => [id, resolveRolePbrDefaults(id, 'box', 'none', DEFAULT_CHART_PBR, false)]);
  const collapse = 'death die dying collapse fall_dead topple slump undying'
    .split(' ')
    .map((name) => [name, isDeathCollapseClip(name, 'hold_on_last_frame')]);
  const partition = 'head body helm gear/hood bow cape shield_item ore weapon_head gear/head'
    .split(' ')
    .map((id) => [
      id,
      roles.isCore(id),
      roles.isGear(id),
      roles.isWeapon(id),
      isBodySupportBone(id),
    ]);
  const sprawl = 'left_shin left_leg left_arm right_arm other'
    .split(' ')
    .map((id) => lift(id, roles));
  return {
    materials,
    collapse,
    partition,
    sprawl,
    retarget: [
      proportions(true, 'BipedRig'),
      proportions(false, 'BipedRig'),
      proportions(true, 'other'),
    ],
    sockets: sockets(model),
    aim: aim(model),
    axes: axes(model),
  };
}
