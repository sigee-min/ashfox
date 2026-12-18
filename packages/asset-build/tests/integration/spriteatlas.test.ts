'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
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

const ROOT = path.resolve(__dirname, '../../../..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-spriteatlas-'));

const readPng = (png: Uint8Array) => {
  const decoded = decodePackPng(png);
  assert.ok(decoded, 'expected readable PNG');
  return decoded;
};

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
  const configPath = path.join(project, '.ashfoxworkspace');
  fs.mkdirSync(path.join(project, 'assets/sprites'), { recursive: true });
  const spriteNames = ['stitched_panel', 'seed_pouch'] as const;
  for (const name of spriteNames) {
    fs.copyFileSync(
      path.join(ROOT, `docs/showcase/assets/sprites/${name}.ashfox`),
      path.join(project, `assets/sprites/${name}.ashfox`),
    );
  }
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'sprite-atlas-test',
      packages: [
        {
          name: 'sprites',
          root: 'assets/sprites',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: spriteNames.map((name) => ({ name, path: `${name}.ashfox` })),
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: spriteNames.map((name) => ({
        name,
        entry: { packageName: 'sprites', entryName: name },
        format: 'png',
        directory: `dist/${name}`,
      })),
      packs: [
        {
          name: 'ui_game',
          format: 'game_assets',
          directory: 'dist/game',
          archive: false,
          audio: 'wav',
          unitsPerMeter: 1,
          pixelsPerUnit: 16,
          spriteFilter: 'nearest',
          assets: [
            { id: 'ui.panel', source: 'stitched_panel', path: 'sprites/ui' },
            { id: 'item.pouch', source: 'seed_pouch', path: 'sprites/items' },
          ],
        },
      ],
    }),
  );

  const bundle = await compileNodeBundle(readSnapshot(configPath), 'test-toolchain', undefined, {
    noCache: true,
  });
  const getArt = (p: string) => bundle.artifacts.find((a) => a.path === p)!.bytes;
  const gameManifest = readGameAssetManifest(
    JSON.parse(Buffer.from(getArt('assets/ui_game/game-assets/manifest.json')).toString('utf8')),
  );
  assert.equal(gameManifest.spriteAtlas?.image.path, 'sprites/atlas.png');
  assert.equal(gameManifest.spriteAtlas?.manifest.path, 'sprites/atlas.json');
  const panelPng = getArt('assets/stitched_panel/stitched_panel.png');
  const panelMeta = getArt('assets/stitched_panel/stitched_panel.sprite.json');
  const pouchPng = getArt('assets/seed_pouch/seed_pouch.png');
  const panelDims = readPng(panelPng);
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
  assert.ok(packed.manifest && packed.imageArtifact && packed.manifestArtifact);
  const { manifest, imageArtifact, manifestArtifact } = packed;
  assert.deepEqual(Object.keys(manifest.sprites), ['item.pouch', 'ui.panel']);
  assert.deepEqual(manifest.sprites['ui.panel']!.nineSlice, panelMargins);
  assert.equal(manifest.sprites['item.pouch']!.nineSlice, undefined);

  const atlasImg = readPng(imageArtifact.bytes);
  assert.deepEqual([atlasImg.width, atlasImg.height], [manifest.width, manifest.height]);
  for (const input of inputs) {
    const { frame, uv } = manifest.sprites[input.id]!;
    const src = readPng(input.png);
    assert.deepEqual(uv, [
      frame.x / atlasImg.width,
      frame.y / atlasImg.height,
      (frame.x + frame.w) / atlasImg.width,
      (frame.y + frame.h) / atlasImg.height,
    ]);
    for (let y = -2; y < src.height + 2; y++) {
      const sy = Math.max(0, Math.min(src.height - 1, y));
      for (let x = -2; x < src.width + 2; x++) {
        const sx = Math.max(0, Math.min(src.width - 1, x));
        const d = ((frame.y + y) * atlasImg.width + (frame.x + x)) * 4;
        const s = (sy * src.width + sx) * 4;
        assert.deepEqual(atlasImg.rgba.subarray(d, d + 4), src.rgba.subarray(s, s + 4));
      }
    }
  }

  // Order determinism
  const reversed = packGameSpriteAtlas([...inputs].reverse(), { padding: 2 });
  assert.equal(Buffer.compare(imageArtifact.bytes, reversed.imageArtifact!.bytes), 0);
  assert.equal(Buffer.compare(manifestArtifact.bytes, reversed.manifestArtifact!.bytes), 0);

  // Empty, boundary, duplicate, and invalid nine-slice checks
  assert.equal(packGameSpriteAtlas([]).manifest, null);
  const oneTexel = { left: 32, right: 31, top: 32, bottom: 31 };
  const metaJson = (ns: unknown) => Buffer.from(JSON.stringify({ nineSlice: ns }));
  assert.deepEqual(parseSpriteNineSlice(metaJson(oneTexel), { width: 64, height: 64 }), oneTexel);
  assert.throws(
    () => {
      // @ts-expect-error The sidecar reader requires dimensions.
      parseSpriteNineSlice(metaJson(oneTexel));
    },
    { code: 'pack.source', message: 'Sprite sidecar requires dimensions' },
  );
  assert.throws(() =>
    packGameSpriteAtlas([
      { id: 'dup', png: pouchPng },
      { id: 'dup', png: pouchPng },
    ]),
  );

  // Path collision fallback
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

  // Capacity overflow skips RGBA expansion and falls back to individual delivery
  const edge = 1200;
  const bigPng = encodePackPng(edge, edge, new Uint8Array(edge * edge * 4));
  const pngChunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 4, 'ascii');
    data.copy(out, 8);
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(edge, 0);
  ihdr.writeUInt32BE(edge, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const shortPng = new Uint8Array(
    Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(1))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]),
  );
  const names = ['big1', 'big2', 'big3'];
  const OriginalUint8Array = Uint8Array;
  globalThis.Uint8Array = new Proxy(OriginalUint8Array, {
    construct(target, args, newTarget) {
      assert.notEqual(args[0], edge * edge * 4, 'overflow must skip sprite RGBA expansion');
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    assert.throws(() => packGameSpriteAtlas(names.map((id) => ({ id, png: bigPng }))), {
      code: 'pack.atlas_capacity',
    });
  } finally {
    globalThis.Uint8Array = OriginalUint8Array;
  }
  const extraSlice = JSON.parse('{"left":1,"right":1,"top":1,"bottom":1,"extra":1}');
  for (const [bad, pattern] of [
    [{ left: 600, right: 600, top: 0, bottom: 0 }, /margins exceed/],
    [{ left: -1, right: 0, top: 0, bottom: 0 }, /left is not a valid index/],
    [extraSlice, /unknown field 'extra'/],
  ] as const) {
    assert.throws(() => parseSpriteNineSlice(metaJson(bad), { width: edge, height: edge }), {
      code: 'pack.source',
      message: pattern,
    });
    assert.throws(() => packGameSpriteAtlas([{ id: 'bad', png: shortPng, nineSlice: bad }]), {
      code: 'pack.source',
      message: pattern,
    });
  }
  assert.throws(
    () =>
      packGameSpriteAtlas([
        { id: 'broken', png: shortPng },
        { id: 'big1', png: bigPng },
      ]),
    { code: 'pack.source', message: 'Sprite "broken" PNG is unreadable' },
  );
  const { files: overflowFiles, manifest: ovfManifest } = await makeSpritePack(
    'ovf_pack',
    names.map((name) => ({ id: `ui.${name}`, source: name, path: 'sprites/ui' })),
    names.map((id) => ({ id, width: edge, height: edge, png: bigPng })),
  );
  assert.equal(ovfManifest.spriteAtlas, undefined);
  for (const name of names) {
    assert.deepEqual(
      overflowFiles.find((f) => f.path === `game-assets/sprites/ui/${name}.png`)?.bytes,
      bigPng,
    );
  }
  console.log('sprite atlas ok');
};

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
