'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compileGamePack,
  compileNodeBundle,
  packGameSpriteAtlas,
  parseSpriteNineSlice,
  readGameAssetManifest,
  readSnapshot,
} from '@ashfox/asset-build';
import {
  decodePackPng,
  encodePackPng,
} from '../../../../packages/asset-build/src/packs/game/raster';
import {
  exportSpec,
  gamePackSpec,
  pkgSpec,
  showcaseSource,
  workspaceConfig,
  writeWorkspace,
} from './support/workspace';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-spriteatlas-'));

const makeSpritePack = async (
  name: string,
  assets: readonly { id: string; source: string; path: string }[],
  sprites: readonly { id: string; width: number; height: number; png: Uint8Array }[],
) => {
  const files = await compileGamePack(
    {
      name,
      format: 'game_assets',
      directory: `dist/${name}`,
      archive: false,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      assets,
    },
    sprites.map((s) => ({
      id: s.id,
      kind: 'sprite' as const,
      directory: `assets/${s.id}`,
      metadata: { width: s.width, height: s.height, profile: 'item' as const },
      files: [
        { path: `assets/${s.id}/${s.id}.png`, sha256: '0'.repeat(64), byteLength: s.png.length },
      ],
    })),
    sprites.map((s) => ({ path: `assets/${s.id}/${s.id}.png`, bytes: s.png })),
  );
  const manifest = readGameAssetManifest(
    JSON.parse(
      Buffer.from(files.find((f) => f.path === 'game-assets/manifest.json')!.bytes).toString(
        'utf8',
      ),
    ),
  );
  return { files, manifest };
};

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
      spriteNames.map((n) => [`assets/sprites/${n}.ashfox`, showcaseSource(`sprites/${n}.ashfox`)]),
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
  const panelPng = getArt('assets/stitched_panel/stitched_panel.png');
  const panelMeta = getArt('assets/stitched_panel/stitched_panel.sprite.json');
  const pouchPng = getArt('assets/seed_pouch/seed_pouch.png');
  const panelDims = decodePackPng(panelPng)!;
  const panelMargins = parseSpriteNineSlice(panelMeta, {
    width: panelDims.width,
    height: panelDims.height,
  });
  assert.ok(panelMargins);

  const inputs = [
    { id: 'ui.panel', png: panelPng, spriteMetaBytes: panelMeta },
    { id: 'item.pouch', png: pouchPng },
  ];
  const packed = packGameSpriteAtlas(inputs, { padding: 2 });
  assert.deepEqual(packed.manifest?.sprites['ui.panel']?.nineSlice, panelMargins);
  const reversed = packGameSpriteAtlas([...inputs].reverse(), { padding: 2 });
  assert.equal(Buffer.compare(packed.imageArtifact!.bytes, reversed.imageArtifact!.bytes), 0);

  // Duplicate, invalid nine-slice, collision fallback, and capacity overflow fallback.
  assert.equal(packGameSpriteAtlas([]).manifest, null);
  assert.throws(() =>
    packGameSpriteAtlas([
      { id: 'dup', png: pouchPng },
      { id: 'dup', png: pouchPng },
    ]),
  );
  const metaJson = (ns: unknown) => Buffer.from(JSON.stringify({ nineSlice: ns }));
  for (const [bad, pattern] of [
    [{ left: 600, right: 600, top: 0, bottom: 0 }, /margins exceed/],
    [{ left: -1, right: 0, top: 0, bottom: 0 }, /left is not a valid index/],
  ] as const) {
    assert.throws(() => parseSpriteNineSlice(metaJson(bad), { width: 1200, height: 1200 }), {
      code: 'pack.source',
      message: pattern,
    });
  }

  const { manifest: colManifest } = await makeSpritePack(
    'col_pack',
    [
      { id: 'ui.atlas', source: 'atlas', path: 'sprites' },
      { id: 'item.pouch', source: 'pouch', path: 'sprites/items' },
    ],
    [
      { id: 'atlas', width: 16, height: 16, png: pouchPng },
      { id: 'pouch', width: 16, height: 16, png: pouchPng },
    ],
  );
  assert.equal(colManifest.spriteAtlas?.image.path, 'sprites/atlas_1.png');

  const edge = 1200;
  const bigPng = encodePackPng(edge, edge, new Uint8Array(edge * edge * 4));
  const names = ['big1', 'big2', 'big3'];
  assert.throws(() => packGameSpriteAtlas(names.map((id) => ({ id, png: bigPng }))), {
    code: 'pack.atlas_capacity',
  });
  const { manifest: ovfManifest } = await makeSpritePack(
    'ovf_pack',
    names.map((name) => ({ id: `ui.${name}`, source: name, path: 'sprites/ui' })),
    names.map((id) => ({ id, width: edge, height: edge, png: bigPng })),
  );
  assert.equal(ovfManifest.spriteAtlas, undefined);
  console.log('sprite atlas ok');
};

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
