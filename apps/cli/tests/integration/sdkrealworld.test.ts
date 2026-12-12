// Runtime SDKs against REAL exported products (model + VFX half): a CLI build of showcase sources
// into a game pack, loaded through the generated three.js SDK with the real GLTFLoader, plus the
// Unity VFX data contract checked against the same assets.json and .vfx.json. The world half is
// sdkworldruntime.test.ts and sdkworlddata.test.ts so each unit stays inside the CI straggler budget.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertUnityEntryKeys,
  createFileLoader,
  fileFetch,
  loadThreeSdk,
  THREE,
  unityFields,
  withRealPack,
} from './support/sdkreal';

const checkVfxRuntime = async (packDir: string, sdkDir: string, manifest: any) => {
  const createAshfoxRuntime = loadThreeSdk(sdkDir);
  const diagnostics: Array<{ code: string; assetId?: string }> = [];
  const spawned: Array<{ id: string; loop: boolean }> = [];
  const scene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene,
    manifestUrl: path.join(packDir, 'assets.json'),
    fetchFn: fileFetch,
    loader: createFileLoader(),
    onDiagnostic: (d: { code: string; assetId?: string }) => diagnostics.push(d),
    onVfxSpawn: (ev: { id: string; loop: boolean }) => spawned.push(ev),
  });
  try {
    // #R4-1: a cue name resolves to the packed kind:"vfx" entry and draws its real GLB.
    const once = await runtime.spawnVfx('spore_bloom', scene);
    assert.ok(once, JSON.stringify(diagnostics));
    assert.equal(once.loop, false);
    let meshes = 0;
    once.object.traverse((o: { isMesh?: boolean }) => (meshes += o.isMesh ? 1 : 0));
    assert.ok(meshes > 0, 'packed VFX GLB must contain geometry, not an empty placeholder');
    // #R4-4: `once` retires at the manifest duration; `loop` outlives many periods until stopped.
    const onceEntry = manifest.assets.find((a: { id: string }) => a.id === 'vfx.spore_bloom');
    const loopEntry = manifest.assets.find((a: { id: string }) => a.id === 'vfx.firefly_spiral');
    assert.equal(onceEntry.loop, 'once');
    assert.equal(loopEntry.loop, 'loop');
    const looping = await runtime.spawnVfx('vfx.firefly_spiral', scene);
    assert.ok(looping);
    assert.equal(looping.loop, true);
    runtime.update(onceEntry.durationSeconds * 0.5);
    assert.equal(runtime.getStats().vfx.active, 2);
    runtime.update(onceEntry.durationSeconds);
    assert.deepEqual(runtime.getStats().vfx, { active: 1, pooled: 1 });
    for (let i = 0; i < 10; i += 1) runtime.update(loopEntry.durationSeconds);
    assert.equal(runtime.getStats().vfx.active, 1, 'loop VFX survives ten periods');
    assert.equal(looping.object.parent, scene);
    looping.stop();
    runtime.update(0.016);
    assert.deepEqual(runtime.getStats().vfx, { active: 0, pooled: 2 });
    // Unresolvable ids are diagnosed, never drawn as an empty group.
    assert.equal(await runtime.spawnVfx('no_such_effect', scene), null);
    assert.deepEqual(diagnostics, [
      {
        code: 'vfx.unresolved',
        assetId: 'no_such_effect',
        message: 'VFX "no_such_effect" has no kind:"vfx" manifest entry with a model',
      },
    ]);

    // A real model cue (`cue 0.1s vfx "spore_bloom"`) reaches the packed VFX through the actor.
    const actor = await runtime.spawn('prop.clockwork_tram', {
      world: { bindDynamicEntity: () => () => {}, queryWetExposureAt: () => 1 },
    });
    spawned.length = 0;
    assert.ok(actor.play('collect'), 'clockwork_tram exports its collect clip');
    actor.update(0.2);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(
      spawned.map((e) => [e.id, e.loop]),
      [['spore_bloom', false]],
    );
    actor.dispose();
  } finally {
    runtime.dispose();
  }
};

const checkVfxDataContract = (packDir: string, sdkDir: string, manifest: any) => {
  const cs = fs.readFileSync(path.join(sdkDir, 'AshfoxRuntime.cs'), 'utf8');
  const entryFields = unityFields(cs, 'AshfoxAssetEntry');
  const vfxEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'vfx');
  assertUnityEntryKeys(entryFields, 'vfx', vfxEntry);
  assert.ok(entryFields.includes('durationSeconds'));
  const spec = JSON.parse(fs.readFileSync(path.join(packDir, vfxEntry.vfxSpec), 'utf8'));
  for (const field of unityFields(cs, 'AshfoxVfxSpec')) {
    assert.ok(field in spec, `Unity AshfoxVfxSpec.${field} is absent from the real .vfx.json`);
  }
  assert.equal(spec.loop, vfxEntry.loop);
  assert.equal(spec.durationSeconds, vfxEntry.durationSeconds);
};

withRealPack(
  {
    sources: ['models/clockwork_tram', 'vfx/spore_bloom', 'vfx/firefly_spiral'],
    sourceOverrides: {
      'assets/models/clockwork_tram.ashfox': fs
        .readFileSync(
          path.join(__dirname, '../../../../showcase/assets/models/clockwork_tram.ashfox'),
          'utf8',
        )
        .replace(
          'motion collect for Rig {',
          'motion collect for Rig {\n    cue 0.1s vfx "spore_bloom";',
        ),
      'assets/vfx/firefly_spiral.ashfox': fs
        .readFileSync(
          path.join(__dirname, '../../../../showcase/assets/vfx/firefly_spiral.ashfox'),
          'utf8',
        )
        .replace('loop = once;', 'loop = loop;'),
    },
    assets: [
      {
        kind: 'model',
        id: 'prop.clockwork_tram',
        source: 'clockwork_tram',
        path: 'models/clockwork_tram',
      },
      {
        kind: 'vfx',
        id: 'vfx.spore_bloom',
        source: 'spore_bloom',
        path: 'vfx/spore_bloom',
      },
      {
        kind: 'vfx',
        id: 'vfx.firefly_spiral',
        source: 'firefly_spiral',
        path: 'vfx/firefly_spiral',
      },
    ],
  },
  async (packDir, sdkDir, manifest) => {
    await checkVfxRuntime(packDir, sdkDir, manifest);
    checkVfxDataContract(packDir, sdkDir, manifest);
  },
)
  .then(() => console.log('ashfox runtime SDK real-product parity tests ok (model + vfx)'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
