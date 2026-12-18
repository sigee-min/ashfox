'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { compareText, readJson } = require('../shared');
const { isTestPath, normalizePath } = require('./deadcodeAst');
const { createWorkspaceContext } = require('./workspaceContext');

const RUNTIME_EXTS = Object.freeze(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const IMPORT_RE = /(?:\bfrom\s+|\brequire\s*\(\s*|\bimport\s*(?:\(\s*)?)['"]([^'"]+)['"]/g;
const DECLARE_MODULE_RE = /\bdeclare\s+module\s+['"]([^'"]+)['"]/g;
const DECLARE_GLOBAL_RE = /\bdeclare\s+(?:global|namespace|var|const|let|function|class)\b/;
const INVOKED_MANIFESTS = Object.freeze([
  'package.json',
  'apps/cli/package.json',
  'apps/cli/build.js',
  'apps/site/package.json',
  'apps/site/scripts/build.mjs',
  'apps/site/scripts/build/assets.mjs',
  'apps/site/scripts/runTests.mjs',
  'apps/site/scripts/viewer.test.mjs',
  'packages/engine-core/package.json',
  'packages/audio-core/package.json',
  'scripts/quality/ciGroups.js',
  'scripts/landing/build.js',
  'scripts/docs/build.js',
]);
const JS_SCOPES = Object.freeze([
  'packages/internal-contracts/src',
  'apps/site/src',
  'apps/site/scripts',
  'scripts',
]);

const flattenStrings = (value) => {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return Object.values(value).flatMap(flattenStrings);
};

const wildcardPattern = (pattern, star = '.*') =>
  new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, star) + '$');

const packageTypeTargets = (ctx) => {
  const declared = new Set();
  for (const pkgDir of ctx.workspacePackageRoots()) {
    const pkg = readJson(path.join(pkgDir, 'package.json'));
    for (const target of [
      ...flattenStrings(pkg.types),
      ...flattenStrings(pkg.typings),
      ...flattenStrings(pkg.exports),
    ]) {
      if (target.endsWith('.d.ts')) {
        declared.add(normalizePath(path.relative(ctx.repoRoot, path.resolve(pkgDir, target))));
      }
    }
  }
  return declared;
};

const scopeCodeEntries = (ctx, scopeRoots) => scopeRoots.flatMap((scope) => ctx.codeFiles(scope));

const collectRepoImportSpecifiers = (ctx, entries) => {
  const specs = new Set();
  for (const { abs, rel } of entries) {
    if (rel.endsWith('.d.ts')) continue;
    const text = ctx.readSource(abs);
    IMPORT_RE.lastIndex = 0;
    let match;
    while ((match = IMPORT_RE.exec(text)) !== null) specs.add(match[1]);
  }
  return specs;
};

const isAmbientDeclarationUsed = (text, importSpecs) => {
  const mods = [];
  DECLARE_MODULE_RE.lastIndex = 0;
  let match;
  while ((match = DECLARE_MODULE_RE.exec(text)) !== null) mods.push(match[1]);
  if (mods.length === 0) return DECLARE_GLOBAL_RE.test(text);
  return mods.some((pat) => {
    const re = pat.includes('*') ? wildcardPattern(pat) : null;
    for (const spec of importSpecs) {
      if (re ? re.test(spec) : pat === spec) return true;
    }
    return false;
  });
};

/**
 * Finds `.d.ts` files with no matching runtime module, no package `types`/`exports`
 * entry, and no live ambient `declare module` consumer.
 */
const orphanDeclarationFiles = ({
  repoRoot,
  ctx = createWorkspaceContext(repoRoot),
  scopeRoots = ['packages', 'apps', 'scripts'],
  declaredTypes = packageTypeTargets(ctx),
  importSpecs,
}) => {
  const entries = scopeCodeEntries(ctx, scopeRoots);
  const specs = importSpecs ?? collectRepoImportSpecifiers(ctx, entries);
  const orphans = [];
  for (const { abs, rel } of entries) {
    if (!rel.endsWith('.d.ts') || declaredTypes.has(rel)) continue;
    const stem = rel.slice(0, -'.d.ts'.length);
    if (RUNTIME_EXTS.some((ext) => fs.existsSync(path.join(repoRoot, `${stem}${ext}`)))) continue;
    if (!isAmbientDeclarationUsed(ctx.readSource(abs), specs)) orphans.push(rel);
  }
  return [...new Set(orphans)].sort(compareText);
};

const isTemplateOrTestScript = (rel) =>
  isTestPath(rel) ||
  rel.startsWith('scripts/release/project/') ||
  rel.startsWith('scripts/docs/web-game/') ||
  rel.startsWith('scripts/tests/');

const resolveRelativeJs = (fromRel, spec, knownSet) => {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  return (
    [
      base,
      `${base}.js`,
      `${base}.mjs`,
      `${base}.cjs`,
      `${base}.ts`,
      `${base}/index.ts`,
      `${base}/index.js`,
      `${base}/index.mjs`,
    ].find((candidate) => knownSet.has(candidate)) ?? null
  );
};

const collectJsExports = (ctx, abs, source) => {
  const sf = ctx.ast(abs, source, ts.ScriptKind.JS);
  const exports = [];
  for (const stmt of sf.statements) {
    if (stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name) exports.push(stmt.name.text);
      else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) exports.push(decl.name.text);
        }
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) exports.push(el.name.text);
    }
  }
  const cjsMatch = /module\.exports\s*=\s*(?:Object\.freeze\s*\(\s*)?\{([\s\S]*?)\}/u.exec(source);
  if (cjsMatch) {
    for (const part of cjsMatch[1].split(',')) {
      const m = /^\s*([A-Za-z0-9_$]+)(?:\s*:|\s*$)/.exec(part);
      if (m) exports.push(m[1]);
    }
  }
  return exports;
};

const collectInvokedScriptPaths = (ctx) => {
  const candidates = [...INVOKED_MANIFESTS];
  const wfDir = path.join(ctx.repoRoot, '.github/workflows');
  if (fs.existsSync(wfDir)) {
    for (const name of fs.readdirSync(wfDir)) {
      if (name.endsWith('.yml') || name.endsWith('.yaml')) {
        candidates.push(`.github/workflows/${name}`);
      }
    }
  }
  return candidates
    .map((rel) => path.join(ctx.repoRoot, rel))
    .filter((abs) => fs.existsSync(abs))
    .map((abs) => ctx.readSource(abs))
    .join('\n');
};

/** Checks reachability and unused exports for JS/MJS/CJS files in `scripts/`, `apps/site/`, and `internal-contracts/src/`. */
const scriptAndSiteFindings = ({
  repoRoot,
  entryFiles = [],
  ctx = createWorkspaceContext(repoRoot),
}) => {
  const jsEntries = scopeCodeEntries(ctx, JS_SCOPES).filter(({ rel }) => !rel.endsWith('.d.ts'));
  const jsByRel = new Map(jsEntries.map((entry) => [entry.rel, entry.abs]));
  const invokedText = collectInvokedScriptPaths(ctx);
  const roots = new Set([
    ...entryFiles,
    'apps/site/src/site.js',
    'apps/site/src/viewerReady.js',
    'apps/site/src/landing.js',
    'apps/site/src/docs-client.js',
    'apps/site/src/studio/index.js',
    'scripts/landing/viewer.js',
  ]);
  for (const { rel } of jsEntries) {
    const siteSub = rel.startsWith('apps/site/') ? rel.slice('apps/site/'.length) : rel;
    if (isTemplateOrTestScript(rel) || invokedText.includes(rel) || invokedText.includes(siteSub)) {
      roots.add(rel);
    }
  }
  const visited = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (!cur || visited.has(cur) || !jsByRel.has(cur)) continue;
    visited.add(cur);
    const text = ctx.readSource(jsByRel.get(cur));
    IMPORT_RE.lastIndex = 0;
    let match;
    while ((match = IMPORT_RE.exec(text)) !== null) {
      const target = resolveRelativeJs(cur, match[1], jsByRel);
      if (target && !visited.has(target)) queue.push(target);
    }
  }
  const unreachable = [...jsByRel.keys()].filter((rel) => !visited.has(rel)).sort(compareText);
  const tokens = scopeCodeEntries(ctx, ['packages', 'apps', 'scripts']).map(({ abs, rel }) => ({
    rel,
    tokens: new Set(ctx.readSource(abs).match(/[A-Za-z0-9_$]+/g) ?? []),
  }));
  const production = tokens.filter(({ rel }) => !isTestPath(rel));
  const unusedExports = [];
  for (const { abs, rel } of jsEntries) {
    if (rel === 'packages/internal-contracts/src/index.js' || isTemplateOrTestScript(rel)) continue;
    for (const sym of collectJsExports(ctx, abs, ctx.readSource(abs))) {
      // Tooling also supplies fixtures and runners to tests. Internal application
      // code needs a consumer outside the test tree.
      const tokenIndex = rel.includes('/src/') ? production : tokens;
      if (!tokenIndex.some((entry) => entry.rel !== rel && entry.tokens.has(sym))) {
        unusedExports.push({ file: rel, symbol: sym });
      }
    }
  }
  return { unreachable, unusedExports };
};

module.exports = Object.freeze({
  flattenStrings,
  orphanDeclarationFiles,
  scriptAndSiteFindings,
  wildcardPattern,
});
