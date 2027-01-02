import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadLibraryCatalog,
  compileGamePack,
  compileNodeBundle,
  readGameAssetManifest,
  readSnapshot,
} from '@ashfox/asset-build';
import { providers } from '@ashfox/engine-core';
import { exportSpec, gamePackSpec, pkgSpec, workspaceConfig } from './support/workspace';

const catalog = loadLibraryCatalog();
const { defaults } = providers[0].manifest;
const relocate = (spec: string) => spec.replace(/\/(\w+)$/u, '/new_$1');
const fileOf = (spec: string) => 'library/studio/' + relocate(spec.slice(4)) + '.ashfox';
const rewrite = (source: string) =>
  source
    .replace(/"std\/([^"]+)"/gu, (_, path: string) => '"studio/' + relocate(path) + '"')
    .replace(/\b(oak_planks|glowstone)\b/gu, 'custom_$1')
    .replace(/\bGrassTopSurface\b/gu, 'Field')
    .replace(/(?<=room |profile = )timber\b/gu, 'loft')
    .replace(/\b(timber_room)\b/gu, 'studio_$1')
    .replace(/(?<=instrument |model = )pipe\b/gu, 'reed')
    .replace(/\bdeep_gust\b/gu, 'draft')
    .replace(/\b(design_\w+|materials)(?=;|\.)/gu, 'bound_$1')
    .replace(/\bwind(?=;|\.)/gu, 'gusts')
    .replace(/^\s+/gmu, '');
const PRESET_PATH = fileOf('std/core/ambience/presets');
const WIND_PATH = fileOf('std/sound/ambient/wind');
const WORLD_PATH = 'assets/worlds/gusts.ashfox';
const SPRITE_PATH = 'assets/sprites/stitched_panel.ashfox';
const PACK_ROOT = 'assets/world_pack/game-assets/';
const OVERRIDE_ID = 'ambience/gusts/draft';
const WORLD_SOURCES = {
  'assets/worlds/kit.ashfox': `ashfox 1 module kit { export design ink : surface_texture { size = 16px; seed = 1; ramp = [#557744, #668855]; layers = [{ kernel = fbm; scale = 4; }]; roughness = { base = 0.9; }; }
    export design top : surface { tiles = [top]; texture = ink; flags = { natural = true; }; } export terrain land { base = 7m; relief = 2m; sea = 0m; top = top; } }`,
  [WORLD_PATH]: `ashfox 1 world gusts { import "./kit.ashfox" as k; seed = 7; block = 1m;
    eye_above = 32m; travel = (16m, 16m); projection_scale = 0.25;
    terrain ground { preset = k.land; size = (16m, 16m); }
  preview gate { at = (8m, 16m, 8m); target = (0m, 8m, 0m); } }`,
};

const worldPack = (collision: boolean) =>
  gamePackSpec('world_pack', [
    { id: 'gusts', source: 'world', path: 'world' },
    { id: collision ? OVERRIDE_ID : 'ui.panel', source: 'sprite', path: 'sprite' },
  ]);

const studio = pkgSpec(
  'studio',
  'library/studio',
  [],
  [...catalog.keys()].map((spec) => ({
    subpath: relocate('.' + spec.slice(3)),
    path: fileOf(spec).slice('library/studio/'.length),
  })),
);
const workspace = (collision: boolean) =>
  workspaceConfig(
    'world_ambience_pack',
    [
      pkgSpec('worlds', 'assets/worlds', ['gusts'], [{ subpath: './kit', path: 'kit.ashfox' }]),
      {
        ...studio,
        manifest: {
          ...studio.manifest,
          defaults: Object.fromEntries(
            Object.entries(defaults).map(([key, path]) => [key, relocate(path)]),
          ),
        },
      },
      pkgSpec('sprites', 'assets/sprites', ['stitched_panel']),
    ],
    {
      libraries: [{ name: 'studio' }],
      include: ['assets/**/*.ashfox', 'library/studio/**/*.ashfox'],
      exports: [
        exportSpec('world', 'worlds', 'gusts', 'glb'),
        exportSpec('sprite', 'sprites', 'stitched_panel', 'png'),
      ],
      packs: [worldPack(collision)],
    },
  );

const inspectPack = (
  bundle: Awaited<ReturnType<typeof compileNodeBundle>>,
  voiceId = OVERRIDE_ID,
) => {
  const artifacts = new Map(bundle.artifacts.map(({ path, bytes }) => [path, bytes]));
  const file = (relative: string) => {
    const bytes = artifacts.get(PACK_ROOT + relative);
    assert.ok(bytes?.length, relative);
    return Buffer.from(bytes);
  };
  const pack = readGameAssetManifest(JSON.parse(file('manifest.json').toString('utf8')));
  const world = pack.assets.find((asset) => asset.kind === 'world');
  assert.ok(world?.kind === 'world');
  const pointer = file(world.meta);
  const { generation } = JSON.parse(pointer.toString('utf8')) as { generation: string };
  const under = `${path.posix.dirname(world.meta)}/generations/${generation}/`;
  const header = file(`${under}index.jsonl`).toString('utf8').split('\n')[0]!;
  const scene = (JSON.parse(header) as { scene: { path: string } }).scene.path;
  const { soundscape } = JSON.parse(file(under + scene).toString('utf8')) as {
    soundscape: { presets: Record<string, { layers: readonly { sound: string }[] }> };
  };
  const sounds = new Map(
    pack.assets.filter((asset) => asset.kind === 'sound').map((asset) => [asset.id, asset]),
  );
  for (const preset of Object.values(soundscape.presets)) {
    for (const { sound } of preset.layers) assert.ok(sounds.has(sound), sound);
  }
  assert.ok(soundscape.presets.wind_open?.layers.some(({ sound }) => sound === voiceId));
  assert.ok(sounds.has('ambience/gusts/canopy_howl'));
  const voice = sounds.get(voiceId);
  assert.ok(voice);
  const ir = sounds.get('ambience/reverb/studio_timber_room');
  assert.ok(ir);
  return {
    pointer,
    soundscape,
    impulse: file(ir.variants[0]!.file),
    audio: file(voice.variants[0]!.file),
  };
};

/** A generation is packed only as its index lists it. */
const refusesPartWorld = async ({
  catalog,
  artifacts,
}: Awaited<ReturnType<typeof compileNodeBundle>>) => {
  const world = catalog.assets.find((asset) => asset.kind === 'world')!;
  const pack = worldPack(false);
  const tile = world.files.find(({ path }) => path.includes('/regions/'))!;
  const stray = { ...tile, path: tile.path.replace('/regions/', '/regions/stray_') };
  const cases = [
    { files: world.files.filter((file) => file !== tile), named: tile, state: 'is missing' },
    { files: [...world.files, stray], named: stray, state: 'is not listed by the index' },
  ];
  for (const { files, named, state } of cases) {
    const assets = catalog.assets.map((asset) => (asset === world ? { ...world, files } : asset));
    const carried = [...artifacts, { path: stray.path, bytes: new Uint8Array(1) }];
    const expected = `${named.path.slice('assets/gusts/'.length)} ${state}`;
    await assert.rejects(
      compileGamePack(pack, assets, carried),
      (error: Error & { code?: string }) =>
        error.code === 'pack.source' && error.message.includes(expected),
      expected,
    );
  }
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
    for (const [spec, source] of catalog) write(fileOf(spec), rewrite(source));
    for (const [relative, source] of Object.entries(WORLD_SOURCES))
      write(relative, rewrite(source));
    write(
      SPRITE_PATH,
      rewrite(fs.readFileSync(path.join(repo, 'docs/showcase', SPRITE_PATH), 'utf8')),
    );
    const wind = rewrite(catalog.get('std/sound/ambient/wind')!).replace(
      'model = reed;',
      'model = reed; bow_pressure = 0.8;',
    );
    const initial = wind.replace('gust_peak = 420hz;', 'gust_peak = 650hz;');
    write(WIND_PATH, initial);
    const bank = fileOf('std/sound/bank/standard');
    const custom = rewrite(catalog.get('std/sound/bank/standard')!);
    const snapshot = readSnapshot(path.join(root, '.ashfoxworkspace'));
    assert.equal(loadLibraryCatalog(snapshot.config).size, 0);
    assert.ok(snapshot.files.some((f) => f.path === bank));
    assert.ok(snapshot.files.every((f) => !f.path.startsWith('library/std/')));
    // Interrupt a worker after it has begun writing the generation.
    const scratch = path.join(root, 'scratch');
    fs.mkdirSync(scratch);
    const key = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
    const previous = process.env[key];
    process.env[key] = scratch;
    const abort = new AbortController();
    const watch = setInterval(() => {
      if (fs.readdirSync(scratch, { recursive: true }).length > 1) abort.abort();
    }, 10);
    try {
      await assert.rejects(
        compileNodeBundle(
          readSnapshot(path.join(root, '.ashfoxworkspace')),
          'cancel',
          abort.signal,
          {
            noCache: true,
            offloadSingleTask: true,
          },
        ),
        { code: 'build.cancelled' },
      );
      assert.deepEqual(fs.readdirSync(scratch), []);
    } finally {
      clearInterval(watch);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    const built = await build();
    const first = inspectPack(built);
    await refusesPartWorld(built);
    assert.deepEqual(inspectPack(await build()), first, 'warm pack preserves effective ambience');

    const presets = rewrite(catalog.get('std/core/ambience/presets')!);
    write(PRESET_PATH, presets.replaceAll('gusts.draft', 'gusts.breeze'));
    write(WIND_PATH, initial.replace('voice draft ', 'voice breeze '));
    assert.deepEqual(inspectPack(await build(), 'ambience/gusts/breeze').audio, first.audio);
    write(PRESET_PATH, presets);
    write(WIND_PATH, wind.replace('gust_peak = 420hz;', 'gust_peak = 900hz;'));
    const changed = inspectPack(await build());
    assert.deepEqual(changed.soundscape, first.soundscape, 'a voice override plays the same beds');
    assert.notDeepEqual(changed.audio, first.audio, 'a voice-only override invalidates the pack');

    assert.deepEqual(changed.impulse, first.impulse);
    write(
      bank,
      custom.replace('impulse = studio_timber_room;', 'impulse = studio_timber_room; rt60 = 1s;'),
    );
    const profile = inspectPack(await build());
    assert.notDeepEqual(profile.pointer, changed.pointer);
    assert.deepEqual(profile.impulse, changed.impulse);
    assert.deepEqual(profile.audio, changed.audio);
    write(bank, custom.replace('0.38s;', '0.6s;'));
    const longer = inspectPack(await build());
    assert.notDeepEqual(longer.impulse, first.impulse);
    assert.deepEqual(longer.audio, changed.audio);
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
