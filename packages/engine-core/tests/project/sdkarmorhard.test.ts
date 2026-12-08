import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateRuntimeSdk, type SdkManifestInput } from '../../src';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

interface TestActor {
  readonly id: string;
  readonly root: THREE.Object3D;
  readonly anchors: Readonly<Record<string, THREE.Object3D>>;
  equip(socket: string, assetId: string | null): Promise<TestActor | null>;
  equipArmorSet(
    pieces: Readonly<Record<string, string | null>>,
  ): Promise<Readonly<Record<string, TestActor | null>>>;
  getEquippedArmor(): Readonly<Record<string, string>>;
  setDamageState(state: 'intact' | 'damaged' | 'destroyed'): Promise<void>;
  dispose(): void;
}

interface TestRuntime {
  spawn(id: string): Promise<TestActor>;
  getStats(): { readonly templates: number };
  dispose(): void;
}

const MANIFEST: SdkManifestInput = {
  assets: [
    {
      id: 'biped.guard',
      kind: 'model',
      model: 'models/guard.glb',
      rig: {
        contract: 'BipedRig',
        slots: ['armor_head', 'armor_chest', 'armor_hand_l', 'main_hand'],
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
      id: 'armor.iron_helm',
      kind: 'model',
      model: 'armor/iron_helm.glb',
      armor: { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5 },
    },
    {
      id: 'armor.iron_cuirass',
      kind: 'model',
      model: 'armor/iron_cuirass.glb',
      armor: { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0.5 },
    },
    {
      id: 'armor.iron_gauntlet_l',
      kind: 'model',
      model: 'armor/iron_gauntlet_l.glb',
      armor: { rig: 'BipedRig', slot: 'armor_hand_l', clearanceU: 0.4 },
    },
    { id: 'armor.bad_null', kind: 'model', model: 'armor/bad_null.glb' },
    { id: 'armor.bad_string', kind: 'model', model: 'armor/bad_string.glb' },
    { id: 'armor.bad_empty_rig', kind: 'model', model: 'armor/bad_empty_rig.glb' },
    { id: 'armor.bad_nan_clearance', kind: 'model', model: 'armor/bad_nan_clearance.glb' },
    { id: 'weapon.plain_sword', kind: 'model', model: 'weapons/plain_sword.glb' },
  ],
};

const loadSdk = () => {
  const source = generateRuntimeSdk('three', MANIFEST)[0]!.content;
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
    AshfoxEquipError: new (...args: unknown[]) => Error & { code: string; socket: string };
  };
};

const makeAnchor = (id: string): THREE.Object3D => {
  const node = new THREE.Object3D();
  node.name = `anchor_${id}`;
  node.userData = { ashfox: { hook: { kind: 'anchor', id, schema: 'rig.socket' } } };
  return node;
};

const buildGuard = (withHandL: boolean) => {
  const scene = new THREE.Group();
  const slots = withHandL
    ? ['armor_head', 'armor_chest', 'armor_hand_l', 'main_hand']
    : ['armor_head', 'armor_chest', 'main_hand'];
  scene.userData = { ashfox: { rig: { contract: 'BipedRig', slots } } };
  for (const s of slots) scene.add(makeAnchor(s));
  return { scene, animations: [] };
};

const buildPiece = (userData: Record<string, unknown>, onDispose?: () => void) => {
  const scene = new THREE.Group();
  scene.userData = userData;
  const geo = new THREE.BoxGeometry(0.2, 0.2, 0.2);
  if (onDispose) {
    const orig = geo.dispose.bind(geo);
    geo.dispose = () => (onDispose(), orig());
  }
  scene.add(new THREE.Mesh(geo, new THREE.MeshStandardMaterial()), makeAnchor('mount'));
  return { scene, animations: [] };
};

const main = async (): Promise<void> => {
  const { createAshfoxRuntime, AshfoxEquipError } = loadSdk();
  let cuirassGate: (() => void) | undefined;
  let cuirassReached: (() => void) | undefined;
  const cuirassStarted = new Promise<void>((r) => (cuirassReached = r));
  const cuirassPaused = new Promise<void>((r) => (cuirassGate = r));
  let gauntletDisposes = 0;
  let cuirassDisposes = 0;

  const loader = {
    loadAsync: async (url: string) => {
      if (url === 'models/guard.glb') return buildGuard(true);
      if (url === 'models/guard_damaged.glb') return buildGuard(false);
      if (url === 'armor/iron_helm.glb')
        return buildPiece({
          ashfox: { armor: { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5 } },
        });
      if (url === 'armor/iron_gauntlet_l.glb')
        return buildPiece(
          { ashfox: { armor: { rig: 'BipedRig', slot: 'armor_hand_l', clearanceU: 0.4 } } },
          () => (gauntletDisposes += 1),
        );
      if (url === 'armor/iron_cuirass.glb') {
        cuirassReached?.();
        await cuirassPaused;
        return buildPiece(
          { ashfox: { armor: { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0.5 } } },
          () => (cuirassDisposes += 1),
        );
      }
      if (url === 'armor/bad_null.glb') return buildPiece({ ashfox: { armor: null } });
      if (url === 'armor/bad_string.glb') return buildPiece({ ashfox: { armor: 'invalid' } });
      if (url === 'armor/bad_empty_rig.glb')
        return buildPiece({ ashfox: { armor: { rig: '', slot: 'armor_head', clearanceU: 0.5 } } });
      if (url === 'armor/bad_nan_clearance.glb')
        return buildPiece({
          ashfox: { armor: { rig: 'BipedRig', slot: 'armor_head', clearanceU: Number.NaN } },
        });
      if (url === 'weapons/plain_sword.glb')
        return buildPiece({ ashfox: { weapon: { hands: 1 } } });
      throw new Error(`Unexpected URL: ${url}`);
    },
  };

  const runtime = createAshfoxRuntime({ scene: new THREE.Scene(), manifest: MANIFEST, loader });
  const guard = await runtime.spawn('biped.guard');
  await guard.equip('armor_head', 'armor.iron_helm');

  // 1. Paused equipArmorSet + concurrent setDamageState template swap must roll back atomically.
  const setPromise = guard.equipArmorSet({
    armor_hand_l: 'armor.iron_gauntlet_l',
    armor_chest: 'armor.iron_cuirass',
  });
  await cuirassStarted;
  await guard.setDamageState('damaged');
  cuirassGate?.();

  await assert.rejects(
    () => setPromise,
    (e: unknown) =>
      e instanceof AshfoxEquipError &&
      e.code === 'equip.unknown-socket' &&
      e.socket === 'armor_hand_l',
  );
  assert.deepEqual(guard.getEquippedArmor(), { armor_head: 'armor.iron_helm' });
  assert.equal(
    guard.anchors.armor_chest!.children.length,
    0,
    'armor_chest must not partially commit',
  );

  // 2. Malformed userData.ashfox.armor metadata must be rejected fail-closed without manifest fallback.
  for (const badId of [
    'armor.bad_null',
    'armor.bad_string',
    'armor.bad_empty_rig',
    'armor.bad_nan_clearance',
  ]) {
    await assert.rejects(
      () => guard.equip('armor_chest', badId),
      (e: unknown) =>
        e instanceof AshfoxEquipError &&
        e.code === 'equip.malformed-armor' &&
        e.socket === 'armor_chest',
    );
    assert.equal(guard.anchors.armor_chest!.children.length, 0);
  }

  // Ordinary weapon without armor metadata remains 100% equippable.
  const sword = await guard.equip('main_hand', 'weapon.plain_sword');
  assert.ok(sword);
  assert.equal(guard.anchors.main_hand!.children.length, 1);
  assert.deepEqual(guard.getEquippedArmor(), { armor_head: 'armor.iron_helm' });

  guard.dispose();
  runtime.dispose();
  assert.equal(runtime.getStats().templates, 0);
  assert.equal(gauntletDisposes, 1, 'staged gauntlet template reclaimed after rollback');
  assert.equal(cuirassDisposes, 1, 'staged cuirass template reclaimed after rollback');

  console.log('sdkarmorhard: concurrent setDamageState rollback and malformed armor rejection ok');
};

const pending = main();
const g = globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] };
if (g.__ashfoxEngineTestPromises) g.__ashfoxEngineTestPromises.push(pending);
else pending.catch((err) => (console.error(err), process.exit(1)));
