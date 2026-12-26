import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_AUDIT_THRESHOLD } from '@ashfox/internal-contracts';
import {
  DEFAULT_ASHFOX_SETTINGS,
  compileDirectoryWorkspace,
  compileSpriteDocument,
  decodePngBytesRgba,
  evaluateAssetQuality,
  evaluateSpriteQuality,
  parseSpriteSource,
} from '../../src';
import { terrainAtlasSpec } from '../../src/export/targets/gltf/world/worldAtlasSpec';
import { makeDirectoryConfig } from '../project/harness';
import { loadStdLibsCached } from '../support/stdlibs';
import { testAtlas, testLayer } from '../support/atlas';
import { testSurfaceCatalog } from '../support/look';
import { compileDirModel, minimalRootRig } from './harness';

const compileSprite = (contrast: number, cx = 32, rx = 22) => {
  const source = `ashfox 1
sprite threshold_item {
  export resource paint : material { ramp { mode = auto; base = #7e99b5; preset = gem; } }
  profile = item; canvas = (64px, 64px);
  ellipse body {
    at = (${cx}px, 32px); rx = ${rx}px; ry = ${rx}px; material = paint;
    shade { form = round; light = top_left; contrast = ${contrast}; }
  }
  outline edge { mode = sel_out; strength = 1; inner_rim = true; }
}`;
  const parsed = parseSpriteSource(source, 'threshold.ashfox');
  assert.ok(parsed.item);
  const compiled = compileSpriteDocument(
    { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
    'threshold.ashfox',
  );
  assert.ok(compiled.ok);
  return compiled.products[0]!;
};

const compileModel = (y: number, waiver = '') => {
  const source = `ashfox 1
model threshold_block {
  import "std/model/grain" as grains;
  ${waiver}
  ${minimalRootRig()}
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface stone: Skin {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px); density = 1; background = base; background_alpha = 255;
      palette { base = (#51565e, #7c828a, #aeb5bf); trim = (#3f444c, #5f6670, #c2c8d1); }
      chart body { layout = box; fill = base; grain = grains.clustered; pattern border { paint = trim; width = 1px; edges = top; } }
      grain grains.clustered { seed = 101; }
    }
  }
  component Body {
    requires rig skel: R; requires surface skin: Skin; bind bone root to skel.root;
    geometry { bone root { cube body { at = (-8u, ${y}u, -8u); size = (16u, 16u, 16u); surface = skin.body; } } }
  }
  settings { density = 16; forward = north; profile = block; }
  skeleton = S;
  use body : Body { skel = R; skin = stone; }
}`;
  const product = compileDirModel(source, {
    name: 'audit-threshold',
    entryName: 'threshold_block',
  });
  return { model: product.model, telemetry: product.telemetry };
};

// Inclusive threshold boundary + failed hard gate override.
const sprite = compileSprite(0);
const base = evaluateSpriteQuality(sprite);
assert.equal(base.threshold, DEFAULT_AUDIT_THRESHOLD);
assert.equal(evaluateSpriteQuality(sprite, { threshold: base.score }).passed, true);
assert.equal(evaluateSpriteQuality(sprite, { threshold: base.score + 1 }).passed, false);
assert.equal(
  evaluateSpriteQuality(
    { ...sprite, telemetry: { ...sprite.telemetry, clipOverflowCount: 1 } },
    { threshold: 50 },
  ).grade,
  'fail',
);

// Ground contact hard gate + waiver contract + invalid waiver rejection.
const ungrounded = compileModel(2);
assert.equal(evaluateAssetQuality(ungrounded, { threshold: 50 }).grade, 'fail');
const waived = compileModel(2, 'waive ground_contact = "Suspended display";');
assert.equal(evaluateAssetQuality(waived, { threshold: 0 }).passed, true);
for (const bad of ['waive ground_contact = "  ";', 'waive unknown = "x";']) {
  assert.throws(() => compileModel(2, bad), /asset.invalid-waiver/);
}

// Tile sprite audit overrides & terrain atlas block settings.
const loadTile = (name: string) => {
  const file = path.resolve(__dirname, `../../../../docs/showcase/assets/sprites/${name}.ashfox`);
  const parsed = parseSpriteSource(fs.readFileSync(file, 'utf8'), `${name}.ashfox`);
  assert.ok(parsed.item);
  const compiled = compileSpriteDocument(
    { masks: parsed.masks, materials: parsed.materials, item: parsed.item },
    `${name}.ashfox`,
  );
  assert.ok(compiled.ok);
  return compiled.products[0]!;
};
const moss = loadTile('moss_brick');
assert.equal(evaluateSpriteQuality(moss).passed, true);
assert.equal(
  evaluateSpriteQuality(moss, { settings: { audit: { maxConfettiRatio: 0, maxTileNoiseRate: 1 } } })
    .passed,
  false,
);
assert.equal(
  evaluateSpriteQuality(loadTile('column_basalt'), { settings: { audit: { maxBlockColors: 10 } } })
    .passed,
  false,
);

// Full 168-slot std catalog exceeds 4096px at the 512 default; pin 256 explicitly for blocks checks.
const defPng = testAtlas(undefined, 256).baseColorPng.bytes;
assert.equal(Buffer.compare(defPng, testAtlas(DEFAULT_ASHFOX_SETTINGS, 256).baseColorPng.bytes), 0);
const decoded = decodePngBytesRgba(
  testAtlas({ blocks: { noiseStrength: 0 } }, 256).baseColorPng.bytes,
);
assert.ok(decoded);
// terracotta is noise-only (fbm + fbm); grass_top now uses the structural turf kernel.
const spec256 = terrainAtlasSpec(256, testSurfaceCatalog.surfaces.length);
const slot = testLayer('terracotta');
const x0 = (slot % spec256.cols) * spec256.slotPx + spec256.gutterPx;
const y0 = Math.floor(slot / spec256.cols) * spec256.slotPx + spec256.gutterPx;
const colors = new Set<number>();
for (let y = y0; y < y0 + spec256.tilePx; y += 1) {
  for (let x = x0; x < x0 + spec256.tilePx; x += 1) {
    const i = (y * decoded.width + x) * 4;
    colors.add((decoded.rgba[i]! << 16) | (decoded.rgba[i + 1]! << 8) | decoded.rgba[i + 2]!);
  }
}
assert.equal(colors.size, 1);

// Two structures use the same local names. Editing one pack changes only its metal channel.
const names = ['iron', 'pine'];
const config = makeDirectoryConfig({
  name: 'materials',
  root: 'assets/structures',
  entries: names.map((name) => ({ name, path: name + '.ashfox' })),
  modules: names.map((name) => ({ subpath: './' + name + '_ink', path: name + '_ink.ashfox' })),
});
for (const metal of [1, 0.5]) {
  const files = names.flatMap((name) => [
    {
      path: `assets/structures/${name}.ashfox`,
      source: `ashfox 1 structure ${name} {
      import "./${name}_ink.ashfox" as k; size = (1b, 1b, 1b);
      palette { paint = k.sample; } set { at = (0b, 0b, 0b); block = paint; } }`,
    },
    {
      path: `assets/structures/${name}_ink.ashfox`,
      source: `ashfox 1 module ${name}_ink {
      export design ink : surface_texture { size = 16px; seed = 7; ramp = [#602942, #d9855a];
        layers = [{ kernel = fbm; scale = 4; }]; roughness = { base = 0.9; }; metallic = 1; }
      export design face : surface { texture = ink; tiles = [sample]; flags = { architecture = true; };
        roughness = ${name === 'iron' ? 0.8 : 0.2}; metallic = ${name === 'iron' ? metal : 0}; }
      export design sample : block { form = full; surface = face; minecraft = "stone"; } }`,
    },
  ]);
  const result = compileDirectoryWorkspace(config, files, loadStdLibsCached());
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.equal(result.products.length, names.length);
  for (const product of result.products) {
    assert.ok(product.kind === 'structure');
    const texture = Object.values(product.structure.bakedMesh.textures)[0]!;
    const [, roughness, metallic] = texture.pbr!.metallicRoughness!.rgba;
    const iron = product.entry.entryName === 'iron';
    assert.deepEqual([roughness, metallic], iron ? [204, Math.round(metal * 255)] : [51, 0]);
  }
}

// Regression: blade spine scratch must not leak into a later overlapping metal non-blade layer.
const compileMetalOverlap = (withBlade: boolean) => {
  const blade = withBlade
    ? `blade b { from = (8px, 32px); to = (56px, 32px); base_width = 24px; tip_width = 24px; belly = 0px; curve = 0px; material = steel; shade { finish = ridged; form = round; light = top_left; contrast = 2; } }`
    : '';
  const source = `ashfox 1
sprite spine_leak {
  export resource steel : material { ramp { mode = auto; base = #7f9bb8; preset = metal; } }
  export resource ridged : finish { highlight { power = 28; strength = 0.34; tint = 0.85; } spine { spread = 0.3; tilt = 0.76; glint = 0.48; rim = 0.82; } }
  profile = item; canvas = (64px, 64px);
  ${blade}
  ellipse cap { at = (32px, 32px); rx = 18px; ry = 18px; material = steel; shade { finish = ridged; form = round; light = top_left; contrast = 2; } }
}`;
  const parsed = parseSpriteSource(source, 'spine_leak.ashfox');
  assert.ok(parsed.item);
  const { masks, materials, finishes, item } = parsed;
  const compiled = compileSpriteDocument({ masks, materials, finishes, item }, 'spine_leak.ashfox');
  assert.ok(compiled.ok);
  return compiled.products[0]!.raster.rgba.copy();
};
const withBladeRgba = compileMetalOverlap(true);
const onlyMetalRgba = compileMetalOverlap(false);
for (let y = 24; y < 40; y += 1) {
  for (let x = 24; x < 40; x += 1) {
    const o = (y * 64 + x) * 4;
    assert.deepEqual(
      Array.from(withBladeRgba.slice(o, o + 4)),
      Array.from(onlyMetalRgba.slice(o, o + 4)),
      `spine leaked into metal ellipse at (${x}, ${y})`,
    );
  }
}

const topPreviewSprite = parseSpriteSource(
  `ashfox 1\nsprite demo { preview inspect { sheet = inspect; } }`,
  'preview.ashfox',
);
assert.equal(topPreviewSprite.previews.length, 1);
assert.equal(topPreviewSprite.previews[0]?.name, 'inspect');

// Regression: part contact shadows must match with and without retained clip fields.
const compilePartContact = (
  mode: 'none' | 'local' | 'full',
  opts: {
    readonly light: 'left' | 'right';
    readonly at: readonly [number, number];
    readonly scale: number;
    readonly mirror: 'none' | 'x';
    readonly maskSize: readonly [number, number];
    readonly rectSize: readonly [number, number];
  },
) => {
  const probe =
    mode === 'none'
      ? { clip: 'canvas' as const, alpha: 0 }
      : { clip_to: 'stamp', inset: mode === 'full' ? -1 : 0 };
  const compiled = compileSpriteDocument(
    {
      masks: [
        {
          id: 'box',
          size: opts.maskSize,
          mirror: 'none',
          shapes: [{ mode: 'add', shape: { kind: 'rect', at: [0, 0], size: opts.rectSize } }],
        },
      ],
      materials: [
        {
          id: 'bg',
          ramp: {
            mode: 'explicit',
            colors: ['#cccccc', '#e5e5e5', '#ffffff', '#ffffff', '#ffffff'],
          },
        },
        {
          id: 'fg',
          ramp: {
            mode: 'explicit',
            colors: ['#112233', '#224455', '#335577', '#557799', '#88aacc'],
          },
        },
      ],
      item: {
        id: 'part_contact',
        profile: 'item',
        canvas: [64, 64],
        layers: [
          {
            id: 'white',
            op: 'fill',
            material: 'bg',
            pattern: { kind: 'solid' },
            grain: { mode: 'none', amount: 0, seed: 0 },
          },
          {
            id: 'stamp',
            op: 'part',
            mask: 'box',
            material: 'fg',
            at: opts.at,
            scale: opts.scale,
            shade: { form: 'flat' },
            grain: { mode: 'none', amount: 0, seed: 0 },
            mirror: opts.mirror,
            alpha: 1,
          },
          {
            id: 'away',
            op: 'shape',
            shape: { kind: 'rect', at: [56, 56], size: [2, 2] },
            material: 'bg',
            shade: { form: 'round', light: opts.light, contrast: 0, specular: 0 },
            grain: { mode: 'none', amount: 0, seed: 0 },
            mirror: 'none',
            ...probe,
          },
        ],
      },
    },
    'part_contact.ashfox',
  );
  assert.ok(compiled.ok);
  return compiled.products[0]!;
};
const rowRed = (bytes: Uint8Array, y: number, x0: number, x1: number) =>
  Array.from({ length: x1 - x0 + 1 }, (_, i) => bytes[(y * 64 + x0 + i) * 4]!);
for (const [opts, y, x0, x1, expectedRed, insideX] of [
  [
    { light: 'left', at: [8, 8], scale: 1, mirror: 'none', maskSize: [8, 8], rectSize: [8, 8] },
    12,
    16,
    19,
    [221, 240, 252, 255],
    15,
  ],
  [
    { light: 'right', at: [10, 8], scale: 2, mirror: 'x', maskSize: [4, 4], rectSize: [2, 4] },
    12,
    6,
    9,
    [255, 252, 240, 221],
    10,
  ],
] as const) {
  const none = compilePartContact('none', opts);
  const local = compilePartContact('local', opts);
  const full = compilePartContact('full', opts);
  const nb = none.raster.rgba.copy();
  const lb = local.raster.rgba.copy();
  const fb = full.raster.rgba.copy();
  assert.equal(Buffer.compare(nb, fb), 0, `${opts.light}: unretained != full-field control`);
  assert.equal(Buffer.compare(lb, fb), 0, `${opts.light}: local clip != full-field control`);
  assert.equal(
    Buffer.compare(none.stages.silhouette.rgba.copy(), full.stages.silhouette.rgba.copy()),
    0,
  );
  assert.deepEqual(rowRed(nb, y, x0, x1), expectedRed);
  assert.equal(nb[(y * 64 + insideX) * 4], 0x33);
  assert.equal(none.telemetry.clipOverflowCount, 0);
  assert.equal(local.telemetry.clipOverflowCount, 0);
}
console.log('sprite and model audit threshold boundaries ok');
