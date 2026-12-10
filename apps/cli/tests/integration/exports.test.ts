'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const root = path.resolve(__dirname, '../../../..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-exports-'));
const configPath = path.join(temp, '.ashfoxworkspace');
const count = 129;
const names = Array.from({ length: count }, (_, i) => 'item_' + String(i).padStart(3, '0'));
const config = {
  format: 'ashfox-workspace',
  version: 2,
  name: 'many-items',
  packages: [
    {
      name: 'items',
      root: 'assets/sprites',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: names.map((name) => ({ name, path: name + '.ashfox' })),
        modules: [],
        dependencies: [],
      },
    },
    {
      name: 'shared_modules',
      root: 'assets/module',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [],
        modules: [{ subpath: './shared', path: 'shared.ashfox' }],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: names.map((name) => ({
    name,
    entry: { packageName: 'items', entryName: name },
    format: 'png',
    directory: 'dist/' + name,
  })),
  packs: [
    {
      name: 'game',
      format: 'game_assets',
      directory: 'dist/game',
      archive: false,
      audio: 'wav',
      unitsPerMeter: 16,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      assets: names.map((name) => ({ id: name, source: name, path: 'items/' + name })),
    },
    {
      name: 'minecraft',
      format: 'minecraft_java',
      directory: 'dist/minecraft',
      minecraftVersion: 'configured',
      metadata: {
        format: 'range',
        description: 'Many items',
        minFormat: [88, 0],
        maxFormat: [88, 0],
      },
      itemDefinitions: 'modern',
      archive: false,
      icon: null,
      models: [],
      sounds: [],
      items: names.map((name) => ({ source: name, id: 'demo:' + name, parent: 'generated' })),
    },
  ],
};
const write = (value: unknown) => fs.writeFileSync(configPath, JSON.stringify(value));
const run = (command: string, input = configPath) => {
  const child = spawnSync(
    process.execPath,
    [path.join(__dirname, '../../dist/ashfox.cjs'), command, input, '--json'],
    { encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (child.error) throw child.error;
  assert.equal(child.signal, null, child.stderr);
  return JSON.parse(String(child.stdout));
};
const success = (reply: ReturnType<typeof run>) => {
  assert.equal(reply.ok, true, JSON.stringify(reply));
  return reply.result;
};
try {
  fs.mkdirSync(path.join(temp, 'assets/sprites'), { recursive: true });
  fs.mkdirSync(path.join(temp, 'assets/module'), { recursive: true });
  fs.writeFileSync(
    path.join(temp, 'assets/module/shared.ashfox'),
    `ashfox 1
module shared {
  export material red_skin { ramp { mode = auto; base = #c94040; preset = organic; } }
  export material bark_wood { ramp { mode = auto; base = #734b34; preset = wood; } }
  export material glint_gold { ramp { mode = auto; base = #fff5e6; preset = warm; } }
  export mask stem {
    width = 16px; height = 20px;
    capsule body { from = (8px, 16px); to = (11px, 3px); radius = 3.2px; r2 = 2.5px; }
  }
}
`,
  );
  const source = `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  export material dimple_tone { ramp { mode = auto; base = #782026; preset = organic; } }
  profile = item;
  canvas = (128px, 128px);
  ellipse body {
    cx = 64px; cy = 72px; rx = 38px; ry = 34px;
    material = shared.red_skin;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top { mask = shared.stem; material = shared.bark_wood; at = (56px, 24px); shade { form = cylinder; light = top_left; contrast = 2; axis = [(4px, 0px), (12px, 20px)]; } }
  circle crown_dimple { cx = 64px; cy = 48px; radius = 5px; material = dimple_tone; shade { form = round; light = top_left; contrast = 1; } }
  star shine { cx = 48px; cy = 54px; outer_r = 10px; inner_r = 3px; points = 4; material = shared.glint_gold; shade { form = flat; light = top_left; contrast = 1; specular = 2; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}
`;
  names.forEach((name, index) =>
    fs.writeFileSync(
      path.join(temp, 'assets/sprites', name + '.ashfox'),
      source
        .replace('sprite apple {', 'sprite ' + name + ' {')
        .replace('base = #782026;', `base = #7820${(0x20 + index).toString(16).padStart(2, '0')};`),
    ),
  );
  write(config);
  const first = success(run('build'));
  assert.equal(first.exports.length, count + 2);
  const output = (id: string) => first.exports.find((e: { id: string }) => e.id === id).directory;
  const manifest = JSON.parse(
    String(fs.readFileSync(path.join(output('game'), 'game-assets/assets.json'))),
  );
  assert.deepEqual(manifest.assets.map((a: { id: string }) => a.id).sort(), names);
  for (const name of names) {
    const asset = manifest.assets.find((a: { id: string }) => a.id === name);
    const image = fs.readFileSync(path.join(output('game'), 'game-assets', asset.image));
    assert.equal(image.toString('hex', 0, 8), '89504e470d0a1a0a');
    const item = JSON.parse(
      String(
        fs.readFileSync(
          path.join(output('minecraft'), 'resource-pack/assets/demo/items', name + '.json'),
        ),
      ),
    );
    assert.equal(item.model.model, 'demo:item/' + name);
  }
  success(run('check', path.join(temp, 'dist/build')));
  assert.equal(success(run('build')).bundleHash, first.bundleHash);
  const readerPath = path.join(temp, 'readers.cjs');
  require('esbuild').buildSync({
    stdin: {
      contents:
        "export { readDirectoryWorkspace } from '@ashfox/engine-core'; export { readGameAssetManifest } from '@ashfox/asset-build';",
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    loader: {
      '.glsl': 'text',
      '.shader': 'text',
      '.gdshader': 'text',
      '.cs': 'text',
      '.gd': 'text',
    },
    outfile: readerPath,
  });
  const { readDirectoryWorkspace, readGameAssetManifest } = require(readerPath);
  assert.deepEqual(readGameAssetManifest(manifest), manifest);
  const duplicate = structuredClone(manifest);
  duplicate.assets[count - 1].id = names[0];
  assert.throws(
    () => readGameAssetManifest(duplicate),
    /^Error: Game manifest: assets\[128\] duplicates asset id 'item_000'$/,
  );
  assert.throws(
    () => readDirectoryWorkspace(JSON.stringify({ ...config, exports: {} })),
    /array of exports/,
  );
  const invalid = structuredClone(config);
  invalid.exports[count - 1].name = names[0];
  assert.throws(() => readDirectoryWorkspace(JSON.stringify(invalid)), /unique export id/);
  const missing = structuredClone(config);
  assert.ok(missing.packs[0].assets);
  missing.packs[0].assets[count - 1].source = 'missing';
  assert.throws(
    () => readDirectoryWorkspace(JSON.stringify(missing)),
    /named GLB, PNG or WAV export/,
  );
  const badItem = structuredClone(config);
  assert.ok(badItem.packs[1].items);
  badItem.packs[1].items[count - 1].id = 'demo:' + names[0];
  assert.throws(() => readDirectoryWorkspace(JSON.stringify(badItem)), /unique item resource/);
  const pointer = path.join(temp, 'dist/build/current.json'),
    previous = fs.readFileSync(pointer);
  write(invalid);
  assert.equal(run('build').ok, false);
  assert.deepEqual(fs.readFileSync(pointer), previous);
  console.log(
    'workspace exports: 129 native entries, PNGs, Minecraft/game bindings, runtime verification, repeatability and late invalid records pass',
  );
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
