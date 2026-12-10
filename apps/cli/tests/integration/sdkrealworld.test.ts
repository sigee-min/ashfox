// Runtime SDKs against REAL exported products: a CLI build of showcase sources into a game pack,
// loaded through the generated three.js SDK with the real GLTFLoader, plus the Unity/Godot
// manifest data contracts checked against the same assets.json, .vfx.json and .world.json.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import ts from 'typescript';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const CLI = path.join(REPO_ROOT, 'apps/cli/dist/ashfox.cjs');
const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
// The ESM build is the instance GLTFLoader imports; the SDK must share it.
const THREE = repoRequire(path.join(REPO_ROOT, 'node_modules/three/build/three.module.js'));
const { GLTFLoader } = repoRequire('three/examples/jsm/loaders/GLTFLoader.js');

const SOURCES = [
  ['models', 'coin_pouch'],
  ['vfx', 'gold_burst'],
  ['vfx', 'hearth_embers'],
  ['worlds', 'frostspire_basin'],
] as const;

const WORLD_DEPS = [
  ['structures', 'tavern'],
  ['structures', 'blacksmith'],
  ['structures', 'thatch_cottage'],
  ['structures', 'timber_house'],
  ...[
    'norway_spruce',
    'scots_pine',
    'silver_birch',
    'alpine_snag',
    'english_oak',
    'orchard_tree',
  ].map((id) => ['structures', `trees/${id}`] as const),
  ['models', 'wall_lantern'],
  ['models', 'town_signpost'],
] as const;

const writeWorkspace = (wsDir: string): string => {
  const all = [...SOURCES, ...WORLD_DEPS];
  const packages = ['models', 'structures', 'vfx', 'worlds'].map((name) => ({
    name,
    root: `assets/${name}`,
    manifest: {
      format: 'ashfox-package',
      version: 1,
      entries: all
        .filter(([d]) => d === name)
        .map(([, n]) => ({
          name: path.basename(n),
          path: `${n}.ashfox`,
        })),
      modules: [],
      dependencies: [],
    },
  }));
  for (const [dir, name] of all) {
    const dest = path.join(wsDir, 'assets', dir, `${name}.ashfox`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'showcase/assets', dir, `${name}.ashfox`), dest);
  }
  const config = {
    format: 'ashfox-workspace',
    version: 2,
    name: 'sdk_real',
    packages,
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: SOURCES.map(([dir, name]) => ({
      name,
      entry: { packageName: dir, entryName: name },
      format: 'glb',
      directory: `dist/out_${name}`,
    })),
    packs: [
      {
        name: 'game',
        format: 'game_assets',
        directory: 'dist/game',
        archive: false,
        audio: 'wav',
        unitsPerMeter: 1,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        assets: [
          { id: 'prop.coin_pouch', source: 'coin_pouch', path: 'models/coin_pouch' },
          { id: 'vfx.gold_burst', source: 'gold_burst', path: 'vfx/gold_burst' },
          { id: 'vfx.hearth_embers', source: 'hearth_embers', path: 'vfx/hearth_embers' },
          { id: 'world.frostspire_basin', source: 'frostspire_basin', path: 'worlds/frostspire' },
        ],
      },
    ],
    sdk: ['three', 'unity', 'godot'],
  };
  const wsPath = path.join(wsDir, '.ashfoxworkspace');
  fs.writeFileSync(wsPath, JSON.stringify(config));
  return wsPath;
};

const findPackDir = (wsDir: string): string => {
  const exported = spawnSync('find', [path.join(wsDir, 'dist/game'), '-name', 'assets.json'], {
    encoding: 'utf8',
  });
  const manifests = exported.stdout.trim().split('\n').filter(Boolean);
  assert.equal(manifests.length, 1, exported.stdout);
  return path.dirname(manifests[0]!);
};

const loadThreeSdk = (sdkDir: string) => {
  const source = fs.readFileSync(path.join(sdkDir, 'ashfox-three.ts'), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  const sdkRequire = (id: string) => (id === 'three' ? THREE : repoRequire(id));
  new Function('exports', 'require', 'module', js)(mod.exports, sdkRequire, mod);
  return mod.exports.createAshfoxRuntime as (opts: Record<string, unknown>) => any;
};

// Real GLTFLoader over local files; textures are stubbed because node has no image decoder.
const createFileLoader = () => {
  const loader = new GLTFLoader();
  loader.register(() => ({
    name: 'ashfox_test_texture_stub',
    loadTexture: () => Promise.resolve(new THREE.Texture()),
  }));
  return {
    register: (plugin: unknown) => loader.register(plugin),
    setMeshoptDecoder: (decoder: unknown) => loader.setMeshoptDecoder(decoder),
    loadAsync: async (url: string) => {
      const bytes = fs.readFileSync(url);
      const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return loader.parseAsync(buffer, `${path.dirname(url)}/`);
    },
  };
};

const fileFetch = async (url: string) => {
  const ok = fs.existsSync(url);
  return {
    ok,
    status: ok ? 200 : 404,
    json: async () => JSON.parse(fs.readFileSync(url, 'utf8')),
    arrayBuffer: async () => {
      const b = fs.readFileSync(url);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
  };
};

const checkThreeRuntime = async (packDir: string, sdkDir: string, manifest: any) => {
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
    const once = await runtime.spawnVfx('gold_burst', scene);
    assert.ok(once, JSON.stringify(diagnostics));
    assert.equal(once.loop, false);
    let meshes = 0;
    once.object.traverse((o: { isMesh?: boolean }) => (meshes += o.isMesh ? 1 : 0));
    assert.ok(meshes > 0, 'packed VFX GLB must contain geometry, not an empty placeholder');
    // #R4-4: `once` retires at the manifest duration; `loop` outlives many periods until stopped.
    const onceEntry = manifest.assets.find((a: { id: string }) => a.id === 'vfx.gold_burst');
    const loopEntry = manifest.assets.find((a: { id: string }) => a.id === 'vfx.hearth_embers');
    assert.equal(onceEntry.loop, 'once');
    assert.equal(loopEntry.loop, 'loop');
    const looping = await runtime.spawnVfx('vfx.hearth_embers', scene);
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

    // A real model cue (`cue 0.1s vfx "gold_burst"`) reaches the packed VFX through the actor.
    const actor = await runtime.spawn('prop.coin_pouch');
    spawned.length = 0;
    assert.ok(actor.play('collect'), 'coin_pouch exports its collect clip');
    actor.update(0.2);
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual(
      spawned.map((e) => [e.id, e.loop]),
      [['gold_burst', false]],
    );
    actor.dispose();

    // The packed world entry resolves by id and loads its real horizon and chunk sidecars.
    const world = await runtime.loadWorld('frostspire_basin');
    const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
    assert.equal(world.manifest.chunks.length, worldEntry.chunkCount);
    assert.equal(world.manifest.size, worldEntry.size);
    assert.ok(world.horizon.children.length > 0);
    world.dispose();
  } finally {
    runtime.dispose();
  }
};

/** `[Serializable]` C# field names of one class in the generated Unity runtime. */
const unityFields = (cs: string, className: string): string[] => {
  const start = cs.indexOf(`public sealed class ${className}`);
  assert.ok(start >= 0, className);
  const body = cs.slice(cs.indexOf('{', start) + 1, cs.indexOf('}', start));
  return [...body.matchAll(/public [\w<>[\]]+ (\w+)(?: =[^;]*)?;/g)].map((m) => m[1]!);
};

const checkEngineDataContracts = (packDir: string, sdkDir: string, manifest: any) => {
  const cs = fs.readFileSync(path.join(sdkDir, 'AshfoxRuntime.cs'), 'utf8');
  const entryFields = unityFields(cs, 'AshfoxAssetEntry');
  for (const kind of ['vfx', 'world']) {
    const entry = manifest.assets.find((a: { kind: string }) => a.kind === kind);
    for (const key of Object.keys(entry).filter((k) => typeof entry[k] === 'string')) {
      if (key !== 'coordinateSystem')
        assert.ok(entryFields.includes(key), `Unity AshfoxAssetEntry drops ${kind}.${key}`);
    }
  }
  assert.ok(entryFields.includes('durationSeconds'));
  const vfxEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'vfx');
  const spec = JSON.parse(fs.readFileSync(path.join(packDir, vfxEntry.vfxSpec), 'utf8'));
  for (const field of unityFields(cs, 'AshfoxVfxSpec')) {
    assert.ok(field in spec, `Unity AshfoxVfxSpec.${field} is absent from the real .vfx.json`);
  }
  assert.equal(spec.loop, vfxEntry.loop);
  assert.equal(spec.durationSeconds, vfxEntry.durationSeconds);
  const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
  const world = JSON.parse(fs.readFileSync(path.join(packDir, worldEntry.meta), 'utf8'));
  for (const field of unityFields(cs, 'AshfoxWorldManifest')) {
    assert.ok(field in world, `Unity AshfoxWorldManifest.${field} is absent from .world.json`);
  }
  const gd = fs.readFileSync(path.join(sdkDir, 'ashfox_runtime.gd'), 'utf8');
  for (const [, key] of gd.matchAll(/manifest\.get\("(\w+)"/g)) {
    assert.ok(key! in world, `Godot reads world key "${key}" absent from .world.json`);
  }
  assert.match(gd, /AshfoxGameWire\.manifest_error\(parsed\)/, 'Godot validates assets.json');
  assert.match(gd, /for entry in manifest\["assets"\]:/);
};

const main = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-sdk-real-'));
  try {
    const wsDir = path.join(temp, 'ws');
    const build = spawnSync(process.execPath, [CLI, 'build', writeWorkspace(wsDir), '--json'], {
      encoding: 'utf8',
      timeout: 300000,
      maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(build.status, 0, build.stdout + build.stderr);
    const packDir = findPackDir(wsDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(packDir, 'assets.json'), 'utf8'));
    assert.deepEqual(
      manifest.assets.map((a: { id: string; kind: string }) => `${a.kind}:${a.id}`),
      [
        'model:prop.coin_pouch',
        'vfx:vfx.gold_burst',
        'vfx:vfx.hearth_embers',
        'world:world.frostspire_basin',
      ],
    );
    const sdkDir = path.join(wsDir, 'dist/build/sdk');
    await checkThreeRuntime(packDir, sdkDir, manifest);
    checkEngineDataContracts(packDir, sdkDir, manifest);
    console.log('ashfox runtime SDK real-product parity tests ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
