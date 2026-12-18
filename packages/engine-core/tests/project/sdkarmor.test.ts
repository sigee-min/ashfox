import assert from 'node:assert/strict';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as THREE from 'three';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { registerTest } from '../support/pending';
import { BASE_ARMOR_ASSETS, loadThreeSdk, makeTestStreamerDeps, withFakeRaf } from './harness';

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
  play(clip: string): THREE.AnimationAction | null;
  dispose(): void;
}
interface ArmorSdk extends Record<string, unknown> {
  createAshfoxRuntime: (opts: Record<string, unknown>) => {
    spawn(id: string, opts: { world: typeof dryWorld }): Promise<TestActor>;
    update(dt: number): void;
    getStats(): { readonly templates: number };
    dispose(): void;
  };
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
}

const modelAsset = (id: string, model: string, extra: Record<string, unknown> = {}) =>
  ({ id, kind: 'model', model, ...extra }) as RuntimeManifestFixture['assets'][number];

const MANIFEST: RuntimeManifestFixture = {
  assets: [
    ...BASE_ARMOR_ASSETS,
    modelAsset('guard_destroyed', 'models/guard_destroyed.glb', {
      rig: { contract: 'BipedRig', slots: ['armor_head', 'main_hand'] },
      damageState: { state: 'destroyed', baseId: 'guard' },
    }),
    modelAsset('quad.horse', 'models/horse.glb', {
      rig: { contract: 'QuadrupedRig', slots: ['armor_head', 'armor_saddle'] },
    }),
    modelAsset('prop.crate', 'models/crate.glb'),
    modelAsset('armor.horse_chanfron', 'armor/horse_chanfron.glb', {
      armor: { rig: 'QuadrupedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'war_barding' },
    }),
    modelAsset('armor.horse_saddle', 'armor/horse_saddle.glb', {
      armor: { rig: 'QuadrupedRig', slot: 'armor_saddle', clearanceU: 0.5, setId: 'war_barding' },
    }),
    modelAsset('weapon.greatsword', 'weapons/greatsword.glb'),
    modelAsset('prop.plain_badge', 'props/badge.glb'),
    ...['bad_null', 'bad_string', 'bad_empty_rig', 'bad_nan_clearance'].map((k) =>
      modelAsset(`armor.${k}`, `armor/${k}.glb`),
    ),
  ],
};

interface Deferred {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}
const makeDeferred = (): Deferred => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
};

const makeAnchor = (
  id: string,
  pos: readonly [number, number, number] = [0, 0, 0],
  rot?: readonly [number, number, number],
): THREE.Object3D => {
  const node = new THREE.Object3D();
  node.name = `anchor_${id}`;
  node.position.set(pos[0], pos[1], pos[2]);
  if (rot) node.rotation.set(rot[0], rot[1], rot[2]);
  node.userData = { ashfox: { hook: { kind: 'anchor', id, schema: 'rig.socket' } } };
  return node;
};

const buildRigScene = (
  contract: string,
  slots: readonly string[],
  clipName?: string,
  angleY = Math.PI / 2,
) => {
  const scene = new THREE.Group();
  scene.userData = { ashfox: { rig: { contract, slots } } };
  const bone = new THREE.Object3D();
  bone.name = 'root_bone';
  bone.position.set(0, 1.0, 0);
  for (const s of slots) {
    const rot: readonly [number, number, number] | undefined =
      s === 'armor_head' ? [0, Math.PI / 2, 0] : s === 'armor_saddle' ? [0, Math.PI, 0] : undefined;
    bone.add(makeAnchor(s, [0, 0.2, 0.05], rot));
  }
  scene.add(bone);
  const animations: THREE.AnimationClip[] = [];
  if (clipName) {
    const q0 = new THREE.Quaternion();
    const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), angleY);
    const clip = new THREE.AnimationClip(clipName, 1, [
      new THREE.QuaternionKeyframeTrack(
        'root_bone.quaternion',
        [0, 1],
        [q0.x, q0.y, q0.z, q0.w, q1.x, q1.y, q1.z, q1.w],
      ),
    ]);
    clip.userData = { ashfoxLoop: 'loop' };
    animations.push(clip);
  }
  return { scene, animations };
};

const makePiece = (
  userData: Record<string, unknown>,
  slotName: string,
  mountPos: readonly [number, number, number] = [0, 0, 0],
  mountRot: readonly [number, number, number] = [0, 0, 0],
  onDisposeGeo?: () => void,
) => {
  const scene = new THREE.Group();
  scene.userData = userData;
  const geo = new THREE.BoxGeometry(0.3, 0.3, 0.3);
  if (onDisposeGeo) {
    const orig = geo.dispose.bind(geo);
    geo.dispose = () => (onDisposeGeo(), orig());
  }
  const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial());
  mesh.name = `${slotName}_mesh`;
  scene.add(mesh, makeAnchor('mount', mountPos, mountRot));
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
  sdk: ArmorSdk,
  id: string,
  armor?: { rig: string; slot: string; clearanceU: number },
) => {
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
      () => (isDisposed = true),
    ),
  );
  return { actor, disposed: () => isDisposed };
};

const assertAligned = (a: THREE.Object3D, b: THREE.Object3D, label: string): void => {
  a.updateMatrixWorld(true);
  b.updateMatrixWorld(true);
  assert.ok(
    a.getWorldPosition(new THREE.Vector3()).distanceTo(b.getWorldPosition(new THREE.Vector3())) <
      1e-4,
    label,
  );
  assert.ok(
    Math.abs(
      a
        .getWorldQuaternion(new THREE.Quaternion())
        .dot(b.getWorldQuaternion(new THREE.Quaternion())),
    ) > 0.9999,
    label,
  );
};

const armorSpec = (
  armor: unknown,
  slotName: string,
  pos: readonly [number, number, number] = [0, 0, 0],
  rot: readonly [number, number, number] = [0, 0, 0],
) => [{ ashfox: { armor } }, slotName, pos, rot] as const;

const run = async (): Promise<void> => {
  const sdk = loadThreeSdk<ArmorSdk>(MANIFEST.assets.map((a) => a.id));
  const loadCounts = new Map<string, number>();
  let helmGeoDisposes = 0;

  const pieceSpecs: Record<string, ReturnType<typeof armorSpec>> = {
    'armor/iron_helm.glb': armorSpec(
      { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'iron_plate' },
      'armor_head',
      [0.12, -0.2, 0.08],
      [0, Math.PI / 2, 0],
    ),
    'armor/gold_helm.glb': armorSpec(
      { rig: 'BipedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'gold_plate' },
      'armor_head',
      [0, 0.15, -0.05],
      [0, Math.PI, 0],
    ),
    'armor/iron_cuirass.glb': armorSpec(
      { rig: 'BipedRig', slot: 'armor_chest', clearanceU: 0.5, setId: 'iron_plate' },
      'armor_chest',
      [0.05, 0.1, -0.1],
      [0, (3 * Math.PI) / 2, 0],
    ),
    'armor/iron_gauntlet_l.glb': armorSpec(
      { rig: 'BipedRig', slot: 'armor_hand_l', clearanceU: 0.4, setId: 'iron_plate' },
      'armor_hand_l',
      [0, 0.05, 0],
    ),
    'armor/horse_chanfron.glb': armorSpec(
      { rig: 'QuadrupedRig', slot: 'armor_head', clearanceU: 0.5, setId: 'war_barding' },
      'armor_head',
      [0, -0.08, 0.1],
      [0, Math.PI / 2, 0],
    ),
    'armor/horse_saddle.glb': armorSpec(
      { rig: 'QuadrupedRig', slot: 'armor_saddle', clearanceU: 0.5, setId: 'war_barding' },
      'armor_saddle',
      [0, -0.1, 0.04],
      [0, Math.PI, 0],
    ),
    'armor/bad_null.glb': armorSpec(null, 'bad'),
    'armor/bad_string.glb': armorSpec('invalid', 'bad'),
    'armor/bad_empty_rig.glb': armorSpec({ rig: '', slot: 'armor_head', clearanceU: 0.5 }, 'bad'),
    'armor/bad_nan_clearance.glb': armorSpec(
      { rig: 'BipedRig', slot: 'armor_head', clearanceU: Number.NaN },
      'bad',
    ),
  };

  const loader = {
    loadAsync: async (url: string) => {
      loadCounts.set(url, (loadCounts.get(url) ?? 0) + 1);
      if (url === 'models/guard.glb')
        return buildRigScene(
          'BipedRig',
          ['armor_head', 'armor_chest', 'armor_hand_l', 'main_hand', 'off_hand'],
          'walk',
        );
      if (url === 'models/guard_damaged.glb')
        return buildRigScene('BipedRig', ['armor_head', 'armor_chest', 'main_hand'], 'walk');
      if (url === 'models/horse.glb')
        return buildRigScene('QuadrupedRig', ['armor_head', 'armor_saddle'], 'gallop', Math.PI / 3);
      if (url === 'models/crate.glb')
        return {
          scene: new THREE.Group().add(makeAnchor('armor_head', [0, 1, 0])),
          animations: [],
        };
      if (url === 'weapons/greatsword.glb')
        return {
          scene: new THREE.Group().add(
            new THREE.Mesh(new THREE.BoxGeometry(0.1, 1.2, 0.1), new THREE.MeshStandardMaterial()),
            makeAnchor('grip', [0, -0.4, 0], [0, 0, Math.PI / 2]),
          ),
          animations: [],
        };
      if (url === 'props/badge.glb')
        return {
          scene: new THREE.Group().add(
            new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshStandardMaterial()),
          ),
          animations: [],
        };
      const spec = pieceSpecs[url];
      if (spec)
        return makePiece(
          spec[0],
          spec[1],
          spec[2],
          spec[3],
          url === 'armor/iron_helm.glb' ? () => (helmGeoDisposes += 1) : undefined,
        );
      throw new Error(`Unexpected URL: ${url}`);
    },
  };

  const isEquipError = (code: string, socket?: string) => (e: unknown) =>
    e instanceof sdk.AshfoxEquipError &&
    e.code === code &&
    (socket === undefined || e.socket === socket);

  const runtime = sdk.createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: gameWireFixture(MANIFEST.assets),
    loader,
  });

  // 1. Multi-rig equip, alignment, bone-following, weapon/swap/fallback, fail-closed validation, damage-state & cache sharing.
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
  const horseSet = await horse.equipArmorSet({
    armor_head: 'armor.horse_chanfron',
    armor_saddle: 'armor.horse_saddle',
  });
  assert.deepEqual(horse.getEquippedArmor(), {
    armor_head: 'armor.horse_chanfron',
    armor_saddle: 'armor.horse_saddle',
  });
  assert.ok(guard.play('walk') && horse.play('gallop'));
  for (let i = 0; i < 4; i += 1) {
    assertAligned(equippedSet.armor_head!.anchors.mount!, guard.anchors.armor_head!, `walk f${i}`);
    assertAligned(
      equippedSet.armor_chest!.anchors.mount!,
      guard.anchors.armor_chest!,
      `chest f${i}`,
    );
    assertAligned(
      horseSet.armor_saddle!.anchors.mount!,
      horse.anchors.armor_saddle!,
      `gallop f${i}`,
    );
    runtime.update(0.2);
  }

  const sword = await guard.equip('main_hand', 'weapon.greatsword');
  assert.ok(sword);
  assertAligned(sword.anchors.grip!, guard.anchors.main_hand!, 'weapon anchor_grip');
  assert.equal(guard.getEquippedArmor().main_hand, undefined);

  const headMount = guard.anchors.armor_head!;
  const goldHelm = await guard.equip('armor_head', 'armor.gold_helm');
  assert.ok(
    headMount.children.length === 1 && guard.getEquippedArmor().armor_head === 'armor.gold_helm',
  );
  assertAligned(goldHelm!.anchors.mount!, headMount, 'swapped gold helm');

  const badge = await guard.equip('off_hand', 'prop.plain_badge');
  assert.ok(badge);
  assert.deepEqual(badge.root.position.toArray(), [0, 0, 0]);
  guard.unequip('off_hand');
  assert.equal(guard.anchors.off_hand!.children.length, 0);

  const crate = await runtime.spawn('prop.crate', { world: dryWorld });
  for (const [actor, socket, assetId, code] of [
    [guard, 'armor_saddle', 'armor.horse_saddle', 'equip.unknown-socket'],
    [horse, 'armor_hand_l', 'armor.iron_gauntlet_l', 'equip.unknown-socket'],
    [guard, 'armor_head', 'armor.horse_chanfron', 'equip.rig-mismatch'],
    [guard, 'armor_chest', 'armor.iron_helm', 'equip.slot-mismatch'],
    [crate, 'armor_head', 'armor.iron_helm', 'equip.missing-host-rig'],
  ] as const) {
    await assert.rejects(() => actor.equip(socket, assetId), isEquipError(code));
  }
  crate.dispose();

  const beforeArmor = guard.getEquippedArmor();
  await assert.rejects(
    () => guard.equipArmorSet({ armor_head: 'armor.iron_helm', armor_chest: 'armor.iron_helm' }),
    isEquipError('equip.slot-mismatch'),
  );
  assert.deepEqual(guard.getEquippedArmor(), beforeArmor);

  await guard.setDamageState('damaged');
  assert.equal(guard.damageState, 'damaged');
  assert.deepEqual(guard.getEquippedArmor(), {
    armor_chest: 'armor.iron_cuirass',
    armor_head: 'armor.gold_helm',
  });
  assert.equal(guard.anchors.main_hand!.children.length, 1);
  guard.unequipAllArmor();
  assert.deepEqual(guard.getEquippedArmor(), {});
  assert.ok(
    guard.anchors.armor_head!.children.length === 0 &&
      guard.anchors.main_hand!.children.length === 1,
  );

  for (const badId of [
    'armor.bad_null',
    'armor.bad_string',
    'armor.bad_empty_rig',
    'armor.bad_nan_clearance',
  ]) {
    await assert.rejects(
      () => guard.equip('armor_chest', badId),
      isEquipError('equip.malformed-armor', 'armor_chest'),
    );
    assert.equal(guard.anchors.armor_chest!.children.length, 0);
  }

  // Concurrent setDamageState rollback during paused equipArmorSet + staged-actor disposal before teardown.
  const stagedChildren: TestActor[] = [];
  const [pause, started] = [makeDeferred(), makeDeferred()];
  const intactTpl = buildRigScene('BipedRig', [
    'armor_head',
    'armor_chest',
    'armor_hand_l',
    'main_hand',
  ]);
  const damagedTpl = buildRigScene('BipedRig', ['armor_head', 'armor_chest', 'main_hand']);
  const gHard = sdk.createActorInstance(
    'biped.guard',
    { template: intactTpl, root: intactTpl.scene },
    MANIFEST.assets[0]!,
    undefined,
    makeActorCtx(
      async () => ({ template: damagedTpl, root: damagedTpl.scene }),
      () => {},
      async (assetId) => {
        if (assetId === 'armor.iron_cuirass') {
          started.resolve();
          await pause.promise;
        }
        const child = await runtime.spawn(assetId, { world: dryWorld });
        child.root.removeFromParent();
        if (assetId !== 'armor.iron_helm') stagedChildren.push(child);
        return child;
      },
    ),
  );
  const origHelm = (await gHard.equip('armor_head', 'armor.iron_helm'))!;
  const setP = gHard.equipArmorSet({
    armor_head: 'armor.gold_helm',
    armor_hand_l: 'armor.iron_gauntlet_l',
    armor_chest: 'armor.iron_cuirass',
  });
  await started.promise;
  await gHard.setDamageState('damaged');
  pause.resolve();
  await assert.rejects(() => setP, isEquipError('equip.unknown-socket', 'armor_hand_l'));
  assert.deepEqual(gHard.getEquippedArmor(), { armor_head: 'armor.iron_helm' });
  assert.ok(
    origHelm.lifecycleState === 'alive' && gHard.anchors.armor_head!.children[0] === origHelm.root,
  );
  assert.equal(stagedChildren.length, 3);
  for (const s of stagedChildren)
    assert.ok(s.lifecycleState === 'disposed' && s.root.parent === null);
  gHard.dispose();

  // Template-cache sharing across 4 NPCs + single geometry dispose on teardown.
  const squad = await Promise.all(
    Array.from({ length: 4 }, () => runtime.spawn('biped.guard', { world: dryWorld })),
  );
  const helms = await Promise.all(squad.map((g) => g.equip('armor_head', 'armor.iron_helm')));
  assert.equal(loadCounts.get('armor/iron_helm.glb'), 1);
  const firstMesh = helms[0]!.root.getObjectByName('armor_head_mesh') as THREE.Mesh;
  for (const h of helms.slice(1)) {
    const m = h!.root.getObjectByName('armor_head_mesh') as THREE.Mesh;
    assert.ok(m.geometry === firstMesh.geometry && m.material === firstMesh.material);
  }
  for (const g of squad) g.dispose();
  guard.dispose();
  horse.dispose();
  runtime.dispose();
  assert.ok(helmGeoDisposes === 1 && runtime.getStats().templates === 0);

  // 2. Malformed replacement preserves existing mounted weapon + equip generation races.
  {
    const gates = new Map<string, Deferred>();
    const spawned: { id: string; disposed: () => boolean }[] = [];
    let metaOverride: Record<string, unknown> | null = null;
    const tpl = buildRigScene('BipedRig', ['armor_head', 'armor_chest', 'main_hand']);
    const actor = sdk.createActorInstance(
      'biped.guard',
      { template: tpl, root: tpl.scene },
      MANIFEST.assets[0]!,
      undefined,
      makeActorCtx(
        async () => ({ template: tpl, root: tpl.scene }),
        () => {},
        async (assetId) => {
          const gate = gates.get(assetId);
          if (gate) await gate.promise;
          const created = makeChildActor(
            sdk,
            assetId,
            MANIFEST.assets.find((a) => a.id === assetId)?.armor,
          );
          if (metaOverride) created.actor.root.userData.ashfox = metaOverride;
          spawned.push({ id: assetId, disposed: created.disposed });
          return created.actor;
        },
      ),
    );
    const origWep = (await actor.equip('main_hand', 'weapon.greatsword'))!;
    const mount = actor.anchors.main_hand!;
    for (const armor of [
      null,
      {},
      { rig: 5, slot: 'main_hand' },
      { rig: 'BipedRig', slot: false },
    ]) {
      metaOverride = { armor };
      await assert.rejects(actor.equip('main_hand', 'weapon.greatsword'), {
        code: 'equip.malformed-armor',
      });
      assert.ok(origWep.root.parent === mount);
      assert.deepEqual(
        mount.children.map((c) => c.uuid),
        [origWep.root.uuid],
      );
    }
    metaOverride = null;

    const slowIron = makeDeferred();
    gates.set('armor.iron_helm', slowIron);
    const pSlow = actor.equip('armor_head', 'armor.iron_helm');
    assert.equal((await actor.equip('armor_head', 'armor.gold_helm'))?.id, 'armor.gold_helm');
    slowIron.resolve();
    assert.equal(await pSlow, null);
    assert.deepEqual(actor.getEquippedArmor(), { armor_head: 'armor.gold_helm' });
    assert.equal(spawned.find((s) => s.id === 'armor.iron_helm')?.disposed(), true);

    const gUnequip = makeDeferred();
    gates.set('armor.iron_cuirass', gUnequip);
    const pCuirass = actor.equip('armor_chest', 'armor.iron_cuirass');
    actor.unequip('armor_chest');
    gUnequip.resolve();
    assert.ok((await pCuirass) === null && spawned.at(-1)?.disposed() === true);

    const [gArmor, gWep] = [makeDeferred(), makeDeferred()];
    gates.set('armor.iron_cuirass', gArmor);
    gates.set('weapon.greatsword', gWep);
    const pArmor = actor.equip('armor_chest', 'armor.iron_cuirass');
    const pWep = actor.equip('main_hand', 'weapon.greatsword');
    actor.unequipAllArmor();
    gArmor.resolve();
    gWep.resolve();
    assert.ok((await pArmor) === null && (await pWep)?.id === 'weapon.greatsword');
    assert.deepEqual(actor.getEquippedArmor(), {});

    const gSet = makeDeferred();
    gates.set('armor.iron_cuirass', gSet);
    gates.delete('armor.iron_helm');
    const pSetRace = actor.equipArmorSet({
      armor_head: 'armor.iron_helm',
      armor_chest: 'armor.iron_cuirass',
    });
    await Promise.resolve();
    actor.unequip('armor_head');
    gSet.resolve();
    assert.deepEqual(await pSetRace, {});

    const gDisp = makeDeferred();
    gates.set('armor.gold_helm', gDisp);
    const pDisp = actor.equip('armor_head', 'armor.gold_helm');
    actor.dispose();
    gDisp.resolve();
    await assert.rejects(() => pDisp, isEquipError('equip.disposed'));
    assert.equal(spawned.at(-1)?.disposed(), true);
  }

  // 3. collectAnchors failure, out-of-order setDamageState & prototype-safe sockets.
  {
    const [tIntact, tDamaged, tDestroyed, tBroken] = [
      buildRigScene('BipedRig', ['armor_head', 'armor_chest', 'main_hand']),
      buildRigScene('BipedRig', ['armor_head', 'armor_chest', 'main_hand']),
      buildRigScene('BipedRig', ['armor_head', 'main_hand']),
      buildRigScene('BipedRig', ['main_hand']),
    ];
    const [dmgStart, dmgSlow] = [makeDeferred(), makeDeferred()];
    const released: unknown[] = [];
    let failDmg = true;
    const actor = sdk.createActorInstance(
      'biped.guard',
      { template: tIntact, root: tIntact.scene },
      MANIFEST.assets[0]!,
      { anchors: [{ id: 'armor_head' }] },
      makeActorCtx(
        async (url) => {
          if (url === 'models/guard_damaged.glb') {
            if (failDmg) return { template: tBroken, root: tBroken.scene };
            dmgStart.resolve();
            await dmgSlow.promise;
            return { template: tDamaged, root: tDamaged.scene };
          }
          return { template: tDestroyed, root: tDestroyed.scene };
        },
        (t) => released.push(t),
        async (id) =>
          makeChildActor(sdk, id, MANIFEST.assets.find((a) => a.id === id)?.armor).actor,
      ),
    );
    const helm = (await actor.equip('armor_head', 'armor.iron_helm'))!;
    await assert.rejects(() => actor.setDamageState('damaged'), /anchor_armor_head/);
    assert.ok(
      released.includes(tBroken) &&
        actor.damageState === 'intact' &&
        helm.root.parent === actor.anchors.armor_head,
    );

    failDmg = false;
    const pDmg = actor.setDamageState('damaged');
    await dmgStart.promise;
    await actor.setDamageState('destroyed');
    assert.equal(actor.damageState, 'destroyed');
    dmgSlow.resolve();
    await pDmg;
    assert.ok(
      actor.damageState === 'destroyed' &&
        released.includes(tDamaged) &&
        helm.lifecycleState === 'alive',
    );

    for (const key of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      assert.equal(actor.getAnchor(key), undefined);
      await assert.rejects(
        () => actor.equip(key, 'weapon.greatsword'),
        isEquipError('equip.unknown-socket'),
      );
      assert.throws(() => sdk.resolveSocketMount({}, key), isEquipError('equip.unknown-socket'));
      assert.throws(
        () => sdk.validateEquipBinding({}, undefined, key, undefined),
        isEquipError('equip.unknown-socket'),
      );
    }
    actor.dispose();
  }

  // 4. WorldStreamer async generation races, priority/FIFO queue, RAF commits & disposal.
  {
    const gates = new Map<string, Deferred>();
    const [started, released, invalidated]: [string[], string[], string[]] = [[], [], []];
    let disposed = false;
    const root = new THREE.Group();
    const streamer = sdk.createWorldStreamer(
      makeTestStreamerDeps({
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
        templates: {
          acquire: async (url: string) => {
            started.push(url);
            const gate = gates.get(url);
            if (gate) await gate.promise;
            return { scene: new THREE.Group(), animations: [], url };
          },
          release: (t: { url: string }) => released.push(t.url),
          invalidate: (url: string) => invalidated.push(url),
        },
        root,
        underwater: { refreshMeshes: () => {} },
        isDisposed: () => disposed,
      }),
    );

    const url00 = 'world/chunks/c_0_0.glb';
    const gUnload = makeDeferred();
    gates.set(url00, gUnload);
    const pUnload = streamer.loadChunk(0, 0);
    streamer.unloadChunk(0, 0);
    gUnload.resolve();
    assert.ok(
      (await pUnload) === undefined &&
        streamer.loaded.size === 0 &&
        released.includes(url00) &&
        invalidated.includes(url00),
    );

    released.length = invalidated.length = 0;
    const gTele = makeDeferred();
    gates.set(url00, gTele);
    const pNear = streamer.streamAround([16, 0, 16], 40);
    assert.equal((await streamer.streamAround([656, 0, 656], 40)).length, 1);
    gTele.resolve();
    assert.ok(
      (await pNear).length === 0 &&
        !streamer.loaded.has('0_0') &&
        streamer.loaded.has('20_20') &&
        released.includes(url00),
    );

    streamer.unloadChunk(20, 20);
    released.length = 0;
    const slow = makeDeferred();
    gates.set(url00, slow);
    const stale = streamer.loadChunk(0, 0);
    assert.equal(streamer.loadChunk(0, 0), stale);
    streamer.unloadChunk(0, 0);
    gates.delete(url00);
    const fresh = await streamer.loadChunk(0, 0);
    slow.resolve();
    assert.ok((await stale) === undefined && (await streamer.loadChunk(0, 0)) === fresh);
    assert.deepEqual(released, [url00]);
    streamer.unloadChunk(0, 0);
    assert.deepEqual(released, [url00, url00]);

    await withFakeRaf(async (frames) => {
      const url = (cx: number) => `world/chunks/c_${cx}_0.glb`;
      started.length = released.length = 0;
      const gate = makeDeferred();
      for (const x of [2, 3, 4, 5]) gates.set(url(x), gate);
      const loads = [2, 3, 4, 5, 6, 7, 8, 9].map((x) => streamer.loadChunk(x, 0, x === 6 ? 10 : 1));
      const settlements = loads.map(() => 0);
      loads.forEach((l, i) => void l.then(() => (settlements[i]! += 1)));
      assert.deepEqual(started, [2, 3, 4, 5].map(url));
      assert.equal(streamer.loadChunk(7, 0), loads[5]);
      streamer.unloadChunk(9, 0);
      assert.equal(await loads[7], undefined);
      gate.resolve();
      await nextTurn();
      assert.deepEqual(started, [2, 3, 4, 5, 7, 8, 6].map(url));
      streamer.unloadChunk(7, 0);
      assert.equal(await loads[5], undefined);
      assert.deepEqual(released, [url(7)]);
      const [firstId, frame] = frames.entries().next().value!;
      frames.delete(firstId);
      frame(0);
      assert.deepEqual([...streamer.loaded.keys()], ['2_0', '3_0']);
      const late = makeDeferred();
      gates.set(url00, late);
      const decoding = streamer.loadChunk(0, 0);
      disposed = true;
      streamer.dispose();
      late.resolve();
      assert.equal(await decoding, undefined);
      assert.equal((await Promise.all(loads)).filter(Boolean).length, 2);
      assert.deepEqual(
        settlements,
        loads.map(() => 1),
      );
      assert.deepEqual(released.sort(), started.sort());
      assert.ok(root.children.length === 0 && frames.size === 0);
    });
  }
  console.log(
    'sdkarmor: multi-rig equip, hardening rollback, malformed metadata & async-gen races ok',
  );
};

registerTest(run());
