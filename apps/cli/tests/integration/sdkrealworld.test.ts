// Runtime SDKs against REAL exported products (model + VFX half): a CLI build of showcase sources
// into a game pack, loaded through the generated three.js SDK with the real GLTFLoader, plus the
// Unity VFX data contract checked against the same manifest.json and .vfx.json. The world half is
// checked against one shared build in sdkworld.test.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import type { BufferGeometry, DataTexture, Material, Mesh, Object3D, Texture } from 'three';
import {
  HAMLET_CONFIGURATION,
  hamletFiles,
} from '../../../../packages/engine-core/tests/support/hamlet';
import {
  finishFile,
  fixtureModelPath,
  propSource,
} from '../../../../packages/engine-core/tests/support/propmodel';
import { showcaseSource } from './support/observecheck';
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
    manifestUrl: path.join(packDir, 'manifest.json'),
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

const checkWorldContractsAndRuntime = async (packDir: string, sdkDir: string, manifest: any) => {
  const cs = fs.readFileSync(path.join(sdkDir, 'AshfoxRuntime.cs'), 'utf8');
  const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
  assertUnityEntryKeys(unityFields(cs, 'AshfoxAssetEntry'), 'world', worldEntry);
  const world = JSON.parse(fs.readFileSync(path.join(packDir, worldEntry.meta), 'utf8'));
  for (const field of unityFields(cs, 'AshfoxWorldManifest')) {
    assert.ok(field in world, `Unity AshfoxWorldManifest.${field} is absent from .world.json`);
  }
  const gd = fs.readFileSync(path.join(sdkDir, 'ashfox_runtime.gd'), 'utf8');
  for (const [, key] of gd.matchAll(/manifest\.get\("(\w+)"/g)) {
    assert.ok(key! in world, `Godot reads world key "${key}" absent from .world.json`);
  }
  assert.match(gd, /AshfoxGameWire\.manifest_error\(parsed\)/, 'Godot validates manifest.json');
  assert.match(gd, /for entry in manifest\["assets"\]:/);

  const createAshfoxRuntime = loadThreeSdk(sdkDir);
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: path.join(packDir, 'manifest.json'),
    fetchFn: fileFetch,
    loader: createFileLoader(),
    onDiagnostic: () => {},
  });
  try {
    const loaded = await runtime.loadWorld('lantern_harbor');
    assert.equal(loaded.manifest.chunks.length, worldEntry.chunkCount);
    assert.equal(loaded.manifest.size, worldEntry.size);
    assert.ok(loaded.horizon.children.length > 0);
    loaded.dispose();
  } finally {
    runtime.dispose();
  }
};

type RollbackResource = BufferGeometry | Material | Texture;

const checkTruncatedNpcRollback = async (packDir: string, sdkDir: string, metaPath: string) => {
  const createAshfoxRuntime = loadThreeSdk(sdkDir);
  const scene = new THREE.Scene();
  const manifestPath = path.join(packDir, metaPath);
  const archetypes: string[] = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).worldState.life
    .residentModels;
  assert.ok(archetypes.length >= 2, 'exercise partial crowd construction');
  const truncated = `${archetypes.at(-1)}.bat.bin`;
  const loader = createFileLoader();
  const acquired = new Set<RollbackResource>();
  const disposed = new Map<RollbackResource, number>();
  const track = (r: RollbackResource): void => {
    if (acquired.has(r)) return;
    acquired.add(r);
    r.addEventListener('dispose', () => disposed.set(r, (disposed.get(r) ?? 0) + 1));
  };
  let disposedBats = 0;
  let crowdAllocations = 0;
  const disposeDT = THREE.DataTexture.prototype.dispose;
  const cloneGeom = THREE.BufferGeometry.prototype.clone;
  const cloneMat = THREE.Material.prototype.clone;
  const mocks = [
    mock.method(THREE.DataTexture.prototype, 'dispose', function (this: DataTexture) {
      if (this.image.data instanceof Uint16Array) disposedBats++;
      disposeDT.call(this);
    }),
    mock.method(THREE.BufferGeometry.prototype, 'clone', function (this: BufferGeometry) {
      const c: BufferGeometry = cloneGeom.call(this);
      if (acquired.has(this)) {
        track(c);
        crowdAllocations++;
      }
      return c;
    }),
    mock.method(THREE.Material.prototype, 'clone', function (this: Material) {
      const c: Material = cloneMat.call(this);
      if (acquired.has(this)) {
        track(c);
        crowdAllocations++;
      }
      return c;
    }),
  ];
  const runtime = createAshfoxRuntime({
    scene,
    loader: {
      ...loader,
      loadAsync: async (url: string) => {
        const gltf = await loader.loadAsync(url);
        (gltf.scene as Object3D).traverse((obj) => {
          const mesh = obj as Mesh;
          if (!mesh.isMesh) return;
          track(mesh.geometry);
          for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
            track(mat);
            for (const v of Object.values(mat)) if (v instanceof THREE.Texture) track(v as Texture);
          }
        });
        return gltf;
      },
    },
    fetchFn: async (url: string) =>
      url.endsWith(truncated)
        ? { ok: true, arrayBuffer: async () => new ArrayBuffer(2) }
        : fileFetch(url),
  });
  try {
    await assert.rejects(runtime.loadWorld(manifestPath), /BAT texture truncated/);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scene.children.length, 0, 'failed load leaves no world or life root');
    assert.equal(disposedBats, archetypes.length - 1, 'all previously built BAT textures released');
    assert.ok(crowdAllocations > 0, 'earlier real crowds allocated before the later failure');
    for (const r of acquired) assert.equal(disposed.get(r), 1);
  } finally {
    mocks.forEach((m) => m.mock.restore());
    runtime.dispose();
  }
};

const materializeHamletRollback = (dir: string) => {
  const props = [
    'village_lantern',
    'village_well',
    'town_signpost',
    'crop_greens',
    'crop_grain',
    'kerb_stone',
  ];
  const files = hamletFiles();
  const cottage = files.find((f) => f.path.endsWith('/cottage.ashfox'))!;
  files.push(
    {
      path: 'assets/structures/forge.ashfox',
      source: cottage.source
        .replace('structure cottage', 'structure forge')
        .replace('tags = [dwelling]', 'tags = [forge]'),
    },
    {
      path: 'assets/models/npc_smith.ashfox',
      source: propSource('npc_smith', ['idle', 'walk', 'sit', 'work']),
    },
  );
  const finish = finishFile(props);
  files.find((f) => f.path === finish.path)!.source = finish.source;
  const world = files.find((f) => f.path.endsWith('/hamlet.ashfox'))!;
  world.source = world.source
    .replace('cottage as west_home;', 'forge as smithy;')
    .replace(
      'world hamlet {',
      'world hamlet {\n  import "../structures/forge.ashfox" as forge;\n  import "../models/npc_smith.ashfox" as npc_smith;\n' +
        props.map((id) => `  import "../models/${fixtureModelPath(id)}" as ${id};`).join('\n'),
    );
  for (const id of props) {
    files.push({ path: `assets/models/${fixtureModelPath(id)}`, source: propSource(id) });
  }
  for (const file of files) {
    const target = path.join(dir, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, file.source);
  }
  const workspace = path.join(dir, '.ashfoxworkspace');
  const config = JSON.parse(HAMLET_CONFIGURATION);
  config.packages.find((pkg: { name: string }) => pkg.name === 'models').manifest.modules =
    props.map((id) => ({ subpath: `./${id}`, path: fixtureModelPath(id) }));
  config.packages
    .find((pkg: { name: string }) => pkg.name === 'structures')
    .manifest.entries.push({ name: 'forge', path: 'forge.ashfox' });
  config.packages
    .find((pkg: { name: string }) => pkg.name === 'models')
    .manifest.entries.push({ name: 'npc_smith', path: 'npc_smith.ashfox' });
  config.settings = { ...config.settings, blocks: { tilePx: 16 } };
  config.exports = [
    {
      name: 'hamlet',
      entry: { packageName: 'worlds', entryName: 'hamlet' },
      format: 'glb',
      directory: 'dist/worlds/hamlet',
    },
  ];
  fs.writeFileSync(workspace, JSON.stringify(config));
  return workspace;
};

const main = async (): Promise<void> => {
  await withRealPack(
    {
      sources: ['models/clockwork_tram', 'vfx/spore_bloom', 'vfx/firefly_spiral'],
      sourceOverrides: {
        'assets/models/clockwork_tram.ashfox': showcaseSource(
          'models/clockwork_tram.ashfox',
        ).replace(/motion collect : \w+ \{/, '$&\n    cue 0.1s vfx "spore_bloom";'),
        'assets/vfx/firefly_spiral.ashfox': showcaseSource('vfx/firefly_spiral.ashfox').replace(
          'loop = once;',
          'loop = loop;',
        ),
      },
      assets: [
        {
          kind: 'model',
          id: 'prop.clockwork_tram',
          source: 'clockwork_tram',
          path: 'models/clockwork_tram',
        },
        { kind: 'vfx', id: 'vfx.spore_bloom', source: 'spore_bloom', path: 'vfx/spore_bloom' },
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
  );
  await withRealPack(
    {
      sources: ['worlds/lantern_harbor'],
      assets: [
        {
          kind: 'world',
          id: 'world.lantern_harbor',
          source: 'lantern_harbor',
          path: 'worlds/harbor',
        },
      ],
    },
    checkWorldContractsAndRuntime,
  );
  await withRealPack(
    {
      materialize: materializeHamletRollback,
      assets: [{ kind: 'world', id: 'world.hamlet', source: 'hamlet', path: 'worlds/hamlet' }],
    },
    async (packDir, sdkDir, manifest) => {
      const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
      await checkTruncatedNpcRollback(packDir, sdkDir, worldEntry.meta);
    },
  );
  console.log('ashfox runtime SDK real-product parity & crowd rollback tests ok');
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
