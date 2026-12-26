import assert from 'node:assert/strict';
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

// Ground contact hard gate + waiver contract + invalid waiver rejection.
const ungrounded = compileModel(2);
assert.equal(evaluateAssetQuality(ungrounded, { threshold: 50 }).grade, 'fail');
const waived = compileModel(2, 'waive ground_contact = "Suspended display";');
assert.equal(evaluateAssetQuality(waived, { threshold: 0 }).passed, true);
for (const bad of ['waive ground_contact = "  ";', 'waive unknown = "x";']) {
  assert.throws(() => compileModel(2, bad), /asset.invalid-waiver/);
}

for (const size of [16, 24, 32, 48, 64]) {
  const parsed = parseSpriteSource(
    `ashfox 1 sprite panel {
 profile = ui_9slice; canvas = (${size}px,16px); slice = (2px,2px,2px,2px);
 export resource ink : material { opacity = 0.82; ramp = [#101323,#3c4976,#7396b2,#fff5ce]; }
 fill field { material = ink; tone = 1; dither = 8; }
}`,
    'panel.ashfox',
  );
  const compiled = compileSpriteDocument({
    item: parsed.item,
    masks: [],
    materials: parsed.materials,
  });
  assert.ok(compiled.ok);
  const sprite = compiled.products[0]!;
  assert.equal(sprite.raster.width, size);
  assert.deepEqual(sprite.frames[0]!.nineSlice, { left: 2, right: 2, top: 2, bottom: 2 });
  assert.equal(decodePngBytesRgba(sprite.png)!.rgba[3], 209);
  const audit = evaluateSpriteQuality(sprite);
  assert.deepEqual([audit.colors, audit.passed, audit.diagnostics.length], [2, true, 0]);
  assert.equal(
    evaluateSpriteQuality(sprite, { settings: { audit: { spriteColorLimit: 1 } } }).passed,
    false,
  );
}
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

const topPreviewSprite = parseSpriteSource(
  `ashfox 1\nsprite demo { preview inspect { sheet = inspect; } }`,
  'preview.ashfox',
);
assert.equal(topPreviewSprite.previews.length, 1);
assert.equal(topPreviewSprite.previews[0]?.name, 'inspect');

console.log('sprite and model audit threshold boundaries ok');
