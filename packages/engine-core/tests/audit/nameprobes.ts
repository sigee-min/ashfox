import { isDeathCollapseClip, deathPartition } from '../../src/animation/deathPin';
import { solveFloorSprawl, type SprawlFrameState } from '../../src/animation/deathSprawl';
import { retargetHumanoidClip } from '../../src/animation/retarget';
import { IDENTITY_QUAT, quatFromEulerXyzDeg } from '../../src/animation/quat';
import { IDENTITY_WORLD } from '../../src/animation/worldPose';
import { probeFinishes } from './namecapture';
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
function lift(id: string, roles: Roles, binding: Partial<BoneNode>) {
  const bones = [bone('root'), { ...bone(id, 'root'), ...binding }];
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

function proportions(alias: boolean, rig: string, locomotion?: 'biped') {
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
  const bones = joints.map(
    (name, i) =>
      ({
        ...bone(
          names.get(name)!,
          null,
          i === 0 ? [0, 9, 0] : i < 3 ? [5 + i, 0, 0] : [0, 3 + i / 10, 0],
        ),
        role:
          i === 0
            ? 'hips'
            : i <= 2
              ? 'upper_limb'
              : i === 5 || i === 6 || i > 8
                ? 'lower_limb'
                : 'end_limb',
        locomotion: i === 0 ? locomotion : undefined,
        limb: i === 0 ? undefined : i <= 6 ? 'arm' : 'leg',
        side: i === 0 ? 'none' : i % 2 ? 'left' : 'right',
      }) as const,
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
    channels: retargetHumanoidClip(motion, bones).channels,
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
    socketRole: 'grip' | undefined,
    role: BoneNode['role'],
    contact = false,
    bodyParent: string | null = null,
    attached = false,
  ) {
    const item = bone('item', parent);
    const nodes = {
      ...model.scene.nodes,
      [parent]: bone(parent),
      item,
      ...(bodyParent
        ? {
            [bodyParent]: {
              ...bone(bodyParent),
              role: attached ? ('prop' as const) : ('root' as const),
            },
          }
        : {}),
      [body]: { ...bone(body, bodyParent), role },
      [handle]: { ...bone(handle, 'item'), tags: contact ? ['grip_contact'] : [] },
    };
    const subject = {
      ...model,
      scene: { ...model.scene, nodes },
      animations: {},
    };
    const obbs = [box('solid', 'item'), box(handle, 'item', 4), box('body', body)];
    const boneParents = new Map([['item', parent]]);
    if (bodyParent) boneParents.set(body, bodyParent);
    const gate = evaluateHandheldGripGate(
      subject,
      { ...scene, obbs, boneParents },
      { textures: {}, sockets: [{ boneId: 'item', fromPort: from, toPort: to, role: socketRole }] },
    );
    return [parent, from, to, body, handle, gate.targets];
  }
  const ports = ['grip', 'mount', 'off_hand', 'other'].map((to, i) =>
    check('left_hand', 'slot', to, 'chest', 'hilt', i === 3 ? undefined : 'grip', 'chest', true),
  );
  const from = ['staff', 'head_hand', 'slot'].map((name, i) =>
    check('joint', name, 'grip', 'chest', 'solid2', i === 0 ? 'grip' : undefined, 'chest'),
  );
  const bodies = ['pelvis', 'chest_left_arm', 'other'].map((id, i) =>
    check(
      'right_hand',
      'hand',
      'mount',
      id,
      'solid2',
      'grip',
      (['hips', 'upper_limb', 'prop'] as const)[i],
    ),
  );
  const ancestry = ['mag', 'bolt', 'neutral'].map((id, i) => [
    id,
    check('right_hand', 'hand', 'mount', 'chest', 'solid2', 'grip', 'chest', false, id, i < 2),
  ]);
  const baked = ['left_hand', 'weapon', 'right_forearm', 'other'].flatMap((id) =>
    ['sword', 'plain'].map((name) => [
      id,
      name,
      evaluateNoBakedHandheldWeaponsGate(
        {
          ...model,
          scene: {
            ...model.scene,
            nodes: {
              ...model.scene.nodes,
              sword: { ...bone('sword', id), tags: ['grip_contact'] },
            },
          },
        },
        {
          ...scene,
          obbs: [box(name, id)],
        },
      ).targets,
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
      role: 'prop' as const,
      attachment: 'held',
      transform: { ...weapon.transform, rotation: [0, 180, 0] as Vec3 },
    },
  };
  const cases = [
    ...'idle stance cast channel aim brace heal ready guard'
      .split(' ')
      .map((name) => ({ name, purpose: 'aim' as const })),
    ...'bow_idle shield_cast other'
      .split(' ')
      .map((name) => ({ name, purpose: 'action' as const })),
  ];
  return cases.map(({ name, purpose }) => [
    name,
    checkWeaponForwardInStanceClips(
      {
        ...model,
        scene: { ...model.scene, nodes },
        animations: { a: { ...clip, name, purpose } },
      },
      [],
    )?.suggestedFix.target,
  ]);
}

const anchor = (z: number) => ({ origin: [0, 0, z] as Vec3, normal: [0, 0, 1] as Vec3 });
function primaryKinds(prop: CompiledModel) {
  const kinds = 'staff onehand_melee twohand_melee crossbow rifle pistol bow'.split(' ');
  const meta = kinds.map((kind, i) => [
    kind,
    isPrimaryAxisMainHandWeapon(prop, [], {
      textures: {},
      grip: i < 6 ? anchor(0) : undefined,
    }),
  ]);
  return meta;
}
function axes(model: CompiledModel) {
  const prop = { ...model, profile: 'prop' as const };
  const meta = primaryKinds(prop);
  const ports = ['grip', 'other'].map((toPort, i) => [
    toPort,
    isPrimaryAxisMainHandWeapon(
      prop,
      i === 0 ? [{ bone: bone('item'), fromPort: 'slot', toPort }] : [],
      {
        textures: {},
      },
    ),
  ]);
  const anchors = ['muzzle', 'tip', 'other'].map((id, i) => {
    const telemetry = {
      textures: {},
      grip: i < 2 ? anchor(-4) : undefined,
    };
    return [
      id,
      checkStandaloneWeaponAxis(prop, [], [box('a', 'root')], new Map(), telemetry)?.message,
      isPrimaryAxisMainHandWeapon(prop, [], telemetry),
    ];
  });
  const rig = ['grip', 'alt', 'other'].map((id, i) => {
    const telemetry = {
      textures: {},
      rigSockets: [
        {
          id,
          role: i < 2 ? ('grip' as const) : undefined,
          contract: i < 2 ? 'HandGrip' : 'other',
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

export function probes(model: CompiledModel) {
  const ids = 'steel eye strap cheek mane cloth plank other'.split(' ');
  const materials = probeFinishes(ids, [
    'metal',
    'gem',
    'leather',
    'skin',
    'fur',
    'cloth',
    'wood',
  ]).map((pbr, i) => [ids[i], pbr]);
  const collapse = [
    ...'death die dying collapse fall_dead topple slump'
      .split(' ')
      .map((name) => [name, isDeathCollapseClip('collapse', 'hold_on_last_frame')]),
    ['undying', isDeathCollapseClip('action', 'hold_on_last_frame')],
  ];
  const bindings = [
    { id: 'head', role: 'head' },
    { id: 'body', role: 'chest' },
    { id: 'helm', role: 'head' },
    { id: 'gear/hood', role: 'head' },
    { id: 'bow', role: 'prop', attachment: 'held' },
    { id: 'cape', role: 'prop' },
    { id: 'shield_item', role: 'prop', attachment: 'held' },
    { id: 'ore', role: 'root' },
    { id: 'weapon_head', role: 'prop', attachment: 'held' },
    { id: 'gear/head', role: 'digit' },
  ] as const;
  const roles = deathPartition(bindings);
  const partition = bindings.map(({ id }) => [
    id,
    roles.isCore(id),
    roles.isGear(id),
    roles.isWeapon(id),
    !roles.isGear(id),
  ]);
  const sprawl = [
    lift('left_shin', roles, { role: 'lower_limb', limb: 'leg', side: 'left' }),
    lift('left_leg', roles, { role: 'upper_limb', limb: 'leg', side: 'left' }),
    lift('left_arm', roles, { role: 'upper_limb', limb: 'arm', side: 'left' }),
    lift('right_arm', roles, { role: 'upper_limb', limb: 'arm', side: 'right' }),
    lift('other', roles, { role: 'digit' }),
  ];
  return {
    materials,
    collapse,
    partition,
    sprawl,
    retarget: [
      proportions(true, 'BipedRig', 'biped'),
      proportions(false, 'BipedRig', 'biped'),
      proportions(true, 'other'),
    ],
    sockets: sockets(model),
    aim: aim(model),
    axes: axes(model),
  };
}
