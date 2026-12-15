'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { collectDirectoryFiles, compareText } = require('../shared');
const { normalizePath, isTestPath } = require('./deadcodeAst');

const RUNTIME_EXTS = Object.freeze(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const CODE_FILE_RE = /\.(?:[cm]?js|tsx?)$/u;
const IMPORT_RE = /(?:\bfrom\s+|\brequire\s*\(\s*|\bimport\s*(?:\(\s*)?)['"]([^'"]+)['"]/g;
const DECLARE_MODULE_RE = /\bdeclare\s+module\s+['"]([^'"]+)['"]/g;
const DECLARE_GLOBAL_RE = /\bdeclare\s+(?:global|namespace|var|const|let|function|class)\b/;

const collectWorkspaceDirs = (repoRoot) => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const dirs = [];
  for (const ws of rootPkg.workspaces ?? []) {
    const dir = path.join(repoRoot, ws);
    if (fs.existsSync(path.join(dir, 'package.json'))) dirs.push(dir);
  }
  return dirs;
};

const flattenStringValues = (value) => {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  return Object.values(value).flatMap(flattenStringValues);
};

const packageTypeTargets = (repoRoot) => {
  const declared = new Set();
  for (const pkgDir of collectWorkspaceDirs(repoRoot)) {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    const raw = [
      ...flattenStringValues(pkg.types),
      ...flattenStringValues(pkg.typings),
      ...flattenStringValues(pkg.exports),
    ];
    for (const target of raw) {
      if (!target.endsWith('.d.ts')) continue;
      declared.add(normalizePath(path.relative(repoRoot, path.resolve(pkgDir, target))));
    }
  }
  return declared;
};

const walkFiles = (root, repoRoot, filter) => {
  if (!fs.existsSync(root)) return [];
  return collectDirectoryFiles(root, { ignoredDirs: ['dist', 'node_modules'] })
    .map((entry) => normalizePath(path.relative(repoRoot, entry.fullPath)))
    .filter(filter)
    .sort(compareText);
};

const ambientSpecMatches = (pattern, specifier) => {
  if (!pattern.includes('*')) return pattern === specifier;
  const regex = new RegExp(
    '^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
  );
  return regex.test(specifier);
};

const collectRepoImportSpecifiers = (repoRoot, scopeRoots) => {
  const specs = new Set();
  for (const relRoot of scopeRoots) {
    const files = walkFiles(path.join(repoRoot, relRoot), repoRoot, (rel) =>
      /\.(?:[cm]?js|tsx?)$/u.test(rel),
    );
    for (const rel of files) {
      if (rel.endsWith('.d.ts')) continue;
      const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      let match;
      IMPORT_RE.lastIndex = 0;
      while ((match = IMPORT_RE.exec(text)) !== null) specs.add(match[1]);
    }
  }
  return specs;
};

const hasMatchingRuntimeModule = (repoRoot, relDts) => {
  const stem = relDts.slice(0, -'.d.ts'.length);
  return RUNTIME_EXTS.some((ext) => fs.existsSync(path.join(repoRoot, `${stem}${ext}`)));
};

const isAmbientDeclarationUsed = (text, importSpecs) => {
  const mods = [];
  let match;
  DECLARE_MODULE_RE.lastIndex = 0;
  while ((match = DECLARE_MODULE_RE.exec(text)) !== null) mods.push(match[1]);
  if (mods.length > 0) {
    return mods.some((pat) => {
      for (const spec of importSpecs) {
        if (ambientSpecMatches(pat, spec)) return true;
      }
      return false;
    });
  }
  return DECLARE_GLOBAL_RE.test(text);
};

/**
 * Finds `.d.ts` files with no matching runtime module (`.ts`/`.tsx`/`.js`/`.mjs`/`.cjs`),
 * no package `types`/`exports` entry, and no live ambient `declare module` consumer.
 */
const orphanDeclarationFiles = ({
  repoRoot,
  scopeRoots = ['packages', 'apps', 'scripts'],
  declaredTypes = packageTypeTargets(repoRoot),
  importSpecs = collectRepoImportSpecifiers(repoRoot, scopeRoots),
}) => {
  const orphans = [];
  for (const relRoot of scopeRoots) {
    const dtsFiles = walkFiles(path.join(repoRoot, relRoot), repoRoot, (rel) =>
      rel.endsWith('.d.ts'),
    );
    for (const rel of dtsFiles) {
      if (declaredTypes.has(rel) || hasMatchingRuntimeModule(repoRoot, rel)) continue;
      const text = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      if (isAmbientDeclarationUsed(text, importSpecs)) continue;
      orphans.push(rel);
    }
  }
  return [...new Set(orphans)].sort(compareText);
};

const collectInvokedScriptPaths = (repoRoot) => {
  const candidates = [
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
  ];
  const wfDir = path.join(repoRoot, '.github/workflows');
  if (fs.existsSync(wfDir)) {
    for (const name of fs.readdirSync(wfDir)) {
      if (name.endsWith('.yml') || name.endsWith('.yaml'))
        candidates.push(`.github/workflows/${name}`);
    }
  }
  return candidates
    .map((rel) => path.join(repoRoot, rel))
    .filter((abs) => fs.existsSync(abs))
    .map((abs) => fs.readFileSync(abs, 'utf8'))
    .join('\n');
};

const isTemplateOrTestScript = (rel) =>
  isTestPath(rel) ||
  rel.startsWith('scripts/release/project/') ||
  rel.startsWith('scripts/docs/web-game/') ||
  rel.startsWith('scripts/tests/') ||
  rel === 'scripts/landing/leaseDom.mjs';

const resolveRelativeJs = (fromRel, spec, knownSet) => {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), spec));
  const cands = [
    base,
    `${base}.js`,
    `${base}.mjs`,
    `${base}.cjs`,
    `${base}.ts`,
    `${base}/index.ts`,
    `${base}/index.js`,
    `${base}/index.mjs`,
  ];
  return cands.find((c) => knownSet.has(c)) ?? null;
};

const collectJsExports = (rel, source) => {
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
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

const scriptReachabilityRoots = (repoRoot, jsFiles, entryFiles) => {
  const invokedText = collectInvokedScriptPaths(repoRoot);
  const roots = new Set([
    ...entryFiles,
    'apps/site/src/site.js',
    'apps/site/src/viewerReady.js',
    'apps/site/src/landing.js',
    'apps/site/src/docs-client.js',
    'apps/site/src/studio/index.js',
    'scripts/landing/viewer.js',
  ]);
  for (const rel of jsFiles) {
    if (isTemplateOrTestScript(rel)) {
      roots.add(rel);
      continue;
    }
    const siteSub = rel.startsWith('apps/site/') ? rel.slice('apps/site/'.length) : rel;
    if (invokedText.includes(rel) || invokedText.includes(siteSub)) roots.add(rel);
  }
  return roots;
};

/** Checks reachability and unused exports for JS/MJS/CJS files in `scripts/`, `apps/site/`, and `internal-contracts/src/`. */
const scriptAndSiteFindings = ({ repoRoot, entryFiles = [] }) => {
  const jsScopes = [
    'packages/internal-contracts/src',
    'apps/site/src',
    'apps/site/scripts',
    'scripts',
  ];
  const jsFiles = jsScopes.flatMap((scope) =>
    walkFiles(
      path.join(repoRoot, scope),
      repoRoot,
      (rel) => CODE_FILE_RE.test(rel) && !rel.endsWith('.d.ts'),
    ),
  );
  const jsSet = new Set(jsFiles);
  const roots = scriptReachabilityRoots(repoRoot, jsFiles, entryFiles);
  const visited = new Set();
  const queue = [...roots];
  const sources = new Map(
    jsFiles.map((rel) => [rel, fs.readFileSync(path.join(repoRoot, rel), 'utf8')]),
  );
  while (queue.length > 0) {
    const cur = queue.pop();
    if (!cur || visited.has(cur) || !jsSet.has(cur)) continue;
    visited.add(cur);
    let match;
    IMPORT_RE.lastIndex = 0;
    while ((match = IMPORT_RE.exec(sources.get(cur))) !== null) {
      const target = resolveRelativeJs(cur, match[1], jsSet);
      if (target && !visited.has(target)) queue.push(target);
    }
  }
  const unreachable = jsFiles.filter((rel) => !visited.has(rel)).sort(compareText);
  const allRepoCode = ['packages', 'apps', 'scripts'].flatMap((scope) =>
    walkFiles(path.join(repoRoot, scope), repoRoot, (rel) => CODE_FILE_RE.test(rel)),
  );
  const tokens = allRepoCode.map((rel) => ({
    rel,
    tokens: new Set(
      fs.readFileSync(path.join(repoRoot, rel), 'utf8').match(/[A-Za-z0-9_$]+/g) ?? [],
    ),
  }));
  const production = tokens.filter(({ rel }) => !isTestPath(rel));
  const unusedExports = [];
  for (const rel of jsFiles) {
    if (rel === 'packages/internal-contracts/src/index.js' || isTemplateOrTestScript(rel)) continue;
    for (const sym of collectJsExports(rel, sources.get(rel))) {
      // Tooling also supplies fixtures and runners to tests. Internal application
      // code needs a consumer outside the test tree.
      const tokenIndex = rel.includes('/src/') ? production : tokens;
      const used = tokenIndex.some((entry) => entry.rel !== rel && entry.tokens.has(sym));
      if (!used) unusedExports.push({ file: rel, symbol: sym });
    }
  }
  return { unreachable, unusedExports };
};

module.exports = Object.freeze({
  orphanDeclarationFiles,
  scriptAndSiteFindings,
});
