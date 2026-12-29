'use strict';
import {
  exportSpec,
  pkgSpec,
  showcaseSource,
  success,
  withTempDir,
  workspaceReport,
  writeFiles,
  writeWorkspace,
} from './support/observecheck';
import { BEDROCK_ACTOR_SOURCE } from '../../../../packages/asset-build/tests/integration/support/actor';
import { runeBricksSource } from './support/runebricks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync } from 'fflate';

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));

void withTempDir('ashfox-packs-', async (temp) => {
  const project = path.join(temp, 'project');
  const config = writeWorkspace(project, {
    name: 'resource-pack-test',
    packages: [
      pkgSpec({
        name: 'sprites',
        root: 'assets/sprites',
        entries: ['seed_pouch'],
      }),
      pkgSpec({
        name: 'models',
        root: 'assets/models',
        entries: ['rune_bricks', 'bedrock_actor', 'tideline_heron'],
      }),
      pkgSpec({
        name: 'sounds',
        root: 'assets/sounds',
        entries: ['leaf_steps'],
      }),
    ],
    ignore: ['assets/drafts/**'],
    exports: [
      exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'dist/sprites'),
      exportSpec('marker', 'models', 'rune_bricks', 'java_block', 'dist/block', {
        namespace: 'minecraft',
        modelPath: 'stone',
      }),
      exportSpec('marker_slab', 'models', 'rune_bricks', 'java_block', 'dist/block_slab', {
        namespace: 'minecraft',
        modelPath: 'stone_slab',
        parent: 'minecraft:block/cube',
      }),
      exportSpec('geckolib5', 'models', 'bedrock_actor', 'geckolib5', 'dist/geckolib5', {
        namespace: 'demo',
        modelPath: 'creatures/bedrock_actor',
      }),
      exportSpec('bedrock', 'models', 'bedrock_actor', 'bedrock', 'dist/bedrock', {
        namespace: 'demo',
        modelPath: 'creatures/bedrock_actor',
      }),
      exportSpec('leaf_steps', 'sounds', 'leaf_steps', 'wav', 'dist/sounds'),
    ],
    packs: [
      {
        name: 'game_pack',
        format: 'minecraft_java',
        directory: 'dist/pack',
        minecraftVersion: '26.2',
        metadata: {
          format: 'range',
          minFormat: [88, 0],
          maxFormat: [88, 0],
          description: 'Pack test',
        },
        itemDefinitions: 'modern',
        archive: true,
        icon: 'seed_pouch',
        models: ['marker', 'marker_slab'],
        items: [
          {
            source: 'seed_pouch',
            id: 'minecraft:seed_pouch',
            parent: 'handheld',
          },
        ],
        sounds: [],
      },
    ],
    showcaseCopies: [
      'sprites/seed_pouch.ashfox',
      'sounds/leaf_steps.ashfox',
      'models/tideline_heron.ashfox',
    ],
    files: {
      'assets/models/rune_bricks.ashfox': runeBricksSource(),
      'assets/models/bedrock_actor.ashfox': BEDROCK_ACTOR_SOURCE,
    },
  });
  const original = readJson(config);
  const write = (v: unknown) => fs.writeFileSync(config, JSON.stringify(v));

  const packOnly = { ...original.packs[0], icon: null, models: [], items: [] };
  write({ ...original, exports: [], packs: [packOnly] });
  const delivery = await workspaceReport('build', config);
  assert.equal(success(delivery).exports[0].id, packOnly.name);
  assert.deepEqual(delivery.diagnostics, []);
  write(original);

  // 1. Java resource pack ZIP + mirror + block/item/texture isolation + animated GeckoLib/Bedrock exports.
  const first = success(await workspaceReport('build', config));
  const pack = first.exports.find((e: { id: string }) => e.id === 'game_pack');
  const files = unzipSync(fs.readFileSync(path.join(pack.directory, 'game_pack.zip')));
  const zipJson = (n: string) => JSON.parse(Buffer.from(files[n]!).toString('utf8'));
  assert.deepEqual(zipJson('pack.mcmeta').pack.min_format, [88, 0]);
  assert.ok(files['pack.png'] && files['assets/minecraft/textures/item/seed_pouch.png']);
  assert.equal(
    zipJson('assets/minecraft/items/seed_pouch.json').model.model,
    'minecraft:item/seed_pouch',
  );
  assert.equal(zipJson('assets/minecraft/items/stone.json').model.model, 'minecraft:block/stone');
  assert.equal(
    zipJson('assets/minecraft/models/block/stone.json').textures.base,
    'minecraft:block/ashfox/stone',
  );
  assert.equal(
    zipJson('assets/minecraft/models/block/stone_slab.json').parent,
    'minecraft:block/cube',
  );
  assert.equal(files['assets/minecraft/textures/block/stone.png'], undefined);
  assert.deepEqual(
    Object.keys(files).filter(
      (f) => f !== 'pack.mcmeta' && f !== 'pack.png' && !f.startsWith('assets/'),
    ),
    [],
  );
  for (const [name, bytes] of Object.entries(files)) {
    assert.deepEqual(
      Buffer.from(bytes),
      fs.readFileSync(path.join(pack.directory, 'resource-pack', name)),
    );
  }

  for (const target of ['geckolib5', 'bedrock']) {
    const asset = readJson(first.catalogPath).assets.find((a: { id: string }) => a.id === target);
    assert.ok(asset.metadata.clips.length > 0);
    const geo = asset.files.find((f: { path: string }) => f.path.endsWith('.geo.json'));
    const anim = asset.files.find((f: { path: string }) => f.path.endsWith('.animation.json'));
    assert.ok(readJson(path.join(first.bundlePath, geo.path))['minecraft:geometry'].length > 0);
    assert.ok(Object.keys(readJson(path.join(first.bundlePath, anim.path)).animations).length > 0);
  }

  // 2. Cold determinism + atomic failure boundaries (collision, writer lock, stale format, legacy shapes, bad java_block).
  const cold = path.join(temp, 'cold');
  fs.cpSync(project, cold, {
    recursive: true,
    filter: (p) => !p.split(path.sep).includes('dist'),
  });
  assert.equal(
    success(await workspaceReport('build', path.join(cold, '.ashfoxworkspace'))).bundleHash,
    first.bundleHash,
  );
  success(await workspaceReport('check', path.join(project, 'dist/build')));

  const current = path.join(project, 'dist/build/current.json');
  const pointer = fs.readFileSync(current);
  for (const mutate of [
    (c: typeof original) => {
      c.exports.push({ ...c.exports[1], name: 'dup', directory: 'dist/dup' });
      c.packs[0].models.push('dup');
    },
    (c: typeof original) => {
      c.packs[0].metadata = {
        format: 'range',
        minFormat: [34, 0],
        maxFormat: [46, 0],
        description: 'Stale',
      };
    },
    (c: typeof original) => {
      c.packs[0].metadata = {
        format: 'legacy',
        packFormat: 34,
        description: 'Legacy',
      };
    },
    (c: typeof original) => {
      c.packs[0].itemDefinitions = 'legacy';
    },
    (c: typeof original) => {
      c.exports[1].modelPath = '../bad';
    },
    (c: typeof original) => {
      c.exports[1].modelPath = 'block/marker';
    },
    (c: typeof original) => {
      c.exports[1].entry = { packageName: 'sprites', entryName: 'seed_pouch' };
    },
  ]) {
    const bad = structuredClone(original);
    mutate(bad);
    write(bad);
    assert.equal((await workspaceReport('build', config)).ok, false);
    assert.deepEqual(fs.readFileSync(current), pointer);
  }
  write(original);

  // Writer lock + out-of-bounds java_block geometry rejection.
  fs.mkdirSync(path.join(project, 'dist/pack/.writer'));
  assert.equal((await workspaceReport('build', config)).ok, false);
  fs.rmdirSync(path.join(project, 'dist/pack/.writer'));

  const heronPath = path.join(project, 'assets/models/tideline_heron.ashfox');
  const heronOrig = showcaseSource('models/tideline_heron.ashfox');
  fs.writeFileSync(heronPath, heronOrig.replace('25u, -17u', '25u, -40u'));
  const oob = structuredClone(original);
  oob.exports[1].entry = { packageName: 'models', entryName: 'tideline_heron' };
  write(oob);
  assert.equal((await workspaceReport('build', config)).ok, false);
  fs.writeFileSync(heronPath, heronOrig);

  // 3. Multi-pack unarchived + corrupt mirror detection on republication.
  const multi = structuredClone(original);
  Object.assign(multi.packs[0], {
    archive: false,
    models: [],
    minecraftVersion: 'user-defined',
  });
  multi.packs.push({
    ...original.packs[0],
    name: 'second_pack',
    directory: 'dist/second-pack',
  });
  write(multi);
  const combined = success(await workspaceReport('build', config));
  const modern = combined.exports.find((e: { id: string }) => e.id === 'game_pack').directory;
  assert.equal(fs.existsSync(path.join(modern, 'game_pack.zip')), false);
  assert.ok(
    fs.existsSync(
      path.join(
        combined.exports.find((e: { id: string }) => e.id === 'second_pack').directory,
        'second_pack.zip',
      ),
    ),
  );
  fs.appendFileSync(path.join(modern, 'resource-pack/pack.mcmeta'), 'corrupt');
  success(await workspaceReport('check', path.join(project, 'dist/build')));
  assert.equal((await workspaceReport('build', config)).ok, false);
  // A game pack carries a world whole: the index of its generation names those files.
  const harbor = path.join(temp, 'harbor');
  const module = [{ subpath: './kit', path: 'kit.ashfox' }];
  const gate = 'preview gate { at = (20m, 20m, 20m); target = (0m, 8m, 0m); }';
  const world = (view: string, side = 64, hill = '', seed = 7) => ({
    'assets/worlds/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
      export terrain land { base = 8m; relief = 2m; sea = 0m; top = ground.GrassTopSurface; ${hill} } }`,
    'assets/worlds/gusts.ashfox': `ashfox 1 world gusts { import "./kit.ashfox" as k;
      seed = ${seed}; block = 4m; eye_above = 16m; travel = (${side}m, ${side}m); projection_scale = 107;
      terrain ground { preset = k.land; size = (${side}m, ${side}m); } ${view} }`,
  });
  const gusts = writeWorkspace(harbor, {
    name: 'world-pack-test',
    packages: [
      pkgSpec({ name: 'worlds', root: 'assets/worlds', entries: ['gusts'], modules: module }),
    ],
    exports: [exportSpec('world', 'worlds', 'gusts', 'glb', 'dist/world')],
    packs: [
      {
        name: 'world_pack',
        format: 'game_assets',
        directory: 'dist/game',
        archive: true,
        audio: 'wav',
        unitsPerMeter: 1,
        pixelsPerUnit: 16,
        spriteFilter: 'nearest',
        assets: [{ id: 'gusts', source: 'world', path: 'world' }],
      },
    ],
    files: world(gate),
  });
  success(await workspaceReport('build', gusts));
  success(await workspaceReport('check', path.join(harbor, 'dist/build')));
  const file = path.join(harbor, 'assets/worlds/gusts.ashfox');
  const hill = 'landform tor { kind = ridge; at = (96m, 96m); radius = 16m; delta = 4m; }';
  for (const jobs of ['1', '4']) {
    const build = async (side: number, edit = '') => {
      writeFiles(harbor, world(gate, side, edit, Number(jobs)));
      const env = { ...process.env, ASHFOX_JOBS: jobs };
      const regional = await workspaceReport('build', file, env);
      assert.doesNotMatch(JSON.stringify(regional.diagnostics), /build\.noTargets/);
      const result = success(regional);
      const header = fs
        .readFileSync(path.join(result.directory, 'index.jsonl'), 'utf8')
        .split('\n')[0]!;
      const { minTx, maxTx, minTz, maxTz } = JSON.parse(header).bounds;
      return {
        area: (maxTx - minTx) * (maxTz - minTz),
        rss: process.resourceUsage().maxRSS,
        tile: result.reuse.tile,
        arrays: result.arrays.terrain.bytes,
      };
    };
    const base = await build(128);
    const small = await build(256);
    const large = await build(512);
    assert.ok(large.area >= 10 * base.area);
    assert.ok(large.rss <= 1.15 * small.rss, JSON.stringify({ jobs, small, large }));
    assert.ok(large.arrays <= 1.15 * small.arrays);
    const { tile } = await build(512, hill);
    assert.ok(tile.hits > 0 && tile.misses > 0 && tile.misses < large.tile.misses);
  }
  // Check refuses what a build would, with the same code and place.
  writeFiles(harbor, world(''));
  const [checked, refused] = [
    await workspaceReport('check', gusts),
    await workspaceReport('build', gusts),
  ];
  assert.match(JSON.stringify(checked), /world\.no-start-view/);
  assert.deepEqual(refused.error, checked.error);
  console.log(
    'declarative packs & Minecraft exports: ZIP, GeckoLib/Bedrock, atomic rejections & mirror integrity ok',
  );
});
