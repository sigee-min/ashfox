import { BADGE_GLYPHS } from '../../src/textures/shape/contract';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import {
  compileSpriteDocument,
  parseSpriteSource,
  readSpriteDocument,
  spritePreviewPng,
} from '../../src/index';

import { materialRamp } from '../../src/compiler/sprite/rampLut';
import { prepareBadgeSdf } from '../../src/textures/shape/sdfBadge';
import { evaluateMaterialShade, grainDelta } from '../../src/compiler/sprite/shade';
import { SpriteInputError } from '../../src/project/sprite/contract';
import { readShape } from '../../src/textures/shape/readShape';

const swordSource = `ashfox 1
sprite blade {
  export resource steel : material { ramp { mode = auto; base = #7b93a8; preset = metal; } }
  export resource gold : material { ramp { mode = auto; base = #d8a642; preset = warm; } }
  export resource grip : material { ramp { mode = explicit; colors = [#3d2934, #6b433c, #9a6959]; } }
  export resource gem : material { ramp { mode = auto; base = #4cc9f0; preset = gem; } }
  profile = item;
  blade blade_body {
    from = (42px, 86px); to = (112px, 16px); base_width = 18px; tip_width = 1px; belly = 2px;
    material = steel;
    shade { form = bevel; model = blade; light = top_left; contrast = 2; specular = 2; }
    grain directional { axis = diagonal; amount = 1; seed = 11; }
  }
  capsule fuller {
    from = (48px, 80px); to = (86px, 42px); radius = 2px;
    material = steel;
    shade { form = cylinder; model = metal; light = top_left; contrast = 2; }
    clip_to = blade_body;
    inset = 4px;
  }
  capsule guard {
    from = (28px, 68px); to = (60px, 100px); radius = 5.5px;
    material = gold;
    shade { form = round; model = gold; light = top_left; contrast = 2; specular = 2; }
  }
  line handle {
    from = (16px, 112px); to = (40px, 88px); thickness = 9px;
    material = grip;
    shade { form = cylinder; light = top_left; contrast = 2; }
  }
  badge pommel_gem {
    variant = diamond; at = (44px, 84px); rx = 6px; ry = 6px;
    material = gem;
    shade { form = facet; model = gem; light = top_left; contrast = 3; specular = 2; }
  }
  outline edge { mode = sel_out; strength = 2; inner_rim = true; }
}`;

const parsed = parseSpriteSource(swordSource, 'blade.ashfox');
assert.equal(parsed.kind, 'sprite');
const docInput = {
  masks: parsed.masks,
  materials: parsed.materials,
  item: parsed.item!,
};
const validated = readSpriteDocument(docInput, 'blade.ashfox');
assert.ok(Object.isFrozen(validated.item.layers));
assert.deepEqual(validated.item.canvas, [128, 128]);

const built = compileSpriteDocument(docInput, 'blade.ashfox');
assert.equal(built.ok, true, built.ok ? '' : JSON.stringify(built.diagnostics));
if (!built.ok) throw new Error('expected sprite build');
const prod = built.products[0]!;
assert.equal(
  createHash('sha256').update(prod.raster.rgba.copy()).digest('hex'),
  'b4d2c392cd421be32444a14b9e8b82e11cd0563f1954ce7e0b466485ea9a970e',
);
assert.equal(prod.receipt.width, 128);
assert.equal(prod.receipt.height, 128);
assert.equal(prod.profile, 'item');
assert.ok(prod.telemetry.outlinePixels > 0);
assert.ok(prod.telemetry.hasRimHighlight);
assert.equal(prod.telemetry.clipLayerCount, 1);
assert.equal(prod.telemetry.clipOverflowCount, 0);

// Verify determinism & PNG round-trip.
const builtAgain = compileSpriteDocument(docInput, 'blade.ashfox');
assert.equal(builtAgain.ok, true);
if (builtAgain.ok) assert.deepEqual(prod.png, builtAgain.products[0]!.png);

const png = Buffer.from(prod.png);
assert.equal(png.readUInt32BE(16), 128);
assert.equal(png.readUInt32BE(20), 128);
let offset = 8;
const chunks: Buffer[] = [];
while (offset < png.length) {
  const len = png.readUInt32BE(offset);
  if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
    chunks.push(png.subarray(offset + 8, offset + 8 + len));
  }
  offset += len + 12;
}
const scan = inflateSync(Buffer.concat(chunks));
const spriteChannels = png[25] === 3 ? 1 : png[25] === 2 ? 3 : 4;
assert.equal(scan.length, 128 * (Math.ceil((128 * spriteChannels * png[24]!) / 8) + 1));

// Verify 64x64 seamless tile wraps toroidally across borders.
const tileSource = `ashfox 1
sprite mossy_tile {
  export resource stone : material { ramp { mode = auto; base = #6e747c; preset = stone; } }
  export resource moss : material { ramp { mode = auto; base = #557e46; preset = organic; } }
  export resource mortar : material { ramp { mode = auto; base = #4a4f57; preset = stone; } }
  profile = tile;
  canvas = (64px, 64px);
  fill base_bricks {
    material = stone;
    pattern brick { size = (32px, 16px); mortar = 2px; stagger = 16px; seed = 7; mortar_material = mortar; }
    grain clustered { amount = 1; seed = 13; }
  }
  pattern moss_patches {
    material = stone;
    pattern blotch { scale = 8px; density = 0.28; seed = 21; to_material = moss; }
    clip = canvas;
  }
}`;
const parsedTile = parseSpriteSource(tileSource, 'tile.ashfox');
const tileBuilt = compileSpriteDocument(
  { masks: parsedTile.masks, materials: parsedTile.materials, item: parsedTile.item! },
  'tile.ashfox',
);
assert.equal(tileBuilt.ok, true, tileBuilt.ok ? '' : JSON.stringify(tileBuilt.diagnostics));
if (tileBuilt.ok) {
  assert.equal(tileBuilt.products[0]!.profile, 'tile');
  assert.equal(tileBuilt.products[0]!.telemetry.opaquePixels, 4096);
}

// Verify shade models & ramp helpers.
const round = { form: 'round' as const, light: 'top_left' as const, contrast: 2, specular: 0 };
const evalTone = (
  shade: Parameters<typeof evaluateMaterialShade>[0]['shade'],
  lx: number,
  ly: number,
  bw: number,
  bh: number,
  x: number,
  y: number,
) =>
  Math.round(
    evaluateMaterialShade({
      shade,
      x,
      y,
      lx,
      ly,
      bw,
      bh,
      sdfDist: -2,
      gradX: 0,
      gradY: 0,
      spineT: 0.5,
      spinePerp: 0,
      hasSpine: false,
    }).tone,
  );
assert.ok(evalTone(round, 0, 0, 5, 5, 0, 0) >= 3);
assert.equal(evalTone(round, 4, 4, 5, 5, 4, 4), 0);
assert.equal(evalTone({ ...round, light: 'bottom_right' }, 0, 0, 5, 5, 0, 0), 0);
assert.equal(evalTone({ ...round, contrast: 0 }, 0, 0, 5, 5, 0, 0), 2);
assert.equal(
  grainDelta({ mode: 'clustered', amount: 1, seed: 23 }, 0, 0),
  grainDelta({ mode: 'clustered', amount: 1, seed: 23 }, 1, 1),
);
assert.equal(
  materialRamp({ id: 't', ramp: { mode: 'auto', base: '#708090', preset: 'metal' } }).length,
  5,
);
const bladeShadeLeft = evaluateMaterialShade({
  shade: { form: 'bevel', model: 'blade', light: 'top_left', contrast: 3, specular: 2 },
  x: 40,
  y: 40,
  lx: 10,
  ly: 10,
  bw: 60,
  bh: 60,
  sdfDist: -3,
  gradX: -0.7,
  gradY: -0.7,
  spineT: 0.5,
  spinePerp: -4,
  hasSpine: true,
});
const bladeShadeRight = evaluateMaterialShade({
  shade: { form: 'bevel', model: 'blade', light: 'top_left', contrast: 3, specular: 2 },
  x: 40,
  y: 40,
  lx: 10,
  ly: 10,
  bw: 60,
  bh: 60,
  sdfDist: -3,
  gradX: 0.7,
  gradY: 0.7,
  spineT: 0.5,
  spinePerp: 4,
  hasSpine: true,
});
assert.notEqual(Math.round(bladeShadeLeft.tone * 10), Math.round(bladeShadeRight.tone * 10));
assert.ok(spritePreviewPng(prod.raster, 2).length > 100);

// Legacy 32x32, 16x16, and non-square canvases are rejected up front.
for (const badCanvas of [
  'canvas = (32px, 32px);',
  'canvas = (16px, 16px);',
  'canvas = (128px, 64px);',
]) {
  const badParsed = parseSpriteSource(
    swordSource.replace('profile = item;', `profile = item;\n  ${badCanvas}`),
    'bad.ashfox',
  );
  assert.equal(
    compileSpriteDocument({
      masks: badParsed.masks,
      materials: badParsed.materials,
      item: badParsed.item!,
    }).ok,
    false,
  );
}

// Analytical compound mask + clip_to inset containment check.
const clipCheck = compileSpriteDocument({
  masks: [
    {
      id: 'ring_mask',
      size: [64, 64],
      shapes: [
        {
          shape: { kind: 'ellipse', at: [32, 32], rx: 28, ry: 28 },
          mode: 'add',
        },
        {
          shape: { kind: 'ellipse', at: [32, 32], rx: 12, ry: 12 },
          mode: 'subtract',
        },
      ],
    },
  ],
  materials: [
    { id: 'gold', ramp: { mode: 'auto', base: '#e2a63b', preset: 'warm' } },
    { id: 'ruby', ramp: { mode: 'auto', base: '#d93260', preset: 'gem' } },
  ],
  item: {
    id: 'clipped',
    profile: 'item',
    canvas: [128, 128],
    layers: [
      {
        id: 'outer',
        op: 'part',
        mask: 'ring_mask',
        material: 'gold',
        at: [32, 32],
        shade: { form: 'round', model: 'emboss', light: 'top_left', contrast: 2, specular: 2 },
        grain: { mode: 'none', amount: 0, seed: 1 },
        mirror: 'none',
      },
      {
        id: 'inner_fill',
        op: 'shape',
        shape: { kind: 'rect', at: [0, 0], size: [128, 128] },
        material: 'ruby',
        shade: { form: 'round', model: 'glass', light: 'top_left', contrast: 2, specular: 2 },
        grain: { mode: 'none', amount: 0, seed: 1 },
        mirror: 'none',
        clip: 'canvas',
        clip_to: 'outer',
        inset: 4,
      },
    ],
  },
});
assert.equal(clipCheck.ok, true);
if (clipCheck.ok) {
  const cp = clipCheck.products[0]!;
  assert.equal(cp.telemetry.clipOverflowCount, 0);
  // Center hole of ring_mask must remain transparent despite full-canvas inner_fill rect!
  const centerAlpha = cp.raster.rgba.copy()[(64 * 128 + 64) * 4 + 3];
  assert.equal(centerAlpha, 0);
}

// 1. Legacy sprite palette, colored outline, shape/coord aliases, and `r =` are rejected.
const coloredOutline = compileSpriteDocument({
  masks: [],
  materials: [{ id: 'gold', ramp: { mode: 'auto', base: '#e2a63b', preset: 'warm' } }],
  item: {
    id: 'rgba_outline',
    profile: 'item',
    canvas: [64, 64],
    palette: { halo: '#44aaee80' },
    layers: [
      {
        id: 'orb',
        op: 'shape',
        shape: { kind: 'ellipse', at: [32, 32], rx: 14, ry: 14, rotate: 0 },
        material: 'gold',
        shade: { form: 'round', light: 'top_left', contrast: 2, specular: 1 },
        grain: { mode: 'none', amount: 0, seed: 1 },
        mirror: 'none',
        clip: 'canvas',
      },
      { id: 'edge', op: 'outline', mode: 'colored', color: 'halo', strength: 2, inner_rim: false },
    ],
  },
});
assert.equal(coloredOutline.ok, false);
for (const legacySprite of [
  `ashfox 1\nsprite p {\n  export resource m : material { ramp { mode = auto; base = #e2a63b; preset = warm; } }\n  profile = item; canvas = (64px, 64px);\n  round_rect b { at = (8px, 8px); size = (48px, 48px); radius = 4px; material = m; shade { form = flat; } }\n}`,
  `ashfox 1\nsprite p {\n  export resource m : material { ramp { mode = auto; base = #e2a63b; preset = warm; } }\n  profile = item; canvas = (64px, 64px);\n  chamfer_box b { at = (8px, 8px); size = (48px, 48px); chamfer = 4px; material = m; shade { form = flat; } }\n}`,
  `ashfox 1\nsprite p {\n  export resource m : material { ramp { mode = auto; base = #e2a63b; preset = warm; } }\n  profile = item; canvas = (64px, 64px);\n  circle c { at = (32px, 32px); r = 12px; material = m; shade { form = flat; } }\n}`,
  `ashfox 1\nsprite p {\n  export resource m : material { ramp { mode = auto; base = #e2a63b; preset = warm; } }\n  profile = item; canvas = (64px, 64px);\n  line l { x1 = 8px; y1 = 8px; x2 = 56px; y2 = 56px; thickness = 4px; material = m; shade { form = flat; } }\n}`,
  `ashfox 1\nsprite p {\n  export resource m : material { ramp { mode = auto; base = #e2a63b; preset = warm; } }\n  profile = item; canvas = (64px, 64px);\n  badge b { variant = diamond; at = (32px, 32px); size = 10px; material = m; shade { form = flat; } }\n}`,
]) {
  assert.throws(() => {
    const u = parseSpriteSource(legacySprite, 'legacy.ashfox');
    readSpriteDocument({ masks: u.masks, materials: u.materials, item: u.item! }, 'legacy.ashfox');
  });
}

// Compare exact part-local pixel centers at 1× and 3×, including a crop on two sides.
const renderShadedPartAt = (
  form: 'bevel' | 'cylinder',
  model: 'standard' | 'metal',
  atX: number,
  atY: number,
  scale: number,
) => {
  const built = compileSpriteDocument({
    masks: [
      {
        id: 'sq',
        size: [32, 24],
        mirror: 'none',
        shapes: [{ mode: 'add', shape: { kind: 'rect', at: [2, 2], size: [28, 20] } }],
      },
    ],
    materials: [{ id: 'steel', ramp: { mode: 'auto', base: '#7892aa', preset: 'metal' } }],
    item: {
      id: 'part_space',
      profile: 'item',
      canvas: [128, 128],
      layers: [
        {
          id: 'p',
          op: 'part',
          mask: 'sq',
          material: 'steel',
          at: [atX, atY],
          scale,
          shade: {
            form,
            model,
            light: 'top_left',
            contrast: 3,
            specular: 1,
            axis: [
              [16, 24],
              [16, 0],
            ],
          },
          grain: { mode: 'none', amount: 0, seed: 1 },
          mirror: 'none',
        },
      ],
    },
  });
  if (!built.ok) throw new Error(JSON.stringify(built.diagnostics));
  const rgba = built.products[0]!.raster.rgba.copy();
  return (localX: number, localY: number) => {
    const x = atX + (localX + 0.5) * scale - 0.5;
    const y = atY + (localY + 0.5) * scale - 0.5;
    const offset = (y * 128 + x) * 4;
    return Array.from(rgba.subarray(offset, offset + 4));
  };
};

for (const [form, model] of [
  ['bevel', 'standard'],
  ['cylinder', 'standard'],
  ['cylinder', 'metal'],
] as const) {
  const original = renderShadedPartAt(form, model, 12, 16, 1);
  const scaled = renderShadedPartAt(form, model, 16, 20, 3);
  const cropped = renderShadedPartAt(form, model, -25, 68, 3);
  assert.ok(original(8, 12)[0]! > original(24, 15)[0]!, `${form}/${model} has directional light`);
  for (const [x, y] of [
    [8, 12],
    [16, 9],
    [24, 15],
    [28, 8],
  ] as const) {
    const expected = original(x, y);
    assert.equal(expected[3], 255);
    assert.deepEqual(scaled(x, y), expected, `${form}/${model} scaled at (${x}, ${y})`);
    assert.deepEqual(cropped(x, y), expected, `${form}/${model} cropped at (${x}, ${y})`);
  }
}

// 3. `clip_to` + `inset` against a `fill` layer respects the canvas rectangle SDF margin.
const fillClip = compileSpriteDocument({
  masks: [],
  materials: [
    { id: 'bg', ramp: { mode: 'explicit', colors: ['#283038', '#485460', '#687888'] } },
    { id: 'fg', ramp: { mode: 'explicit', colors: ['#a83838', '#d85050', '#ff8080'] } },
  ],
  item: {
    id: 'fill_clip',
    profile: 'tile',
    canvas: [64, 64],
    layers: [
      {
        id: 'base',
        op: 'fill',
        material: 'bg',
        pattern: { kind: 'solid' },
        grain: { mode: 'none', amount: 0, seed: 1 },
      },
      {
        id: 'inset_box',
        op: 'shape',
        shape: { kind: 'rect', at: [0, 0], size: [64, 64] },
        material: 'fg',
        shade: { form: 'flat' },
        grain: { mode: 'none', amount: 0, seed: 1 },
        mirror: 'none',
        clip: 'canvas',
        clip_to: 'base',
        inset: 8,
      },
    ],
  },
});
assert.equal(fillClip.ok, true);
if (fillClip.ok) {
  const bytes = fillClip.products[0]!.raster.rgba.copy();
  assert.equal(bytes[(3 * 64 + 3) * 4]! < bytes[(32 * 64 + 32) * 4]!, true);
}

// 4. Canonical badge glyph registry drives both reader validation and exhaustive SDF geometry.
assert.equal(BADGE_GLYPHS.join(''), '0123456789N!?+X-');
const sampleGlyphSig = (glyph: (typeof BADGE_GLYPHS)[number]): string => {
  const evalGlyph = prepareBadgeSdf('glyph', 16, 16, 12, 12, 0, glyph, 2);
  return [
    [16, 8],
    [16, 16],
    [16, 24],
    [10, 16],
    [22, 16],
    [10, 8],
    [22, 24],
  ]
    .map(([x, y]) => evalGlyph(x!, y!).toFixed(3))
    .join(',');
};
const bangSig = sampleGlyphSig('!');
for (const glyph of BADGE_GLYPHS) {
  const spec = readShape(
    'glyph.ashfox',
    {
      kind: 'badge',
      variant: 'glyph',
      at: [16, 16],
      rx: 12,
      ry: 12,
      text: glyph,
    },
    32,
    32,
    '/layers/0/shape',
  );
  assert.equal(spec.kind, 'badge');
  if (spec.kind === 'badge') assert.equal(spec.text, glyph);
  const sig = sampleGlyphSig(glyph);
  assert.equal(sig.includes('NaN'), false);
  if (glyph !== '!') assert.notEqual(sig, bangSig);
}
for (const badText of [undefined, '', 'A', 'n', '12', '@', 0]) {
  assert.throws(
    () =>
      readShape(
        'glyph.ashfox',
        {
          kind: 'badge',
          variant: 'glyph',
          at: [16, 16],
          rx: 12,
          ry: 12,
          text: badText,
        },
        32,
        32,
        '/layers/0/shape',
      ),
    (err: unknown) =>
      err instanceof SpriteInputError &&
      err.detail.code === 'sprite.contract' &&
      err.detail.pointer === '/layers/0/shape/text',
  );
}
assert.throws(
  () =>
    readShape(
      'glyph.ashfox',
      {
        kind: 'badge',
        variant: 'diamond',
        at: [16, 16],
        rx: 12,
        ry: 12,
        text: '1',
      },
      32,
      32,
      '/layers/0/shape',
    ),
  /omit text unless variant=glyph/,
);

console.log('sprite compiler v3: 128px 4x4 SDF, material shaders, clip_to, seamless tile ok');
