'use strict';
import {
  APPLE_SHARED_MODULE,
  exportSpec,
  pkgSpec,
  success,
  withTempDir,
  workspaceReport,
  writeWorkspace,
} from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readDirectoryWorkspace } from '@ashfox/engine-core';
import { readGameAssetManifest } from '@ashfox/asset-build';
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-exports-'));
const configPath = path.join(temp, '.ashfoxworkspace');
const count = 129;
const names = Array.from({ length: count }, (_, i) => 'item_' + String(i).padStart(3, '0'));
const config = {
  format: 'ashfox-workspace',
  version: 1,
  name: 'many-items',
  packages: [
    pkgSpec({ name: 'items', root: 'assets/sprites', entries: names }),
    pkgSpec({
      name: 'shared_modules',
      root: 'assets/module',
      modules: [{ subpath: './shared', path: 'shared.ashfox' }],
    }),
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: names.map((name) => exportSpec(name, 'items', name, 'png', `dist/${name}`)),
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
void (async () => {
  try {
    fs.mkdirSync(path.join(temp, 'assets/sprites'), { recursive: true });
    fs.mkdirSync(path.join(temp, 'assets/module'), { recursive: true });
    fs.writeFileSync(path.join(temp, 'assets/module/shared.ashfox'), APPLE_SHARED_MODULE);
    const source = `ashfox 1
sprite apple {
  import "../module/shared.ashfox" as shared;
  export resource dimple_tone : material { ramp { mode = auto; base = #782026; preset = organic; } }
  profile = item;
  canvas = (64px, 64px);
  ellipse body {
    at = (32px, 36px); rx = 19px; ry = 17px;
    material = shared.red_skin;
    shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; }
    grain soft { amount = 1; seed = 23; }
  }
  part stem_top { mask = shared.stem; material = shared.bark_wood; at = (24px, 2px); shade { form = cylinder; light = top_left; contrast = 2; axis = [(4px, 0px), (12px, 20px)]; } }
  circle crown_dimple { at = (32px, 24px); radius = 3px; material = dimple_tone; shade { form = round; light = top_left; contrast = 1; } }
  star shine { at = (24px, 27px); outer_r = 5px; inner_r = 2px; points = 4; material = shared.glint_gold; shade { form = flat; } }
  outline rim { mode = sel_out; strength = 2; inner_rim = true; }
}
`;
    names.forEach((name, index) =>
      fs.writeFileSync(
        path.join(temp, 'assets/sprites', name + '.ashfox'),
        source
          .replace('sprite apple {', 'sprite ' + name + ' {')
          .replace(
            'base = #782026;',
            `base = #7820${(0x20 + index).toString(16).padStart(2, '0')};`,
          ),
      ),
    );
    write(config);
    const first = success(await workspaceReport('build', configPath));
    assert.equal(first.exports.length, count + 2);
    const output = (id: string) => first.exports.find((e: { id: string }) => e.id === id).directory;
    const manifest = JSON.parse(
      String(fs.readFileSync(path.join(output('game'), 'game-assets/manifest.json'))),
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
    success(await workspaceReport('check', path.join(temp, 'dist/build')));
    assert.equal(success(await workspaceReport('build', configPath)).bundleHash, first.bundleHash);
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
    assert.equal((await workspaceReport('build', configPath)).ok, false);
    assert.deepEqual(fs.readFileSync(pointer), previous);

    // ui_9slice .sprite.json delivery and non-9slice omission.
    await withTempDir('ashfox-9slice-', async (sliceDir) => {
      const sliceCfg = writeWorkspace(sliceDir, {
        name: 'nine-slice-test',
        packages: [
          pkgSpec({ name: 'ui_pack', root: 'assets/sprites', entries: ['ui_panel', 'plain_item'] }),
        ],
        exports: [
          {
            name: 'ui_panel',
            entry: { packageName: 'ui_pack', entryName: 'ui_panel' },
            format: 'png',
            directory: 'dist/ui_panel',
          },
          {
            name: 'plain_item',
            entry: { packageName: 'ui_pack', entryName: 'plain_item' },
            format: 'png',
            directory: 'dist/plain_item',
          },
        ],
        files: {
          'assets/sprites/ui_panel.ashfox': `ashfox 1
sprite ui_panel {
  import "std/sprite/ui/panel" as ui;
  profile = ui_9slice; canvas = (128px, 128px); slice = (24px, 24px, 24px, 24px);
  rect outer { at = (4px, 4px); size = (120px, 120px); radius = 8px; material = ui.scifi_bezel; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; bevel_width = 10px; axis = [(4px, 4px), (124px, 124px)]; } }
  rect inner { at = (16px, 16px); size = (96px, 96px); radius = 4px; material = ui.scifi_slate; shade { form = flat; } }
  circle rivet { at = (12px, 12px); radius = 4px; material = ui.hud_cyan; shade { form = round; model = emboss; light = top_left; contrast = 2; specular = 2; } mirror = xy; }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`,
          'assets/sprites/plain_item.ashfox': `ashfox 1
sprite plain_item {
  import "std/sprite/item/potion" as pot;
  profile = item; canvas = (128px, 128px);
  capsule stopper { from = (64px, 16px); to = (64px, 28px); radius = 9px; r2 = 7px; material = pot.cork_wood; shade { form = cylinder; light = top_left; contrast = 2; } }
  rect neck { at = (51px, 26px); size = (26px, 22px); radius = 4px; material = pot.bottle_glass; shade { form = cylinder; model = glass; light = top_left; contrast = 2; specular = 2; axis = [(64px, 26px), (64px, 48px)]; } }
  ellipse body { at = (64px, 78px); rx = 38px; ry = 34px; material = pot.bottle_glass; shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; } }
  rect elixir { at = (20px, 74px); size = (88px, 44px); material = pot.health_ruby; shade { form = round; model = glass; light = top_left; contrast = 2; specular = 1; } grain soft { amount = 1; seed = 5; } clip_to = body; inset = 5.5px; }
  arc spec { at = (64px, 78px); radius = 28px; thickness = 3px; start_deg = 200; end_deg = 250; cap = round; material = pot.silver_collar; shade { form = flat; } clip_to = body; inset = 4px; }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`,
        },
      });
      const sliceBuilt = success(await workspaceReport('build', sliceCfg));
      const exportDir = (id: string): string =>
        sliceBuilt.exports.find((e: { id: string }) => e.id === id).directory;
      const panelMeta = path.join(exportDir('ui_panel'), 'ui_panel.sprite.json');
      assert.equal(fs.existsSync(panelMeta), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(panelMeta, 'utf8')), {
        nineSlice: { left: 24, right: 24, top: 24, bottom: 24 },
      });
      assert.equal(
        fs.existsSync(path.join(exportDir('plain_item'), 'plain_item.sprite.json')),
        false,
      );
    });
    console.log(
      'workspace exports: 129 native entries, PNGs, ui_9slice, Minecraft/game bindings, runtime verification, repeatability and late invalid records pass',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
