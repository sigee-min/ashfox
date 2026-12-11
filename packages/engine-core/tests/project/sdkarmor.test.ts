import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

interface TestActor {
  readonly id: string;
  readonly root: THREE.Object3D;
  readonly anchors: Readonly<Record<string, THREE.Object3D>>;
  readonly damageState: string;
  equip(socket: string, assetId: string | null): Promise<TestActor | null>;
  equipArmorSet(
    pieces: Readonly<Record<string, string | null>>,
  ): Promise<Readonly<Record<string, TestActor | null>>>;
  unequip(socket: string): void;
  unequipAllArmor(): void;
  getEquippedArmor(): Readonly<Record<string, string>>;
  setDamageState(state: 'intact' | 'damaged' | 'destroyed'): Promise<void>;
  play(clip: string): THREE.AnimationAction | null;
  dispose(): void;
}

interface TestRuntime {
  spawn(id: string, opts: { world: typeof dryWorld }): Promise<TestActor>;
  update(dt: number): void;
  getStats(): { readonly templates: number };
  dispose(): void;
}

const MANIFEST: RuntimeManifestFixture = {
  assets: [
    {
      id: 'biped.guard',
      kind: 'model',
      model: 'models/guard.glb',
      rig: {
        contract: 'BipedRig',
        slots: ['armor_head', 'armor_chest', 'armor_hand_l', 'main_hand', 'off_hand'],
      },
      damageState: { state: 'intact', baseId: 'guard' },
    },
    {
      id: 'guard_damaged',
      kind: 'model',
      model: 'models/guard_damaged.glb',
      rig: { contract: 'BipedRig', slots: ['armor_head', 'armor_chest', 'main_hand'] },
      damageState: { state: 'damaged', baseId: 'guard' },
    },
    {
      id: 'quad.horse',
      kind: 'model',
      model: 'models/horse.glb',
      rig: { contract: 'QuadrupedRig', slots: ['armor_head', 'armor_saddle'] },
    },
    { id: 'prop.crate', kind: 'model', model: 'models/crate.glb' },
    {
      id: 'armor.iron_helm',
      kind: 'model',
      model: 'armor/iron_helm.glb',
      armor: { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'iron_plate' },
    },
    {
      id: 'armor.gold_helm',
      kind: 'model',
      model: 'armor/gold_helm.glb',
      armor: { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'gold_plate' },
    },
    {
      id: 'armor.iron_cuirass',
      kind: 'model',
      model: 'armor/iron_cuirass.glb',
      armor: { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0.5, setId: 'iron_plate' },
    },
    {
      id: 'armor.iron_gauntlet_l',
      kind: 'model',
      model: 'armor/iron_gauntlet_l.glb',
      armor: { rig: 'BipedRig', slot: 'armor_hand_l', clearanceU: 0.4, setId: 'iron_plate' },
    },
    {
      id: 'armor.horse_chanfron',
      kind: 'model',
      model: 'armor/horse_chanfron.glb',
      armor: { rig: 'QuadrupedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'war_barding' },
    },
    {
      id: 'armor.horse_saddle',
      kind: 'model',
      model: 'armor/horse_saddle.glb',
      armor: { rig: 'QuadrupedRig', slot: 'armor_saddle', clearanceU: 0.5, setId: 'war_barding' },
    },
    { id: 'weapon.greatsword', kind: 'model', model: 'weapons/greatsword.glb' },
    { id: 'prop.plain_badge', kind: 'model', model: 'props/badge.glb' },
  ],
};

const loadSdk = () => {
  const assetIds = MANIFEST.assets.map((a) => a.id);
  const source = generateRuntimeSdk('three', assetIds)[0]!.content;
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('exports', 'require', 'module', js)(
    mod.exports,
    createRequire(path.join(REPO_ROOT, 'package.json')),
    mod,
  );
  return mod.exports as {
    createAshfoxRuntime: (opts: Record<string, unknown>) => TestRuntime;
    AshfoxEquipError: new (...args: unknown[]) => Error & { code: string };
  };
};

const makeAnchor = (
  id: string,
  pos: readonly [number, number, number],
  rotEuler?: readonly [number, number, number],
): THREE.Object3D => {
  const node = new THREE.Object3D();
  node.name = `anchor_${id}`;
  node.position.set(pos[0], pos[1], pos[2]);
  if (rotEuler) node.rotation.set(rotEuler[0], rotEuler[1], rotEuler[2]);
  node.userData = { ashfox: { hook: { kind: 'anchor', id, schema: 'rig.socket' } } };
  return node;
};

const makeSpinClip = (name: string, boneName: string, angleY: number): THREE.AnimationClip => {
  const q0 = new THREE.Quaternion();
  const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), angleY);
  const track = new THREE.QuaternionKeyframeTrack(
    `${boneName}.quaternion`,
    [0, 1],
    [q0.x, q0.y, q0.z, q0.w, q1.x, q1.y, q1.z, q1.w],
  );
  const clip = new THREE.AnimationClip(name, 1, [track]);
  clip.userData = { ashfoxLoop: 'loop' };
  return clip;
};

const buildBipedScene = (includeHandL: boolean) => {
  const scene = new THREE.Group();
  scene.userData = {
    ashfox: {
      rig: {
        contract: 'BipedRig',
        slots: includeHandL
          ? ['armor_head', 'armor_chest', 'armor_hand_l', 'main_hand', 'off_hand']
          : ['armor_head', 'armor_chest', 'main_hand'],
      },
    },
  };
  const chest = new THREE.Object3D();
  chest.name = 'chest';
  chest.position.set(0, 1.0, 0);
  const head = new THREE.Object3D();
  head.name = 'head';
  head.position.set(0, 0.5, 0);
  chest.add(head);
  const leftArm = new THREE.Object3D();
  leftArm.name = 'left_arm';
  leftArm.position.set(-0.35, 0.35, 0);
  const leftForearm = new THREE.Object3D();
  leftForearm.name = 'left_forearm';
  leftForearm.position.set(0, -0.35, 0);
  const leftHand = new THREE.Object3D();
  leftHand.name = 'left_hand';
  leftHand.position.set(0, -0.3, 0);
  leftForearm.add(leftHand);
  leftArm.add(leftForearm);
  chest.add(leftArm);
  const rightHand = new THREE.Object3D();
  rightHand.name = 'right_hand';
  rightHand.position.set(0.35, -0.2, 0);
  chest.add(rightHand);

  head.add(makeAnchor('armor_head', [0, 0.25, 0], [0, Math.PI / 2, 0]));
  chest.add(makeAnchor('armor_chest', [0, 0.1, 0.05]));
  if (includeHandL) {
    leftHand.add(makeAnchor('armor_hand_l', [0, -0.05, 0]));
    leftHand.add(makeAnchor('off_hand', [0, -0.1, 0]));
  }
  rightHand.add(makeAnchor('main_hand', [0, -0.1, 0]));
  scene.add(chest);
  return { scene, animations: [makeSpinClip('walk', 'chest', Math.PI / 2)] };
};

const buildQuadrupedScene = () => {
  const scene = new THREE.Group();
  scene.userData = {
    ashfox: { rig: { contract: 'QuadrupedRig', slots: ['armor_head', 'armor_saddle'] } },
  };
  const spine = new THREE.Object3D();
  spine.name = 'spine';
  spine.position.set(0, 1.2, 0);
  const head = new THREE.Object3D();
  head.name = 'head';
  head.position.set(0, 0.3, 0.8);
  spine.add(head);
  head.add(makeAnchor('armor_head', [0, 0.1, 0.15]));
  spine.add(makeAnchor('armor_saddle', [0, 0.2, -0.1], [0, Math.PI, 0]));
  scene.add(spine);
  return { scene, animations: [makeSpinClip('gallop', 'spine', Math.PI / 3)] };
};

const makeArmorScene = (
  armor: { rig: string; slot: string; clearanceU: number; setId?: string },
  mountPos: readonly [number, number, number],
  mountRot: readonly [number, number, number],
  onDisposeGeo?: () => void,
) => {
  const scene = new THREE.Group();
  scene.userData = { ashfox: { armor } };
  const rootBone = new THREE.Object3D();
  rootBone.name = 'root';
  const geo = new THREE.BoxGeometry(0.3, 0.3, 0.3);
  if (onDisposeGeo) {
    const orig = geo.dispose.bind(geo);
    geo.dispose = () => (onDisposeGeo(), orig());
  }
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial());
  mesh.name = `${armor.slot}_mesh`;
  rootBone.add(mesh, makeAnchor('mount', mountPos, mountRot));
  scene.add(rootBone);
  return { scene, animations: [] };
};

const buildWeaponScene = () => {
  const scene = new THREE.Group();
  const root = new THREE.Object3D();
  root.add(
    new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.2, 0.1), new THREE.MeshStandardMaterial()),
    makeAnchor('grip', [0, -0.4, 0], [0, 0, Math.PI / 2]),
    makeAnchor('offhand_grip', [0, -0.15, 0.1]),
  );
  scene.add(root);
  return { scene, animations: [] };
};

const assertAligned = (a: THREE.Object3D, b: THREE.Object3D, label: string): void => {
  a.updateMatrixWorld(true);
  b.updateMatrixWorld(true);
  const pa = a.getWorldPosition(new THREE.Vector3());
  const pb = b.getWorldPosition(new THREE.Vector3());
  assert.ok(
    pa.distanceTo(pb) < 1e-4,
    `${label}: position mismatch ${pa.toArray()} vs ${pb.toArray()}`,
  );
  const qa = a.getWorldQuaternion(new THREE.Quaternion());
  const qb = b.getWorldQuaternion(new THREE.Quaternion());
  assert.ok(Math.abs(qa.dot(qb)) > 0.9999, `${label}: quaternion mismatch`);
};

const main = async (): Promise<void> => {
  const { createAshfoxRuntime, AshfoxEquipError } = loadSdk();
  const loadCounts = new Map<string, number>();
  let helmGeoDisposes = 0;

  const loader = {
    loadAsync: async (url: string) => {
      loadCounts.set(url, (loadCounts.get(url) ?? 0) + 1);
      if (url === 'models/guard.glb') return buildBipedScene(true);
      if (url === 'models/guard_damaged.glb') return buildBipedScene(false);
      if (url === 'models/horse.glb') return buildQuadrupedScene();
      if (url === 'models/crate.glb') {
        const s = new THREE.Group();
        s.add(makeAnchor('armor_head', [0, 1, 0]));
        return { scene: s, animations: [] };
      }
      if (url === 'armor/iron_helm.glb')
        return makeArmorScene(
          { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'iron_plate' },
          [0.12, -0.2, 0.08],
          [0, Math.PI / 2, 0],
          () => {
            helmGeoDisposes += 1;
          },
        );
      if (url === 'armor/gold_helm.glb')
        return makeArmorScene(
          { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'gold_plate' },
          [0, 0.15, -0.05],
          [0, Math.PI, 0],
        );
      if (url === 'armor/iron_cuirass.glb')
        return makeArmorScene(
          { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0.5, setId: 'iron_plate' },
          [0.05, 0.1, -0.1],
          [0, (3 * Math.PI) / 2, 0],
        );
      if (url === 'armor/iron_gauntlet_l.glb')
        return makeArmorScene(
          { rig: 'BipedRig', slot: 'armor_hand_l', clearanceU: 0.4, setId: 'iron_plate' },
          [0, 0.05, 0],
          [0, 0, 0],
        );
      if (url === 'armor/horse_chanfron.glb')
        return makeArmorScene(
          { rig: 'QuadrupedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'war_barding' },
          [0, -0.08, 0.1],
          [0, Math.PI / 2, 0],
        );
      if (url === 'armor/horse_saddle.glb')
        return makeArmorScene(
          { rig: 'QuadrupedRig', slot: 'armor_saddle', clearanceU: 0.5, setId: 'war_barding' },
          [0, -0.1, 0.04],
          [0, Math.PI, 0],
        );
      if (url === 'weapons/greatsword.glb') return buildWeaponScene();
      if (url === 'props/badge.glb') {
        const s = new THREE.Group();
        s.add(
          new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshStandardMaterial()),
        );
        return { scene: s, animations: [] };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  };

  const scene = new THREE.Scene();
  const manifest = gameWireFixture(MANIFEST.assets);
  const runtime = createAshfoxRuntime({ scene, manifest, loader });

  // 1. Multi-rig (BipedRig + QuadrupedRig) equip, alignment (90/180/270 deg), and bone-following.
  const guard = await runtime.spawn('biped.guard', { world: dryWorld });
  const horse = await runtime.spawn('quad.horse', { world: dryWorld });
  const equippedSet = await guard.equipArmorSet({
    armor_head: 'armor.iron_helm',
    armor_chest: 'armor.iron_cuirass',
    armor_hand_l: 'armor.iron_gauntlet_l',
  });
  assert.deepEqual(guard.getEquippedArmor(), {
    armor_chest: 'armor.iron_cuirass',
    armor_hand_l: 'armor.iron_gauntlet_l',
    armor_head: 'armor.iron_helm',
  });
  assertAligned(
    equippedSet.armor_head!.anchors.mount!,
    guard.anchors.armor_head!,
    'guard helm rest',
  );
  assertAligned(
    equippedSet.armor_chest!.anchors.mount!,
    guard.anchors.armor_chest!,
    'guard chest rest',
  );

  const horseSet = await horse.equipArmorSet({
    armor_head: 'armor.horse_chanfron',
    armor_saddle: 'armor.horse_saddle',
  });
  assert.deepEqual(horse.getEquippedArmor(), {
    armor_head: 'armor.horse_chanfron',
    armor_saddle: 'armor.horse_saddle',
  });
  assertAligned(
    horseSet.armor_saddle!.anchors.mount!,
    horse.anchors.armor_saddle!,
    'horse saddle rest',
  );

  // Animation bone-following across multiple frames on both rigs.
  assert.ok(guard.play('walk'));
  assert.ok(horse.play('gallop'));
  for (let i = 0; i < 4; i += 1) {
    runtime.update(0.2);
    assertAligned(
      equippedSet.armor_head!.anchors.mount!,
      guard.anchors.armor_head!,
      `guard walk f${i}`,
    );
    assertAligned(
      equippedSet.armor_chest!.anchors.mount!,
      guard.anchors.armor_chest!,
      `guard chest f${i}`,
    );
    assertAligned(
      horseSet.armor_saddle!.anchors.mount!,
      horse.anchors.armor_saddle!,
      `horse gallop f${i}`,
    );
  }

  // 2. Weapon equip compatibility + unequipAllArmor preserves main_hand weapon & offhand IK.
  const sword = await guard.equip('main_hand', 'weapon.greatsword');
  assert.ok(sword);
  assertAligned(sword.anchors.grip!, guard.anchors.main_hand!, 'weapon anchor_grip fallback');
  assert.equal(guard.getEquippedArmor().main_hand, undefined);

  // Swap helm cleanly (no leaked child on anchor_armor_head).
  const headMount = guard.anchors.armor_head!;
  assert.equal(headMount.children.length, 1);
  const goldHelm = await guard.equip('armor_head', 'armor.gold_helm');
  assert.equal(headMount.children.length, 1);
  assert.equal(guard.getEquippedArmor().armor_head, 'armor.gold_helm');
  assertAligned(goldHelm!.anchors.mount!, headMount, 'swapped gold helm');

  // Identity fallback when child has neither anchor_mount nor anchor_grip.
  const badge = await guard.equip('off_hand', 'prop.plain_badge');
  assert.ok(badge);
  assert.deepEqual(badge.root.position.toArray(), [0, 0, 0]);
  guard.unequip('off_hand');
  assert.equal(guard.anchors.off_hand!.children.length, 0);

  // 3. Fail-closed validation: unknown socket, rig mismatch, slot mismatch, missing host rig.
  await assert.rejects(
    () => guard.equip('armor_saddle', 'armor.horse_saddle'),
    (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.unknown-socket',
  );
  await assert.rejects(
    () => horse.equip('armor_hand_l', 'armor.iron_gauntlet_l'),
    (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.unknown-socket',
  );
  await assert.rejects(
    () => guard.equip('armor_head', 'armor.horse_chanfron'),
    (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.rig-mismatch',
  );
  await assert.rejects(
    () => guard.equip('armor_chest', 'armor.iron_helm'),
    (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.slot-mismatch',
  );
  const crate = await runtime.spawn('prop.crate', { world: dryWorld });
  await assert.rejects(
    () => crate.equip('armor_head', 'armor.iron_helm'),
    (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.missing-host-rig',
  );
  crate.dispose();

  // Atomic fail-closed equipArmorSet: one bad slot leaves actor completely unmodified.
  const beforeArmor = guard.getEquippedArmor();
  await assert.rejects(
    () =>
      guard.equipArmorSet({
        armor_head: 'armor.iron_helm',
        armor_chest: 'armor.iron_helm',
      }),
    (e: unknown) => e instanceof AshfoxEquipError && e.code === 'equip.slot-mismatch',
  );
  assert.deepEqual(guard.getEquippedArmor(), beforeArmor);
  assert.equal(headMount.children.length, 1);

  // 4. setDamageState preserves surviving armor & disposes dropped slots cleanly.
  await guard.setDamageState('damaged');
  assert.equal(guard.damageState, 'damaged');
  assert.deepEqual(guard.getEquippedArmor(), {
    armor_chest: 'armor.iron_cuirass',
    armor_head: 'armor.gold_helm',
  });
  assert.equal(guard.anchors.armor_head!.children.length, 1);
  assert.equal(guard.anchors.main_hand!.children.length, 1);

  // unequipAllArmor detaches all armor while preserving main_hand weapon.
  guard.unequipAllArmor();
  assert.deepEqual(guard.getEquippedArmor(), {});
  assert.equal(guard.anchors.armor_head!.children.length, 0);
  assert.equal(guard.anchors.armor_chest!.children.length, 0);
  assert.equal(guard.anchors.main_hand!.children.length, 1);

  // 5. Template-cache sharing across 4 NPC instances with zero mesh duplication + disposal hygiene.
  const squad = await Promise.all([
    runtime.spawn('biped.guard', { world: dryWorld }),
    runtime.spawn('biped.guard', { world: dryWorld }),
    runtime.spawn('biped.guard', { world: dryWorld }),
    runtime.spawn('biped.guard', { world: dryWorld }),
  ]);
  const helms = await Promise.all(squad.map((g) => g.equip('armor_head', 'armor.iron_helm')));
  assert.equal(loadCounts.get('armor/iron_helm.glb'), 1, 'armor template loaded exactly once');
  const firstMesh = helms[0]!.root.getObjectByName('armor_head_mesh') as THREE.Mesh;
  for (let i = 1; i < helms.length; i += 1) {
    const m = helms[i]!.root.getObjectByName('armor_head_mesh') as THREE.Mesh;
    assert.equal(m.geometry, firstMesh.geometry, 'all NPCs share source BufferGeometry');
    assert.equal(m.material, firstMesh.material, 'all NPCs share source Material');
  }
  for (const g of squad) g.dispose();
  guard.dispose();
  horse.dispose();
  runtime.dispose();
  assert.equal(helmGeoDisposes, 1, 'shared template geometry disposed once after runtime teardown');
  assert.equal(runtime.getStats().templates, 0);

  console.log(
    'sdkarmor: all multi-rig equip, alignment, atomic set, damage-state, and cache checks ok',
  );
};

const pending = main();
const g = globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] };
if (g.__ashfoxEngineTestPromises) g.__ashfoxEngineTestPromises.push(pending);
else pending.catch((err) => (console.error(err), process.exit(1)));
