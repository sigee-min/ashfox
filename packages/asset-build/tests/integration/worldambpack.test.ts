import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileNodeBundle, readGameAssetManifest, readSnapshot } from '@ashfox/asset-build';
import { readWorldManifest } from '@ashfox/engine-core';

const PRESET_PATH = 'library/std/core/ambience/presets.ashfox';
const WIND_PATH = 'library/std/sound/ambient/wind.ashfox';
const WORLD_PATH = 'assets/worlds/gusts.ashfox';
const SPRITE_PATH = 'assets/sprites/stitched_panel.ashfox';
const PACK_ROOT = 'assets/world_pack/game-assets/';
const OVERRIDE_ID = 'ambience/gusts/deep_gust';

const workspace = (collision: boolean) => ({
  format: 'ashfox-workspace',
  version: 1,
  name: 'world_ambience_pack',
  packages: [
    { kind: 'worlds', entry: 'gusts' },
    { kind: 'sprites', entry: 'stitched_panel' },
  ].map(({ kind, entry }) => ({
    name: kind,
    root: `assets/${kind}`,
    manifest: {
      format: 'ashfox-package',
      version: 1,
      entries: [{ name: entry, path: `${entry}.ashfox` }],
      modules: [],
      dependencies: [],
    },
  })),
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [
    {
      name: 'world',
      entry: { packageName: 'worlds', entryName: 'gusts' },
      format: 'glb',
      directory: 'dist/world',
    },
    {
      name: 'sprite',
      entry: { packageName: 'sprites', entryName: 'stitched_panel' },
      format: 'png',
      directory: 'dist/sprite',
    },
  ],
  packs: [
    {
      name: 'world_pack',
      format: 'game_assets',
      directory: 'dist/game',
      archive: false,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      assets: [
        { id: 'gusts', source: 'world', path: 'world' },
        { id: collision ? OVERRIDE_ID : 'ui.panel', source: 'sprite', path: 'sprite' },
      ],
    },
  ],
});

const inspectPack = (bundle: Awaited<ReturnType<typeof compileNodeBundle>>) => {
  const artifacts = new Map(bundle.artifacts.map(({ path, bytes }) => [path, bytes]));
  const file = (relative: string) => {
    const bytes = artifacts.get(PACK_ROOT + relative);
    assert.ok(bytes?.length, relative);
    return Buffer.from(bytes);
  };
  const pack = readGameAssetManifest(JSON.parse(file('manifest.json').toString('utf8')));
  const world = pack.assets.find((asset) => asset.kind === 'world');
  assert.ok(world?.kind === 'world');
  const meta = file(world.meta);
  const { ambience } = readWorldManifest(JSON.parse(meta.toString('utf8')));
  assert.ok(ambience);
  assert.ok(ambience.beds.some(({ region }) => region === 'weather:wind'));
  const sounds = new Map(
    pack.assets.filter((asset) => asset.kind === 'sound').map((asset) => [asset.id, asset]),
  );
  for (const preset of Object.values(ambience.presets)) {
    for (const { sound } of preset.layers) assert.ok(sounds.has(sound), sound);
  }
  for (const reverb of Object.values(ambience.reverb ?? {})) assert.ok(sounds.has(reverb), reverb);
  assert.ok(ambience.presets.wind_open?.layers.some(({ sound }) => sound === OVERRIDE_ID));
  assert.ok(!sounds.has('ambience/wind/deep_gust'));
  const voice = sounds.get(OVERRIDE_ID);
  assert.ok(voice);
  return { meta, audio: file(voice.variants[0]!.file) };
};

const run = async (): Promise<void> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-world-ambience-pack-'));
  const repo = path.resolve(__dirname, '../../../..');
  const write = (relative: string, source: string) => {
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, source);
  };
  const build = () =>
    compileNodeBundle(
      readSnapshot(path.join(root, '.ashfoxworkspace')),
      'world-ambience-pack-test',
    );
  try {
    write('.ashfoxworkspace', JSON.stringify(workspace(false)));
    write(
      WORLD_PATH,
      'ashfox 1\nworld gusts { terrain { size = 64u; chunk_size = 64u; seed = 7; } }',
    );
    write(SPRITE_PATH, fs.readFileSync(path.join(repo, 'docs/showcase', SPRITE_PATH), 'utf8'));
    const presets = fs.readFileSync(path.join(repo, 'packages', PRESET_PATH), 'utf8');
    write(PRESET_PATH, presets.replace(' as wind;', ' as gusts;').replaceAll('wind.', 'gusts.'));
    const wind = fs.readFileSync(path.join(repo, 'packages', WIND_PATH), 'utf8');
    write(WIND_PATH, wind.replace('gust_peak = 420hz;', 'gust_peak = 650hz;'));
    const first = inspectPack(await build());
    assert.deepEqual(inspectPack(await build()), first, 'warm pack preserves effective ambience');

    write(WIND_PATH, wind.replace('gust_peak = 420hz;', 'gust_peak = 900hz;'));
    const changed = inspectPack(await build());
    assert.deepEqual(
      changed.meta,
      first.meta,
      'a voice-only override leaves the world wire stable',
    );
    assert.notDeepEqual(changed.audio, first.audio, 'a voice-only override invalidates the pack');

    write('.ashfoxworkspace', JSON.stringify(workspace(true)));
    await assert.rejects(build, { code: 'pack.ambience-collision' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
