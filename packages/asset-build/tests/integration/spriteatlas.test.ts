'use strict';
import * as THREE from 'three';
import { createAshfoxRuntime } from '../../../library/sdk/three/adapters/v185';
import vectors from '../../../library/sdk/spec/bitmapVectors.json';
import {
  spriteBindings,
  resolveSpriteLayout,
  resolveSpriteInput,
  readSpriteAtlas,
} from '../../../library/sdk/spec/spriteAtlas';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { validatePngBytes, readPngBytesDimensions } from '@ashfox/engine-core/exports/atlas';
import { decodePbrPngMap } from '@ashfox/engine-core';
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
import {
  decodePackPng,
  encodePackPng,
} from '../../../../packages/asset-build/src/packs/game/raster';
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
        ${n === 'seed_pouch' ? 'export resource ink : material { ramp = [#151828,#405479,#7f9bb8,#ddfaff]; }' : 'import "std/sprite/ui/themes" as skin; export resource ink : material { ramp = skin.palette.accent; }'}
        profile = ${n === 'stitched_panel' ? 'ui_9slice; slice = (2px,3px,4px,1px)' : 'item'};
        canvas = (16px,16px);
        ${
          n === 'stitched_panel'
            ? `
          layout { minimum = (9px,8px); content = (3px,4px,10px,11px); horizontal = repeat; }
          part corner { anchor pin { at = (15px,15px); }
          rect dot { at = (12px,12px); size = (2px,2px); material = ink; tone = 2; } }
        `
            : `
          hit = (1px,2px,14px,12px);
          frame seed_pouch {}
          frame down { override { target = body; move = (0px,1px); } }
          clip flash { ticks_per_second = 8; loop = once; steps = [(down,1)]; events = [(0,spark)]; }
          clip over { ticks_per_second = 8; loop = loop; steps = [(seed_pouch,2)]; bind { state = hover; enter = flash; } }
          clip mark { ticks_per_second = 8; loop = once; steps = [(down,1)]; bind { state = selected; } }
          clip meter { ticks_per_second = 8; loop = once; steps = [(seed_pouch,1),(down,1)]; bind { state = value; } }
        `
        }
        rect body { at = (3px,4px); size = (8px,6px); material = ink; tone = 2; }
      }`,
      ]),
    ),
  );

  const build = () =>
    compileNodeBundle(readSnapshot(configPath), 'test-toolchain', undefined, { noCache: true });
  const bundle = await build();
  const getArt = (p: string) => bundle.artifacts.find((a) => a.path === p)!.bytes;
  const gameManifest = readGameAssetManifest(
    JSON.parse(Buffer.from(getArt('assets/ui_game/game-assets/manifest.json')).toString('utf8')),
  );
  assert.equal(gameManifest.spriteAtlas?.image.path, 'sprites/atlas.png');
  readGameAssetManifest(gameManifest, (p) => getArt('assets/ui_game/game-assets/' + p));
  const atlas = JSON.parse(
    Buffer.from(getArt('assets/ui_game/game-assets/sprites/atlas.json')).toString(),
  );
  const panel = atlas.sprites['ui.panel'];
  for (const scale of [1, 2, 3, 4]) {
    for (const [w, h] of [
      [9, 8],
      [33, 27],
      [2049, 8],
      [9, 2049],
    ]) {
      const result = resolveSpriteLayout(panel, w, h, scale);
      assert.deepEqual(result.content, {
        x: 3 * scale,
        y: 4 * scale,
        w: (w - 6) * scale,
        h: (h - 5) * scale,
      });
      assert.deepEqual(result.sockets['corner:pin'], {
        x: (w - 0.5) * scale,
        y: (h - 0.5) * scale,
      });
      assert.equal(result.patches[1].tile.w, 11 * scale);
      assert.equal(
        result.patches.reduce((n, p) => n + p.target.w * p.target.h, 0),
        w * h * scale * scale,
      );
    }
  }
  assert.throws(() => resolveSpriteLayout(panel, 8, 8));
  assert.throws(() => resolveSpriteLayout(panel, 9, 7));
  const hover = atlas.clips['item.pouch#over'];
  assert.equal(hover.bind.enter, 'item.pouch#flash');
  for (const enter of ['missing', 'item.pouch#over']) {
    const invalid = structuredClone(atlas);
    invalid.clips['item.pouch#over'].bind.enter = enter;
    assert.throws(() => readSpriteAtlas(invalid));
  }
  assert.equal(gameManifest.uiTokens, undefined);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const themes = [{ id: 'modern' }, { id: 'winter', base: 'modern', spacing: { gap: 0 } }];
  const panelRole = { sprite: 'ui.panel', font: 'body', color: 'accent.2' };
  const body = {
    source: 'std/sprite/ui/hangul',
    samples: ['가각간갈감강 🌙장비To'],
    ranges: [[48, 48]],
    fallbacks: ['hud', 'latin'],
    pageSize: 32,
  };
  config.packs[0].ui = {
    palette: 'std/sprite/ui/themes',
    theme: 'winter',
    themes,
    roles: { panel: panelRole },
    fonts: {
      body,
      hud: { source: 'std/sprite/ui/hud_font' },
      latin: { source: 'std/sprite/ui/type' },
    },
  };
  writeWorkspace(project, config);
  const themed = await build();
  const file = (p: string) =>
    themed.artifacts.find((a) => a.path === 'assets/ui_game/game-assets/' + p)!.bytes;
  const uiManifest = readGameAssetManifest(
    JSON.parse(Buffer.from(file('manifest.json')).toString()),
    file,
  );
  let released = 0;
  let rejectPage = true;
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: 'renamed/manifest.json',
    fetchFn: async (path) => {
      const name = String(path).slice('renamed/'.length);
      return new Response(
        rejectPage && name.startsWith('shared/') ? 'broken' : Buffer.from(file(name)),
      );
    },
    textureLoader: {
      async loadAsync(url) {
        const png = decodePackPng(new Uint8Array(await (await fetch(url)).arrayBuffer()))!;
        const texture = new THREE.Texture();
        texture.image = png;
        texture.addEventListener('dispose', () => released++);
        return texture;
      },
    },
  });
  await assert.rejects(runtime.loadUi(), /integrity/);
  assert.equal(released, 1);
  rejectPage = false;
  const loaded = (await runtime.loadUi())!;
  assert.equal(await runtime.loadUi(), loaded);
  assert.equal(loaded.tokens.themes.winter!.spacing!.gap, 0);
  for (const { text, size, origins } of vectors) {
    const run = loaded.measure('body', text);
    assert.deepEqual([run.width, run.height], size);
    assert.deepEqual(
      run.ink.map((g) => [g.x, g.y]),
      origins,
    );
  }
  assert.equal(loaded.measure('body', '🌙').ink.length, 1);
  assert.throws(() => loaded.measure('body', '雪'), /MissingGlyph U\+96EA/);
  runtime.dispose();
  assert.equal(released, uiManifest.sharedTextures!.length + 2);
  const tokens = JSON.parse(Buffer.from(file(uiManifest.uiTokens!.path)).toString());
  assert.equal(tokens.themes.winter.spacing.gap, 0);
  assert.equal(tokens.themes.modern.roles.panel.states.normal, 'modern:ui.panel');
  assert.deepEqual(tokens.themes.winter.roles.panel.padding, [4, 3, 1, 3]);
  const { glyphs, pages, baseline } = tokens.fonts.body;
  assert.ok(pages.length > 1);
  assert.deepEqual(
    glyphs.map((g: { scalar: number }) => g.scalar),
    Array.from(' 0To가각간갈감강비장🌙', (c) => c.codePointAt(0)),
  );
  assert.deepEqual(glyphs[0], { scalar: 32, advance: 4 });
  assert.equal(glyphs[1].advance, 6);
  for (const scale of [1, 2]) assert.equal((baseline - glyphs[1].bearing.y) * scale, 3 * scale);
  body.samples = ['🌙 강감갈간각가가장비To'];
  writeWorkspace(project, config);
  const again = await build();
  for (const path of [uiManifest.uiTokens!.path, ...pages])
    assert.deepEqual(again.artifacts.find((a) => a.path.endsWith('/' + path))!.bytes, file(path));
  for (const [patch, error] of [
    [{ samples: ['雪'] }, /body.*U\+96EA/],
    [{ pageSize: 8 }, /body.*pageSize/],
    [{ ranges: [[0xe000, 0x10ffff]] }, /ranges.*budget/],
    [{ fallbacks: ['body'] }, /cycle/],
    [{ ranges: [[0xd800, 0xdfff]] }, /scalar range/],
  ] as const) {
    config.packs[0].ui.fonts.body = { ...body, ...patch };
    writeWorkspace(project, config);
    await assert.rejects(async () => build(), error);
  }
  config.packs[0].ui.fonts.body = body;
  panelRole.color = 'missing.0';
  writeWorkspace(project, config);
  await assert.rejects(build(), /missing color role/);
  panelRole.color = 'accent.2';
  assert.equal(tokens.themes.modern.spacing.gap, 4);
  const ui = config.packs[0].ui;
  config.include = ['**/*.ashfox'];
  config.libraries.push({ name: 'custom' });
  config.packages.push(
    pkgSpec('custom', 'library/custom', [], [{ subpath: './skin', path: 'skin.ashfox' }]),
  );
  ui.palette = 'custom/skin';
  ui.themes = [
    { id: 'base_skin', spacing: { gap: 6 } },
    { id: 'large' },
    { id: 'none' },
    { id: 'sibling' },
    { id: 'winter', base: 'large', spacing: { gap: 0 } },
  ];
  ui.fonts.pair = { source: ui.palette, labels: { ab: 'AB', ac: 'AC', aa: 'AA' } };
  const panelPath = 'assets/sprites/stitched_panel.ashfox';
  writeWorkspace(project, config, {
    [panelPath]: fs
      .readFileSync(path.join(project, panelPath), 'utf8')
      .replace('std/sprite/ui/themes', ui.palette),
    'library/custom/skin.ashfox': `ashfox 1 module skin {
      export design palette { id = "base_skin"; gap = 4px; accent = [#000000,#333333,#777777,#ffffff]; }
      export design large { base = "base_skin"; gap = 9px; }
      export design none { base = "base_skin"; gap = 0px; }
      export design sibling { base = "base_skin"; }
      export design face { colors = [#ffffff,#ff0000]; baseline = 1; descent = 0; line = 1; kern = ["AB","AC"]; }
      export design u65 { advance = 2; top = 0; rows = ["00"]; }
      export design u66 { advance = 2; top = 0; rows = [".0"]; }
      export design u67 { advance = 2; top = 0; rows = ["10"]; }
    }`,
  });
  const custom = await build();
  const readUi = (name: string) =>
    Buffer.from(custom.artifacts.find((a) => a.path.endsWith('/game-assets/' + name))!.bytes);
  const product = JSON.parse(readUi('ui/tokens.json').toString());
  const sprites = JSON.parse(readUi('sprites/atlas.json').toString()).sprites;
  const image = decodePackPng(readUi('sprites/atlas.png'))!;
  const {
    glyphs: [a, b, c],
    kerning,
  } = product.fonts.pair;
  const data = Buffer.from(image.rgba);
  const white = 0xffffffff;
  for (const [key, right, adjust, color] of [
    ['ab', b, kerning[0].adjust, white],
    ['ac', c, kerning[1].adjust, 0xff0000ff],
    ['aa', a, 0, white],
  ] as const) {
    const { x, y, w } = sprites[key].packed;
    const expected = Array(a.advance + adjust + right.advance).fill(white);
    expected[a.advance + adjust + right.bearing.x] = color;
    assert.deepEqual(
      Array.from({ length: w }, (_, i) => data.readUInt32BE((y * image.width + x + i) * 4)),
      expected,
    );
  }
  assert.deepEqual(
    ui.themes.map(({ id }: { id: string }) => product.themes[id].spacing.gap),
    [6, 9, 0, 6, 0],
  );
  delete config.packs[0].ui;
  writeWorkspace(project, config);
  const pouch = path.join(project, 'assets/sprites/seed_pouch.ashfox');
  const sourceText = fs.readFileSync(pouch, 'utf8');
  fs.writeFileSync(pouch, sourceText.replace('enter = flash', 'enter = missing'));
  await assert.rejects(build(), { code: 'sprite.contract' });
  const shifted = structuredClone(atlas);
  shifted.sprites['item.pouch#down'].hitboxes[0].y++;
  assert.throws(() => readSpriteAtlas(shifted));
  const input = {
    enabled: true,
    hover: true,
    focused: true,
    selected: true,
    checked: false,
    value: 1,
  };
  const bindings = spriteBindings(atlas, 'item.pouch');
  for (const value of [0, 0.5, 1]) {
    const [base, meter, mark] = bindings(resolveSpriteInput({ ...input, value }, false));
    assert.equal(base.enter, undefined);
    assert.equal(base.start, value === 0);
    assert.equal(meter.seek, 2 * value);
    assert.equal(mark.clip, 'item.pouch#mark');
  }
  const touch = { ...input, hover: false, inside: true };
  assert.equal(resolveSpriteInput(touch, false, 'press').captured, true);
  assert.equal(resolveSpriteInput(touch, false, 'activate').action, 'activate');
  assert.equal(resolveSpriteInput(touch, true, 'cancel').action, 'cancel');
  const press = resolveSpriteInput(input, false, 'press');
  assert.deepEqual(press.states, ['pressed', 'selected', 'focused']);
  assert.equal(resolveSpriteInput(input, press.captured, 'release').action, 'activate');
  assert.equal(resolveSpriteInput(input, false, 'release').action, undefined);
  assert.equal(resolveSpriteInput({ ...input, hover: false }, true, 'release').action, 'cancel');
  const disabled = resolveSpriteInput({ ...input, enabled: false }, true);
  assert.deepEqual(disabled.states, ['disabled', 'selected']);
  assert.equal(disabled.action, 'cancel');
  assert.deepEqual(
    bindings(disabled).map((b) => b.state),
    ['value', 'selected'],
  );
  assert.throws(() => resolveSpriteInput({ ...input, value: 1.1 }, false));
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
    { events: [{ name: 'x', offset: 7 }] },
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
  const record = (bytes: Uint8Array) => ({
    sha256: createHash('sha256').update(bytes).digest('hex'),
    byteLength: bytes.length,
  });
  const pack = (input: typeof files, packAtlases = true) =>
    compileGamePack(
      gamePackSpec('run', [{ id: 'actor', source: 'pose', path: 'actors' }]),
      [
        {
          id: 'pose',
          kind: 'sprite',
          directory: '',
          metadata: { width: 9, height: 7, profile: 'item' },
          files: input.map((f) => ({ path: f.path, ...record(f.bytes) })),
        },
      ],
      input,
      undefined,
      { packAtlases },
    );
  const packed = await pack(files);
  const read = (p: string) => packed.find((f) => f.path === 'game-assets/' + p)!.bytes;
  const manifest = readGameAssetManifest(
    JSON.parse(Buffer.from(read('manifest.json')).toString()),
    read,
  );
  const anim = JSON.parse(Buffer.from(read(manifest.spriteAtlas!.manifest.path)).toString());
  assert.deepEqual(anim.sprites.actor.packed, anim.sprites['actor#twin'].packed);
  assert.equal(anim.sprites['actor#hold'].packed, undefined);
  assert.equal(anim.clips['actor#move'].frames[1].duration, 2);
  const rows = (w: number, h: number, y: number, filter: number) => {
    const chunk = (name: string, data: Buffer) => {
      const out = Buffer.alloc(data.length + 12);
      out.writeUInt32BE(data.length);
      out.write(name, 4);
      data.copy(out, 8);
      out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
      return out;
    };
    const header = Buffer.alloc(13),
      raw = Buffer.alloc((w * 4 + 1) * h);
    header.writeUInt32BE(w);
    header.writeUInt32BE(h, 4);
    header.set([8, 6], 8);
    raw.set([12, 34, 56, 255], 1);
    raw[y * (w * 4 + 1)] = filter;
    return Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      chunk('IHDR', header),
      chunk('IDAT', deflateSync(raw)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  };
  for (const y of [0, 1])
    for (const filter of [0, 1, 2, 3, 4, 5, 255]) {
      const bytes = rows(1, 2, y, filter);
      assert.deepEqual(readPngBytesDimensions(bytes), { width: 1, height: 2 });
      assert.equal(validatePngBytes(bytes), filter <= 4);
      if (filter > 4) {
        assert.equal(decodePackPng(bytes), null);
        assert.throws(() => decodePbrPngMap(bytes), { code: 'png.corrupt' });
      } else {
        const pixel = [12, 34, 56, 255],
          scale = y * [0, 0, 1, 0.5, 1][filter]!;
        const expected = new Uint8Array([...pixel, ...pixel.map((v) => v * scale)]);
        assert.deepEqual(decodePackPng(bytes)!.rgba, expected);
        assert.deepEqual(decodePbrPngMap(bytes).rgba, expected);
      }
    }
  const single = (filter: number) =>
    pack(
      [
        { path: 'pose.png', bytes: rows(9, 7, 6, filter) },
        {
          path: 'pose.sprite.json',
          bytes: Buffer.from(JSON.stringify({ frames: [{ ...source, id: 'pose' }], clips: {} })),
        },
      ],
      false,
    );
  await single(0);
  await assert.rejects(single(5), /Invalid sprite sheet/);
  const bad = rows(anim.width, anim.height, 1, 255);
  const entry = manifest.spriteAtlas!.image;
  Object.assign(entry, record(bad));
  assert.throws(
    () => readGameAssetManifest(manifest, (p) => (p === entry.path ? bad : read(p))),
    /Sprite atlas PNG mismatch/,
  );
  console.log('sprite atlas ok');
};

main()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
