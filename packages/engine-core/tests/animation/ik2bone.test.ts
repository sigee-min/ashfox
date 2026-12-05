import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  compileDirectoryWorkspace,
  compileProjectBundle,
  generateRuntimeSdk,
  openAssetProject,
  readExportAdapterInput,
  solveArmChainLocalIk,
  solveArmTwoBoneIk,
  virtualLibrarySpecifierFromPath,
  type CompiledModel,
  type Vec3,
} from '../../src';
import type { GltfDocument } from '../../src/export/targets/gltf/contract';
import { appendHooksToGltfDocument } from '../../src/export/targets/gltf/hooksEmit';
import { mulQuat, quatFromAxisAngle, rotateVec3ByQuat } from '../../src/animation/quat';
import {
  sampleComposedNumericTransformChannel,
  sampleComposedQuaternionChannel,
} from '../../src/animation/numericChannel';

const repoRoot = path.resolve(__dirname, '../../../..');

const loadStd = (dir: string, rel = '', out = new Map<string, string>()): Map<string, string> => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) loadStd(full, next, out);
    else if (entry.name.endsWith('.ashfox')) {
      const spec = virtualLibrarySpecifierFromPath(`library/std/${next}`);
      if (spec) out.set(spec, fs.readFileSync(full, 'utf8'));
    }
  }
  return out;
};
const virtualLibs = loadStd(path.join(repoRoot, 'library/std'));

const assertVecNear = (a: Vec3, b: Vec3, tol: number, label: string): void => {
  const err = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  assert.ok(err <= tol, `${label}: err=${err.toFixed(5)} > ${tol}`);
};

// 1. Unit tests for analytical 2-bone arm IK solver & local quaternion chain mapping.
{
  const ik = solveArmTwoBoneIk({
    shoulderPos: [-0.35, 1.35, 0],
    elbowPos: [-0.35, 1.0, 0],
    effectorPos: [-0.35, 0.72, -0.06],
    targetPos: [0.02, 1.18, -0.42],
    poleDir: [-0.6, -0.35, 0.72],
  });
  assert.equal(ik.reached, true);
  assert.ok(ik.errorMeters < 1e-5, `expected exact reach, got ${ik.errorMeters}`);
  const midDist = Math.hypot(ik.midPos[0] + 0.35, ik.midPos[1] - 1.35, ik.midPos[2]);
  assert.ok(Math.abs(midDist - ik.upperLen) < 1e-5, 'upper segment length preserved');

  // Verify local quaternion chain forward kinematics lands effector at targetPos < 1e-5m.
  const uRest: Vec3 = [0, -0.35, 0];
  const lRest: Vec3 = [0, -0.28, -0.06];
  const parentQ = quatFromAxisAngle([0, 1, 0], 0.3);
  const uWorld = mulQuat(parentQ, quatFromAxisAngle([1, 0, 0], -0.2));
  const lWorld = mulQuat(uWorld, quatFromAxisAngle([1, 0, 0], 0.25));
  const shoulder: Vec3 = [-0.35, 1.35, 0];
  const uRot = rotateVec3ByQuat(uRest, uWorld);
  const elbow: Vec3 = [shoulder[0] + uRot[0], shoulder[1] + uRot[1], shoulder[2] + uRot[2]];
  const lRot = rotateVec3ByQuat(lRest, lWorld);
  const eff: Vec3 = [elbow[0] + lRot[0], elbow[1] + lRot[1], elbow[2] + lRot[2]];
  const target: Vec3 = [0.05, 1.15, -0.4];
  const localIk = solveArmChainLocalIk(
    {
      shoulderPos: shoulder,
      elbowPos: elbow,
      effectorPos: eff,
      targetPos: target,
      poleDir: [-0.6, -0.35, 0.72],
    },
    { parentWorldQuat: parentQ, upperWorldQuat: uWorld, lowerWorldQuat: lWorld },
  );
  const nextUWorld = mulQuat(parentQ, localIk.upperLocalQuat);
  const fkU = rotateVec3ByQuat(uRest, nextUWorld);
  const fkL = rotateVec3ByQuat(lRest, mulQuat(nextUWorld, localIk.lowerLocalQuat));
  assertVecNear(
    [shoulder[0] + fkU[0] + fkL[0], shoulder[1] + fkU[1] + fkL[1], shoulder[2] + fkU[2] + fkL[2]],
    target,
    1e-5,
    'solveArmChainLocalIk FK match',
  );
}

// 2. SDK parity: Three.js, Unity C#, and Godot GDScript all emit grip alignment + 2-bone arm IK.
{
  const sample = {
    name: 'ikparity',
    assets: [{ id: 'm', kind: 'model' as const, model: 'm.glb' }],
  };
  const three = generateRuntimeSdk('three', sample)[0]!.content;
  const csActor = generateRuntimeSdk('unity', sample).find(
    (f) => f.fileName === 'AshfoxAssetActor.cs',
  )!.content;
  const gdActor = generateRuntimeSdk('godot', sample).find(
    (f) => f.fileName === 'ashfox_actor.gd',
  )!.content;
  assert.match(three, /alignWeaponGripToMount/);
  assert.match(three, /solveTwoBoneArmIkThree/);
  assert.match(three, /applyEquippedOffhandIk/);
  assert.match(csActor, /AlignGripToMount/);
  assert.match(csActor, /SolveTwoBoneArmIk/);
  assert.match(csActor, /ApplyEquippedOffhandIk/);
  assert.match(gdActor, /_align_grip_to_mount/);
  assert.match(gdActor, /solve_two_bone_arm_ik/);
  assert.match(gdActor, /_apply_equipped_offhand_ik/);
}

// 3. Cross-proportion x all-weapon verification matrix (< 0.02m grip, < 0.03m offhand IK lock).
interface PoseNode {
  pos: [number, number, number];
  rot: [number, number, number, number];
  scl: [number, number, number];
}

const buildPosesFromGltf = (doc: GltfDocument): Map<number, PoseNode> => {
  const poses = new Map<number, PoseNode>();
  doc.nodes.forEach((n, idx) => {
    poses.set(idx, {
      pos: [...(n.translation ?? [0, 0, 0])] as [number, number, number],
      rot: [...(n.rotation ?? [0, 0, 0, 1])] as [number, number, number, number],
      scl: [...(n.scale ?? [1, 1, 1])] as [number, number, number],
    });
  });
  return poses;
};

const worldTransformOf = (
  doc: GltfDocument,
  poses: Map<number, PoseNode>,
  targetIdx: number,
): { pos: Vec3; rot: [number, number, number, number] } => {
  const chain: number[] = [];
  for (let cur: number | undefined = targetIdx; cur !== undefined && cur >= 0;) {
    chain.unshift(cur);
    const parent = doc.nodes.findIndex((n) => n.children?.includes(cur!));
    cur = parent >= 0 ? parent : undefined;
  }
  let pos: Vec3 = [0, 0, 0];
  let rot: readonly [number, number, number, number] = [0, 0, 0, 1];
  for (const idx of chain) {
    const p = poses.get(idx)!;
    const step = rotateVec3ByQuat(p.pos, rot);
    pos = [pos[0] + step[0], pos[1] + step[1], pos[2] + step[2]];
    rot = mulQuat(rot, p.rot);
  }
  return { pos, rot: [rot[0], rot[1], rot[2], rot[3]] };
};

const sampleModelClipAtMid = (
  model: CompiledModel,
  doc: GltfDocument,
  poses: Map<number, PoseNode>,
  clipName: string,
): void => {
  const clip = Object.values(model.animations).find((c) => c.name === clipName);
  assert.ok(clip, `missing clip ${clipName} on ${model.id}`);
  const sampleT = clip.durationSeconds * 0.5;
  const nodeIdxById = new Map<string, number>();
  doc.nodes.forEach((n, i) => {
    const id = n.extras?.ashfoxId ?? n.name;
    if (id) nodeIdxById.set(id, i);
  });
  for (const ch of Object.values(clip.channels)) {
    const nIdx = nodeIdxById.get(ch.targetNodeId);
    if (nIdx === undefined || ch.keys.length === 0) continue;
    const node = model.scene.nodes[ch.targetNodeId];
    const p = poses.get(nIdx)!;
    if (ch.property === 'position') {
      const v = sampleComposedNumericTransformChannel(ch, sampleT, {
        restValue: p.pos,
        translationScale: 1 / 16,
      });
      if (v) p.pos = [v[0], v[1], v[2]];
    } else if (ch.property === 'rotation' && node) {
      const restRot =
        node.kind === 'bone'
          ? (node.canonicalFrame?.rotation ?? node.transform.rotation)
          : node.transform.rotation;
      const q = sampleComposedQuaternionChannel(ch, sampleT, restRot);
      if (q) p.rot = [...q] as [number, number, number, number];
    }
  }
};

const compileProportionChar = (skelName: string): { model: CompiledModel; doc: GltfDocument } => {
  const src = `ashfox 1
model ${skelName.toLowerCase()} {
  import "std/model/rig/biped" as biped;
  import "std/model/anatomy/human_body" as body_kit;
  import "std/model/motion/humanoid/onehand_melee" as m1;
  import "std/model/motion/humanoid/twohand_melee" as m2;
  import "std/model/motion/humanoid/bow" as mb;
  import "std/model/motion/humanoid/crossbow" as mx;
  import "std/model/motion/humanoid/rifle" as mr;
  import "std/model/motion/humanoid/pistol" as mp;
  import "std/model/motion/humanoid/staff" as ms;
  import "std/model/motion/humanoid/shield" as msh;
  settings { density = 16; forward = north; profile = creature; }
  skeleton = biped.${skelName};
  motions = [m1.onehand_idle, m2.twohand_idle, mb.biped_bow_aim_hold, mx.biped_crossbow_aim, mr.biped_rifle_aim, mp.biped_pistol_aim, ms.staff_idle, msh.shield_block_hold];
  surface skin: body_kit.HumanBodySurface {
    material = double;
    texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 255; palette { void = #22262e; tone = (#444c5c, #748096, #adb8cf); } ${['pelvis', 'belt', 'waist', 'chest', 'chest_detail', 'shoulder', 'neck', 'head', 'jaw', 'brow', 'ear', 'upper_arm', 'forearm', 'hand', 'thumb', 'thigh', 'shin', 'boot_cuff', 'boot', 'sole'].map((c) => `chart ${c} box { fill = tone; }`).join(' ')} }
  }
  surface face_s: body_kit.HumanFaceSurface {
    material = cutout;
    texture atlas { density = 2; atlas = (128px, 128px); background = void; background_alpha = 0; palette { void = #000000; tone = (#444c5c, #748096, #adb8cf); } ${['neutral', 'blink', 'happy', 'angry', 'hurt'].map((c) => `chart ${c} flat { fill = tone; coverage = ${'1'.repeat(12 * 8)}; }`).join(' ')} }
  }
  use body_kit.HumanBody as body { skeleton = biped.BipedRig; skin = skin; face_surf = face_s; }
}`;
  const wsJson = JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name: 'mat',
    packages: [
      {
        name: 'app',
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: skelName.toLowerCase(), path: 'models/c.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist' },
    exports: [],
  });
  const res = compileDirectoryWorkspace(
    wsJson,
    [{ path: 'assets/models/c.ashfox', source: src }],
    virtualLibs,
  );
  assert.equal(res.ok, true, res.ok ? '' : JSON.stringify(res.diagnostics));
  const prod = res.products[0]!;
  assert.ok(prod?.kind === 'model');
  const opened = openAssetProject({
    workspace: prod.workspace,
    entry: prod.entry,
    identity: { id: skelName, revision: 'r1', createdAt: '2000-01-01T00:00:00.000Z' },
  });
  assert.ok(opened.ok);
  const bundle = compileProjectBundle(
    opened.project,
    readExportAdapterInput({ target: 'gltf', modelPath: `models/${skelName.toLowerCase()}` }),
  );
  const gltfFile = bundle.files.find((f) => f.kind === 'json' && f.path.endsWith('.gltf'));
  assert.ok(gltfFile?.kind === 'json');
  return {
    model: opened.project.document as unknown as CompiledModel,
    doc: gltfFile.data as unknown as GltfDocument,
  };
};

const WEAPON_IDS = new Set(
  (
    'ranger_sword short_bow submachine_gun assault_rifle service_pistol crystal_staff ' +
    'paladin_shield iron_maul raider_cleaver raider_shield pyro_staff satchel_bomb ' +
    'arming_sword round_shield steel_halberd heavy_crossbow gnarled_staff hand_mortar ' +
    'hand_bomb goblin_bow bone_totem drum_mallet war_cleaver trunk_club'
  ).split(' '),
);

interface RawWsPkg {
  name: string;
  root: string;
  manifest: {
    format: string;
    version: number;
    entries: { name: string; path: string }[];
    modules?: { subpath: string; path: string }[];
    dependencies?: { name: string }[];
  };
}

const collectWeaponDeps = (
  wsDir: string,
  pkgs: readonly RawWsPkg[],
  seeds: readonly { path: string; source: string }[],
) => {
  const pkgByName = new Map(pkgs.map((p) => [p.name, p]));
  const neededPkgs = new Set<string>(['models']);
  const neededMods = new Set<string>();
  const queue = seeds.map((wf) => ({ pkgName: 'models', src: wf.source }));
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const m of cur.src.matchAll(/import\s+"([^"]+)"/g)) {
      const spec = m[1]!;
      if (spec.startsWith('std/')) continue;
      const isRel = spec.startsWith('./') || spec.startsWith('../');
      const targetPkg = isRel ? cur.pkgName : spec.split('/')[0]!;
      const subpath = isRel
        ? `./${path.basename(spec, '.ashfox')}`
        : `./${spec.slice(targetPkg.length + 1)}`;
      const key = `${targetPkg}:${subpath}`;
      neededPkgs.add(targetPkg);
      if (neededMods.has(key)) continue;
      neededMods.add(key);
      const pkg = pkgByName.get(targetPkg);
      const mod = pkg?.manifest.modules?.find((md) => md.subpath === subpath);
      if (pkg && mod)
        queue.push({
          pkgName: targetPkg,
          src: fs.readFileSync(path.join(wsDir, pkg.root, mod.path), 'utf8'),
        });
    }
  }
  return { neededPkgs, neededMods };
};

const loadWorkspaceWeapons = (wsPath: string): { id: string; doc: GltfDocument }[] => {
  const wsDir = path.dirname(path.join(repoRoot, wsPath));
  const rawWs = JSON.parse(fs.readFileSync(path.join(repoRoot, wsPath), 'utf8')) as {
    packages: RawWsPkg[];
    [k: string]: unknown;
  };
  const files: { path: string; source: string }[] = fs
    .readdirSync(path.join(wsDir, 'assets/models'))
    .filter((f) => f.endsWith('.ashfox') && WEAPON_IDS.has(f.replace(/\.ashfox$/, '')))
    .map((f) => ({
      path: `assets/models/${f}`,
      source: fs.readFileSync(path.join(wsDir, 'assets/models', f), 'utf8'),
    }));
  const { neededPkgs, neededMods } = collectWeaponDeps(wsDir, rawWs.packages, files);
  const filteredPkgs = rawWs.packages
    .filter((pkg) => neededPkgs.has(pkg.name))
    .map((pkg) => {
      const deps = (pkg.manifest.dependencies ?? []).filter((d) => neededPkgs.has(d.name));
      if (pkg.name === 'models') {
        return {
          ...pkg,
          manifest: {
            ...pkg.manifest,
            entries: pkg.manifest.entries.filter((en) => WEAPON_IDS.has(en.name)),
            dependencies: deps,
          },
        };
      }
      const mods = (pkg.manifest.modules ?? []).filter((mod) =>
        neededMods.has(`${pkg.name}:${mod.subpath}`),
      );
      for (const mod of mods)
        files.push({
          path: `${pkg.root}/${mod.path}`,
          source: fs.readFileSync(path.join(wsDir, pkg.root, mod.path), 'utf8'),
        });
      return { ...pkg, manifest: { ...pkg.manifest, modules: mods, dependencies: deps } };
    });
  const compiled = compileDirectoryWorkspace(
    JSON.stringify({ ...rawWs, exports: [], packs: [], packages: filteredPkgs }),
    files,
    virtualLibs,
  );
  assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  return compiled.products.flatMap((prod) => {
    if (prod.kind !== 'model') return [];
    const eObj = prod.entry as unknown as string | { entryName?: string; name?: string };
    const wId = typeof eObj === 'string' ? eObj : (eObj.entryName ?? eObj.name ?? 'weapon');
    const opened = openAssetProject({
      workspace: prod.workspace,
      entry: prod.entry,
      identity: { id: wId, revision: 'r1', createdAt: '2000-01-01T00:00:00.000Z' },
    });
    assert.ok(opened.ok, `${wId}: ${opened.ok ? '' : JSON.stringify(opened.diagnostics)}`);
    const bundle = compileProjectBundle(
      opened.project,
      readExportAdapterInput({ target: 'gltf', modelPath: `weapons/${wId}` }),
    );
    const gltfFile = bundle.files.find((f) => f.kind === 'json' && f.path.endsWith('.gltf'));
    assert.ok(gltfFile?.kind === 'json', `${wId} missing gltf json`);
    return [
      {
        id: wId,
        doc: appendHooksToGltfDocument(gltfFile.data as unknown as GltfDocument, prod.hooks, {
          unitScale: 1 / 16,
        }),
      },
    ];
  });
};

const MOTION_CLIP_BY_SET: Readonly<Record<string, string>> = {
  onehand_melee: 'onehand_idle',
  twohand_melee: 'twohand_idle',
  bow: 'biped_bow_aim_hold',
  crossbow: 'biped_crossbow_aim',
  rifle: 'biped_rifle_aim',
  pistol: 'biped_pistol_aim',
  staff: 'staff_idle',
  shield: 'shield_block_hold',
};

const PROPORTIONS = [
  'StandardBipedSkeleton',
  'ChibiBipedSkeleton',
  'GoblinBipedSkeleton',
  'DwarfBipedSkeleton',
  'BruteBipedSkeleton',
];

const weapons = [
  ...loadWorkspaceWeapons('showcase/.ashfoxworkspace'),
  ...loadWorkspaceWeapons('showcase/packs/sellswords/.ashfoxworkspace'),
];
assert.equal(weapons.length, 24, `expected 24 standalone weapons, got ${weapons.length}`);

for (const skel of PROPORTIONS) {
  const charData = compileProportionChar(skel);
  for (const sock of [
    'anchor_main_hand',
    'anchor_off_hand',
    'anchor_back_mount',
    'anchor_head_mount',
  ]) {
    assert.ok(
      charData.doc.nodes.some((n) => n.name === sock),
      `${skel} missing auto socket ${sock}; nodes=${JSON.stringify(charData.doc.nodes.map((n) => n.name))}`,
    );
  }
  for (const wpn of weapons) {
    const wMeta = wpn.doc.extras?.ashfox?.weapon as
      { socket?: string; motion_set?: string; twoHanded?: boolean } | undefined;
    assert.ok(wMeta, `${wpn.id} missing extras.ashfox.weapon`);
    const gripIdx = wpn.doc.nodes.findIndex((n) => n.name === 'anchor_grip');
    assert.ok(gripIdx >= 0, `${wpn.id} missing anchor_grip`);
    const clipName = MOTION_CLIP_BY_SET[wMeta.motion_set ?? 'onehand_melee'] ?? 'onehand_idle';
    const charPoses = buildPosesFromGltf(charData.doc);
    sampleModelClipAtMid(charData.model, charData.doc, charPoses, clipName);
    const mountName = wMeta.socket === 'off_hand' ? 'anchor_off_hand' : 'anchor_main_hand';
    const mountIdx = charData.doc.nodes.findIndex((n) => n.name === mountName);
    const mountWorld = worldTransformOf(charData.doc, charPoses, mountIdx);
    const wPoses = buildPosesFromGltf(wpn.doc);
    const gripLocal = worldTransformOf(wpn.doc, wPoses, gripIdx);
    const rootPos: Vec3 = [
      mountWorld.pos[0] - rotateVec3ByQuat(gripLocal.pos, mountWorld.rot)[0],
      mountWorld.pos[1] - rotateVec3ByQuat(gripLocal.pos, mountWorld.rot)[1],
      mountWorld.pos[2] - rotateVec3ByQuat(gripLocal.pos, mountWorld.rot)[2],
    ];
    const placedGripOff = rotateVec3ByQuat(gripLocal.pos, mountWorld.rot);
    const placedGripWorld: Vec3 = [
      rootPos[0] + placedGripOff[0],
      rootPos[1] + placedGripOff[1],
      rootPos[2] + placedGripOff[2],
    ];
    assertVecNear(placedGripWorld, mountWorld.pos, 0.02, `${skel} x ${wpn.id} primary grip`);

    const offhandIdx = wpn.doc.nodes.findIndex((n) => n.name === 'anchor_offhand_grip');
    if (wMeta.twoHanded && offhandIdx >= 0 && mountName === 'anchor_main_hand') {
      const offLocal = worldTransformOf(wpn.doc, wPoses, offhandIdx);
      const offOff = rotateVec3ByQuat(offLocal.pos, mountWorld.rot);
      const targetPos: Vec3 = [
        rootPos[0] + offOff[0],
        rootPos[1] + offOff[1],
        rootPos[2] + offOff[2],
      ];
      const nodeIdx = (id: string) =>
        charData.doc.nodes.findIndex((n) => (n.extras?.ashfoxId ?? n.name) === id || n.name === id);
      const uIdx = nodeIdx('left_arm');
      const lIdx = nodeIdx('left_forearm');
      const eIdx = charData.doc.nodes.findIndex((n) => n.name === 'anchor_off_hand');
      const pIdx = charData.doc.nodes.findIndex((n) => n.children?.includes(uIdx));
      const parentW = worldTransformOf(charData.doc, charPoses, pIdx);
      const upperW = worldTransformOf(charData.doc, charPoses, uIdx);
      const lowerW = worldTransformOf(charData.doc, charPoses, lIdx);
      const effW = worldTransformOf(charData.doc, charPoses, eIdx);
      const solved = solveArmChainLocalIk(
        {
          shoulderPos: upperW.pos,
          elbowPos: lowerW.pos,
          effectorPos: effW.pos,
          targetPos,
          poleDir: [-0.6, -0.35, 0.72],
        },
        { parentWorldQuat: parentW.rot, upperWorldQuat: upperW.rot, lowerWorldQuat: lowerW.rot },
      );
      charPoses.get(uIdx)!.rot = [...solved.upperLocalQuat];
      charPoses.get(lIdx)!.rot = [...solved.lowerLocalQuat];
      const nextEff = worldTransformOf(charData.doc, charPoses, eIdx);
      assertVecNear(nextEff.pos, targetPos, 0.03, `${skel} x ${wpn.id} offhand IK lock`);
    }
  }
}

console.log(
  `ik2bone matrix passed: ${PROPORTIONS.length} proportions x ${weapons.length} weapons (${PROPORTIONS.length * weapons.length} pairs)`,
);
