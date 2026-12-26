'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileGamePack,
  compileNodeBundle,
  packGameSpriteAtlas,
  readGameAssetManifest,
  readSnapshot,
} from '@ashfox/asset-build';
import { encodePackPng } from '../../../../packages/asset-build/src/packs/game/raster';
import {
  exportSpec,
  gamePackSpec,
  pkgSpec,
  workspaceConfig,
  writeWorkspace,
} from './support/workspace';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-spriteatlas-'));

const main = async () => {
  const project = path.join(temp, 'project');
  const spriteNames = ['stitched_panel', 'seed_pouch'] as const;
  const configPath = writeWorkspace(
    project,
    workspaceConfig('sprite-atlas-test', [pkgSpec('sprites', 'assets/sprites', spriteNames)], {
      exports: spriteNames.map((name) => exportSpec(name, 'sprites', name, 'png')),
      packs: [
        gamePackSpec('ui_game', [
          { id: 'ui.panel', source: 'stitched_panel', path: 'sprites/ui' },
          { id: 'item.pouch', source: 'seed_pouch', path: 'sprites/items' },
        ]),
      ],
    }),
    Object.fromEntries(
      spriteNames.map((n) => [
        `assets/sprites/${n}.ashfox`,
        `ashfox 1 sprite ${n} {
        export resource ink : material { ramp = [#151828,${n === 'seed_pouch' ? '#405479' : '#594123'},#7f9bb8,#ddfaff]; }
        profile = ${n === 'stitched_panel' ? 'ui_9slice; slice = (2px,2px,2px,2px)' : 'item'};
        canvas = (16px,16px);
        rect body { at = (3px,4px); size = (8px,6px); material = ink; tone = 2; }
      }`,
      ]),
    ),
  );

  const bundle = await compileNodeBundle(readSnapshot(configPath), 'test-toolchain', undefined, {
    noCache: true,
  });
  const getArt = (p: string) => bundle.artifacts.find((a) => a.path === p)!.bytes;
  const gameManifest = readGameAssetManifest(
    JSON.parse(Buffer.from(getArt('assets/ui_game/game-assets/manifest.json')).toString('utf8')),
  );
  assert.equal(gameManifest.spriteAtlas?.image.path, 'sprites/atlas.png');
  readGameAssetManifest(gameManifest, (p) => getArt('assets/ui_game/game-assets/' + p));
  const atlas = JSON.parse(
    Buffer.from(getArt('assets/ui_game/game-assets/sprites/atlas.json')).toString(),
  );
  assert.deepEqual(atlas.clips, {});
  assert.equal(atlas.sprites['ui.panel'].trim.w, 16);
  assert.equal(atlas.sprites['ui.panel'].nineSlice.left, 2);
  assert.deepEqual(atlas.sprites['item.pouch'].pivot, { x: 8, y: 8 });
  assert.deepEqual(atlas.sprites['item.pouch'].trim, { x: 2, y: 3, w: 10, h: 8 });
  assert.ok(gameManifest.assets.every((a) => !a.files.length));
  const pixels = new Uint8Array(9 * 7 * 4);
  const blank = encodePackPng(9, 7, pixels);
  for (const i of [12, 43]) pixels.fill(255, i * 4, i * 4 + 4);
  const pivot = { x: 4.5, y: 5 };
  const source = { sprite: 'pose', width: 9, height: 7, pivot, sockets: {}, hitboxes: [] };
  const frames = [
    {
      ...source,
      id: 'pose',
      png: encodePackPng(9, 7, pixels),
      pivot,
      sockets: { tip: { x: 7, y: 4 } },
      hitboxes: [{ kind: 'hurt' as const, x: 2, y: 1, w: 5, h: 5 }],
    },
    { ...source, id: 'hold', png: blank },
  ];
  const move = {
    sprite: 'pose',
    ticksPerSecond: 12,
    loop: 'loop' as const,
    frames: ['pose', 'hold', 'pose'].map((frame, i) => ({ frame, duration: i + 1 })),
    events: [{ name: 'step', offset: 2 }],
  };
  const doc = packGameSpriteAtlas(frames, { clips: { move } }).manifest!;
  assert.deepEqual(doc.sprites.pose?.trim, { x: 3, y: 1, w: 5, h: 4 });
  assert.equal(doc.sprites.hold?.packed, undefined);
  assert.deepEqual(doc.clips.move, move);
  assert.deepEqual(doc.sprites.pose?.sockets, frames[0]!.sockets);
  assert.deepEqual(doc.sprites.pose?.hitboxes, frames[0]!.hitboxes);
  assert.deepEqual(doc.sprites.pose?.pivot, pivot);
  for (const patch of [
    { frames: [{ frame: 'missing', duration: 1 }] },
    { frames: [{ frame: 'pose', duration: 0 }] },
    { events: [{ name: 'x', offset: 6 }] },
  ])
    assert.throws(() => packGameSpriteAtlas(frames, { clips: { move: { ...move, ...patch } } }));
  assert.deepEqual(packGameSpriteAtlas([...frames].reverse(), { clips: { move } }).manifest, doc);
  assert.throws(() => packGameSpriteAtlas([frames[0]!, frames[0]!]), { code: 'pack.collision' });
  const edge = 1200;
  const png = encodePackPng(edge, edge, new Uint8Array(edge * edge * 4));
  assert.throws(
    () =>
      packGameSpriteAtlas(
        ['a', 'b', 'c'].map((id) => ({ ...source, id, width: edge, height: edge, png })),
      ),
    { code: 'pack.atlas_capacity' },
  );
  const sheet = new Uint8Array(pixels.length * 3);
  sheet.set(pixels);
  sheet.set(pixels, pixels.length * 2);
  const files = [
    { path: 'pose.png', bytes: encodePackPng(9, 21, sheet) },
    {
      path: 'pose.sprite.json',
      bytes: Buffer.from(
        JSON.stringify({
          frames: [...frames, { ...frames[0], id: 'twin', pivot: { x: 3, y: 5 } }].map(
            ({ png, ...frame }) => frame,
          ),
          clips: { move: { ...move, frames: [...move.frames, { frame: 'twin', duration: 1 }] } },
        }),
      ),
    },
  ];
  const packed = await compileGamePack(
    gamePackSpec('run', [{ id: 'actor', source: 'pose', path: 'actors' }]),
    [
      {
        id: 'pose',
        kind: 'sprite',
        directory: '',
        metadata: { width: 9, height: 7, profile: 'item' },
        files: files.map((f) => ({
          path: f.path,
          sha256: '0'.repeat(64),
          byteLength: f.bytes.length,
        })),
      },
    ],
    files,
  );
  const read = (p: string) => packed.find((f) => f.path === 'game-assets/' + p)!.bytes;
  const manifest = readGameAssetManifest(
    JSON.parse(Buffer.from(read('manifest.json')).toString()),
    read,
  );
  const anim = JSON.parse(Buffer.from(read(manifest.spriteAtlas!.manifest.path)).toString());
  assert.deepEqual(anim.sprites.actor.packed, anim.sprites['actor#twin'].packed);
  assert.equal(anim.sprites['actor#hold'].packed, undefined);
  assert.equal(anim.clips['actor#move'].frames[1].duration, 2);
  console.log('sprite atlas ok');
};

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
