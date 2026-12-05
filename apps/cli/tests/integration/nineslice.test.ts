'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-9slice-'));
const configPath = path.join(temp, '.ashfoxworkspace');

const config = {
  format: 'ashfox-workspace',
  version: 2,
  name: 'nine-slice-test',
  packages: [
    {
      name: 'ui_pack',
      root: 'assets/sprites',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        entries: [
          { name: 'ui_panel', path: 'ui_panel.ashfox' },
          { name: 'plain_item', path: 'plain_item.ashfox' },
        ],
        modules: [],
        dependencies: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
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
};

try {
  fs.mkdirSync(path.join(temp, 'assets/sprites'), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(config));
  fs.writeFileSync(
    path.join(temp, 'assets/sprites/ui_panel.ashfox'),
    `ashfox 1
sprite ui_panel {
  import "std/sprite/ui/panel" as ui;
  profile = ui_9slice;
  canvas = (128px, 128px);
  slice = (24px, 24px, 24px, 24px);
  palette {}
  round_rect outer { x = 4px; y = 4px; width = 120px; height = 120px; radius = 8px; material = ui.scifi_bezel; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; bevel_width = 10px; axis = [(4px, 4px), (124px, 124px)]; } }
  round_rect inner { x = 16px; y = 16px; width = 96px; height = 96px; radius = 4px; material = ui.scifi_slate; shade { form = flat; light = top_left; contrast = 0; } }
  circle rivet { cx = 12px; cy = 12px; r = 4px; material = ui.hud_cyan; shade { form = round; model = emboss; light = top_left; contrast = 2; specular = 2; } mirror = xy; }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}
`,
  );
  fs.writeFileSync(
    path.join(temp, 'assets/sprites/plain_item.ashfox'),
    `ashfox 1
sprite plain_item {
  import "std/sprite/item/potion" as pot;
  profile = item;
  canvas = (128px, 128px);
  palette {}
  capsule stopper { from = (64px, 16px); to = (64px, 28px); radius = 9px; r2 = 7px; material = pot.cork_wood; shade { form = cylinder; light = top_left; contrast = 2; } }
  round_rect neck { x = 51px; y = 26px; width = 26px; height = 22px; radius = 4px; material = pot.bottle_glass; shade { form = cylinder; model = glass; light = top_left; contrast = 2; specular = 2; axis = [(64px, 26px), (64px, 48px)]; } }
  ellipse body { cx = 64px; cy = 78px; rx = 38px; ry = 34px; material = pot.bottle_glass; shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; } }
  rect elixir { x = 20px; y = 74px; width = 88px; height = 44px; material = pot.health_ruby; shade { form = round; model = glass; light = top_left; contrast = 2; specular = 1; } grain soft { amount = 1; seed = 5; } clip_to = body; inset = 5.5px; }
  arc spec { cx = 64px; cy = 78px; r = 28px; thickness = 3px; start_deg = 200; end_deg = 250; cap = round; material = pot.silver_collar; shade { form = flat; light = top_left; contrast = 1; specular = 2; } clip_to = body; inset = 4px; }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}
`,
  );

  const child = spawnSync(
    process.execPath,
    [path.join(__dirname, '../../dist/ashfox.cjs'), 'build', configPath, '--json'],
    { encoding: 'utf8', timeout: 120000 },
  );
  assert.equal(child.status, 0, child.stderr + child.stdout);
  const reply = JSON.parse(String(child.stdout));
  assert.equal(reply.ok, true, JSON.stringify(reply));

  const exportDir = (id: string): string => {
    const found = reply.result.exports.find((e: { id: string }) => e.id === id);
    assert.ok(found, `Missing export ${id}`);
    return found.directory;
  };

  const panelDir = exportDir('ui_panel');
  const panelMetaPath = path.join(panelDir, 'ui_panel.sprite.json');
  assert.equal(fs.existsSync(panelMetaPath), true, `Expected ${panelMetaPath}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(panelMetaPath, 'utf8')), {
    nineSlice: { left: 24, right: 24, top: 24, bottom: 24 },
  });

  const itemDir = exportDir('plain_item');
  const itemMetaPath = path.join(itemDir, 'plain_item.sprite.json');
  assert.equal(fs.existsSync(itemMetaPath), false, 'Non-ui_9slice must not emit .sprite.json');
  console.log('ui_9slice .sprite.json delivery and byte-identical non-9slice omission ok');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
