'use strict';

/**
 * Permanent zero-legacy architectural gate: ensures retired world/render/viewer
 * modules, retired legacy tokens, and duplicate math/hash utilities never return
 * to production source.
 */
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { collectDirectoryFiles, compareText } = require('../shared');
const { getSourceAst } = require('./astCache');

const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

const RETIRED_FILES = Object.freeze([
  ...[
    'worldBridge.ts',
    'worldBridgeArch.ts',
    'worldBridgePart.ts',
    'worldPlinth.ts',
    'worldSettleMesh.ts',
    'worldArchMesh.ts',
    'worldFeatures.ts',
    'worldOverhangs.ts',
    'worldSubMesh.ts',
    'worldSubProps.ts',
    'worldPropShell.ts',
    'worldPropSprigs.ts',
    'worldArchSynth.ts',
    'worldFloraPaint.ts',
    'worldFloraGround.ts',
    'worldFloraTall.ts',
    'worldLeafDetail.ts',
    'worldLeafMesh.ts',
    'worldShootTex.ts',
    'worldPropTrees.ts',
    'worldPropLod2.ts',
  ].map((name) => `packages/engine-core/src/export/targets/gltf/world/${name}`),
  'packages/engine-core/src/compiler/world/village/synthesis.ts',
  'packages/engine-core/src/textures/procedural/leafTile.ts',
  'packages/engine-core/src/textures/procedural/worldAtlasLip.ts',
  'packages/engine-core/src/textures/procedural/shootAtlas.ts',
  'packages/engine-core/src/textures/procedural/shootDilation.ts',
  ...[
    'sceneMaterials.ts',
    'structureRender.ts',
    'vfxRender.ts',
    'msftLod.ts',
    'webglSoftware.ts',
    'worldPost.ts',
    'worldWater.ts',
    'worldWaterPom.ts',
    'worldAtmo.ts',
  ].map((name) => `packages/render-core/src/${name}`),
  ...['msftLod.js', 'lod.js', 'cache.js', 'sharedTextures.js'].map(
    (name) => `scripts/landing/viewer/${name}`,
  ),
  'library/std/structure/interior/tavern.ashfox',
  'library/std/structure/interior/workshop.ashfox',
  'library/std/structure/furnish/seating.ashfox',
]);

const GLOBAL_LEGACY_TOKEN_RE =
  /\b(?:MSFT_lod|MSFT_screencoverage|KHR_materials_ior|fastSoftware|ASHFOX_NO_POM|LIP_INDICES|isLipLayer|prop_bark_top|prop_leaf_birch|prop_leaf_needle|prop_leaf_frond|emitRecessedHedgeCoreFace|grass_lip|moss_lip|snow_lip|computeCellHullUv|computeCellQuadUv|floraCellQuad|ROAD_BLOCK_PALETTES|synthBuildings|WorldCompiledSynthBuilding|WorldSynthArchetype|drawArchBlade|drawTaperedStroke|drawLeafBlade|drawFernFrond|drawBlossom|paintFallenLog|paintMossyBoulder|fallen_log|mossy_boulder|SUB_SLOTS|parseTopPlaceStmt|parsePlacementStmt|glass_color|TavernBar|HearthDining|SmithyBay|AlchemyStation|BenchRow|FeastTable|HearthBench|ChestRack|PantryShelf|CryptChamber|BossVault|CornerHall|CrossHall|BossGate|world_foliage_mask|leaf_core|baseColorPngBase64|metallicRoughnessPngBase64|normalPngBase64|pbrChannel|atlasMode|LEGACY_MARKER|STRUCTURE_SHELL_MESH_RE|emitTaperedBranch|emitArchingShoot|emitDualWoundShootQuad|emitCrossedBoughFans|buildSpeciesFoliageMeshes|buildShootAtlasPngs|shootQuadrantUvRect|CHUNK_SHOOT_TEXTURE_INDICES|shoot_base|shoot_mr|shoot_normal)\b/g;
const THREE_POST_LEGACY_RE = /\b(?:EffectComposer|GTAOPass|UnrealBloomPass)\b/g;
const UNITY_PROPBLOCK_RE = /\b(?:SetPropertyBlock|GetPropertyBlock)\b/g;

const PRODUCTION_CODE_RE = /\.(?:[cm]?js|tsx?|glsl|cs|gd)$/u;
const CONTENT_SCAN_RE = /\.(?:ashfox|md)$/u;
const CONTENT_SCAN_ROOTS = Object.freeze(['library/std', 'showcase', 'docs', 'skills/ashfox']);
const DUPLICATE_UTILITY_NAMES = new Set(['clamp01', 'fnv1a32', 'mulberry32']);

const normalizePath = (value) => value.replace(/\\/g, '/');

const isTestScriptOrSource = (rel) =>
  rel.includes('.test.') ||
  rel.includes('/tests/') ||
  rel.endsWith('Test.mjs') ||
  rel === 'scripts/landing/leaseDom.mjs';

const collectMatchedFiles = (repoRoot, roots, pattern, files) => {
  for (const relRoot of roots) {
    const absRoot = path.join(repoRoot, relRoot);
    if (!fs.existsSync(absRoot)) continue;
    for (const entry of collectDirectoryFiles(absRoot, {
      ignoredDirs: ['dist', 'node_modules'],
    })) {
      const rel = normalizePath(path.relative(repoRoot, entry.fullPath));
      if (!pattern.test(rel) || isTestScriptOrSource(rel)) continue;
      files.push({ abs: entry.fullPath, rel });
    }
  }
};

const productionSourceFiles = (repoRoot) => {
  const codeRoots = [];
  for (const parent of ['packages', 'apps']) {
    const parentAbs = path.join(repoRoot, parent);
    if (!fs.existsSync(parentAbs)) continue;
    for (const entry of fs.readdirSync(parentAbs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcRel = `${parent}/${entry.name}/src`;
      if (fs.existsSync(path.join(repoRoot, srcRel))) codeRoots.push(srcRel);
    }
  }
  codeRoots.push('library/sdk', 'scripts/landing');
  const files = [];
  collectMatchedFiles(repoRoot, codeRoots, PRODUCTION_CODE_RE, files);
  collectMatchedFiles(repoRoot, CONTENT_SCAN_ROOTS, CONTENT_SCAN_RE, files);
  return files.sort((a, b) => compareText(a.rel, b.rel));
};

const scanTokenMatches = (text, rel, pattern, out) => {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(lines[i])) !== null) {
      out.push({
        kind: 'retired-token',
        file: rel,
        line: i + 1,
        token: match[0],
      });
    }
  }
};

const retiredFileViolations = (repoRoot) =>
  RETIRED_FILES.filter((rel) => fs.existsSync(path.join(repoRoot, rel))).map((file) => ({
    kind: 'retired-file',
    file,
  }));

const retiredTokenViolations = (repoRoot) => {
  const findings = [];
  for (const { abs, rel } of productionSourceFiles(repoRoot)) {
    const text = fs.readFileSync(abs, 'utf8');
    scanTokenMatches(text, rel, GLOBAL_LEGACY_TOKEN_RE, findings);
    if (rel.startsWith('library/sdk/three/v185/') || rel.startsWith('packages/render-core/src/')) {
      scanTokenMatches(text, rel, THREE_POST_LEGACY_RE, findings);
    }
    if (rel === 'library/sdk/unity/v6/AshfoxRuntime.cs') {
      scanTokenMatches(text, rel, UNITY_PROPBLOCK_RE, findings);
    }
  }
  return findings;
};

const isFunctionInitializer = (initializer) => {
  let cur = initializer;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur !== undefined && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur));
};

const duplicateUtilityViolations = (repoRoot) => {
  const engineSrc = path.join(repoRoot, 'packages/engine-core/src');
  if (!fs.existsSync(engineSrc)) return [];
  const findings = [];
  for (const entry of collectDirectoryFiles(engineSrc, {
    ignoredDirs: ['dist', 'node_modules'],
  })) {
    const rel = normalizePath(path.relative(repoRoot, entry.fullPath));
    if (!/\.tsx?$/.test(rel) || rel.endsWith('.d.ts')) continue;
    const text = fs.readFileSync(entry.fullPath, 'utf8');
    const ast = getSourceAst(entry.fullPath, text);
    const visit = (node) => {
      if (
        ts.isFunctionDeclaration(node) &&
        node.name &&
        DUPLICATE_UTILITY_NAMES.has(node.name.text)
      ) {
        const pos = ast.getLineAndCharacterOfPosition(node.getStart(ast));
        findings.push({
          kind: 'duplicate-utility',
          file: rel,
          line: pos.line + 1,
          name: node.name.text,
        });
      } else if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        DUPLICATE_UTILITY_NAMES.has(node.name.text) &&
        isFunctionInitializer(node.initializer)
      ) {
        const pos = ast.getLineAndCharacterOfPosition(node.getStart(ast));
        findings.push({
          kind: 'duplicate-utility',
          file: rel,
          line: pos.line + 1,
          name: node.name.text,
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  return findings;
};

/** Runs all zero-legacy checks against `repoRoot` and returns structured violations. */
const zeroLegacyViolations = (repoRoot = DEFAULT_REPO_ROOT) => [
  ...retiredFileViolations(repoRoot),
  ...retiredTokenViolations(repoRoot),
  ...duplicateUtilityViolations(repoRoot),
];

const formatViolation = (entry) => {
  if (entry.kind === 'retired-file') {
    return `zero-legacy: retired legacy file must remain absent: ${entry.file}`;
  }
  if (entry.kind === 'retired-token') {
    return `zero-legacy: retired legacy token "${entry.token}" in ${entry.file}:${entry.line}`;
  }
  return `zero-legacy: duplicate "${entry.name}" declaration in ${entry.file}:${entry.line} (use canonical SSOT)`;
};

const main = () => {
  const violations = zeroLegacyViolations(DEFAULT_REPO_ROOT);
  if (violations.length === 0) {
    console.log(
      `ashfox zero-legacy gate ok: ${RETIRED_FILES.length} retired paths absent, 0 legacy tokens, 0 duplicate utilities`,
    );
    return;
  }
  for (const violation of violations) console.error(formatViolation(violation));
  process.exitCode = 1;
};

if (require.main === module) main();

module.exports = Object.freeze({
  RETIRED_FILES,
  duplicateUtilityViolations,
  retiredFileViolations,
  retiredTokenViolations,
  zeroLegacyViolations,
});
