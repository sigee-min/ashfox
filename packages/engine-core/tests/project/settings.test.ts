import assert from 'node:assert/strict';
import {
  DEFAULT_ASHFOX_SETTINGS,
  SETTINGS_DESCRIPTORS,
  SettingsInputError,
  SpriteInputError,
  compileSpriteDocument,
  evaluateSpriteQuality,
  evaluateTileStyle,
  mergeSettingsOverrides,
  parseSpriteSource,
  readDirectoryWorkspace,
  resolveSettings,
  resolveSettingsValue,
  validateSettingsLayer,
  type AshfoxSettingsOverride,
  type TileStyleSurface,
} from '../../src';
import { WORLD_WATER_TUNING } from '../../src/settings';

// 1. Defaults & deep immutability.
assert.equal(DEFAULT_ASHFOX_SETTINGS.blocks.tilePx, 128);
assert.equal(DEFAULT_ASHFOX_SETTINGS.blocks.maxColors, 6);
assert.equal(DEFAULT_ASHFOX_SETTINGS.blocks.normalStrength, 0.35);
assert.equal(DEFAULT_ASHFOX_SETTINGS.water.flowSpeed, WORLD_WATER_TUNING.defaultFlowSpeed);
assert.equal(DEFAULT_ASHFOX_SETTINGS.water.clarity, WORLD_WATER_TUNING.defaultClarity);
assert.equal(DEFAULT_ASHFOX_SETTINGS.water.waveHeight, WORLD_WATER_TUNING.defaultWaveHeight);
assert.equal(DEFAULT_ASHFOX_SETTINGS.water.refraction, WORLD_WATER_TUNING.defaultRefraction);
assert.equal(DEFAULT_ASHFOX_SETTINGS.water.foamStrength, WORLD_WATER_TUNING.defaultFoamStrength);
assert.equal(
  DEFAULT_ASHFOX_SETTINGS.water.causticsStrength,
  WORLD_WATER_TUNING.defaultCausticsStrength,
);
assert.equal(
  DEFAULT_ASHFOX_SETTINGS.water.godRayStrength,
  WORLD_WATER_TUNING.defaultGodRayStrength,
);
assert.equal(
  DEFAULT_ASHFOX_SETTINGS.water.underwaterClarity,
  WORLD_WATER_TUNING.defaultUnderwaterClarity,
);
assert.ok(Object.isFrozen(WORLD_WATER_TUNING) && Object.isFrozen(WORLD_WATER_TUNING.baseColor));
assert.equal(DEFAULT_ASHFOX_SETTINGS.world.floraDensity, 1.0);
assert.equal(DEFAULT_ASHFOX_SETTINGS.world.aoStrength, 0.65);
assert.deepEqual(DEFAULT_ASHFOX_SETTINGS.audit, {
  maxBlockColors: 6,
  maxConfettiRatio: 0.04,
  maxGroundLuminanceSpread: 1.55,
  maxTileNoiseRate: 0.14,
});
assert.ok(
  Object.isFrozen(DEFAULT_ASHFOX_SETTINGS) && Object.isFrozen(DEFAULT_ASHFOX_SETTINGS.blocks),
);
assert.ok(
  Object.isFrozen(DEFAULT_ASHFOX_SETTINGS.water) && Object.isFrozen(DEFAULT_ASHFOX_SETTINGS.audit),
);
assert.deepEqual(resolveSettings(), DEFAULT_ASHFOX_SETTINGS);
assert.deepEqual(validateSettingsLayer(undefined), {});

// 2. Layer precedence & scalar resolution (defaults < workspace < caller).
const wsLayer: AshfoxSettingsOverride = {
  blocks: { tilePx: 64, normalStrength: 0.7 },
  water: { waveHeight: 1.5, clarity: 0.9 },
  audit: { maxBlockColors: 10 },
};
const callerLayer: AshfoxSettingsOverride = {
  blocks: { normalStrength: 0.9, maxColors: 8 },
  audit: { maxTileNoiseRate: 0.35 },
  world: { floraDensity: 1.5, aoStrength: 0.4 },
};
const merged = resolveSettings(undefined, wsLayer, callerLayer);
assert.equal(merged.blocks.tilePx, 64);
assert.equal(merged.blocks.normalStrength, 0.9);
assert.equal(merged.blocks.maxColors, 8);
assert.equal(merged.water.waveHeight, 1.5);
assert.equal(merged.water.clarity, 0.9);
assert.equal(merged.audit.maxBlockColors, 10);
assert.equal(merged.audit.maxTileNoiseRate, 0.35);
assert.equal(merged.world.floraDensity, 1.5);
assert.equal(merged.world.aoStrength, 0.4);
assert.equal(merged.world.village.prop_density, 1);
assert.equal(resolveSettingsValue(undefined, merged.blocks.normalStrength), 0.9);
assert.equal(resolveSettingsValue(0, merged.blocks.normalStrength), 0);
assert.equal(resolveSettingsValue(false, true), false);

// 3. Closed SettingsInputError validation for unknown keys, bad types, non-integers & ranges.
const invalidLayers: readonly [unknown, string][] = [
  ['bad', ''],
  [[], ''],
  [{ unknownSection: {} }, '/unknownSection'],
  [{ blocks: 'bad' }, '/blocks'],
  [{ blocks: { extraKey: 1 } }, '/blocks/extraKey'],
  [{ blocks: { tilePx: 24 } }, '/blocks/tilePx'],
  [{ blocks: { maxColors: 6.5 } }, '/blocks/maxColors'],
  [{ blocks: { maxColors: 1 } }, '/blocks/maxColors'],
  [{ blocks: { maxColors: 33 } }, '/blocks/maxColors'],
  [{ blocks: { noiseStrength: -0.1 } }, '/blocks/noiseStrength'],
  [{ blocks: { noiseStrength: Number.NaN } }, '/blocks/noiseStrength'],
  [{ blocks: { groundContrastMax: 0.01 } }, '/blocks/groundContrastMax'],
  [{ blocks: { normalStrength: 4.1 } }, '/blocks/normalStrength'],
  [{ blocks: { seamNormalStrength: 0.6 } }, '/blocks/seamNormalStrength'],
  [{ water: [] }, '/water'],
  [{ water: { unknown: 1 } }, '/water/unknown'],
  [{ water: { style: 'realistic_stylized' } }, '/water/style'],
  [{ water: { flowSpeed: 10.5 } }, '/water/flowSpeed'],
  [{ water: { clarity: 1.2 } }, '/water/clarity'],
  [{ water: { waveHeight: 3.5 } }, '/water/waveHeight'],
  [{ water: { refraction: -0.1 } }, '/water/refraction'],
  [{ water: { foamStrength: 2.5 } }, '/water/foamStrength'],
  [{ water: { causticsStrength: -0.1 } }, '/water/causticsStrength'],
  [{ water: { godRayStrength: 2.2 } }, '/water/godRayStrength'],
  [{ water: { underwaterClarity: 1.1 } }, '/water/underwaterClarity'],
  [{ audit: null }, '/audit'],
  [{ audit: { badKey: 1 } }, '/audit/badKey'],
  [{ audit: { maxBlockColors: 4.5 } }, '/audit/maxBlockColors'],
  [{ audit: { maxBlockColors: 1 } }, '/audit/maxBlockColors'],
  [{ audit: { maxConfettiRatio: 1.1 } }, '/audit/maxConfettiRatio'],
  [{ audit: { maxGroundLuminanceSpread: 0.9 } }, '/audit/maxGroundLuminanceSpread'],
  [{ audit: { maxGroundLuminanceSpread: 5.5 } }, '/audit/maxGroundLuminanceSpread'],
  [{ audit: { maxTileNoiseRate: -0.05 } }, '/audit/maxTileNoiseRate'],
  [{ world: { unknownKey: 1 } }, '/world/unknownKey'],
  [{ world: { floraDensity: -0.1 } }, '/world/floraDensity'],
  [{ world: { floraDensity: 2.1 } }, '/world/floraDensity'],
  [{ world: { floraDensity: Number.NaN } }, '/world/floraDensity'],
  [{ world: { aoStrength: -0.01 } }, '/world/aoStrength'],
  [{ world: { aoStrength: 1.01 } }, '/world/aoStrength'],
  [{ world: { aoStrength: 'high' } }, '/world/aoStrength'],
];
for (const [layer, ptr] of invalidLayers) {
  assert.throws(
    () => validateSettingsLayer(layer, 'test'),
    (e: unknown) =>
      e instanceof SettingsInputError && e.code === 'settings.invalid' && e.pointer === ptr,
    `expected SettingsInputError at ${ptr}`,
  );
}

// 4. Workspace .ashfoxworkspace settings parsing & /settings/... pointer error wrapping.
const makeWorkspaceJson = (settings: unknown): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'settings-test',
    packages: [
      {
        name: 'app',
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: 'tile', path: 'tile.ashfox' }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'build' },
    exports: [],
    ...(settings !== undefined ? { settings } : {}),
  });

const parsedWs = readDirectoryWorkspace(makeWorkspaceJson(wsLayer));
assert.equal(parsedWs.settings?.blocks?.tilePx, 64);
assert.equal(parsedWs.settings?.water?.waveHeight, 1.5);
assert.ok(Object.isFrozen(parsedWs.settings));

for (const [badSettings, ptr] of [
  [{ blocks: { badKey: true } }, '/settings/blocks/badKey'],
  [{ water: { style: 'voxel_block' } }, '/settings/water/style'],
  [{ audit: { maxTileNoiseRate: 2 } }, '/settings/audit/maxTileNoiseRate'],
] as const) {
  assert.throws(
    () => readDirectoryWorkspace(makeWorkspaceJson(badSettings)),
    (e: unknown) =>
      e instanceof SpriteInputError &&
      e.detail.code === 'workspace.config' &&
      e.detail.pointer === ptr,
    `expected workspace.config at ${ptr}`,
  );
}

// 5. Eye-comfort tile style audit gates honor injected settings overrides.
const makeSurface = (
  colorAt: (x: number, y: number) => readonly [number, number, number],
): TileStyleSurface => {
  const n = 32;
  const rgba = new Uint8Array(n * n * 4);
  const height = new Float32Array(n * n);
  const roughness = new Float32Array(n * n);
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const i = y * n + x;
      rgba.set([...colorAt(x, y), 255], i * 4);
      height[i] = 0.3 + 0.4 * (y / (n - 1));
      roughness[i] = 0.6 + 0.2 * (x / (n - 1));
    }
  }
  return { size: n, rgba, height, roughness, regions: Array.from({ length: n * n }, () => 'g') };
};
const tileGate = (surface: TileStyleSurface, gateId: string, settings?: AshfoxSettingsOverride) =>
  evaluateTileStyle(
    {
      id: gateId,
      surface,
      hard: false,
      left: surface,
      right: surface,
      above: surface,
      below: surface,
    },
    settings,
  ).gates.find((g) => g.id === gateId)?.passed;

const ninePalette = Array.from({ length: 9 }, (_, i): readonly [number, number, number] => [
  95 + i * 3,
  130 + i * 3,
  85 + i * 2,
]);
const nineTone = makeSurface((_x, y) => ninePalette[Math.floor((y * 9) / 32)]!);
assert.equal(tileGate(nineTone, 'palette_tones'), false);
assert.equal(tileGate(nineTone, 'palette_tones', { audit: { maxBlockColors: 12 } }), true);

const wideSpread = makeSurface((_x, y) => (y < 16 ? [80, 100, 75] : [135, 165, 125]));
assert.equal(tileGate(wideSpread, 'luminance_spread'), false);
assert.equal(
  tileGate(wideSpread, 'luminance_spread', { audit: { maxGroundLuminanceSpread: 2.5 } }),
  true,
);

const confettiTile = makeSurface((x, y) =>
  x % 2 === 0 && y % 2 === 0 && y < 8 ? [115, 145, 105] : [118, 148, 108],
);
assert.equal(tileGate(confettiTile, 'isolated_pixels'), false);
assert.equal(tileGate(confettiTile, 'isolated_pixels', { audit: { maxConfettiRatio: 0.1 } }), true);

// 6. Sprite audit anti_raw_noise honors settings.audit.maxTileNoiseRate.
const noisyUnit = parseSpriteSource(
  `ashfox 1
sprite noisy_tile {
  export resource a : material { ramp { mode = explicit; colors = [#68707a, #7d8692, #95a0ae]; } }
  export resource b : material { ramp { mode = explicit; colors = [#3e454d, #4c5560, #5b6673]; } }
  profile = tile;
  canvas = (64px, 64px);
  fill base {
    material = a;
    pattern dither { mode = bayer; density = 0.5; to_material = b; }
  }
}`,
  'noisy_tile.ashfox',
);
const { masks, materials, item } = noisyUnit;
const compiled = compileSpriteDocument({ masks, materials, item: item! }, 'noisy_tile.ashfox');
assert.equal(compiled.ok, true);
if (compiled.ok) {
  const tileProduct = compiled.products[0]!;
  const gate = (opts?: Parameters<typeof evaluateSpriteQuality>[1]) =>
    evaluateSpriteQuality(tileProduct, opts).hardGates.find((g) => g.id === 'anti_raw_noise')
      ?.passed;
  assert.equal(gate(), false);
  assert.equal(gate({ settings: { audit: { maxTileNoiseRate: 1.0 } } }), true);
}

// 7. Layer-4 precedence on sprite tile declarations (explicit source value wins over settings).
const tileMod = parseSpriteSource(
  `ashfox 1
module tiles {
  export resource s : material { ramp { mode = auto; base = #6a6e74; preset = stone; } }
  export resource explicit_tile : tile {
    canvas = (64px, 64px);
    normal_strength = 1.25;
      fill base { material = s; pattern solid {} }
  }
  export resource inherited_tile : tile {
    canvas = (64px, 64px);
      fill base { material = s; pattern solid {} }
  }
}`,
  'tiles.ashfox',
);
const explicitTile = tileMod.tiles?.find((t) => t.id === 'explicit_tile');
const inheritedTile = tileMod.tiles?.find((t) => t.id === 'inherited_tile');
assert.ok(explicitTile && inheritedTile);
assert.equal(explicitTile.normalStrength, 1.25);
assert.ok(Number.isFinite(inheritedTile.normalStrength) && inheritedTile.normalStrength > 0);
assert.equal(resolveSettingsValue(explicitTile.normalStrength, merged.blocks.normalStrength), 1.25);
assert.equal(resolveSettingsValue(undefined, merged.blocks.normalStrength), 0.9);

// 8. SETTINGS_DESCRIPTORS registry & mergeSettingsOverrides generic nested merge.
assert.ok(
  SETTINGS_DESCRIPTORS.some(
    (d) =>
      d.path === 'world.village.prop_density' && d.envVar === 'ASHFOX_WORLD_VILLAGE_PROP_DENSITY',
  ),
);
const mergedOverrides = mergeSettingsOverrides(
  { blocks: { tilePx: 32 }, world: { aoStrength: 0.3, village: { prop_density: 0 } } },
  { world: { village: { prop_density: 2 } }, water: { clarity: 0.7 } },
);
assert.deepEqual(mergedOverrides, {
  blocks: { tilePx: 32 },
  water: { clarity: 0.7 },
  world: { village: { prop_density: 2 }, aoStrength: 0.3 },
});

console.log('settings tests ok');
