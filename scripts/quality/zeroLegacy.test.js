'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  RETIRED_FILES,
  duplicateUtilityViolations,
  retiredFileViolations,
  retiredTokenViolations,
  zeroLegacyViolations,
} = require('./zeroLegacy');

const writeFile = (root, relPath, content) => {
  const target = path.join(root, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
};

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-zero-legacy-'));

try {
  // 1. Clean production fixture + negative assertions in tests must pass
  writeFile(
    fixture,
    'packages/internal-contracts/src/index.js',
    'const clamp01 = (v) => v;\nconst compareText = (a, b) => 0;\nconst fnv1a32 = () => 0;\nconst smoothstep = () => 0;\n',
  );
  writeFile(
    fixture,
    'packages/internal-contracts/src/http.js',
    'const escapeHtml = (v) => String(v);\n',
  );
  writeFile(
    fixture,
    'packages/internal-contracts/src/waveform.js',
    'const normalizeWaveformPeaks = () => [];\nconst computeWaveformBars = () => [];\n',
  );
  writeFile(
    fixture,
    'packages/library/sdk/three/core/worldAtmoMath.ts',
    'export const clamp01 = (v: number) => Math.max(0, Math.min(1, v));\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/math/rng.ts',
    'export const createMulberry32 = (seed: number) => () => seed;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/export/world.ts',
    "import { clamp01, fnv1a32 } from '@ashfox/internal-contracts';\nexport const v = clamp01(fnv1a32('a'));\n",
  );
  writeFile(
    fixture,
    'packages/engine-core/tests/world.test.ts',
    "assert.ok(!doc.extensionsUsed?.includes('MSFT_lod'));\nassert.equal(cs.includes('SetPropertyBlock'), false);\n",
  );
  writeFile(
    fixture,
    'packages/library/sdk/three/core/worldPost.ts',
    'export function createAshfoxWorldPost() { return {}; }\n',
  );
  writeFile(
    fixture,
    'packages/library/sdk/unity/core/ManifestAndStream.cs',
    'public sealed class AshfoxRuntime {}\n',
  );
  writeFile(fixture, 'packages/render-core/src/worldLoader.ts', 'export const load = () => 1;\n');
  writeFile(fixture, 'scripts/landing/viewer/scene.js', 'export const initScene = () => {};\n');
  writeFile(fixture, 'packages/library/std/core/sample.ashfox', 'ashfox 1\nmodule sample {}\n');
  writeFile(fixture, 'docs/showcase/assets/worlds/sample.ashfox', 'ashfox 1\nworld sample {}\n');
  // Valid multi-line non-model DSL properties (VFX direction, Sprite amount/colors/base, Sound amount/roughness) must pass
  writeFile(
    fixture,
    'docs/showcase/assets/vfx/valid_dissolve.ashfox',
    'ashfox 1\nvfx valid_dissolve {\n  element arc : slash_arc {\n    dissolve directional_wipe {\n      direction = 90;\n    }\n  }\n}\n',
  );
  writeFile(
    fixture,
    'docs/showcase/assets/sprites/valid_gem.ashfox',
    'ashfox 1\nsprite valid_gem {\n  export material gem {\n    ramp {\n      mode = explicit;\n      base = #6a7078;\n      colors = [#222222, #6a7078, #aaaaaa];\n    }\n  }\n  rect body {\n    grain {\n      amount = 1;\n    }\n  }\n}\n',
  );
  writeFile(
    fixture,
    'docs/showcase/assets/sounds/valid_hit.ashfox',
    'ashfox 1\nsound valid_hit {\n  voice hit : vocal {\n    roughness = raw_curve;\n    drive : tape {\n      amount = 2;\n    }\n  }\n}\n',
  );
  writeFile(fixture, 'docs/language/worlds.md', '# Worlds\nUses canonical `ashfoxTier`.\n');
  writeFile(
    fixture,
    'docs/language/vfx.md',
    '# VFX\n```ashfox\nashfox 1\nvfx wipe {\n  element e : ring {\n    dissolve directional_wipe { direction = 90; }\n  }\n}\n```\n',
  );
  writeFile(fixture, 'docs/skills/ashfox/SKILL.md', '# Ashfox\nUse `buildings { ... }`.\n');

  assert.deepStrictEqual(
    zeroLegacyViolations(fixture),
    [],
    'clean fixture with canonical SSOT imports and test negative assertions must pass',
  );

  // 2. Retired file resurrection must fail
  writeFile(fixture, 'packages/render-core/src/msftLod.ts', 'export const old = 1;\n');
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldBridge.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldArchSynth.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldFloraPaint.ts',
    'export const old = 1;\n',
  );
  const floraDir = 'packages/engine-core/src/export/targets/gltf/world';
  for (const file of [
    'worldFloraGround',
    'worldFloraTall',
    'worldFloraPixels',
    'worldFloraBlooms',
  ]) {
    writeFile(fixture, `${floraDir}/${file}.ts`, 'export const old = 1;\n');
  }
  const lifeFile = 'packages/library/sdk/three/core/life.ts';
  const lifeTokens = ['LIFE_BODIES', 'SEDAN_BOXES', 'TAXI_BOXES', 'VAN_BOXES'];
  writeFile(fixture, lifeFile, lifeTokens.join('\n'));
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldLeafDetail.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldLeafMesh.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldShootTex.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldPropTrees.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldPropLod2.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/compiler/world/village/synthesis.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/textures/procedural/worldAtlasLip.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/textures/procedural/shootAtlas.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/textures/procedural/shootDilation.ts',
    'export const old = 1;\n',
  );
  writeFile(fixture, 'scripts/landing/viewer/lod.js', 'export const old = 1;\n');
  writeFile(fixture, 'packages/library/std/structure/furnish/lighting.ashfox', 'ashfox 1\n');
  writeFile(fixture, 'packages/library/std/structure/furnish/seating.ashfox', 'ashfox 1\n');
  writeFile(fixture, 'packages/library/std/structure/furnish/storage.ashfox', 'ashfox 1\n');
  writeFile(fixture, 'packages/library/std/structure/interior/tavern.ashfox', 'ashfox 1\n');
  writeFile(fixture, 'packages/library/std/structure/interior/workshop.ashfox', 'ashfox 1\n');
  writeFile(fixture, 'packages/library/std/vfx/weapon/tracer.ashfox', 'ashfox 1\n');
  writeFile(
    fixture,
    'packages/engine-core/src/compiler/structure/interior/compoundChild.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/compiler/structure/ops/compound.ts',
    'export const old = 1;\n',
  );
  assert.deepStrictEqual(
    retiredFileViolations(fixture)
      .map((v) => v.file)
      .sort(),
    [
      'packages/engine-core/src/export/targets/gltf/world/worldBridge.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldArchSynth.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldFloraPaint.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldFloraGround.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldFloraTall.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldFloraPixels.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldFloraBlooms.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldLeafDetail.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldLeafMesh.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldShootTex.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldPropTrees.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldPropLod2.ts',
      'packages/engine-core/src/compiler/structure/interior/compoundChild.ts',
      'packages/engine-core/src/compiler/structure/ops/compound.ts',
      'packages/engine-core/src/compiler/world/village/synthesis.ts',
      'packages/engine-core/src/textures/procedural/worldAtlasLip.ts',
      'packages/engine-core/src/textures/procedural/shootAtlas.ts',
      'packages/engine-core/src/textures/procedural/shootDilation.ts',
      'packages/render-core/src/msftLod.ts',
      'scripts/landing/viewer/lod.js',
      'packages/library/std/structure/furnish/lighting.ashfox',
      'packages/library/std/structure/furnish/seating.ashfox',
      'packages/library/std/structure/furnish/storage.ashfox',
      'packages/library/std/structure/interior/tavern.ashfox',
      'packages/library/std/structure/interior/workshop.ashfox',
      'packages/library/std/vfx/weapon/tracer.ashfox',
    ].sort(),
  );
  assert.ok(RETIRED_FILES.length >= 49, 'retired file registry covers all deleted legacy modules');
  // 3. Retired legacy tokens in production source, .ashfox, docs/, and docs/skills/ashfox/ must fail
  writeFile(
    fixture,
    'packages/engine-core/src/export/bad.ts',
    "export const ext = 'MSFT_lod';\nconst ior = 'KHR_materials_ior';\nconst lip = 'grass_lip';\nconst hedge = 'emitRecessedHedgeCoreFace';\nconst tri = 'computeCellHullUv';\nconst pal = ROAD_BLOCK_PALETTES;\nconst sb = 'synthBuildings';\ntype S = WorldCompiledSynthBuilding;\nconst vf = [drawArchBlade, drawTaperedStroke, drawLeafBlade, drawFernFrond, drawBlossom, paintFallenLog, paintMossyBoulder, 'fallen_log', 'mossy_boulder', SUB_SLOTS, computeCellQuadUv, floraCellQuad, BLOOM_PIXEL_SPRITES, FOLIAGE_PIXEL_SPRITES, PixelSprite16, parseTopPlaceStmt, parsePlacementStmt, 'glass_color'];\nconst wsC = ['world_foliage_mask', 'leaf_core', 'baseColorPngBase64', 'metallicRoughnessPngBase64', 'normalPngBase64', 'pbrChannel', 'atlasMode', 'LEGACY_MARKER', 'STRUCTURE_SHELL_MESH_RE', 'emitTaperedBranch', 'emitArchingShoot', 'emitDualWoundShootQuad', 'emitCrossedBoughFans', 'buildSpeciesFoliageMeshes', 'buildShootAtlasPngs', 'shootQuadrantUvRect', 'CHUNK_SHOOT_TEXTURE_INDICES', 'shoot_base', 'shoot_mr', 'shoot_normal'];\n",
  );
  writeFile(
    fixture,
    'packages/library/std/core/bad.ashfox',
    'ashfox 1\n// prop_bark_top grass_lip moss_lip snow_lip\n',
  );
  writeFile(
    fixture,
    'docs/showcase/assets/worlds/bad.ashfox',
    'ashfox 1\n// MSFT_screencoverage KHR_materials_ior\n',
  );
  writeFile(fixture, 'docs/language/bad.md', 'Legacy `MSFT_lod` and `KHR_materials_ior`.\n');
  writeFile(
    fixture,
    'docs/skills/ashfox/SKILL.md',
    'Legacy `MSFT_lod` and `world_foliage_mask`.\n',
  );
  writeFile(
    fixture,
    'packages/library/sdk/three/core/worldPost.ts',
    'export const post = new EffectComposer(renderer);\n',
  );
  writeFile(
    fixture,
    'packages/render-core/src/worldLoader.ts',
    'const pass = new UnrealBloomPass();\n',
  );
  writeFile(
    fixture,
    'packages/library/sdk/unity/core/ManifestAndStream.cs',
    'renderer.SetPropertyBlock(mpb);\nrenderer.GetPropertyBlock(mpb);\n',
  );
  writeFile(
    fixture,
    'docs/showcase/assets/structures/bad.ashfox',
    'ashfox 1\nstructure bad {\n  furnish hall { hang { block = oak; } }\n}\n// TavernBar HearthDining SmithyBay AlchemyStation BenchRow FeastTable HearthBench ChestRack PantryShelf CryptChamber BossVault CornerHall CrossHall BossGate\n',
  );
  writeFile(
    fixture,
    'docs/showcase/assets/sprites/bad.ashfox',
    'ashfox 1\nsprite bad {\n  round_rect body {}\n  chamfer_box trim {}\n  use {}\n}\n',
  );
  writeFile(
    fixture,
    'docs/showcase/assets/models/bad_model_props.ashfox',
    'ashfox 1\nmodel bad_model {\n  amount = 1;\n  colors = [#111111];\n  direction = 90;\n}\n',
  );
  writeFile(
    fixture,
    'scripts/landing/viewer/bad.js',
    'const x = [decodeBase64Glb, prepareAshfoxScene, preserveIndividualFiles, fallbackQuatDecimate, writeSpecimenCardSvg, applyInitialLod0, LOD_TIER_RE, UNDERSCORE_VARIANT_RE, extractWorldVistaMeta, previewHref, renderTranslationNotice];\n',
  );
  writeFile(
    fixture,
    'docs/showcase/assets/sounds/bad.ashfox',
    'ashfox 1\nsound bad {\n  voice a : modal_plate {}\n  voice b : aero_whoosh {}\n  voice c : impulse_burst {}\n  fn helper() {}\n}\n',
  );
  writeFile(
    fixture,
    'docs/language/structures.md',
    '# Structures\nUse `compound_place` or `fn build()`.\n',
  );
  writeFile(fixture, 'docs/language/worlds.md', '# Worlds\nmacro spawn() {}\n');
  writeFile(fixture, 'docs/showcase/assets/models/old.ashfox', 'environment = evening;');
  writeFile(fixture, 'apps/cli/src/old.ts', "type Retired = ViewOptions['environment'];");
  const allTokenAndContractViolations = retiredTokenViolations(fixture);
  assert.equal(allTokenAndContractViolations.filter((v) => v.kind === 'retired-capture').length, 2);
  const tokenFindings = allTokenAndContractViolations
    .filter((v) => v.kind === 'retired-token')
    .map((v) => `${v.file}:${v.token}`);
  for (const token of lifeTokens) assert.ok(tokenFindings.includes(`${lifeFile}:${token}`));
  for (const token of ['BLOOM_PIXEL_SPRITES', 'FOLIAGE_PIXEL_SPRITES', 'PixelSprite16']) {
    assert.ok(tokenFindings.some((entry) => entry.endsWith(`:${token}`)));
  }
  assert.ok(tokenFindings.includes('docs/language/bad.md:MSFT_lod'));
  assert.ok(tokenFindings.includes('docs/language/structures.md:compound_place'));
  assert.ok(tokenFindings.includes('scripts/landing/viewer/bad.js:decodeBase64Glb'));
  assert.ok(tokenFindings.includes('scripts/landing/viewer/bad.js:writeSpecimenCardSvg'));
  assert.ok(tokenFindings.includes('scripts/landing/viewer/bad.js:previewHref'));
  assert.ok(tokenFindings.includes('docs/showcase/assets/sounds/bad.ashfox:modal_plate'));
  assert.ok(tokenFindings.includes('docs/showcase/assets/sounds/bad.ashfox:aero_whoosh'));
  assert.ok(tokenFindings.includes('docs/showcase/assets/sounds/bad.ashfox:impulse_burst'));
  assert.ok(tokenFindings.includes('docs/showcase/assets/sprites/bad.ashfox:round_rect'));
  assert.ok(tokenFindings.includes('docs/showcase/assets/sprites/bad.ashfox:chamfer_box'));
  // Non-model exemption holes are permanently closed across K >= 2 non-model domains,
  // while model-only property rules still reject retired syntax on model files.
  const syntaxFiles = new Set(
    allTokenAndContractViolations.filter((v) => v.kind === 'retired-syntax').map((v) => v.file),
  );
  assert.ok(syntaxFiles.has('docs/language/structures.md'));
  assert.ok(syntaxFiles.has('docs/language/worlds.md'));
  assert.ok(syntaxFiles.has('docs/showcase/assets/sounds/bad.ashfox'));
  assert.ok(syntaxFiles.has('docs/showcase/assets/structures/bad.ashfox'));
  assert.ok(syntaxFiles.has('docs/showcase/assets/sprites/bad.ashfox'));
  assert.ok(syntaxFiles.has('docs/showcase/assets/models/bad_model_props.ashfox'));
  // Valid non-model files with direction=/amount=/colors=/base=/roughness= must never trip
  assert.equal(syntaxFiles.has('docs/showcase/assets/vfx/valid_dissolve.ashfox'), false);
  assert.equal(syntaxFiles.has('docs/showcase/assets/sprites/valid_gem.ashfox'), false);
  assert.equal(syntaxFiles.has('docs/showcase/assets/sounds/valid_hit.ashfox'), false);
  assert.equal(syntaxFiles.has('docs/language/vfx.md'), false);

  // 4. Duplicate utility declarations across K >= 2 production scopes (packages, apps, scripts, three sdk) must fail
  writeFile(
    fixture,
    'packages/engine-core/src/export/dup.ts',
    [
      'const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);',
      'function fnv1a32(s: string) { return s.length; }',
      'export const mulberry32 = (seed: number) => () => seed;',
    ].join('\n'),
  );
  writeFile(
    fixture,
    'apps/cli/src/dup.ts',
    'const compareText = (a: string, b: string) => (a < b ? -1 : 1);\n',
  );
  writeFile(
    fixture,
    'scripts/quality/dupWalker.js',
    'const sourceFiles = () => [];\nconst escapeHtml = (v) => String(v);\n',
  );
  writeFile(
    fixture,
    'packages/library/sdk/three/core/dupMath.ts',
    'const clamp01 = (v: number) => v;\n',
  );
  assert.deepStrictEqual(
    duplicateUtilityViolations(fixture).map((v) => `${v.file}:${v.line}:${v.name}`),
    [
      'apps/cli/src/dup.ts:1:compareText',
      'packages/engine-core/src/export/dup.ts:1:clamp01',
      'packages/engine-core/src/export/dup.ts:2:fnv1a32',
      'packages/engine-core/src/export/dup.ts:3:mulberry32',
      'packages/library/sdk/three/core/dupMath.ts:1:clamp01',
      'scripts/quality/dupWalker.js:1:sourceFiles',
      'scripts/quality/dupWalker.js:2:escapeHtml',
    ],
  );
  assert.ok(zeroLegacyViolations(fixture).length > 0);

  // 5. #344 procedural tree generators stay deleted: files and their stamper symbols both fail.
  const treeFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-zero-legacy-trees-'));
  try {
    const worldDir = 'packages/engine-core/src/export/targets/gltf/world';
    writeFile(treeFixture, `${worldDir}/worldTreeBlocks.ts`, 'export const old = 1;\n');
    writeFile(treeFixture, `${worldDir}/worldTreeCrowns.ts`, 'export const old = 1;\n');
    writeFile(
      treeFixture,
      `${worldDir}/worldRevived.ts`,
      'stampOakSolid(); stampConiferLeaves(); stampWorldTreeBlocks(); const m = TREE_CHUNK_MARGIN_M;\n',
    );
    assert.deepStrictEqual(
      retiredFileViolations(treeFixture).map((v) => v.file),
      [`${worldDir}/worldTreeBlocks.ts`, `${worldDir}/worldTreeCrowns.ts`],
    );
    const treeTokens = retiredTokenViolations(treeFixture).map((v) => v.token);
    for (const token of [
      'stampOakSolid',
      'stampConiferLeaves',
      'stampWorldTreeBlocks',
      'TREE_CHUNK_MARGIN_M',
    ]) {
      assert.ok(treeTokens.includes(token), `retired tree token ${token} is rejected`);
    }
  } finally {
    fs.rmSync(treeFixture, { recursive: true, force: true });
  }

  // 5b. #376 procedural natural props, forts and bridges stay deleted: files and symbols fail.
  const kitFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-zero-legacy-kits-'));
  try {
    const worldDir = 'packages/engine-core/src/export/targets/gltf/world';
    const retired = [
      `${worldDir}/worldNaturalProps.ts`,
      `${worldDir}/worldPropShapes.ts`,
      `${worldDir}/worldArchFort.ts`,
      'packages/engine-core/src/compiler/world/bridgeBlocks.ts',
    ];
    for (const file of retired) writeFile(kitFixture, file, 'export const old = 1;\n');
    writeFile(
      kitFixture,
      `${worldDir}/worldRevived.ts`,
      'stampFortTowerOrGate(); buildBridgeVoxelBlocks(); stampBoulderSolid(); classifyPropAsset();\n',
    );
    assert.deepStrictEqual(
      retiredFileViolations(kitFixture)
        .map((v) => v.file)
        .sort(),
      [...retired].sort(),
    );
    const kitTokens = retiredTokenViolations(kitFixture).map((v) => v.token);
    for (const token of [
      'stampFortTowerOrGate',
      'buildBridgeVoxelBlocks',
      'stampBoulderSolid',
      'classifyPropAsset',
    ]) {
      assert.ok(kitTokens.includes(token), `retired #376 token ${token} is rejected`);
    }
  } finally {
    fs.rmSync(kitFixture, { recursive: true, force: true });
  }

  // 6. #345 village tree aliases and the micro-voxel street tree prop stay deleted, in code and
  //    in authored `.ashfox` sources, while the catalog species ids stay legal.
  const aliasFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-zero-legacy-aliases-'));
  try {
    writeFile(
      aliasFixture,
      'packages/engine-core/src/compiler/world/village/revived.ts',
      "const t = ['oak_tree', 'grand_linden_tree']; buildStreetTreeGrate(); m.assetAliases;\n" +
        "const ok = ['english_oak', 'orchard_tree', 'urban_street_tree'];\n",
    );
    writeFile(
      aliasFixture,
      'docs/showcase/assets/worlds/revived.ashfox',
      'poi p { asset = pear_tree; }\npoi q { asset = street_tree_grate; }\n',
    );
    const found = retiredTokenViolations(aliasFixture).map((v) => v.token);
    assert.deepStrictEqual(
      [...found].sort(),
      [
        'assetAliases',
        'buildStreetTreeGrate',
        'grand_linden_tree',
        'oak_tree',
        'pear_tree',
        'street_tree_grate',
      ],
      'retired village tree tokens are rejected and catalog species ids are not',
    );
  } finally {
    fs.rmSync(aliasFixture, { recursive: true, force: true });
  }
  // 7. #373 TS voxel-prop builders stay deleted: files and retired symbols fail.
  const propFixture = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-zero-legacy-props-'));
  try {
    const wDir = 'packages/engine-core/src/export/targets/gltf/world';
    const files =
      'worldPoiProps worldVillageProps worldModernProps worldAlleyProps worldCraftProps worldYardProps worldPropKit worldPropVoxels worldPropGrid'
        .split(' ')
        .map((f) => `${wDir}/${f}.ts`);
    for (const f of files) writeFile(propFixture, f, 'export const old = 1;\n');
    const syms =
      'buildProceduralPropBundle buildWorldPropGrid PROP_BUILDERS meshVoxelGrid VoxelGrid PropBox'.split(
        ' ',
      );
    writeFile(propFixture, `${wDir}/revivedProps.ts`, `${syms.join('(); ')}();\n`);
    assert.deepStrictEqual(
      retiredFileViolations(propFixture)
        .map((v) => v.file)
        .sort(),
      [...files].sort(),
    );
    const foundSyms = retiredTokenViolations(propFixture).map((v) => v.token);
    for (const s of syms) assert.ok(foundSyms.includes(s), `retired #373 token ${s} is rejected`);
  } finally {
    fs.rmSync(propFixture, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

console.log('ashfox zero-legacy fixture tests ok');
