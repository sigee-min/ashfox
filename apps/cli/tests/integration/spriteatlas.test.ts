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

const readPngRgba = (png: Uint8Array): { width: number; height: number; rgba: Uint8Array } => {
  const buf = Buffer.from(png);
  assert.deepEqual([...buf.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 0;
  let plte = Buffer.alloc(0);
  let trns: Buffer | null = null;
  const idats: Buffer[] = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idats.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const rowBytes = Math.ceil((width * bitDepth * channels) / 8);
  const bpp = Math.max(1, Math.ceil((bitDepth * channels) / 8));
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const unf = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (rowBytes + 1)]!;
    for (let x = 0; x < rowBytes; x += 1) {
      const v = raw[y * (rowBytes + 1) + 1 + x]!;
      const left = x >= bpp ? unf[y * rowBytes + x - bpp]! : 0;
      const up = y > 0 ? unf[(y - 1) * rowBytes + x]! : 0;
      const ul = y > 0 && x >= bpp ? unf[(y - 1) * rowBytes + x - bpp]! : 0;
      let val = v;
      if (filter === 1) val = (v + left) & 0xff;
      else if (filter === 2) val = (v + up) & 0xff;
      else if (filter === 3) val = (v + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = left + up - ul;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - ul);
        val = (v + (pa <= pb && pa <= pc ? left : pb <= pc ? up : ul)) & 0xff;
      }
      unf[y * rowBytes + x] = val;
    }
  }
  if (colorType === 6) return { width, height, rgba: new Uint8Array(unf) };
  const rgba = new Uint8Array(width * height * 4);
  const perByte = 8 / bitDepth;
  const mask = (1 << bitDepth) - 1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = y * width + x;
      if (colorType === 2) {
        rgba[i * 4] = unf[i * 3]!;
        rgba[i * 4 + 1] = unf[i * 3 + 1]!;
        rgba[i * 4 + 2] = unf[i * 3 + 2]!;
        rgba[i * 4 + 3] = 255;
      } else {
        const idx =
          bitDepth === 8
            ? unf[i]!
            : (unf[y * rowBytes + Math.floor(x / perByte)]! >>
                (8 - bitDepth * ((x % perByte) + 1))) &
              mask;
        rgba[i * 4] = plte[idx * 3] ?? 0;
        rgba[i * 4 + 1] = plte[idx * 3 + 1] ?? 0;
        rgba[i * 4 + 2] = plte[idx * 3 + 2] ?? 0;
        rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx]! : 255;
      }
    }
  }
  return { width, height, rgba };
};

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-spriteatlas-'));

const main = async () => {
  const project = path.join(temp, 'project');
  const configPath = path.join(project, '.ashfoxworkspace');
  fs.mkdirSync(path.join(project, 'assets/sprites'), { recursive: true });
  fs.writeFileSync(
    path.join(project, 'assets/sprites/ui_panel.ashfox'),
    `ashfox 1
sprite ui_panel {
  import "std/sprite/ui/panel" as ui;
  profile = ui_9slice;
  canvas = (128px, 128px);
  slice = (24px, 24px, 24px, 24px);
  rect outer { x = 4px; y = 4px; width = 120px; height = 120px; radius = 8px; material = ui.scifi_bezel; shade { form = bevel; model = ui_9slice; light = top_left; contrast = 2; bevel_width = 10px; axis = [(4px, 4px), (124px, 124px)]; } }
  rect inner { x = 16px; y = 16px; width = 96px; height = 96px; radius = 4px; material = ui.scifi_slate; shade { form = flat; light = top_left; contrast = 0; } }
  circle rivet { cx = 12px; cy = 12px; radius = 4px; material = ui.hud_cyan; shade { form = round; model = emboss; light = top_left; contrast = 2; specular = 2; } mirror = xy; }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}
`,
  );
  fs.writeFileSync(
    path.join(project, 'assets/sprites/potion.ashfox'),
    `ashfox 1
sprite potion {
  import "std/sprite/item/potion" as pot;
  profile = item;
  canvas = (128px, 128px);
  ellipse body { cx = 64px; cy = 78px; rx = 38px; ry = 34px; material = pot.bottle_glass; shade { form = round; model = glass; light = top_left; contrast = 2; specular = 2; } }
  rect elixir { x = 20px; y = 74px; width = 88px; height = 44px; material = pot.health_ruby; shade { form = round; model = glass; light = top_left; contrast = 2; specular = 1; } clip_to = body; inset = 5.5px; }
  arc spec { cx = 64px; cy = 78px; radius = 28px; thickness = 3px; start_deg = 200; end_deg = 250; cap = round; material = pot.silver_collar; shade { form = flat; light = top_left; contrast = 1; specular = 2; } clip_to = body; inset = 4px; }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}
`,
  );
  fs.writeFileSync(
    path.join(project, 'assets/sprites/coin.ashfox'),
    `ashfox 1
sprite coin {
  import "std/sprite/item/currency" as cur;
  profile = item;
  canvas = (64px, 64px);
  circle disc { cx = 32px; cy = 32px; radius = 22px; material = cur.gold_coin; shade { form = round; model = emboss; light = top_left; contrast = 2; specular = 2; bevel_width = 4px; } }
  star emblem { cx = 32px; cy = 32px; outer_r = 12px; inner_r = 6px; points = 6; material = cur.sun_crest; shade { form = bevel; model = emboss; light = top_left; contrast = 2; specular = 2; axis = [(20px, 20px), (44px, 44px)]; } }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}
`,
  );
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'sprite-atlas-test',
      packages: [
        {
          name: 'sprites',
          root: 'assets/sprites',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [
              { name: 'ui_panel', path: 'ui_panel.ashfox' },
              { name: 'potion', path: 'potion.ashfox' },
              { name: 'coin', path: 'coin.ashfox' },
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
          entry: { packageName: 'sprites', entryName: 'ui_panel' },
          format: 'png',
          directory: 'dist/ui_panel',
        },
        {
          name: 'potion',
          entry: { packageName: 'sprites', entryName: 'potion' },
          format: 'png',
          directory: 'dist/potion',
        },
        {
          name: 'coin',
          entry: { packageName: 'sprites', entryName: 'coin' },
          format: 'png',
          directory: 'dist/coin',
        },
      ],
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
            { id: 'ui.panel', source: 'ui_panel', path: 'sprites/ui' },
            { id: 'item.potion', source: 'potion', path: 'sprites/items' },
            { id: 'item.coin', source: 'coin', path: 'sprites/items' },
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
    JSON.parse(Buffer.from(getArt('assets/ui_game/game-assets/assets.json')).toString('utf8')),
  );
  assert.ok(gameManifest.spriteAtlas, 'game pack emits spriteAtlas manifest record');
  assert.equal(gameManifest.spriteAtlas.image.path, 'sprites/atlas.png');
  assert.equal(gameManifest.spriteAtlas.manifest.path, 'sprites/atlas.json');
  const gameAtlasJson = JSON.parse(
    Buffer.from(getArt('assets/ui_game/game-assets/sprites/atlas.json')).toString('utf8'),
  );
  const panelMargins = { left: 24, right: 24, top: 24, bottom: 24 };
  assert.deepEqual(gameAtlasJson.sprites['ui.panel'].nineSlice, panelMargins);
  const panelPng = getArt('assets/ui_panel/ui_panel.png');
  const panelMeta = getArt('assets/ui_panel/ui_panel.sprite.json');
  const potionPng = getArt('assets/potion/potion.png');
  const coinPng = getArt('assets/coin/coin.png');

  assert.deepEqual(parseSpriteNineSlice(panelMeta, { width: 128, height: 128 }), panelMargins);

  const inputs = [
    { id: 'ui.panel', png: panelPng, spriteMetaBytes: panelMeta },
    { id: 'item.potion', png: potionPng },
    { id: 'item.coin', png: coinPng },
  ];
  const packed = packGameSpriteAtlas(inputs, { padding: 2 });
  if (!packed.manifest || !packed.imageArtifact || !packed.manifestArtifact) {
    throw new Error('Expected sprite atlas artifacts');
  }
  const manifest = packed.manifest;
  const atlasImage = packed.imageArtifact;
  const atlasManifestFile = packed.manifestArtifact;
  assert.equal(atlasImage.path, 'sprites/atlas.png');
  assert.equal(atlasManifestFile.path, 'sprites/atlas.json');
  assert.equal(manifest.format, 'ashfox-sprite-atlas');
  assert.equal(manifest.version, 1);
  assert.equal(manifest.padding, 2);
  assert.deepEqual(Object.keys(manifest.sprites), ['item.coin', 'item.potion', 'ui.panel']);
  assert.deepEqual(manifest.sprites['ui.panel']!.nineSlice, panelMargins);
  assert.equal(manifest.sprites['item.potion']!.nineSlice, undefined);

  const atlasImg = readPngRgba(atlasImage.bytes);
  assert.equal(atlasImg.width, manifest.width);
  assert.equal(atlasImg.height, manifest.height);

  for (const input of inputs) {
    const frameEntry = manifest.sprites[input.id]!;
    const src = readPngRgba(input.png);
    assert.deepEqual(
      frameEntry.uv,
      [
        frameEntry.frame.x / atlasImg.width,
        frameEntry.frame.y / atlasImg.height,
        (frameEntry.frame.x + frameEntry.frame.w) / atlasImg.width,
        (frameEntry.frame.y + frameEntry.frame.h) / atlasImg.height,
      ],
      `${input.id} UV matches pixel frame`,
    );
    for (let y = -2; y < src.height + 2; y += 1) {
      const sy = Math.max(0, Math.min(src.height - 1, y));
      for (let x = -2; x < src.width + 2; x += 1) {
        const sx = Math.max(0, Math.min(src.width - 1, x));
        const dstOff = ((frameEntry.frame.y + y) * atlasImg.width + (frameEntry.frame.x + x)) * 4;
        const srcOff = (sy * src.width + sx) * 4;
        assert.deepEqual(
          [
            atlasImg.rgba[dstOff],
            atlasImg.rgba[dstOff + 1],
            atlasImg.rgba[dstOff + 2],
            atlasImg.rgba[dstOff + 3],
          ],
          [src.rgba[srcOff], src.rgba[srcOff + 1], src.rgba[srcOff + 2], src.rgba[srcOff + 3]],
          `${input.id} pixel/bleed mismatch at (${x},${y})`,
        );
      }
    }
  }

  // Deterministic across shuffled input ordering
  const reversed = packGameSpriteAtlas([...inputs].reverse(), { padding: 2 });
  assert.deepEqual(Buffer.from(atlasImage.bytes), Buffer.from(reversed.imageArtifact!.bytes));
  assert.deepEqual(
    Buffer.from(atlasManifestFile.bytes),
    Buffer.from(reversed.manifestArtifact!.bytes),
  );

  // Empty, boundary, and invalid nine-slice checks
  assert.equal(packGameSpriteAtlas([]).manifest, null);
  const oneTexel = { left: 32, right: 31, top: 32, bottom: 31 };
  const metaJson = (ns: unknown) => Buffer.from(JSON.stringify({ nineSlice: ns }));
  assert.deepEqual(parseSpriteNineSlice(metaJson(oneTexel), { width: 64, height: 64 }), oneTexel);
  assert.throws(
    () =>
      parseSpriteNineSlice(metaJson({ left: 32, right: 32, top: 0, bottom: 0 }), {
        width: 64,
        height: 64,
      }),
    { code: 'pack.source', message: /nineSlice margins exceed/ },
  );
  assert.throws(
    () => {
      // @ts-expect-error The sidecar reader requires dimensions.
      parseSpriteNineSlice(metaJson(oneTexel));
    },
    { code: 'pack.source', message: 'Sprite sidecar requires dimensions' },
  );
  assert.deepEqual(
    packGameSpriteAtlas([{ id: 'one', png: coinPng, nineSlice: oneTexel }]).manifest?.sprites.one
      ?.nineSlice,
    oneTexel,
  );
  assert.throws(() =>
    packGameSpriteAtlas([
      { id: 'dup', png: coinPng },
      { id: 'dup', png: coinPng },
    ]),
  );

  // Path collision fallback: sprite already occupying sprites/atlas.png -> sprites/atlas_1.*
  const collisionFiles = await compileGamePack(
    {
      name: 'col_pack',
      format: 'game_assets',
      directory: 'dist/col',
      archive: false,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      assets: [
        { id: 'ui.atlas', source: 'atlas', path: 'sprites' },
        { id: 'item.coin', source: 'coin', path: 'sprites/items' },
      ],
    },
    [
      {
        id: 'atlas',
        kind: 'sprite',
        directory: 'assets/atlas',
        metadata: { width: 16, height: 16, profile: 'item' },
        files: [
          { path: 'assets/atlas/atlas.png', sha256: '0'.repeat(64), byteLength: coinPng.length },
        ],
      },
      {
        id: 'coin',
        kind: 'sprite',
        directory: 'assets/coin',
        metadata: { width: 16, height: 16, profile: 'item' },
        files: [
          { path: 'assets/coin/coin.png', sha256: '0'.repeat(64), byteLength: coinPng.length },
        ],
      },
    ],
    [
      { path: 'assets/atlas/atlas.png', bytes: coinPng },
      { path: 'assets/coin/coin.png', bytes: coinPng },
    ],
  );
  const colManifest = readGameAssetManifest(
    JSON.parse(
      Buffer.from(collisionFiles.find((f) => f.path === 'game-assets/assets.json')!.bytes).toString(
        'utf8',
      ),
    ),
  );
  assert.equal(colManifest.spriteAtlas?.image.path, 'sprites/atlas_1.png');
  assert.equal(colManifest.spriteAtlas?.manifest.path, 'sprites/atlas_1.json');

  // Each sprite fits the atlas alone. Three exceed its aggregate pixel budget.
  const edge = 1200;
  const makeLargePng = (raw: Buffer) => {
    const chunk = (type: string, data: Buffer) => {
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
    return new Uint8Array(
      Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk('IHDR', ihdr),
        chunk('IDAT', zlib.deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
      ]),
    );
  };
  const bigPng = makeLargePng(Buffer.alloc((edge * 4 + 1) * edge));
  assert.ok(bigPng.byteLength < (edge * edge * 4) / 100);
  const names = ['big1', 'big2', 'big3'];
  const largeInputs = names.map((id) => ({ id, png: bigPng }));
  const OriginalUint8Array = Uint8Array;
  globalThis.Uint8Array = new Proxy(OriginalUint8Array, {
    construct(target, args, newTarget) {
      assert.notEqual(args[0], edge * edge * 4, 'overflow must skip sprite RGBA expansion');
      return Reflect.construct(target, args, newTarget);
    },
  });
  try {
    assert.throws(() => packGameSpriteAtlas(largeInputs), { code: 'pack.atlas_capacity' });
  } finally {
    globalThis.Uint8Array = OriginalUint8Array;
  }
  // Two sprites fit the pixel budget but cannot tile the square. A readable header
  // with short scanlines must still surface a source failure on that fallback path.
  const shortPng = makeLargePng(Buffer.alloc(1));
  const extraSlice = JSON.parse('{"left":1,"right":1,"top":1,"bottom":1,"extra":1}');
  for (const [label, bad, pattern] of [
    ['zero-width', { left: 600, right: 600, top: 0, bottom: 0 }, /margins exceed/],
    ['zero-height', { left: 0, right: 0, top: 600, bottom: 600 }, /margins exceed/],
    ['negative', { left: -1, right: 0, top: 0, bottom: 0 }, /left is not a valid index/],
    ['fractional', { left: 1.5, right: 0, top: 0, bottom: 0 }, /left is not a valid index/],
    ['extra key', extraSlice, /unknown field 'extra'/],
  ] as const) {
    assert.throws(
      () => parseSpriteNineSlice(metaJson(bad), { width: edge, height: edge }),
      { code: 'pack.source', message: pattern },
      label,
    );
    assert.throws(
      () => packGameSpriteAtlas([{ id: 'bad', png: shortPng, nineSlice: bad }]),
      { code: 'pack.source', message: pattern },
      label,
    );
  }
  assert.throws(() => packGameSpriteAtlas([{ id: 'broken', png: shortPng }, largeInputs[0]!]), {
    code: 'pack.source',
    message: 'Sprite "broken" PNG is unreadable',
  });
  const overflowFiles = await compileGamePack(
    {
      name: 'ovf_pack',
      format: 'game_assets',
      directory: 'dist/ovf',
      archive: false,
      audio: 'wav',
      unitsPerMeter: 1,
      pixelsPerUnit: 16,
      spriteFilter: 'nearest',
      assets: names.map((name) => ({ id: `ui.${name}`, source: name, path: 'sprites/ui' })),
    },
    names.map((name) => ({
      id: name,
      kind: 'sprite',
      directory: `assets/${name}`,
      metadata: { width: edge, height: edge, profile: 'item' },
      files: [
        { path: `assets/${name}/${name}.png`, sha256: '0'.repeat(64), byteLength: bigPng.length },
      ],
    })),
    names.map((name) => ({ path: `assets/${name}/${name}.png`, bytes: bigPng })),
  );
  const ovfManifest = readGameAssetManifest(
    JSON.parse(
      Buffer.from(overflowFiles.find((f) => f.path === 'game-assets/assets.json')!.bytes).toString(
        'utf8',
      ),
    ),
  );
  assert.equal(ovfManifest.spriteAtlas, undefined, 'overflow falls back to individual delivery');
  assert.deepEqual(
    ovfManifest.assets.map((asset) => asset.id),
    names.map((name) => `ui.${name}`),
  );
  for (const name of names) {
    const imagePath = `game-assets/sprites/ui/${name}.png`;
    assert.deepEqual(overflowFiles.find((file) => file.path === imagePath)?.bytes, bigPng);
  }

  console.log(
    `sprite atlas ok: ${inputs.length} sprites packed into 1 ${atlasImg.width}x${atlasImg.height} atlas (HTTP requests ${inputs.length} -> 2, 9-slice preserved, 2px clamped bleed verified)`,
  );
};

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
