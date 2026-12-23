import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_AUDIT_THRESHOLD } from '@ashfox/internal-contracts';
import {
  DEFAULT_ASHFOX_SETTINGS,
  SourceFailureError,
  SpriteInputError,
  compileExportedModuleTile,
  compileSpriteDocument,
  decodePngBytesRgba,
  evaluateAssetQuality,
  evaluateSpriteQuality,
  parseSpriteSource,
} from '../../src';
import { compileWorkspaceSprite } from '../../src/compiler/directory/sprite';
import { createSpriteWorkspaceCache } from '../../src/compiler/directory/workspace';
import { terrainAtlasSpec } from '../../src/export/targets/gltf/world/worldAtlasSpec';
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
const world256 = { terrainTilePx: 256 as const };
const defPng = testAtlas({ world: world256 }).baseColorPng.bytes;
assert.equal(
  Buffer.compare(
    defPng,
    testAtlas({
      ...DEFAULT_ASHFOX_SETTINGS,
      world: { ...DEFAULT_ASHFOX_SETTINGS.world, ...world256 },
    }).baseColorPng.bytes,
  ),
  0,
);
for (const s of [{ world: world256 }, { world: world256, blocks: { tilePx: 16 as const } }]) {
  assert.equal(Buffer.compare(defPng, testAtlas(s).baseColorPng.bytes), 0);
}
const decoded = decodePngBytesRgba(
  testAtlas({ world: world256, blocks: { noiseStrength: 0 } }).baseColorPng.bytes,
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

// Exported tile boundary: reject malformed canvas and reserved field assignments with exact spans.
const parseTile = (body: string, file = 'tile.ashfox') =>
  parseSpriteSource(`ashfox 1\nmodule demo { export resource flower : tile { ${body} } }`, file);
for (const [body, expected, actual, column, endColumn] of [
  ['canvas = "bad";', 'two positive integer pixel dimensions', 'string', 56, 61],
  ['canvas = 7;', 'two positive integer pixel dimensions', 'number', 56, 57],
  ['canvas = [1, 2, 3];', 'two positive integer pixel dimensions', '3 elements', 56, 65],
  ['canvas = [32];', 'two positive integer pixel dimensions', '1 element', 56, 60],
  ['canvas = [];', 'two positive integer pixel dimensions', '0 elements', 56, 58],
  ['canvas = (32px, 64px, 16px);', 'two positive integer pixel dimensions', '3 elements', 56, 74],
  ['canvas = (0px, 64px);', 'positive integer pixel dimension', '0', 57, 60],
  ['canvas = (-32px, 64px);', 'positive integer pixel dimension', '-32', 57, 62],
  ['canvas = (32.5px, 64px);', 'positive integer pixel dimension', '32.5', 57, 63],
  ['canvas = (32%, 64px);', 'pixel literal', '32%', 57, 60],
  ['canvas = (32m, 64px);', 'px or number', 'm', 57, 60],
  ['canvas = ("32", 64);', 'number', 'string', 57, 61],
  ['canvas = (32px, 64px); canvas = (64px, 64px);', 'unique property canvas', 'canvas', 70, 92],
  ['roughness = 0.5; roughness = 0.8;', 'unique property roughness', 'roughness', 64, 80],
  ['layers = 1;', 'declaration-owned layers', 'layers', 47, 58],
  ['id = "x";', 'declaration-owned id', 'id', 47, 56],
  ['profile = item;', 'declaration-owned profile', 'profile', 47, 62],
  ['layers { }', 'declaration-owned layers', 'layers', 47, 57],
  ['id { }', 'declaration-owned id', 'id', 47, 53],
  ['profile { }', 'declaration-owned profile', 'profile', 47, 58],
  ['canvas { }', 'canvas = (width, height);', 'canvas', 47, 57],
  ['roughness = 2;', 'number 0..1', '2', 22, 63],
] as const) {
  assert.throws(
    () => parseTile(body),
    (error: unknown) => {
      assert.ok(error instanceof SpriteInputError);
      const diag = error.diagnostics[0];
      assert.ok(diag);
      assert.equal(diag.code, 'sprite.syntax');
      assert.equal(diag.file, 'tile.ashfox');
      assert.equal(diag.expected?.type, expected);
      assert.equal(diag.actual, actual);
      assert.equal(diag.location?.line, 2);
      assert.equal(diag.location?.column, column);
      assert.equal(diag.location?.span?.end.column, endColumn);
      return true;
    },
    body,
  );
}
assert.deepEqual(parseTile('canvas = (32px, 64px);').tiles?.flower?.canvas, [32, 64]);
assert.deepEqual(parseTile('').tiles?.flower?.canvas, [64, 64]);
const ordered = parseTile(
  'circle first { at = (16px, 16px); radius = 4px; material = paint; shade { form = flat; } } ' +
    'circle second { at = (32px, 32px); radius = 4px; material = paint; shade { form = flat; } }',
).tiles?.flower;
assert.deepEqual(
  ordered?.layers.map((layer) => layer.id),
  ['first', 'second'],
);
assert.equal(ordered?.id, 'flower');
assert.equal(ordered?.profile, 'tile');
for (const name of ['blooms.ashfox', 'grasses.ashfox']) {
  const file = path.resolve(__dirname, `../../../library/std/sprite/flora/${name}`);
  const tiles = Object.values(parseSpriteSource(fs.readFileSync(file, 'utf8'), name).tiles ?? {});
  assert.ok(tiles.length > 0);
  for (const tile of tiles) {
    assert.deepEqual(tile.canvas, [128, 128]);
    assert.equal(tile.profile, 'tile');
    assert.ok(tile.layers.length > 0);
  }
}

// Duplicate exported tile IDs fail at the second declaration across parser, compiler, and cache.
const tileBlock = (id: string, roughness: number) =>
  `  export resource ${id} : tile {\n` +
  `    roughness = ${roughness};\n` +
  `    fill base {\n` +
  `      material = slate;\n` +
  `      pattern voronoi { cells = 5; jitter = 0.6; edge_width = 1px; seed = 7; edge_material = grout; }\n` +
  `    }\n` +
  `  }`;
const tileModule = (blocks: readonly string[]) =>
  `ashfox 1\n` +
  `module demo {\n` +
  `  export resource slate : material { ramp { mode = auto; base = #6a7078; preset = stone; } }\n` +
  `  export resource grout : material { ramp { mode = auto; base = #e2c795; preset = warm; } }\n` +
  `${blocks.join('\n')}\n` +
  `}`;
const assertDupTileDiag = (
  diag: {
    readonly code: string;
    readonly file: string;
    readonly message: string;
    readonly expected?: { readonly type?: string };
    readonly actual?: string;
    readonly location?: {
      readonly file: string;
      readonly line: number;
      readonly column: number;
      readonly span?: { readonly end: { readonly line: number; readonly column: number } };
    };
  },
  file: string,
) => {
  assert.equal(diag.code, 'sprite.syntax');
  assert.equal(diag.file, file);
  assert.equal(diag.expected?.type, 'unique tile declaration');
  assert.equal(diag.actual, 'flower');
  assert.match(diag.message, /flower/);
  assert.equal(diag.location?.file, file);
  assert.equal(diag.location?.line, 12);
  assert.equal(diag.location?.column, 10);
  assert.equal(diag.location?.span?.end.line, 18);
  assert.equal(diag.location?.span?.end.column, 4);
};
for (const [first, second] of [
  [0.2, 0.8],
  [0.8, 0.2],
] as const) {
  const source = tileModule([tileBlock('flower', first), tileBlock('flower', second)]);
  const files = new Map([['dup.ashfox', { path: 'dup.ashfox', source }]]);
  assert.throws(
    () => parseSpriteSource(source, 'dup.ashfox'),
    (error: unknown) => {
      assert.ok(error instanceof SpriteInputError);
      assertDupTileDiag(error.diagnostics[0]!, 'dup.ashfox');
      return true;
    },
  );
  assert.throws(
    () => compileExportedModuleTile(files, 'dup.ashfox', 'flower'),
    (error: unknown) => {
      assert.ok(error instanceof SourceFailureError);
      assertDupTileDiag(error.diagnostics[0]!, 'dup.ashfox');
      return true;
    },
  );
}
const distinctFiles = new Map([
  [
    'distinct.ashfox',
    {
      path: 'distinct.ashfox',
      source: tileModule([tileBlock('flower', 0.2), tileBlock('other', 0.8)]),
    },
  ],
]);
assert.equal(compileExportedModuleTile(distinctFiles, 'distinct.ashfox', 'flower').roughness, 0.2);
assert.equal(compileExportedModuleTile(distinctFiles, 'distinct.ashfox', 'other').roughness, 0.8);
const separateFiles = new Map([
  ['a.ashfox', { path: 'a.ashfox', source: tileModule([tileBlock('flower', 0.2)]) }],
  ['b.ashfox', { path: 'b.ashfox', source: tileModule([tileBlock('flower', 0.8)]) }],
]);
assert.equal(compileExportedModuleTile(separateFiles, 'a.ashfox', 'flower').roughness, 0.2);
assert.equal(compileExportedModuleTile(separateFiles, 'b.ashfox', 'flower').roughness, 0.8);
const spriteCache = createSpriteWorkspaceCache();
const validFiles = new Map([
  ['dup.ashfox', { path: 'dup.ashfox', source: tileModule([tileBlock('flower', 0.2)]) }],
]);
const firstCompile = compileWorkspaceSprite(validFiles, 'dup.ashfox', spriteCache, 'flower');
assert.equal(firstCompile.result.ok, true);
const prevUnit = spriteCache.spriteUnits.get('dup.ashfox');
const prevProducts = spriteCache.spriteProducts.size;
const dupFiles = new Map([
  [
    'dup.ashfox',
    {
      path: 'dup.ashfox',
      source: tileModule([tileBlock('flower', 0.2), tileBlock('flower', 0.8)]),
    },
  ],
]);
const secondCompile = compileWorkspaceSprite(dupFiles, 'dup.ashfox', spriteCache, 'flower');
assert.equal(secondCompile.result.ok, false);
assert.equal(secondCompile.result.diagnostics[0]?.code, 'sprite.syntax');
assert.equal(secondCompile.result.diagnostics[0]?.file, 'dup.ashfox');
assert.equal(secondCompile.result.diagnostics[0]?.actual, 'flower');
assert.equal(secondCompile.result.diagnostics[0]?.span?.start.line, 12);
assert.equal(secondCompile.result.diagnostics[0]?.span?.start.column, 10);
assert.equal(spriteCache.spriteUnits.get('dup.ashfox'), prevUnit);
assert.equal(spriteCache.spriteProducts.size, prevProducts);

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

// Nested resource and preview declarations inside a tile fail at their own spans without leaking.
const assertNestedTileDiag = (
  diag: {
    readonly code: string;
    readonly file: string;
    readonly expected?: { readonly type?: string };
    readonly actual?: string;
    readonly location?: {
      readonly file: string;
      readonly line: number;
      readonly column: number;
      readonly span?: { readonly end: { readonly line: number; readonly column: number } };
    };
  },
  file: string,
  actual: string,
  line: number,
  column: number,
  endLine: number,
  endColumn: number,
) => {
  assert.equal(diag.code, 'sprite.syntax');
  assert.equal(diag.file, file);
  assert.equal(diag.expected?.type, 'tile layer or property');
  assert.equal(diag.actual, actual);
  assert.equal(diag.location?.file, file);
  assert.equal(diag.location?.line, line);
  assert.equal(diag.location?.column, column);
  assert.equal(diag.location?.span?.end.line, endLine);
  assert.equal(diag.location?.span?.end.column, endColumn);
};
const nestedTileSource =
  `ashfox 1\n` +
  `module demo {\n` +
  `  export resource slate : material { ramp { mode = auto; base = #6a7078; preset = stone; } }\n` +
  `  export resource grout : material { ramp { mode = auto; base = #e2c795; preset = warm; } }\n` +
  `  export resource flower : tile {\n` +
  `    resource hidden : tile {\n` +
  `      roughness = 0.2;\n` +
  `      fill base { material = slate; pattern voronoi { cells = 5; jitter = 0.6; edge_width = 1px; seed = 7; edge_material = grout; } }\n` +
  `    }\n` +
  `  }\n` +
  `}`;
const nestedTileFiles = new Map([
  ['sprites/demo.ashfox', { path: 'sprites/demo.ashfox', source: nestedTileSource }],
]);
assert.throws(
  () => parseSpriteSource(nestedTileSource, 'sprites/demo.ashfox'),
  (error: unknown) => {
    assert.ok(error instanceof SpriteInputError);
    assertNestedTileDiag(error.diagnostics[0]!, 'sprites/demo.ashfox', 'resource', 6, 5, 9, 6);
    return true;
  },
);
assert.throws(
  () => compileExportedModuleTile(nestedTileFiles, 'sprites/demo.ashfox', 'hidden'),
  (error: unknown) => {
    assert.ok(error instanceof SourceFailureError);
    assertNestedTileDiag(error.diagnostics[0]!, 'sprites/demo.ashfox', 'resource', 6, 5, 9, 6);
    return true;
  },
);
for (const [body, actual, endColumn] of [
  ['preview hero {}', 'preview', 62],
  [
    'resource secret_mat : material { ramp { mode = auto; base = #6a7078; preset = stone; } }',
    'resource',
    135,
  ],
  ['resource secret_mask : mask { size = (8px, 8px); }', 'resource', 97],
  ['export resource hidden : tile { roughness = 0.2; }', 'export', 97],
] as const) {
  assert.throws(
    () => parseTile(body),
    (error: unknown) => {
      assert.ok(error instanceof SpriteInputError);
      assertNestedTileDiag(error.diagnostics[0]!, 'tile.ashfox', actual, 2, 47, 2, endColumn);
      return true;
    },
    body,
  );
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
