'use strict';
import { BEDROCK_ACTOR_SOURCE } from '../../../../packages/asset-build/tests/integration/support/actor';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { unzipSync } from 'fflate';
const validator = require('gltf-validator');
const root = path.resolve(__dirname, '../../../..'),
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-game-'));
const project = path.join(temp, 'project'),
  config = path.join(project, '.ashfoxworkspace');
fs.mkdirSync(path.join(project, 'assets/models'), { recursive: true });
fs.mkdirSync(path.join(project, 'assets/module/ray'), { recursive: true });
fs.mkdirSync(path.join(project, 'assets/sprites'), { recursive: true });
fs.mkdirSync(path.join(project, 'assets/sounds'), { recursive: true });
fs.writeFileSync(
  path.join(project, 'assets/models/gliding_ray.ashfox'),
  fs
    .readFileSync(path.join(root, 'docs/showcase/assets/models/gliding_ray.ashfox'), 'utf8')
    .replace('./finishes/gliding_ray.ashfox', 'gliding_ray_finish/paint'),
);
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/models/finishes/gliding_ray.ashfox'),
  path.join(project, 'assets/module/ray/gliding_ray_finish.ashfox'),
);
fs.writeFileSync(
  path.join(project, 'assets/models/bedrock_actor.ashfox'),
  BEDROCK_ACTOR_SOURCE.replace(/  motion idle[^]*?\n  }\n/, '').replace('motions = [idle];', ''),
);
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/sprites/seed_pouch.ashfox'),
  path.join(project, 'assets/sprites/seed_pouch.ashfox'),
);
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/sounds/leaf_steps.ashfox'),
  path.join(project, 'assets/sounds/leaf_steps.ashfox'),
);
const original: Record<string, any> = {
  format: 'ashfox-workspace',
  version: 1,
  name: 'game-assets-test',
  packages: [
    {
      name: 'models',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [
          { name: 'gliding_ray', path: 'gliding_ray.ashfox' },
          { name: 'bedrock_actor', path: 'bedrock_actor.ashfox' },
        ],
        modules: [],
        dependencies: [{ name: 'gliding_ray_finish' }],
      },
    },
    {
      name: 'gliding_ray_finish',
      root: 'assets/module/ray',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        modules: [{ subpath: './paint', path: 'gliding_ray_finish.ashfox' }],
        dependencies: [],
      },
    },
    {
      name: 'sprites',
      root: 'assets/sprites',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'seed_pouch', path: 'seed_pouch.ashfox' }],
        modules: [],
        dependencies: [],
      },
    },
    {
      name: 'sounds',
      root: 'assets/sounds',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'leaf_steps', path: 'leaf_steps.ashfox' }],
        modules: [],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: ['assets/drafts/**'],
  build: { directory: 'dist/build' },
  exports: [
    {
      name: 'ray',
      entry: { packageName: 'models', entryName: 'gliding_ray' },
      format: 'glb',
      directory: 'dist/ray',
    },
    {
      name: 'marker',
      entry: { packageName: 'models', entryName: 'bedrock_actor' },
      format: 'glb',
      directory: 'dist/props',
    },
    {
      name: 'seed_pouch',
      entry: { packageName: 'sprites', entryName: 'seed_pouch' },
      format: 'png',
      directory: 'dist/sprites',
    },
    {
      name: 'leaf_steps',
      entry: { packageName: 'sounds', entryName: 'leaf_steps' },
      format: 'wav',
      directory: 'dist/sounds',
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
        { id: 'creature.ray', source: 'ray', path: 'models/ray' },
        { id: 'prop.marker', source: 'marker', path: 'models/marker' },
        { id: 'item.seed_pouch', source: 'seed_pouch', path: 'sprites/seed_pouch' },
        { id: 'sfx.leaf_steps', source: 'leaf_steps', path: 'audio/leaf_steps' },
      ],
    },
  ],
};
fs.writeFileSync(config, JSON.stringify(original));
const run = (command: string, input = config) => {
  const child = spawnSync(
    process.execPath,
    [path.join(__dirname, '../../dist/ashfox.cjs'), command, input, '--json'],
    {
      encoding: 'utf8',
      timeout: 120000,
    },
  );
  if (child.error) throw child.error;
  assert.equal(child.signal, null, child.stderr);
  return JSON.parse(String(child.stdout));
};
const success = (r: ReturnType<typeof run>) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.result;
};
const write = (c: unknown) => fs.writeFileSync(config, JSON.stringify(c));
const load = (result: ReturnType<typeof success>) => {
  const output = result.exports.find((e: { id: string }) => e.id === 'voxel_game').directory;
  const files = unzipSync(fs.readFileSync(path.join(output, 'voxel_game.zip')));
  return { output, files, manifest: JSON.parse(String(Buffer.from(files['assets.json']))) };
};
const main = async () => {
  const first = success(run('build')),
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
      assert.equal(asset.width, 64);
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
      .filter((n) => n !== 'assets.json')
      .sort(),
  );
  assert.equal(
    manifest.assets.find((a: { id: string }) => a.id === 'prop.marker').clips.length,
    0,
    'static props require no idle clip',
  );
  assert.equal(success(run('build')).bundleHash, first.bundleHash);
  const cold = path.join(temp, 'cold');
  fs.cpSync(project, cold, { recursive: true, filter: (p) => !p.split(path.sep).includes('dist') });
  assert.equal(
    success(run('build', path.join(cold, '.ashfoxworkspace'))).bundleHash,
    first.bundleHash,
  );
  success(run('check', path.join(project, 'dist/build')));
  const current = path.join(project, 'dist/build/current.json'),
    pointer = fs.readFileSync(current);
  const collision = structuredClone(original);
  collision.packs[0].assets.push({ ...collision.packs[0].assets[0], id: 'alias' });
  write(collision);
  assert.equal(run('build').ok, false);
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
  const changed = success(run('build')),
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
  console.log(
    'game assets: portable GLB validator, static props, manifest/file lineage, WAV/PNG, cold builds, import hints and shared Minecraft output ok',
  );
};
main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
