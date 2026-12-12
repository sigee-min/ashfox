'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { unzipSync } from 'fflate';
const root = path.resolve(__dirname, '../../../..'),
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-packs-'));
const project = path.join(temp, 'project'),
  config = path.join(project, '.ashfoxworkspace');
fs.mkdirSync(path.join(project, 'assets/sprites'), { recursive: true });
fs.mkdirSync(path.join(project, 'assets/models'), { recursive: true });
fs.mkdirSync(path.join(project, 'assets/sounds'), { recursive: true });
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/sprites/seed_pouch.ashfox'),
  path.join(project, 'assets/sprites/seed_pouch.ashfox'),
);
fs.writeFileSync(
  path.join(project, 'assets/models/rune_bricks.ashfox'),
  `ashfox 1
model rune_bricks {
  settings { density = 16; forward = north; profile = block; }
  rig contract BlockRig { joint root { parent = none; role = root; channels = rotation; } }
  skeleton BlockSkeleton implements BlockRig { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = BlockSkeleton;
  surface contract BlockSkin { chart block box { coverage = opaque; } material = opaque; }
  surface stone: BlockSkin {
    material = opaque;
    texture atlas {
      density = 1; background = bg; background_alpha = 255;
      palette { bg = #181a1f; base = (#555963, #777c88, #999faa); dark = (#32353d, #484c57, #616673); rune = #48d1ff; }
      stamp glyph { size = (4px, 4px); rect rune { x = 1px; y = 0px; width = 2px; height = 1px; mirror = y; fill = rune; } rect rune_2 { x = 0px; y = 1px; width = 1px; height = 2px; mirror = x; fill = rune; } }
      chart block box { fill = base; roughness = 0.85; grain = soft; pattern gradient { to = dark; axis = y; space = local; soft = 0.25; } pattern border { paint = dark; width = 1px; edges = all; } pattern ao { strength = 0.35; radius = 1u; } face north { stamp glyph { at = (6px, 6px); protect = true; } } }
    }
  }
  component BlockBody {
    requires rig skeleton: BlockRig;
    requires surface skin: BlockSkin;
    bind bone root to skeleton.root;
    geometry { bone root { cube main { origin = (-8u, 0u, -8u); size = (16u, 16u, 16u); surface = skin.block; } } }
  }
  use BlockBody as block_mesh { skeleton = BlockRig; skin = stone; }
}`,
);
fs.copyFileSync(
  path.join(root, 'docs/showcase/assets/sounds/leaf_steps.ashfox'),
  path.join(project, 'assets/sounds/leaf_steps.ashfox'),
);
const original: Record<string, any> = {
  format: 'ashfox-workspace',
  version: 2,
  name: 'resource-pack-test',
  packages: [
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
      name: 'models',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [{ name: 'rune_bricks', path: 'rune_bricks.ashfox' }],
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
      name: 'seed_pouch',
      entry: { packageName: 'sprites', entryName: 'seed_pouch' },
      format: 'png',
      directory: 'dist/sprites',
    },
    {
      name: 'marker',
      entry: { packageName: 'models', entryName: 'rune_bricks' },
      format: 'java_block',
      namespace: 'minecraft',
      modelPath: 'stone',
      directory: 'dist/block',
    },
    {
      name: 'marker_slab',
      entry: { packageName: 'models', entryName: 'rune_bricks' },
      format: 'java_block',
      namespace: 'minecraft',
      modelPath: 'stone_slab',
      parent: 'minecraft:block/cube',
      directory: 'dist/block_slab',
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
      items: [{ source: 'seed_pouch', id: 'minecraft:seed_pouch', parent: 'handheld' }],
      sounds: [],
    },
  ],
};
const write = (value: unknown) => fs.writeFileSync(config, JSON.stringify(value));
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
try {
  write(original);
  const first = success(run('build')),
    pack = first.exports.find((e: { id: string }) => e.id === 'game_pack');
  const files = unzipSync(fs.readFileSync(path.join(pack.directory, 'game_pack.zip')));
  assert.deepEqual(
    JSON.parse(String(Buffer.from(files['pack.mcmeta']).toString())).pack.min_format,
    [88, 0],
  );
  assert.ok(files['pack.png']);
  const item = JSON.parse(
    String(Buffer.from(files['assets/minecraft/items/seed_pouch.json']).toString()),
  );
  assert.equal(item.model.model, 'minecraft:item/seed_pouch');
  const model = JSON.parse(
    String(Buffer.from(files['assets/minecraft/models/item/seed_pouch.json']).toString()),
  );
  assert.equal(model.textures.layer0, 'minecraft:item/seed_pouch');
  assert.ok(files['assets/minecraft/textures/item/seed_pouch.png']);
  assert.ok(files['assets/minecraft/blockstates/stone.json']);
  // Two distinct block models merge; only assets/ files reach the pack (no lineage/hooks).
  assert.ok(files['assets/minecraft/blockstates/stone_slab.json']);
  assert.deepEqual(
    Object.keys(files).filter(
      (f) => f !== 'pack.mcmeta' && f !== 'pack.png' && !f.startsWith('assets/'),
    ),
    [],
  );
  const blockItem = (name: string) => JSON.parse(String(Buffer.from(files[name]!).toString()));
  assert.equal(blockItem('assets/minecraft/items/stone.json').model.model, 'minecraft:block/stone');
  assert.equal(files['assets/minecraft/models/item/stone.json'], undefined);
  const stoneModel = blockItem('assets/minecraft/models/block/stone.json');
  assert.equal(stoneModel.parent, 'minecraft:block/block');
  assert.equal(
    blockItem('assets/minecraft/models/block/stone_slab.json').parent,
    'minecraft:block/cube',
  );
  // Generated textures never replace the shared vanilla block/stone texture.
  assert.equal(stoneModel.textures.base, 'minecraft:block/ashfox/stone');
  assert.ok(files['assets/minecraft/textures/block/ashfox/stone.png']);
  assert.equal(files['assets/minecraft/textures/block/stone.png'], undefined);
  assert.ok(!Object.keys(files).some((f) => f.startsWith('resource-pack/')));
  for (const [name, bytes] of Object.entries(files))
    assert.deepEqual(
      Buffer.from(bytes),
      fs.readFileSync(path.join(pack.directory, 'resource-pack', name)),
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
  collision.exports.push({
    ...collision.exports.find((e: { name: string }) => e.name === 'marker'),
    name: 'duplicate',
    directory: 'dist/duplicate',
  });
  collision.packs[0].models.push('duplicate');
  write(collision);
  assert.equal(run('build').ok, false);
  assert.deepEqual(fs.readFileSync(current), pointer);
  write(original);
  fs.mkdirSync(path.join(project, 'dist/pack/.writer'));
  assert.equal(run('build').ok, false);
  assert.deepEqual(fs.readFileSync(current), pointer);
  fs.rmdirSync(path.join(project, 'dist/pack/.writer'));
  // A pack range that excludes the bundled model's required format must fail closed.
  const stale = structuredClone(original);
  stale.packs[0].metadata = {
    format: 'range',
    minFormat: [34, 0],
    maxFormat: [46, 0],
    description: 'Stale range',
  };
  write(stale);
  const staleRun = run('build');
  assert.equal(staleRun.ok, false);
  assert.match(JSON.stringify(staleRun), /pack\.format/);
  assert.deepEqual(fs.readFileSync(current), pointer);
  write(original);
  const rejectedLegacyMeta = structuredClone(original);
  rejectedLegacyMeta.packs[0].metadata = {
    format: 'legacy',
    packFormat: 34,
    description: 'Removed legacy shape',
  };
  write(rejectedLegacyMeta);
  assert.equal(run('build').ok, false);
  const rejectedLegacyItems = structuredClone(original);
  rejectedLegacyItems.packs[0].itemDefinitions = 'legacy';
  write(rejectedLegacyItems);
  assert.equal(run('build').ok, false);

  const modernMulti = structuredClone(original);
  modernMulti.packs[0].archive = false;
  modernMulti.packs[0].models = [];
  modernMulti.packs[0].minecraftVersion = 'user-defined';
  modernMulti.packs.push({
    ...original.packs[0],
    name: 'second_pack',
    directory: 'dist/second-pack',
  });
  write(modernMulti);
  const combined = success(run('build'));
  const other = combined.exports.find((e: { id: string }) => e.id === 'second_pack').directory;
  assert.ok(fs.existsSync(path.join(other, 'second_pack.zip')));
  assert.ok(
    fs.existsSync(path.join(other, 'resource-pack/assets/minecraft/items/seed_pouch.json')),
  );
  const modern = combined.exports.find((e: { id: string }) => e.id === 'game_pack').directory;
  assert.equal(fs.existsSync(path.join(modern, 'game_pack.zip')), false);
  assert.ok(
    fs.existsSync(path.join(modern, 'resource-pack/assets/minecraft/items/seed_pouch.json')),
  );
  assert.deepEqual(
    JSON.parse(String(fs.readFileSync(path.join(modern, 'resource-pack/pack.mcmeta')))).pack,
    {
      min_format: [88, 0],
      max_format: [88, 0],
      description: original.packs[0].metadata.description,
    },
  );
  fs.appendFileSync(path.join(modern, 'resource-pack/pack.mcmeta'), 'corrupt');
  // Canonical verification remains valid when a delivery mirror was changed later.
  success(run('check', path.join(project, 'dist/build')));
  assert.equal(run('build').ok, false, 'republication must reject corrupt mirrors');
  console.log(
    'declarative packs: exact ZIP, PNG/model links, format configuration, cold build, collision/lock and mirror integrity ok',
  );
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
