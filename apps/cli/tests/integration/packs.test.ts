'use strict';
import {
  exportSpec,
  pkgSpec,
  REPO_ROOT,
  success,
  workspaceReport,
  writeWorkspace,
} from './support/observecheck';
import { runeBricksSource } from './support/runebricks';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { unzipSync } from 'fflate';
const root = REPO_ROOT,
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-packs-'));
const project = path.join(temp, 'project');
const config = writeWorkspace(project, {
  name: 'resource-pack-test',
  packages: [
    pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['seed_pouch'] }),
    pkgSpec({ name: 'models', root: 'assets/models', entries: ['rune_bricks'] }),
    pkgSpec({ name: 'sounds', root: 'assets/sounds', entries: ['leaf_steps'] }),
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
    exportSpec('leaf_steps', 'sounds', 'leaf_steps', 'wav', 'dist/sounds'),
  ],
  showcaseCopies: ['sprites/seed_pouch.ashfox', 'sounds/leaf_steps.ashfox'],
  files: { 'assets/models/rune_bricks.ashfox': runeBricksSource() },
});
const original: Record<string, any> = {
  ...JSON.parse(fs.readFileSync(config, 'utf8')),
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
void (async () => {
  try {
    write(original);
    const first = success(await workspaceReport('build', config)),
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
    assert.equal(
      blockItem('assets/minecraft/items/stone.json').model.model,
      'minecraft:block/stone',
    );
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
    assert.equal(success(await workspaceReport('build', config)).bundleHash, first.bundleHash);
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
    assert.equal((await workspaceReport('build', config)).ok, false);
    assert.deepEqual(fs.readFileSync(current), pointer);
    write(original);
    fs.mkdirSync(path.join(project, 'dist/pack/.writer'));
    assert.equal((await workspaceReport('build', config)).ok, false);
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
    const staleRun = await workspaceReport('build', config);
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
    assert.equal((await workspaceReport('build', config)).ok, false);
    const rejectedLegacyItems = structuredClone(original);
    rejectedLegacyItems.packs[0].itemDefinitions = 'legacy';
    write(rejectedLegacyItems);
    assert.equal((await workspaceReport('build', config)).ok, false);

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
    const combined = success(await workspaceReport('build', config));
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
    success(await workspaceReport('check', path.join(project, 'dist/build')));
    assert.equal(
      (await workspaceReport('build', config)).ok,
      false,
      'republication must reject corrupt mirrors',
    );
    console.log(
      'declarative packs: exact ZIP, PNG/model links, format configuration, cold build, collision/lock and mirror integrity ok',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
