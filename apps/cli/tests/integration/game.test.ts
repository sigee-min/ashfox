'use strict';
import {
  commandOutput,
  exportSpec,
  pkgSpec,
  REPO_ROOT,
  showcaseSource,
  success,
  workspaceReport,
  writeWorkspace,
} from './support/observecheck';
import { BEDROCK_ACTOR_SOURCE } from '../../../../packages/asset-build/tests/integration/support/actor';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { unzipSync } from 'fflate';
const validator = require('gltf-validator');
const root = REPO_ROOT,
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-game-'));
const project = path.join(temp, 'project');
const config = writeWorkspace(project, {
  name: 'game-assets-test',
  packages: [
    pkgSpec({
      name: 'models',
      root: 'assets/models',
      entries: ['gliding_ray', 'bedrock_actor'],
      dependencies: ['gliding_ray_finish'],
    }),
    pkgSpec({
      name: 'gliding_ray_finish',
      root: 'assets/module/ray',
      modules: [{ subpath: './paint', path: 'gliding_ray_finish.ashfox' }],
    }),
    pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['seed_pouch'] }),
    pkgSpec({ name: 'sounds', root: 'assets/sounds', entries: ['leaf_steps'] }),
  ],
  ignore: ['assets/drafts/**'],
  exports: [
    exportSpec('ray', 'models', 'gliding_ray', 'glb', 'dist/ray'),
    exportSpec('marker', 'models', 'bedrock_actor', 'glb', 'dist/props'),
    exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'dist/sprites'),
    exportSpec('leaf_steps', 'sounds', 'leaf_steps', 'wav', 'dist/sounds'),
  ],
  packs: [
    {
      name: 'voxel_game',
      format: 'game_assets',
      directory: 'dist/game',
      archive: true,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      assets: [
        { id: 'creature.ray', source: 'ray', path: 'models/ray' },
        { id: 'prop.marker', source: 'marker', path: 'models/marker' },
        { id: 'item.seed_pouch', source: 'seed_pouch', path: 'sprites/seed_pouch' },
        { id: 'sfx.leaf_steps', source: 'leaf_steps', path: 'audio/leaf_steps' },
      ],
    },
  ],
  showcaseCopies: [
    ['models/finishes/gliding_ray.ashfox', 'assets/module/ray/gliding_ray_finish.ashfox'],
    'sprites/seed_pouch.ashfox',
    'sounds/leaf_steps.ashfox',
  ],
  files: {
    'assets/models/gliding_ray.ashfox': showcaseSource('models/gliding_ray.ashfox').replace(
      './finishes/gliding_ray.ashfox',
      'gliding_ray_finish/paint',
    ),
    'assets/models/bedrock_actor.ashfox': BEDROCK_ACTOR_SOURCE.replace(
      /  motion idle[^]*?\n  }\n/,
      '',
    ).replace('motions = [idle];', ''),
  },
});
const original: Record<string, any> = JSON.parse(fs.readFileSync(config, 'utf8'));
const write = (c: unknown) => fs.writeFileSync(config, JSON.stringify(c));
const load = (result: ReturnType<typeof success>) => {
  const output = result.exports.find((e: { id: string }) => e.id === 'voxel_game').directory;
  const files = unzipSync(fs.readFileSync(path.join(output, 'voxel_game.zip')));
  return { output, files, manifest: JSON.parse(String(Buffer.from(files['manifest.json']))) };
};
const main = async () => {
  const first = success(await workspaceReport('build', config)),
    { output, files, manifest } = load(first);
  const readerFile = path.join(temp, 'reader.cjs');
  const { SDK_TEXT_LOADERS } = require('../../../../scripts/shared/sdkLibrary');
  require('esbuild').buildSync({
    stdin: {
      contents: "export { readGameAssetManifest } from '@ashfox/asset-build';",
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    loader: SDK_TEXT_LOADERS,
    outfile: readerFile,
  });
  const { readGameAssetManifest } = require(readerFile);
  assert.deepEqual(readGameAssetManifest(manifest), manifest);
  assert.throws(() => readGameAssetManifest({ ...manifest, extra: true }));
  const broken = structuredClone(manifest);
  broken.assets[0].files[0].path = '../escape';
  assert.throws(() => readGameAssetManifest(broken));
  const unlinked = structuredClone(manifest);
  unlinked.assets.find((a: { kind: string }) => a.kind === 'model').model = 'missing.glb';
  assert.throws(() => readGameAssetManifest(unlinked));
  const duplicate = structuredClone(manifest);
  duplicate.assets.push(duplicate.assets[0]);
  assert.throws(() => readGameAssetManifest(duplicate));
  assert.equal(manifest.format, 'ashfox-game-assets');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.assets.length, 4);
  assert.equal(files['pack.mcmeta'], undefined);
  const names = [];
  for (const f of manifest.sharedTextures ?? []) {
    const data = files[f.path];
    assert.ok(data, f.path);
    names.push(f.path);
    assert.equal(data.length, f.byteLength);
    assert.equal(crypto.createHash('sha256').update(data).digest('hex'), f.sha256);
    assert.deepEqual(Buffer.from(data), fs.readFileSync(path.join(output, 'game-assets', f.path)));
  }
  assert.ok((manifest.sharedTextures ?? []).length >= 2, 'multi-GLB pack extracts sharedTextures');
  for (const asset of manifest.assets) {
    for (const f of asset.files) {
      const data = files[f.path];
      assert.ok(data);
      names.push(f.path);
      assert.equal(data.length, f.byteLength);
      assert.equal(crypto.createHash('sha256').update(data).digest('hex'), f.sha256);
      assert.deepEqual(
        Buffer.from(data),
        fs.readFileSync(path.join(output, 'game-assets', f.path)),
      );
    }
    if (asset.kind === 'model') {
      const data = files[asset.model];
      const baseDir = path.posix.dirname(asset.model);
      const result = await validator.validateBytes(data, {
        externalResourceFunction: async (uri: string) => {
          const resolved = path.posix.normalize(path.posix.join(baseDir, uri));
          const bytes = files[resolved];
          if (!bytes) throw Error(`Missing external resource: ${resolved}`);
          return bytes;
        },
      });
      assert.equal(result.issues.numErrors, 0, JSON.stringify(result.issues));
      const gltf = JSON.parse(
        String(Buffer.from(data.subarray(20, 20 + Buffer.from(data).readUInt32LE(12)))),
      );
      assert.deepEqual(
        gltf.extensionsRequired ?? [],
        ['KHR_mesh_quantization', 'EXT_meshopt_compression'],
        'all GLBs require KHR_mesh_quantization and EXT_meshopt_compression',
      );
      assert.deepEqual(asset.requiredExtensions, [
        'KHR_mesh_quantization',
        'EXT_meshopt_compression',
      ]);
      assert.ok(
        gltf.images.every(
          (image: { bufferView: number | undefined; uri: string | undefined }) =>
            image.bufferView === undefined &&
            typeof image.uri === 'string' &&
            image.uri.includes('textures/'),
        ),
      );
      assert.deepEqual(
        asset.clips.map((c: { name: string }) => c.name),
        (gltf.animations ?? []).map((c: { name: string }) => c.name),
      );
    }
    if (asset.kind === 'sprite') {
      assert.equal(asset.width, 128);
      assert.equal(asset.pixelsPerUnit, 16);
      assert.equal(asset.filter, 'nearest');
    }
    if (asset.kind === 'sound') {
      assert.equal(asset.codec, 'wav');
      assert.equal(asset.variants.length, 2);
      for (const variant of asset.variants) {
        const wav = Buffer.from(files[variant.file]);
        assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
        assert.equal(wav.readUInt32LE(24), variant.sampleRate);
        assert.equal(wav.readUInt16LE(22), variant.channels);
        assert.equal(
          (wav.length - 44) / 2 / variant.channels / variant.sampleRate,
          variant.durationSeconds,
        );
      }
    }
  }
  assert.deepEqual(
    names.sort(),
    Object.keys(files)
      .filter((n) => n !== 'manifest.json')
      .sort(),
  );
  assert.equal(
    manifest.assets.find((a: { id: string }) => a.id === 'prop.marker').clips.length,
    0,
    'static props require no idle clip',
  );
  assert.equal(success(await workspaceReport('build', config)).bundleHash, first.bundleHash);
  const cold = path.join(temp, 'cold');
  fs.cpSync(project, cold, { recursive: true, filter: (p) => !p.split(path.sep).includes('dist') });
  assert.equal(
    success(await workspaceReport('build', path.join(cold, '.ashfoxworkspace'))).bundleHash,
    first.bundleHash,
  );
  success(await workspaceReport('check', path.join(project, 'dist/build')));
  const current = path.join(project, 'dist/build/current.json'),
    pointer = fs.readFileSync(current);
  const collision = structuredClone(original);
  collision.packs[0].assets.push({ ...collision.packs[0].assets[0], id: 'alias' });
  write(collision);
  assert.equal((await workspaceReport('build', config)).ok, false);
  assert.deepEqual(fs.readFileSync(current), pointer);
  const selected = structuredClone(original);
  selected.packs[0].unitsPerMeter = 100;
  selected.packs[0].pixelsPerUnit = 32;
  selected.packs[0].spriteFilter = 'linear';
  selected.packs.push({
    name: 'minecraft',
    format: 'minecraft_java',
    directory: 'dist/minecraft',
    minecraftVersion: 'configured',
    metadata: {
      format: 'range',
      description: 'Same sprite',
      minFormat: [88, 0],
      maxFormat: [88, 0],
    },
    itemDefinitions: 'modern',
    archive: false,
    icon: null,
    models: [],
    items: [{ source: 'seed_pouch', id: 'demo:pouch', parent: 'handheld' }],
    sounds: [],
  });
  write(selected);
  const changed = success(await workspaceReport('build', config)),
    game = load(changed);
  assert.equal(
    game.manifest.assets.find((a: { kind: string }) => a.kind === 'model').unitsPerMeter,
    100,
  );
  assert.equal(
    game.manifest.assets.find((a: { kind: string }) => a.kind === 'sprite').pixelsPerUnit,
    32,
  );
  const modelPath = manifest.assets.find((a: { kind: string }) => a.kind === 'model').model;
  assert.deepEqual(
    Buffer.from(game.files[modelPath]),
    Buffer.from(files[modelPath]),
    'import hint must not secretly rescale geometry',
  );
  assert.ok(
    fs.existsSync(
      path.join(
        changed.exports.find((e: { id: string }) => e.id === 'minecraft').directory,
        'resource-pack/assets/demo/items/pouch.json',
      ),
    ),
  );
  const optimized = load(changed).manifest.assets.find(
    (a: { id: string }) => a.id === 'creature.ray',
  );
  assert.ok(optimized.requiredExtensions.includes('EXT_meshopt_compression'));

  // Crowd BAT sidecar, game_assets zip lineage, 3-engine SDK entrypoints & cold determinism.
  const batDir = path.join(temp, 'crowdbat');
  const batWs = writeWorkspace(batDir, {
    name: 'crowd_bat_cli_test',
    packages: [
      pkgSpec({
        name: 'models',
        root: 'assets/models',
        entries: ['tideline_heron', 'climbing_gecko', 'bedrock_actor'],
        modules: [{ subpath: './finish', path: 'finishes/climbing_gecko.ashfox' }],
      }),
    ],
    sdk: ['three', 'unity', 'godot'],
    exports: [
      {
        name: 'tideline_heron',
        entry: { packageName: 'models', entryName: 'tideline_heron' },
        format: 'glb',
        directory: 'dist/heron',
      },
      {
        name: 'gecko_opt',
        entry: { packageName: 'models', entryName: 'climbing_gecko' },
        format: 'glb',
        directory: 'dist/gecko_opt',
      },
      {
        name: 'bedrock_actor',
        entry: { packageName: 'models', entryName: 'bedrock_actor' },
        format: 'glb',
        directory: 'dist/statue',
      },
    ],
    packs: [
      {
        name: 'voxel_game',
        format: 'game_assets',
        directory: 'dist/game',
        archive: true,
        audio: 'wav',
        unitsPerMeter: 1,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        assets: [
          { id: 'creature.tideline_heron', source: 'tideline_heron', path: 'models/heron' },
          { id: 'prop.statue', source: 'bedrock_actor', path: 'models/statue' },
        ],
      },
    ],
    showcaseCopies: [
      'models/climbing_gecko.ashfox',
      'models/finishes/climbing_gecko.ashfox',
      'models/tideline_heron.ashfox',
    ],
    files: { 'assets/models/bedrock_actor.ashfox': BEDROCK_ACTOR_SOURCE },
  });
  const batRes = success(await workspaceReport('build', batWs));
  const dirOf = (id: string) =>
    (batRes.exports as { id: string; directory: string }[]).find((e) => e.id === id)!.directory;
  const heronDir = dirOf('tideline_heron');
  const geckoDir = dirOf('gecko_opt');
  const statueDir = dirOf('bedrock_actor');
  const gameDir = dirOf('voxel_game');
  assert.ok(fs.existsSync(path.join(heronDir, 'tideline_heron.bat.json')));
  assert.ok(fs.existsSync(path.join(heronDir, 'tideline_heron.bat.bin')));
  assert.ok(fs.existsSync(path.join(geckoDir, 'gecko_opt.bat.bin')));
  assert.ok(fs.existsSync(path.join(geckoDir, 'gecko_opt.bat.json')));
  assert.equal(fs.existsSync(path.join(statueDir, 'bedrock_actor.bat.bin')), false);
  assert.equal(fs.existsSync(path.join(statueDir, 'bedrock_actor.bat.json')), false);
  const batMeta = JSON.parse(
    fs.readFileSync(path.join(heronDir, 'tideline_heron.bat.json'), 'utf8'),
  );
  const batBin = fs.readFileSync(path.join(heronDir, 'tideline_heron.bat.bin'));
  assert.equal(batMeta.schemaVersion, 2);
  assert.equal(batMeta.format, 'rgba16f');
  assert.equal(batMeta.fps, 60);
  assert.equal(batMeta.width, batMeta.boneCount * 3);
  assert.equal(batBin.length, batMeta.width * batMeta.height * 8);
  assert.ok(Object.keys(batMeta.clips).length > 0);
  const unzipped = unzipSync(fs.readFileSync(path.join(gameDir, 'voxel_game.zip')));
  const batManifest = JSON.parse(Buffer.from(unzipped['manifest.json']!).toString('utf8'));
  const heronAsset = batManifest.assets.find(
    (a: { id: string }) => a.id === 'creature.tideline_heron',
  );
  const statueAsset = batManifest.assets.find((a: { id: string }) => a.id === 'prop.statue');
  assert.equal(heronAsset.crowd.schemaVersion, batMeta.schemaVersion);
  assert.equal(statueAsset.crowd, undefined);
  assert.deepEqual(Buffer.from(unzipped[heronAsset.crowd.texture]!), batBin);
  assert.equal(
    crypto.createHash('sha256').update(batBin).digest('hex'),
    heronAsset.files.find((f: { path: string }) => f.path === heronAsset.crowd.texture).sha256,
  );
  const sdkDir = path.join(batDir, 'dist/build/sdk');
  assert.match(fs.readFileSync(path.join(sdkDir, 'ashfox-three.ts'), 'utf8'), /createCrowd\(/);
  assert.match(fs.readFileSync(path.join(sdkDir, 'AshfoxRuntime.cs'), 'utf8'), /CreateCrowd\(/);
  assert.match(
    fs.readFileSync(path.join(sdkDir, 'ashfox_runtime.gd'), 'utf8'),
    /func create_crowd\(/,
  );
  const coldBatDir = path.join(temp, 'crowdbat-cold');
  fs.cpSync(batDir, coldBatDir, {
    recursive: true,
    filter: (p) => !p.split(path.sep).includes('dist'),
  });
  const coldBat = await commandOutput([
    'build',
    path.join(coldBatDir, '.ashfoxworkspace'),
    '--json',
  ]);
  assert.equal(coldBat.status, 0, coldBat.stdout + coldBat.stderr);
  assert.equal(JSON.parse(coldBat.stdout).result.bundleHash, batRes.bundleHash);
  console.log(
    'game assets: portable GLB validator, static props, crowd BAT, manifest/file lineage, WAV/PNG, cold builds, import hints and shared Minecraft output ok',
  );
};
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
