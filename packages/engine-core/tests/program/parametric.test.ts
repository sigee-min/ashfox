import assert from 'node:assert/strict';
import {
  parseSpriteSource,
  parseStructureSource,
  parseVfxSource,
  type CubeNode,
  type SceneNode,
} from '../../src';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { elaborateModelVariants } from '../../src/project/program/asset/variants';
import { parseAshfoxProgram } from '../../src/project/program/syntax/blockParser';
import { compileDirectoryWorkspace } from '../support/camera';
import { workspaceJson } from './asset/fixture';

const pkg = (
  name: string,
  root: string,
  entries: readonly { name: string; path: string }[],
  modules: readonly { subpath: string; path: string }[] = [],
  dependencies: readonly { name: string }[] = [],
) => ({
  name,
  root,
  manifest: { format: 'ashfox-package', version: 1, entries, modules, dependencies },
});

const compileSingleModelWs = (kitSource: string, modelSource: string, entryName = 'hero') =>
  compileDirectoryWorkspace(
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'parametric_test',
      packages: [
        pkg(
          'test_pkg',
          'assets/models',
          [{ name: entryName, path: `${entryName}.ashfox` }],
          [],
          [{ name: 'shared' }],
        ),
        pkg('shared', 'assets/module', [], [{ subpath: './kit', path: 'kit.ashfox' }]),
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [],
    }),
    [
      { path: 'assets/module/kit.ashfox', source: kitSource },
      { path: `assets/models/${entryName}.ashfox`, source: modelSource },
    ],
  );

const nodeList = (nodes: Readonly<Record<string, SceneNode>>): readonly SceneNode[] =>
  Object.values(nodes);
const cubeBounds = (cube: CubeNode) =>
  cube.geometryMode === 'axis-box'
    ? cube.bounds
    : { from: cube.orientedBox.unrotatedFrom, to: cube.orientedBox.unrotatedTo };
const cubeHeight = (n: SceneNode | undefined): number | null =>
  n?.kind === 'cube' ? cubeBounds(n).to[1] - cubeBounds(n).from[1] : null;
const cubeMinY = (n: SceneNode | undefined): number | null =>
  n?.kind === 'cube' ? cubeBounds(n).from[1] : null;

// 1. Parametric components (`param` defaults, overrides, scaling, typo/type/missing errors).
{
  const kitSource = `ashfox 1\nmodule kit {
  export resource UnitRig : rig_contract { handedness = right; joint root { role = root; channels = rotation; } }
  export skeleton UnitSkel : UnitRig { bind root { parent_origin = (0u, 0u, 0u); } }
  export resource BoxSkin : surface_contract { chart shaft { layout = box; coverage = opaque; } chart cap { layout = box; coverage = opaque; } material = opaque; }
  export component Pillar { param height_scale : number = 1.0; param cap_height : unit = 2u; requires rig skeleton : UnitRig; requires surface skin : BoxSkin; bind bone root to skeleton.root; geometry { bone root { cube shaft { at = (-2u, 0u, -2u); size = (4u, 10u * height_scale, 4u); surface = skin.shaft; } cube cap { at = (-3u, 10u * height_scale, -3u); size = (6u, cap_height, 6u); surface = skin.cap; } } } }
}`;
  const modelHeader = `ashfox 1\nmodel hero { import "shared/kit" as kit; settings { density = 16; forward = north; profile = prop; } skeleton = kit.UnitSkel; surface paint : kit.BoxSkin { material = opaque; texture t { density = 1; atlas = (64px, 64px); background = bg; background_alpha = 255; palette { bg = #ffffff; fillc = (#557788, #88aabb, #aaccee); } chart shaft { layout = box; fill = fillc; } chart cap { layout = box; fill = fillc; } } }`;
  const useLine = (args: string) =>
    `${modelHeader}\n  use p : kit.Pillar { ${args} skeleton = kit.UnitRig; skin = paint; }\n}`;

  const defRes = compileSingleModelWs(kitSource, useLine(''));
  assert.ok(defRes.ok, JSON.stringify(defRes));
  const defProd = defRes.products.find((p) => p.kind === 'model')!;
  if (defProd.kind === 'model')
    assert.equal(
      cubeHeight(
        nodeList(defProd.model.scene.nodes).find(
          (n) => n.kind === 'cube' && n.id.includes('shaft'),
        ),
      ),
      10,
    );

  const ovRes = compileSingleModelWs(kitSource, useLine('height_scale = 1.5; cap_height = 4u;'));
  assert.ok(ovRes.ok, JSON.stringify(ovRes));
  const ovProd = ovRes.products.find((p) => p.kind === 'model')!;
  if (ovProd.kind === 'model') {
    const nodes = nodeList(ovProd.model.scene.nodes);
    assert.equal(cubeHeight(nodes.find((n) => n.kind === 'cube' && n.id.includes('shaft'))), 15);
    assert.equal(cubeHeight(nodes.find((n) => n.kind === 'cube' && n.id.includes('cap'))), 4);
  }

  const typoRes = compileSingleModelWs(kitSource, useLine('heigth_scale = 2.0;'));
  assert.ok(
    !typoRes.ok &&
      typoRes.diagnostics
        .find((d) => d.code === 'asset.unknown-parameter')
        ?.message.includes('Did you mean "height_scale"'),
  );
  assert.equal(compileSingleModelWs(kitSource, useLine('height_scale = 5deg;')).ok, false);
  const missRes = compileSingleModelWs(kitSource.replace('= 1.0', ''), useLine(''));
  assert.ok(!missRes.ok && missRes.diagnostics.some((d) => d.code === 'asset.missing-parameter'));
}

// 2. Deterministic static `for i in start..end` unrolling + `${i}` across model/structure/vfx/sprite.
{
  const kitSource = `ashfox 1\nmodule kit { export resource SpineRig : rig_contract { handedness = right; joint root { role = root; channels = rotation; } } export skeleton SpineSkel : SpineRig { bind root { parent_origin = (0u, 0u, 0u); } } export resource SpineSkin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; } export component Stack { requires rig skeleton : SpineRig; requires surface skin : SpineSkin; bind bone root to skeleton.root; geometry { bone root { for i in 0..4 { cube seg_\${i} { at = (-1u, (i * 4)u, -1u); size = (2u, 2u, 2u); surface = skin.body; } } } } } }`;
  const modelSrc = `ashfox 1\nmodel hero { import "shared/kit" as kit; settings { density = 16; forward = north; profile = prop; } skeleton = kit.SpineSkel; surface s : kit.SpineSkin { material = opaque; texture t { density = 1; atlas = (32px, 32px); background = bg; background_alpha = 255; palette { bg = #ffffff; fillc = (#884422, #cc6644, #ee9977); } chart body { layout = box; fill = fillc; } } } use kit.Stack { skeleton = kit.SpineRig; skin = s; } }`;
  const modelRes = compileSingleModelWs(kitSource, modelSrc);
  assert.ok(modelRes.ok, JSON.stringify(modelRes));
  const modelProd = modelRes.products.find((p) => p.kind === 'model')!;
  if (modelProd.kind === 'model') {
    const cubes = nodeList(modelProd.model.scene.nodes).filter(
      (n): n is CubeNode => n.kind === 'cube',
    );
    assert.deepEqual(
      cubes.map((c) => [c.id.slice(c.id.lastIndexOf('seg_')), cubeMinY(c)]),
      [
        ['seg_0', 0],
        ['seg_1', 4],
        ['seg_2', 8],
        ['seg_3', 12],
      ],
    );
  }

  const structUnit = parseStructureSource(
    'ashfox 1\nstructure stepped_tower { size = (16b, 12b, 16b); palette { stone = stone_bricks; } for i in 0..6 { box { from = (0b, (i)b, 0b); to = ((6 - (i / 3) * 2)b, (i)b, 2b); block = stone; } } }',
    'stepped_tower.ashfox',
  );
  assert.equal(structUnit.ops.length, 6);
  const lastBox = structUnit.ops[5]!;
  assert.equal('to' in lastBox && lastBox.to ? lastBox.to[0] : null, 4);
  assert.equal(
    parseAshfoxProgram('ashfox 1\nstructure s { note = "tag_${facing}"; }').diagnostics.length,
    0,
  );

  const vfxSrc = `ashfox 1\nvfx multi_burst { duration = 1.0s; fps = 24; loop = once; palette burst_pal { core = #fff4c2; mid = #ff962a; edge = #cc3311; smoke = #44332a; } palette = burst_pal; for i in 0..2 { element ring_\${i} : slash_arc { time = (0.05 + i * 0.15)s..(0.35 + i * 0.15)s; blend = additive; radius = (4 + i * 2)u..(10 + i * 2)u; arc = -60deg..60deg; texture slash_streak { posterize = 4; bristles = 50%; seed = 7; } scale = 0.8 -> 1.1; alpha = 0.5 -> 1.0 -> 0.0; } emitter spark_\${i} : voxel_burst { time = (0.1 + i * 0.2)s..(0.4 + i * 0.2)s; count = 12 + i * 4; shape = cone(45deg, 2u); particle = shard; speed = 10u..18u; life = 0.25s..0.4s; size_over_life = 1.0u -> 0u; color_over_life = core -> mid -> edge; blend = additive; } } }`;
  const vfxParsed = parseVfxSource(vfxSrc, 'multi_burst.ashfox');
  assert.ok(
    vfxParsed.recipe &&
      vfxParsed.recipe.elements.length === 2 &&
      vfxParsed.recipe.emitters.length === 2,
  );
  assert.ok(
    compileDirectoryWorkspace(
      workspaceJson({
        name: 'vfx_loop',
        pkgName: 'fx',
        entries: [{ name: 'multi_burst', path: 'vfx/multi_burst.ashfox' }],
      }),
      [{ path: 'assets/vfx/multi_burst.ashfox', source: vfxSrc }],
    ).ok,
  );

  const spriteSrc = `ashfox 1\nsprite rune_bars { profile = item; canvas = (128px, 128px); resource gold : material { ramp { mode = auto; base = #ffd24a; preset = metal; } } for i in 0..4 { rect bar_\${i} { at = ((20 + i * 24)px, 24px); size = (14px, (24 + i * 12)px); material = gold; shade { form = round; light = top_left; contrast = 2; } } } outline rim { mode = sel_out; strength = 2; inner_rim = true; } }`;
  assert.ok(parseSpriteSource(spriteSrc, 'rune_bars.ashfox').item);
  const spriteWs = compileDirectoryWorkspace(
    workspaceJson({
      name: 'sprite_loop',
      pkgName: 'sp',
      entries: [{ name: 'rune_bars', path: 'sprites/rune_bars.ashfox' }],
    }),
    [{ path: 'assets/sprites/rune_bars.ashfox', source: spriteSrc }],
  );
  assert.ok(
    spriteWs.ok &&
      spriteWs.products[0]!.kind === 'sprite' &&
      spriteWs.products[0]!.sprite.png.length > 0,
  );
}

// 3. Static `for` fail-closed safety budgets.
for (const [body, code] of [
  [
    'for i in 0..129 { box { from = (0b, 0b, 0b); to = (1b, 1b, 1b); block = a; } }',
    'program.static-for-iter-budget',
  ],
  [
    'for a in 0..1 { for b in 0..1 { for c in 0..1 { for d in 0..1 { box { from = (0b,0b,0b); to = (1b,1b,1b); block = x; } } } } }',
    'program.static-for-depth-budget',
  ],
  [
    'for i in 0..n { box { from = (0b,0b,0b); to = (1b,1b,1b); block = x; } }',
    'program.static-for-non-constant',
  ],
  [
    'for i in 0..4b { box { from = (0b,0b,0b); to = (1b,1b,1b); block = x; } }',
    'program.static-for-non-integer-bound',
  ],
  ['for i in -1..1 { cube b_${i} {} }', 'program.static-for-negative-interpolation'],
  ['for i in 9007199254740992..9007199254740994 {}', 'program.static-for-non-integer-bound'],
] as const) {
  assert.ok(
    parseAshfoxProgram(`ashfox 1\nstructure s { ${body} }`).diagnostics.some(
      (d) => d.code === code,
    ),
    code,
  );
}

// 4. `variant` matrix elaboration, directory compilation, exports, and shared texture dedup.
{
  const moduleSrc = `ashfox 1\nmodule kit { export resource BoxRig : rig_contract { handedness = right; joint root { role = root; channels = rotation; } } export skeleton BoxSkel : BoxRig { bind root { parent_origin = (0u, 0u, 0u); } } export resource BoxSkin : surface_contract { chart body { layout = box; coverage = opaque; } material = opaque; } export component Crate { param scale_h : number = 1.0; requires rig skeleton : BoxRig; requires surface skin : BoxSkin; bind bone root to skeleton.root; geometry { bone root { cube body { at = (-2u, 0u, -2u); size = (4u, 4u * scale_h, 4u); surface = skin.body; } } } } }`;
  const skinSrc = `ashfox 1\nmodule skins { import "./kit.ashfox" as kit; export surface iron_skin : kit.BoxSkin { material = opaque; texture t { density = 1; atlas = (32px, 32px); background = bg; background_alpha = 255; palette { bg = #ffffff; fillc = (#556677, #8a94a6, #bcc6d6); } chart body { layout = box; fill = fillc; } } } }`;
  const variantModelSrc = `ashfox 1\nmodel crate { import "shared/kit" as kit; import "shared/skins" as skins; settings { density = 16; forward = north; profile = prop; } skeleton = kit.BoxSkel; use box_inst : kit.Crate { scale_h = h_scale; skeleton = kit.BoxRig; skin = skins.iron_skin; } variant standard { h_scale = 1.0; } variant tall { h_scale = 1.75; } }`;
  assert.deepEqual(
    elaborateModelVariants(variantModelSrc, 'assets/models/crate.ashfox').map((v) => v.modelId),
    ['crate_standard', 'crate_tall'],
  );
  assert.ok(
    parseAssetSource('ashfox 1\nmodule bad { variant v { a = 1; } }', 'bad.ashfox').diagnostics
      .length > 0,
  );

  const wsCfg = JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'variant_ws',
    packages: [
      pkg(
        'models',
        'assets/models',
        [{ name: 'crate', path: 'crate.ashfox' }],
        [],
        [{ name: 'shared' }],
      ),
      pkg(
        'shared',
        'assets/module',
        [],
        [
          { subpath: './kit', path: 'kit.ashfox' },
          { subpath: './skins', path: 'skins.ashfox' },
        ],
      ),
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: ['standard', 'tall'].map((v) => ({
      name: `crate_${v}`,
      entry: { packageName: 'models', entryName: `crate_${v}` },
      format: 'glb',
      directory: `dist/${v}`,
    })),
  });
  const compiled = compileDirectoryWorkspace(wsCfg, [
    { path: 'assets/module/kit.ashfox', source: moduleSrc },
    { path: 'assets/module/skins.ashfox', source: skinSrc },
    { path: 'assets/models/crate.ashfox', source: variantModelSrc },
  ]);
  assert.ok(compiled.ok, JSON.stringify(compiled));
  if (compiled.ok) {
    const byName = new Map(compiled.products.map((p) => [p.entry.entryName, p]));
    const stdModel = byName.get('crate_standard')!,
      tallModel = byName.get('crate_tall')!;
    assert.ok(stdModel.kind === 'model' && tallModel.kind === 'model');
    assert.equal(
      cubeHeight(nodeList(stdModel.model.scene.nodes).find((n) => n.kind === 'cube')),
      4,
    );
    assert.equal(
      cubeHeight(nodeList(tallModel.model.scene.nodes).find((n) => n.kind === 'cube')),
      7,
    );
    assert.deepEqual(stdModel.model.textures[0], tallModel.model.textures[0]);
  }
}
console.log('parametric components, static for unrolling, and variant elaboration tests ok');
