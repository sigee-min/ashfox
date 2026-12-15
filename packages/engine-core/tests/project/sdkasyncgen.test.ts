import type { RuntimeManifestFixture } from '../support/gamewire';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import ts from 'typescript';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

interface TestActor {
  readonly id: string;
  readonly root: THREE.Object3D;
  readonly anchors: Readonly<Record<string, THREE.Object3D>>;
  readonly damageState: string;
  readonly lifecycleState: string;
  getAnchor(name: string): THREE.Object3D | undefined;
  equip(socket: string, assetId: string | null): Promise<TestActor | null>;
  equipArmorSet(
    pieces: Readonly<Record<string, string | null>>,
  ): Promise<Readonly<Record<string, TestActor | null>>>;
  unequip(socket: string): void;
  unequipAllArmor(): void;
  getEquippedArmor(): Readonly<Record<string, string>>;
  setDamageState(state: 'intact' | 'damaged' | 'destroyed'): Promise<void>;
  dispose(): void;
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

const makeDeferred = <T = void>(): Deferred<T> => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const MANIFEST: RuntimeManifestFixture = {
  assets: [
    {
      id: 'biped.guard',
      kind: 'model',
      model: 'models/guard.glb',
      rig: { contract: 'BipedRig', slots: ['armor_head', 'armor_chest', 'main_hand'] },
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
      id: 'guard_destroyed',
      kind: 'model',
      model: 'models/guard_destroyed.glb',
      rig: { contract: 'BipedRig', slots: ['armor_head', 'main_hand'] },
      damageState: { state: 'destroyed', baseId: 'guard' },
    },
    {
      id: 'armor.iron_helm',
      kind: 'model',
      model: 'armor/iron_helm.glb',
      armor: { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5 },
    },
    {
      id: 'armor.gold_helm',
      kind: 'model',
      model: 'armor/gold_helm.glb',
      armor: { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5 },
    },
    {
      id: 'armor.iron_cuirass',
      kind: 'model',
      model: 'armor/iron_cuirass.glb',
      armor: { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0.5 },
    },
    { id: 'weapon.sword', kind: 'model', model: 'weapons/sword.glb' },
  ],
};

const loadThreeSdk = () => {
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
    createActorInstance: (...args: unknown[]) => TestActor;
    createWorldStreamer: (deps: Record<string, unknown>) => {
      loaded: Map<string, unknown>;
      loadChunk(cx: number, cz: number, priority?: number): Promise<unknown>;
      unloadChunk(cx: number, cz: number): boolean;
      streamAround(pos: [number, number, number], radius?: number): Promise<readonly unknown[]>;
      dispose(): void;
    };
    AshfoxEquipError: new (...args: unknown[]) => Error & { code: string; socket: string };
    resolveSocketMount: (anchors: Record<string, THREE.Object3D>, socket: string) => THREE.Object3D;
    validateEquipBinding: (
      hostAnchors: Record<string, THREE.Object3D>,
      hostRig: { contract: string; slots: string[] } | undefined,
      socket: string,
      childArmor: undefined,
    ) => THREE.Object3D;
  };
};

const makeAnchor = (id: string): THREE.Object3D => {
  const node = new THREE.Object3D();
  node.name = `anchor_${id}`;
  node.userData = { ashfox: { hook: { kind: 'anchor', id, schema: 'rig.socket' } } };
  return node;
};

const makeGuardScene = (slots: readonly string[], tag: string) => {
  const scene = new THREE.Group();
  scene.name = tag;
  scene.userData = { ashfox: { rig: { contract: 'BipedRig', slots } } };
  for (const s of slots) scene.add(makeAnchor(s));
  return { scene, animations: [] as THREE.AnimationClip[] };
};

const makeActorCtx = (
  instantiate: (url: string) => Promise<{ template: unknown; root: THREE.Object3D }>,
  release: (t: unknown) => void,
  spawnChild: (assetId: string) => Promise<TestActor>,
  onDispose = () => {},
) => ({
  services: {
    templates: { instantiate, release },
    spawnVfx: async () => null,
    playSound: async () => null,
    retireSounds: () => {},
    retireVfx: () => {},
  },
  getManifest: async () => MANIFEST,
  baseUrl: undefined,
  spawnChild,
  onDispose,
});

const makeChildActor = (
  sdk: ReturnType<typeof loadThreeSdk>,
  id: string,
  armor?: { rig: string; slot: string; clearanceU: number },
): { actor: TestActor; disposed: () => boolean } => {
  const scene = new THREE.Group();
  scene.name = id;
  scene.userData = armor ? { ashfox: { armor } } : {};
  scene.add(makeAnchor('mount'));
  let isDisposed = false;
  const tpl = { scene, animations: [] as THREE.AnimationClip[] };
  const actor = sdk.createActorInstance(
    id,
    { template: tpl, root: scene },
    { id, kind: 'model', model: `${id}.glb`, ...(armor ? { armor } : {}) },
    undefined,
    makeActorCtx(
      async () => ({ template: tpl, root: scene }),
      () => {},
      async () => {
        throw new Error('unexpected nested spawn');
      },
      () => {
        isDisposed = true;
      },
    ),
  );
  return { actor, disposed: () => isDisposed };
};

const testEquipGenerationRaces = async (sdk: ReturnType<typeof loadThreeSdk>): Promise<void> => {
  const gates = new Map<string, Deferred>();
  const spawned: { id: string; disposed: () => boolean }[] = [];
  const tpl = makeGuardScene(['armor_head', 'armor_chest', 'main_hand'], 'guard_intact');
  const guard = sdk.createActorInstance(
    'biped.guard',
    { template: tpl, root: tpl.scene },
    MANIFEST.assets[0]!,
    undefined,
    makeActorCtx(
      async () => ({ template: tpl, root: tpl.scene }),
      () => {},
      async (assetId: string) => {
        const gate = gates.get(assetId);
        if (gate) await gate.promise;
        const asset = MANIFEST.assets.find((a) => a.id === assetId);
        const created = makeChildActor(sdk, assetId, asset?.armor);
        spawned.push({ id: assetId, disposed: created.disposed });
        return created.actor;
      },
    ),
  );

  // 1a. Slow earlier equip vs fast later equip on same socket.
  const slowIron = makeDeferred();
  gates.set('armor.iron_helm', slowIron);
  const pSlow = guard.equip('armor_head', 'armor.iron_helm');
  const gold = await guard.equip('armor_head', 'armor.gold_helm');
  assert.equal(gold?.id, 'armor.gold_helm');
  slowIron.resolve();
  const staleRes = await pSlow;
  assert.equal(staleRes, null);
  assert.deepEqual(guard.getEquippedArmor(), { armor_head: 'armor.gold_helm' });
  assert.equal(spawned.find((s) => s.id === 'armor.iron_helm')?.disposed(), true);
  assert.equal(gold?.lifecycleState, 'alive');

  // 1b. In-flight equip superseded by unequip(socket).
  const gateUnequip = makeDeferred();
  gates.set('armor.iron_cuirass', gateUnequip);
  const pCuirass = guard.equip('armor_chest', 'armor.iron_cuirass');
  guard.unequip('armor_chest');
  gateUnequip.resolve();
  assert.equal(await pCuirass, null);
  assert.equal(guard.getEquippedArmor().armor_chest, undefined);
  assert.equal(spawned.at(-1)?.disposed(), true);

  // 1c. In-flight armor equip superseded by unequipAllArmor(), while weapon equip survives.
  const gateArmor = makeDeferred();
  const gateWeapon = makeDeferred();
  gates.set('armor.iron_cuirass', gateArmor);
  gates.set('weapon.sword', gateWeapon);
  const pArmor = guard.equip('armor_chest', 'armor.iron_cuirass');
  const pWeapon = guard.equip('main_hand', 'weapon.sword');
  guard.unequipAllArmor();
  gateArmor.resolve();
  gateWeapon.resolve();
  assert.equal(await pArmor, null);
  const sword = await pWeapon;
  assert.equal(sword?.id, 'weapon.sword');
  assert.deepEqual(guard.getEquippedArmor(), {});
  assert.equal(guard.anchors.main_hand?.children.length, 1);

  // 1d. In-flight equipArmorSet superseded by unequip(socket).
  const gateSet = makeDeferred();
  gates.set('armor.iron_cuirass', gateSet);
  gates.delete('armor.iron_helm');
  const pSet = guard.equipArmorSet({
    armor_head: 'armor.iron_helm',
    armor_chest: 'armor.iron_cuirass',
  });
  await Promise.resolve();
  guard.unequip('armor_head');
  gateSet.resolve();
  assert.deepEqual(await pSet, {});
  assert.deepEqual(guard.getEquippedArmor(), {});

  // 1e. In-flight equip superseded by actor.dispose().
  const gateDisp = makeDeferred();
  gates.set('armor.gold_helm', gateDisp);
  const pDisp = guard.equip('armor_head', 'armor.gold_helm');
  guard.dispose();
  gateDisp.resolve();
  await assert.rejects(
    () => pDisp,
    (e: unknown) => e instanceof sdk.AshfoxEquipError && e.code === 'equip.disposed',
  );
  assert.equal(spawned.at(-1)?.disposed(), true);
};

const testDamageStateAndCollectAnchors = async (
  sdk: ReturnType<typeof loadThreeSdk>,
): Promise<void> => {
  const intactTpl = makeGuardScene(['armor_head', 'armor_chest', 'main_hand'], 'intact');
  const damagedTpl = makeGuardScene(['armor_head', 'armor_chest', 'main_hand'], 'damaged');
  const destroyedTpl = makeGuardScene(['armor_head', 'main_hand'], 'destroyed');
  const brokenTpl = makeGuardScene(['main_hand'], 'broken_missing_anchor');
  const damagedStarted = makeDeferred();
  const slowDamaged = makeDeferred();
  const released: unknown[] = [];
  let failDamaged = false;

  const guard = sdk.createActorInstance(
    'biped.guard',
    { template: intactTpl, root: intactTpl.scene },
    MANIFEST.assets[0]!,
    { anchors: [{ id: 'armor_head' }] },
    makeActorCtx(
      async (url: string) => {
        if (url === 'models/guard_damaged.glb') {
          if (failDamaged) return { template: brokenTpl, root: brokenTpl.scene };
          damagedStarted.resolve();
          await slowDamaged.promise;
          return { template: damagedTpl, root: damagedTpl.scene };
        }
        return { template: destroyedTpl, root: destroyedTpl.scene };
      },
      (t: unknown) => {
        released.push(t);
      },
      async (assetId: string) => {
        const asset = MANIFEST.assets.find((a) => a.id === assetId);
        return makeChildActor(sdk, assetId, asset?.armor).actor;
      },
    ),
  );

  const helm = (await guard.equip('armor_head', 'armor.iron_helm'))!;

  // 2a. collectAnchors failure releases candidate template and keeps equipped helm attached.
  failDamaged = true;
  await assert.rejects(() => guard.setDamageState('damaged'), /anchor_armor_head/);
  assert.ok(released.includes(brokenTpl), 'failed candidate template must be released');
  assert.equal(guard.damageState, 'intact');
  assert.equal(helm.lifecycleState, 'alive');
  assert.equal(helm.root.parent, guard.anchors.armor_head);

  // 2b. Out-of-order setDamageState: slow damaged must not clobber faster destroyed.
  failDamaged = false;
  const pDamaged = guard.setDamageState('damaged');
  await damagedStarted.promise;
  await guard.setDamageState('destroyed');
  assert.equal(guard.damageState, 'destroyed');
  slowDamaged.resolve();
  await pDamaged;
  assert.equal(guard.damageState, 'destroyed');
  assert.ok(released.includes(damagedTpl), 'superseded damage template must be released');
  assert.equal(helm.lifecycleState, 'alive');
};

const testPrototypeSafeSockets = async (sdk: ReturnType<typeof loadThreeSdk>): Promise<void> => {
  const tpl = makeGuardScene(['armor_head'], 'proto_guard');
  const guard = sdk.createActorInstance(
    'biped.guard',
    { template: tpl, root: tpl.scene },
    MANIFEST.assets[0]!,
    undefined,
    makeActorCtx(
      async () => ({ template: tpl, root: tpl.scene }),
      () => {},
      async () => makeChildActor(sdk, 'weapon.sword').actor,
    ),
  );

  for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(guard.getAnchor(key), undefined, `getAnchor(${key}) must return undefined`);
    await assert.rejects(
      () => guard.equip(key, 'weapon.sword'),
      (e: unknown) => e instanceof sdk.AshfoxEquipError && e.code === 'equip.unknown-socket',
    );
    assert.throws(
      () => sdk.resolveSocketMount({}, key),
      (e: unknown) => e instanceof sdk.AshfoxEquipError && e.code === 'equip.unknown-socket',
    );
    assert.throws(
      () => sdk.validateEquipBinding({}, undefined, key, undefined),
      (e: unknown) => e instanceof sdk.AshfoxEquipError && e.code === 'equip.unknown-socket',
    );
  }
};

const testWorldStreamGeneration = async (sdk: ReturnType<typeof loadThreeSdk>): Promise<void> => {
  const gates = new Map<string, Deferred>();
  const started: string[] = [];
  const released: string[] = [];
  const invalidated: string[] = [];
  let disposed = false;
  const root = new THREE.Group();
  const streamer = sdk.createWorldStreamer({
    manifest: {
      chunkSize: 32,
      seaLevel: 0,
      chunks: [
        { cx: 0, cz: 0, boundsMin: [0, 0, 0], boundsMax: [32, 16, 32] },
        ...Array.from({ length: 8 }, (_, i) => ({
          cx: i + 2,
          cz: 0,
          boundsMin: [(i + 2) * 32, 0, 0],
          boundsMax: [(i + 3) * 32, 16, 32],
        })),
        { cx: 20, cz: 20, boundsMin: [640, 0, 640], boundsMax: [672, 16, 672] },
      ],
    },
    worldBaseUrl: 'world/',
    templates: {
      acquire: async (url: string) => {
        started.push(url);
        const gate = gates.get(url);
        if (gate) await gate.promise;
        return { scene: new THREE.Group(), animations: [], url };
      },
      release: (t: { url: string }) => {
        released.push(t.url);
      },
      invalidate: (url: string) => {
        invalidated.push(url);
      },
    },
    fetchFn: undefined,
    root,
    waterMeshes: new Set(),
    underwater: { refreshMeshes: () => {} },
    floraTimeUniform: { value: 0 },
    floraClones: new Map(),
    streamSidecars: false,
    getRenderer: () => undefined,
    getAtmosphere: () => undefined,
    adoptExportedConfig: () => {},
    onCommitBatch: () => {},
    isDisposed: () => disposed,
    bindWindowMaterials: () => {},
    unbindWindowMaterials: () => {},
  });

  // 4a. Unload while decode is in-flight disposes stale decode without mounting.
  const url00 = 'world/chunks/c_0_0.glb';
  const gUnload = makeDeferred();
  gates.set(url00, gUnload);
  const pUnload = streamer.loadChunk(0, 0);
  streamer.unloadChunk(0, 0);
  gUnload.resolve();
  assert.equal(await pUnload, undefined);
  assert.equal(streamer.loaded.size, 0);
  assert.equal(root.children.length, 0);
  assert.ok(released.includes(url00) && invalidated.includes(url00));

  // 4b. Teleport via streamAround invalidates in-flight out-of-range chunk decode.
  released.length = 0;
  invalidated.length = 0;
  const gTeleport = makeDeferred();
  gates.set(url00, gTeleport);
  const pNear = streamer.streamAround([16, 0, 16], 40);
  const farHandles = await streamer.streamAround([656, 0, 656], 40);
  assert.equal(farHandles.length, 1);
  gTeleport.resolve();
  const nearHandles = await pNear;
  assert.equal(nearHandles.length, 0);
  assert.equal(streamer.loaded.has('0_0'), false);
  assert.equal(streamer.loaded.has('20_20'), true);
  assert.ok(released.includes(url00) && invalidated.includes(url00));

  streamer.unloadChunk(20, 20);
  released.length = 0;
  const slow = makeDeferred();
  gates.set(url00, slow);
  const stale = streamer.loadChunk(0, 0);
  assert.equal(streamer.loadChunk(0, 0), stale);
  streamer.unloadChunk(0, 0);
  gates.delete(url00);
  const fresh = await streamer.loadChunk(0, 0);
  assert.ok(fresh);
  slow.resolve();
  assert.equal(await stale, undefined);
  assert.equal(await streamer.loadChunk(0, 0), fresh);
  assert.equal(root.children.length, 1);
  assert.deepEqual(released, [url00]);
  streamer.unloadChunk(0, 0);
  assert.deepEqual(released, [url00, url00]);

  const frames = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  const raf = globalThis.requestAnimationFrame;
  const cancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    frames.set(nextId, cb);
    return nextId++;
  };
  globalThis.cancelAnimationFrame = (id) => {
    frames.delete(id);
  };
  try {
    const url = (cx: number) => `world/chunks/c_${cx}_0.glb`;
    started.length = 0;
    released.length = 0;
    const gate = makeDeferred();
    for (const x of [2, 3, 4, 5]) gates.set(url(x), gate);
    const loads = [2, 3, 4, 5, 6, 7, 8, 9].map((x) => streamer.loadChunk(x, 0, x === 6 ? 10 : 1));
    const settlements = loads.map(() => 0);
    loads.forEach(
      (load, i) =>
        void load.then(() => {
          settlements[i]!++;
        }),
    );
    assert.deepEqual(started, [2, 3, 4, 5].map(url));
    assert.equal(streamer.loadChunk(7, 0), loads[5]);
    streamer.unloadChunk(9, 0);
    assert.equal(await loads[7], undefined);
    gate.resolve();
    await nextTurn();
    assert.deepEqual(started, [2, 3, 4, 5, 7, 8, 6].map(url), 'priority then FIFO ties');
    assert.equal(frames.size, 1);
    assert.equal(streamer.loadChunk(7, 0), loads[5]);
    streamer.unloadChunk(7, 0);
    assert.equal(await loads[5], undefined);
    assert.deepEqual(released, [url(7)]);
    const frame = frames.get(0)!;
    frames.delete(0);
    frame(0);
    assert.deepEqual([...streamer.loaded.keys()], ['2_0', '3_0']);
    assert.equal(frames.size, 1);
    const late = makeDeferred();
    gates.set(url00, late);
    const decoding = streamer.loadChunk(0, 0);
    disposed = true;
    streamer.dispose();
    assert.equal(frames.size, 0);
    late.resolve();
    assert.equal(await decoding, undefined);
    const results = await Promise.all(loads);
    assert.equal(results.filter(Boolean).length, 2);
    assert.deepEqual(
      settlements,
      loads.map(() => 1),
    );
    assert.deepEqual(released.sort(), started.sort(), 'each acquired template released once');
    assert.equal(root.children.length, 0);
    assert.equal(frames.size, 0);
  } finally {
    if (raf) globalThis.requestAnimationFrame = raf;
    else Reflect.deleteProperty(globalThis, 'requestAnimationFrame');
    if (cancel) globalThis.cancelAnimationFrame = cancel;
    else Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
  }
};

const main = async (): Promise<void> => {
  const sdk = loadThreeSdk();
  await testMalformedReplacement(sdk);
  await testEquipGenerationRaces(sdk);
  await testDamageStateAndCollectAnchors(sdk);
  await testPrototypeSafeSockets(sdk);
  await testWorldStreamGeneration(sdk);
};

async function testMalformedReplacement(sdk: ReturnType<typeof loadThreeSdk>) {
  const tpl = makeGuardScene(['main_hand'], 'host');
  let metadata: Record<string, unknown> = {};
  const host = sdk.createActorInstance(
    'host',
    { template: tpl, root: tpl.scene },
    MANIFEST.assets[0],
    undefined,
    makeActorCtx(
      async () => ({ template: tpl, root: tpl.scene }),
      () => {},
      async (id) => {
        const child = makeChildActor(sdk, id).actor;
        child.root.userData.ashfox = metadata;
        return child;
      },
    ),
  );
  const original = await host.equip('main_hand', 'weapon.sword');
  assert.ok(original);
  const mount = host.anchors.main_hand!;
  for (const armor of [null, {}, { rig: 5, slot: 'main_hand' }, { rig: 'BipedRig', slot: false }]) {
    metadata = { armor };
    await assert.rejects(host.equip('main_hand', 'weapon.sword'), {
      code: 'equip.malformed-armor',
    });
    assert.equal(original.root.parent, mount);
    assert.deepEqual(
      mount.children.map((child) => child.uuid),
      [original.root.uuid],
    );
  }
  host.dispose();
}

const pending = main();
const g = globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] };
if (g.__ashfoxEngineTestPromises) g.__ashfoxEngineTestPromises.push(pending);
else pending.catch((err) => (console.error(err), process.exit(1)));
