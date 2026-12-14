'use strict';

/**
 * Permanent zero-legacy architectural gate: enforces the single canonical
 * retired-contract registry (`retiredRegistry.js`) across all production code,
 * `.ashfox` assets, docs, and skills, and prevents duplicate core utility
 * declarations across packages, apps, the Three SDK, and scripts.
 */
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { collectDirectoryFiles, compareText } = require('../shared');
const { getSourceAst } = require('./astCache');
const {
  GLOBAL_LEGACY_TOKEN_RE,
  RETIRED_FILES,
  THREE_POST_LEGACY_RE,
  UNITY_PROPBLOCK_RE,
  scanRetiredContractViolations,
} = require('./retiredRegistry');

const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

const PRODUCTION_CODE_RE = /\.(?:[cm]?js|tsx?|glsl|cs|gd)$/u;
const CONTENT_SCAN_RE = /\.(?:ashfox|md)$/u;
const CONTENT_SCAN_ROOTS = Object.freeze(['packages/library/std', 'docs']);
const ROOT_GUIDANCE_FILES = Object.freeze([
  'README.md',
  '.github/CONTRIBUTING.md',
  'scripts/config/development-manifest.json',
  'scripts/config/development-manifest.schema.json',
]);

/** Canonical SSOT owners for monitored shared utilities; any other declaration fails. */
const DUPLICATE_UTILITY_OWNERS = Object.freeze({
  clamp01: new Set([
    'packages/internal-contracts/src/index.js',
    'packages/library/sdk/three/core/worldAtmoMath.ts',
  ]),
  clampByte: new Set(['packages/internal-contracts/src/index.js']),
  compareText: new Set(['packages/internal-contracts/src/index.js']),
  consumeGreedyRectangle: new Set(['packages/engine-core/src/math/greedyRectangle.ts']),
  computeWaveformBars: new Set(['packages/internal-contracts/src/waveform.js']),
  escapeHtml: new Set(['packages/internal-contracts/src/http.js']),
  fnv1a32: new Set(['packages/internal-contracts/src/index.js']),
  lerp: new Set(['packages/internal-contracts/src/index.js']),
  mulberry32: new Set(),
  normalizeWaveformPeaks: new Set(['packages/internal-contracts/src/waveform.js']),
  smoothstep: new Set(['packages/internal-contracts/src/index.js']),
  sourceFiles: new Set(['packages/asset-build/src/packs/builder.ts']),
});
const DUPLICATE_UTILITY_NAMES = new Set(Object.keys(DUPLICATE_UTILITY_OWNERS));

const normalizePath = (value) => value.replace(/\\/g, '/');

const isTestOrRegistryFile = (rel) =>
  rel.includes('.test.') ||
  rel.includes('/tests/') ||
  rel.endsWith('Test.mjs') ||
  rel === 'scripts/landing/leaseDom.mjs' ||
  rel === 'scripts/quality/retiredRegistry.js' ||
  rel === 'docs/contributing/site-renewal-brief.md';

const collectMatchedFiles = (repoRoot, roots, pattern, files) => {
  for (const relRoot of roots) {
    const absRoot = path.join(repoRoot, relRoot);
    if (!fs.existsSync(absRoot)) continue;
    for (const entry of collectDirectoryFiles(absRoot, {
      ignoredDirs: ['dist', 'node_modules'],
    })) {
      const rel = normalizePath(path.relative(repoRoot, entry.fullPath));
      if (!pattern.test(rel) || isTestOrRegistryFile(rel)) continue;
      files.push({ abs: entry.fullPath, rel });
    }
  }
};

const workspaceSrcRoots = (repoRoot) => {
  const roots = [];
  for (const parent of ['packages', 'apps']) {
    const parentAbs = path.join(repoRoot, parent);
    if (!fs.existsSync(parentAbs)) continue;
    for (const entry of fs.readdirSync(parentAbs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const srcRel = `${parent}/${entry.name}/src`;
      if (fs.existsSync(path.join(repoRoot, srcRel))) roots.push(srcRel);
    }
  }
  return roots;
};

const productionSourceFiles = (repoRoot) => {
  const codeRoots = [...workspaceSrcRoots(repoRoot), 'packages/library/sdk', 'scripts/landing'];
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
      out.push({ kind: 'retired-token', file: rel, line: i + 1, token: match[0] });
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
    if (
      rel.startsWith('packages/library/sdk/three/') ||
      rel.startsWith('packages/render-core/src/')
    ) {
      scanTokenMatches(text, rel, THREE_POST_LEGACY_RE, findings);
    }
    if (rel.startsWith('packages/library/sdk/unity/') && rel.endsWith('.cs')) {
      scanTokenMatches(text, rel, UNITY_PROPBLOCK_RE, findings);
    }
    findings.push(...scanRetiredContractViolations(rel, text));
  }
  for (const rel of ROOT_GUIDANCE_FILES) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    findings.push(...scanRetiredContractViolations(rel, fs.readFileSync(abs, 'utf8')));
  }
  return findings;
};

const isFunctionInitializer = (initializer) => {
  let cur = initializer;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur !== undefined && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur));
};

const isMonitoredDuplicate = (name, rel) =>
  DUPLICATE_UTILITY_NAMES.has(name) && !DUPLICATE_UTILITY_OWNERS[name].has(rel);

const scanFileDuplicateUtilities = (abs, rel, findings) => {
  const ast = getSourceAst(abs, fs.readFileSync(abs, 'utf8'));
  const visit = (node) => {
    let name = null;
    if (ts.isFunctionDeclaration(node) && node.name && isMonitoredDuplicate(node.name.text, rel)) {
      name = node.name.text;
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      isMonitoredDuplicate(node.name.text, rel) &&
      isFunctionInitializer(node.initializer)
    ) {
      name = node.name.text;
    }
    if (name) {
      const pos = ast.getLineAndCharacterOfPosition(node.getStart(ast));
      findings.push({ kind: 'duplicate-utility', file: rel, line: pos.line + 1, name });
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
};

const duplicateUtilityViolations = (repoRoot) => {
  const roots = [...workspaceSrcRoots(repoRoot), 'packages/library/sdk/three', 'scripts'];
  const files = [];
  collectMatchedFiles(repoRoot, roots, /\.(?:[cm]?js|tsx?)$/u, files);
  const findings = [];
  for (const { abs, rel } of files.sort((a, b) => compareText(a.rel, b.rel))) {
    if (rel.endsWith('.d.ts')) continue;
    scanFileDuplicateUtilities(abs, rel, findings);
  }
  return findings;
};

const blockViolations = (root) => {
  const source = path.join(root, 'packages/engine-core/src');
  if (!fs.existsSync(source)) return [];
  const findings = [];
  for (const item of fs.readdirSync(source, { recursive: true, encoding: 'utf8' })) {
    const file = normalizePath(item);
    if (!file.endsWith('.ts') || file.startsWith('export/')) continue;
    const text = fs.readFileSync(path.join(source, file), 'utf8');
    const allowed = ['model/exportFormat.ts', 'model/minecraftFormat.ts'].includes(file);
    const count = text.match(/minecraft:/gu)?.length ?? 0;
    if (
      /\bSTRUCTURE_TO_ATLAS_TILE\b|startsWith\(['"]minecraft:/u.test(text) ||
      (!allowed && count > (file === 'project/structure/block.ts' ? 1 : 0))
    )
      findings.push({ kind: 'block', file, message: 'Retired structure block literal or table' });
  }
  return findings;
};
/** Runs all zero-legacy checks against `repoRoot` and returns structured violations. */
const zeroLegacyViolations = (repoRoot = DEFAULT_REPO_ROOT) => [
  ...blockViolations(repoRoot),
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
  if (entry.kind === 'duplicate-utility') {
    return `zero-legacy: duplicate "${entry.name}" declaration in ${entry.file}:${entry.line} (use canonical SSOT)`;
  }
  return `zero-legacy: ${entry.message} in ${entry.file}`;
};

const main = () => {
  const violations = zeroLegacyViolations(DEFAULT_REPO_ROOT);
  if (violations.length === 0) {
    console.log(
      `ashfox zero-legacy gate ok: ${RETIRED_FILES.length} retired paths absent, 0 legacy tokens/contracts, 0 duplicate utilities`,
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
