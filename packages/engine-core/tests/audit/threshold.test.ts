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
import { makeDirectoryConfig } from '../project/harness';
import { loadStdLibsCached } from '../support/stdlibs';
import { compileDirModel, minimalRootRig } from './harness';

const compileModel = (y: number, extra = '', joint = '', z = -8, mixed = false) => {
  const rig = joint ? 'b.BipedRig' : 'R';
  const source = `ashfox 1
model threshold_block {
  import "std/model/grain" as grains;
  import "std/core/palette/ramps" as paints;
  ${extra}
  ${joint ? 'import "std/model/rig/biped" as b;' : minimalRootRig()}
  resource Skin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; }
  surface stone: Skin {
    material = opaque;
    texture atlas {
      atlas = (64px, 64px); density = 1; background = base; background_alpha = 255;
      palette { base = ramp(#7c828a, paints.cool); trim = (#3f444c, #5f6670, #c2c8d1); }
      chart body { layout = box; fill = base; grain = grains.clustered; pattern border { paint = trim; width = 1px; edges = top; } }
      grain grains.clustered { seed = 101; }
    }
  }
  component Body {
    requires rig skel: ${rig}; requires surface skin: Skin; bind bone root to skel.${joint || 'root'};
    ${mixed ? 'bind bone foot to skel.left_foot;' : ''}
    geometry {
      ${mixed ? 'bone foot { cube boot { at = (-30u,0u,-40u); size = (16u,16u,16u); surface = skin.body; } }' : ''}
      bone root { cube body { at = (-8u, ${y}u, ${z}u); size = (16u, 16u, 16u); surface = skin.body; } }
    }
  }
  settings { density = 16; forward = north; profile = ${joint ? 'prop' : 'block'}; }
  skeleton = ${joint ? 'b.BipedSkeleton' : 'S'};
  use body : Body { skel = ${rig}; skin = stone; }
}`;
  return compileDirModel(source, {
    name: 'audit-threshold',
    entryName: 'threshold_block',
  });
};

for (const [joint, z, passes, extra] of [
  ['left_foot', -8, true],
  ['right_forearm', -8, true],
  ['weapon', -17, true],
  ['weapon', 0, false],
  ['weapon', 0, false, 'mixed'],
  ['weapon', -17, true, 'mixed'],
  ['chest', 0, false, 'anchor'],
] as const) {
  const anchor =
    'import "std/core/hook/combat" as c; anchor grip : c.WeaponGripAnchor { at = (0u,0u,0u); facing = south; hand = main; }';
  const product = compileModel(3, extra === 'anchor' ? anchor : '', joint, z, extra === 'mixed');
  const gates = evaluateAssetQuality(product).hardGates;
  assert.equal(gates.find((g) => g.id === 'handheld_grip_alignment')?.passed, passes, joint);
  assert.equal(gates.find((g) => g.id === 'ground_contact')?.passed, true, joint);
}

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
  assert.deepEqual(evaluateSpriteQuality(sprite, { settings: DEFAULT_ASHFOX_SETTINGS }), audit);
  assert.equal(
    evaluateSpriteQuality(sprite, { settings: { audit: { spriteColorLimit: 2 } } }).passed,
    true,
  );
  assert.deepEqual([audit.colors, audit.passed, audit.diagnostics.length], [2, true, 0]);
  assert.equal(
    evaluateSpriteQuality(sprite, { settings: { audit: { spriteColorLimit: 1 } } }).passed,
    false,
  );
}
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
      import "std/core/palette/ramps" as tones;
      export design ink : surface_texture { size = 16px; seed = 7; profile = tones.warm; ramp = [#d9855a];
        layers = [{ kernel = fbm; scale = 4; }]; roughness = { base = 0.9; }; metallic = 1; }
      export design face : surface { texture = ink; tiles = [sample]; flags = { architecture = true; };
        contact = ${name === 'iron' ? 'metal' : 'wood'};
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
    assert.equal(texture.pbr!.pomDepthM, 0);
    const iron = product.entry.entryName === 'iron';
    assert.deepEqual([roughness, metallic], iron ? [204, Math.round(metal * 255)] : [51, 0]);
  }
}

const hues = loadStdLibsCached().get('std/core/palette/ramps')!;
const spriteConfig = makeDirectoryConfig({
  name: 'tones',
  root: 'assets/sprites',
  entries: names.map((name) => ({ name, path: name + '.ashfox' })),
  modules: names.map((name) => ({
    subpath: './' + name + '_colors',
    path: name + '_colors.ashfox',
  })),
});
for (const drop of [0.32, 0.6]) {
  const result = compileDirectoryWorkspace(
    spriteConfig,
    names.flatMap((name) => [
      {
        path: `assets/sprites/${name}_colors.ashfox`,
        source: hues
          .replace('module ramps', 'module ' + name + '_colors')
          .replace('shadow_drop = 0.32;', 'shadow_drop = ' + (name === 'iron' ? drop : 0.32) + ';'),
      },
      {
        path: `assets/sprites/${name}.ashfox`,
        source: `ashfox 1 sprite ${name} {
      import "./${name}_colors.ashfox" as ${name}_palette; profile = icon; canvas = (16px,16px);
      export resource ink : material { profile = ${name}_palette.warm; ramp = [#88aabb]; }
      fill tile { material = ink; tone = 0; } }`,
      },
    ]),
    loadStdLibsCached(),
  );
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  assert.equal(result.products.length, names.length);
  for (const product of result.products) {
    assert.ok(product.kind === 'sprite');
    const shadow = decodePngBytesRgba(product.sprite.png)!.rgba.slice(0, 3);
    assert.deepEqual(
      [...shadow],
      product.entry.entryName === 'iron' && drop === 0.6 ? [28, 45, 58] : [81, 99, 113],
    );
  }
}

const topPreviewSprite = parseSpriteSource(
  `ashfox 1\nsprite demo { preview inspect { sheet = inspect; } }`,
  'preview.ashfox',
);
assert.equal(topPreviewSprite.previews.length, 1);
assert.equal(topPreviewSprite.previews[0]?.name, 'inspect');

console.log('sprite and model audit threshold boundaries ok');
