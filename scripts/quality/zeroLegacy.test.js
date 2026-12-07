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
    'library/sdk/three/v185/worldPost.ts',
    'export function createAshfoxWorldPost() { return {}; }\n',
  );
  writeFile(
    fixture,
    'library/sdk/unity/v6/AshfoxRuntime.cs',
    'public sealed class AshfoxRuntime {}\n',
  );
  writeFile(fixture, 'packages/render-core/src/worldLoader.ts', 'export const load = () => 1;\n');
  writeFile(fixture, 'scripts/landing/viewer/scene.js', 'export const initScene = () => {};\n');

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
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldFloraGround.ts',
    'export const old = 1;\n',
  );
  writeFile(
    fixture,
    'packages/engine-core/src/export/targets/gltf/world/worldFloraTall.ts',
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
  writeFile(fixture, 'scripts/landing/viewer/lod.js', 'export const old = 1;\n');
  writeFile(fixture, 'library/std/structure/interior/tavern.ashfox', 'ashfox 1\n');
  writeFile(fixture, 'library/std/structure/interior/workshop.ashfox', 'ashfox 1\n');
  writeFile(fixture, 'library/std/structure/furnish/seating.ashfox', 'ashfox 1\n');
  assert.deepStrictEqual(
    retiredFileViolations(fixture).map((v) => v.file),
    [
      'packages/engine-core/src/export/targets/gltf/world/worldBridge.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldArchSynth.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldFloraPaint.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldFloraGround.ts',
      'packages/engine-core/src/export/targets/gltf/world/worldFloraTall.ts',
      'packages/engine-core/src/compiler/world/village/synthesis.ts',
      'packages/engine-core/src/textures/procedural/worldAtlasLip.ts',
      'packages/render-core/src/msftLod.ts',
      'scripts/landing/viewer/lod.js',
      'library/std/structure/interior/tavern.ashfox',
      'library/std/structure/interior/workshop.ashfox',
      'library/std/structure/furnish/seating.ashfox',
    ],
  );
  assert.ok(RETIRED_FILES.length >= 35, 'retired file registry covers all deleted legacy modules');

  // 3. Retired legacy tokens in production source must fail
  writeFile(
    fixture,
    'packages/engine-core/src/export/bad.ts',
    "export const ext = 'MSFT_lod';\nconst ior = 'KHR_materials_ior';\nconst lip = 'grass_lip';\nconst hedge = 'emitRecessedHedgeCoreFace';\nconst tri = 'computeCellHullUv';\nconst pal = ROAD_BLOCK_PALETTES;\nconst sb = 'synthBuildings';\ntype S = WorldCompiledSynthBuilding;\nconst vf = [drawArchBlade, drawTaperedStroke, drawLeafBlade, drawFernFrond, drawBlossom, paintFallenLog, paintMossyBoulder, 'fallen_log', 'mossy_boulder', SUB_SLOTS, computeCellQuadUv, floraCellQuad, parseTopPlaceStmt, parsePlacementStmt, 'glass_color'];\n",
  );
  writeFile(
    fixture,
    'library/sdk/three/v185/worldPost.ts',
    'export const post = new EffectComposer(renderer);\n',
  );
  writeFile(
    fixture,
    'packages/render-core/src/worldLoader.ts',
    'const pass = new UnrealBloomPass();\n',
  );
  writeFile(
    fixture,
    'library/sdk/unity/v6/AshfoxRuntime.cs',
    'renderer.SetPropertyBlock(mpb);\nrenderer.GetPropertyBlock(mpb);\n',
  );
  writeFile(
    fixture,
    'showcase/assets/structures/bad.ashfox',
    'ashfox 1\n// TavernBar HearthDining SmithyBay AlchemyStation BenchRow FeastTable HearthBench ChestRack PantryShelf CryptChamber BossVault CornerHall CrossHall BossGate\n',
  );
  const tokenFindings = retiredTokenViolations(fixture).map((v) => `${v.file}:${v.token}`);
  assert.deepStrictEqual(tokenFindings, [
    'library/sdk/three/v185/worldPost.ts:EffectComposer',
    'library/sdk/unity/v6/AshfoxRuntime.cs:SetPropertyBlock',
    'library/sdk/unity/v6/AshfoxRuntime.cs:GetPropertyBlock',
    'packages/engine-core/src/export/bad.ts:MSFT_lod',
    'packages/engine-core/src/export/bad.ts:KHR_materials_ior',
    'packages/engine-core/src/export/bad.ts:grass_lip',
    'packages/engine-core/src/export/bad.ts:emitRecessedHedgeCoreFace',
    'packages/engine-core/src/export/bad.ts:computeCellHullUv',
    'packages/engine-core/src/export/bad.ts:ROAD_BLOCK_PALETTES',
    'packages/engine-core/src/export/bad.ts:synthBuildings',
    'packages/engine-core/src/export/bad.ts:WorldCompiledSynthBuilding',
    'packages/engine-core/src/export/bad.ts:drawArchBlade',
    'packages/engine-core/src/export/bad.ts:drawTaperedStroke',
    'packages/engine-core/src/export/bad.ts:drawLeafBlade',
    'packages/engine-core/src/export/bad.ts:drawFernFrond',
    'packages/engine-core/src/export/bad.ts:drawBlossom',
    'packages/engine-core/src/export/bad.ts:paintFallenLog',
    'packages/engine-core/src/export/bad.ts:paintMossyBoulder',
    'packages/engine-core/src/export/bad.ts:fallen_log',
    'packages/engine-core/src/export/bad.ts:mossy_boulder',
    'packages/engine-core/src/export/bad.ts:SUB_SLOTS',
    'packages/engine-core/src/export/bad.ts:computeCellQuadUv',
    'packages/engine-core/src/export/bad.ts:floraCellQuad',
    'packages/engine-core/src/export/bad.ts:parseTopPlaceStmt',
    'packages/engine-core/src/export/bad.ts:parsePlacementStmt',
    'packages/engine-core/src/export/bad.ts:glass_color',
    'packages/render-core/src/worldLoader.ts:UnrealBloomPass',
    'showcase/assets/structures/bad.ashfox:TavernBar',
    'showcase/assets/structures/bad.ashfox:HearthDining',
    'showcase/assets/structures/bad.ashfox:SmithyBay',
    'showcase/assets/structures/bad.ashfox:AlchemyStation',
    'showcase/assets/structures/bad.ashfox:BenchRow',
    'showcase/assets/structures/bad.ashfox:FeastTable',
    'showcase/assets/structures/bad.ashfox:HearthBench',
    'showcase/assets/structures/bad.ashfox:ChestRack',
    'showcase/assets/structures/bad.ashfox:PantryShelf',
    'showcase/assets/structures/bad.ashfox:CryptChamber',
    'showcase/assets/structures/bad.ashfox:BossVault',
    'showcase/assets/structures/bad.ashfox:CornerHall',
    'showcase/assets/structures/bad.ashfox:CrossHall',
    'showcase/assets/structures/bad.ashfox:BossGate',
  ]);

  // 4. Duplicate clamp01 / fnv1a32 / mulberry32 declarations in engine-core/src must fail
  writeFile(
    fixture,
    'packages/engine-core/src/export/dup.ts',
    [
      'const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);',
      'function fnv1a32(s: string) { return s.length; }',
      'export const mulberry32 = (seed: number) => () => seed;',
    ].join('\n'),
  );
  assert.deepStrictEqual(
    duplicateUtilityViolations(fixture).map((v) => `${v.file}:${v.line}:${v.name}`),
    [
      'packages/engine-core/src/export/dup.ts:1:clamp01',
      'packages/engine-core/src/export/dup.ts:2:fnv1a32',
      'packages/engine-core/src/export/dup.ts:3:mulberry32',
    ],
  );
  assert.ok(zeroLegacyViolations(fixture).length > 0);
} finally {
  fs.rmSync(fixture, { recursive: true, force: true });
}

console.log('ashfox zero-legacy fixture tests ok');
