const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { compareText } = require('../shared');
const { getSourceAst } = require('./astCache');

const SCRIPT_AND_SITE_ROOTS = ['apps/site/src', 'apps/site/scripts', 'scripts'];
const SOURCE_ROOTS = ['packages', 'apps', 'scripts'];
const VIEWER_PRIVILEGE_ROOTS = ['scripts/landing/viewer', 'apps/site'];
const CODE_EXTENSIONS = /\.(?:[cm]?js|tsx?)$/u;
const SKIP_DIRS = new Set(['dist', 'node_modules']);
const DISABLE_DIRECTIVE = new RegExp(`\\beslint-${'disable'}(?:-next-line|-line)?\\b`);
const VIEWER_PRIVILEGE_PATTERN =
  /\b(?:ShaderMaterial|EffectComposer|GTAOPass|UnrealBloomPass|ShaderPass|onBeforeCompile|gl_FragColor|gl_Position)\b/u;
const SCOPED_LET_PREFIXES = [
  'packages/engine-core/src/compiler/',
  'packages/engine-core/src/export/',
];
const SHADOW_LEXER_PATTERN =
  /\b(?:function\s+lexFast|const\s+lexFast|readWorldVistaConfig|extractSourceImports)\b/u;
const LEGACY_SHADOW_LEXER_FILES = new Set([
  'packages/asset-build/src/node/modCache.ts',
  'apps/site/scripts/stdlib.mjs',
  'scripts/landing/build/compile.js',
]);
const COORD_KEY_PATTERN =
  /\b(?:const|export\s+const)\s+(?:cellKey|voxelKey|k)\s*=\s*\([^)]*\)\s*(?::\s*string\s*)?=>\s*`\$\{[^}]+\},\$\{[^}]+\}/u;
const LEGACY_COORD_KEY_FILES = new Set([
  'packages/engine-core/src/compiler/structure/interior/zoneRect.ts',
  'packages/engine-core/src/compiler/structure/interior/audit.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldVillageProps.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldPropTrees.ts',
]);
const RAW_GLB_MAGIC_PATTERN = /\b0x46546c67\b/iu;
const ALLOWED_GLB_MAGIC_FILES = new Set([
  'packages/engine-core/src/export/targets/gltf/mesh/glb.ts',
  'packages/engine-core/src/audit/model/performance.ts',
  'packages/engine-core/src/sdk/godot/clips.ts',
  'packages/asset-build/src/packs/game/glbCodec.ts',
]);

const walkCodeFiles = (root, repoRoot) => {
  const results = [];
  if (!fs.existsSync(root)) return results;
  const visit = (directory) => {
    const entries = fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile() && CODE_EXTENSIONS.test(entry.name)) results.push(target);
    }
  };
  visit(root);
  return results.map((file) => ({
    abs: file,
    rel: path.relative(repoRoot, file).replace(/\\/g, '/'),
  }));
};

const listFilesFromCtx = (repoRoot, relRoot, ctx) =>
  ctx ? ctx.codeFiles(relRoot) : walkCodeFiles(path.join(repoRoot, relRoot), repoRoot);

const readFromCtx = (abs, ctx) => (ctx ? ctx.readSource(abs) : fs.readFileSync(abs, 'utf8'));

const topLevelLetViolations = (files, sources, repoRoot) => {
  const violations = [];
  for (const file of files) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    if (!SCOPED_LET_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
    const ast = getSourceAst(file, sources.get(file));
    for (const stmt of ast.statements) {
      if (!ts.isVariableStatement(stmt)) continue;
      if ((stmt.declarationList.flags & ts.NodeFlags.Let) === 0) continue;
      const pos = ast.getLineAndCharacterOfPosition(stmt.getStart(ast));
      const names = stmt.declarationList.declarations.map((d) => d.name.getText(ast)).join(', ');
      violations.push({ file: rel, line: pos.line + 1, name: names || 'let' });
    }
  }
  return violations;
};

const countLines = (source) => {
  if (source.length === 0) return 0;
  return source.endsWith('\n') ? source.split('\n').length - 1 : source.split('\n').length;
};

const scriptAndSiteLineViolations = (repoRoot, maxLines = 500, ctx = null) => {
  const violations = [];
  for (const relRoot of SCRIPT_AND_SITE_ROOTS) {
    for (const { abs, rel } of listFilesFromCtx(repoRoot, relRoot, ctx)) {
      const lines = countLines(readFromCtx(abs, ctx));
      if (lines > maxLines) violations.push({ file: rel, lines, maxLines });
    }
  }
  return violations;
};

const disableDirectiveViolations = (repoRoot, ctx = null) => {
  const violations = [];
  for (const relRoot of SOURCE_ROOTS) {
    for (const { abs, rel } of listFilesFromCtx(repoRoot, relRoot, ctx)) {
      const lines = readFromCtx(abs, ctx).split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (DISABLE_DIRECTIVE.test(lines[i])) violations.push({ file: rel, line: i + 1 });
      }
    }
  }
  return violations;
};

const viewerPrivilegeViolations = (repoRoot, ctx = null) => {
  const violations = [];
  for (const relRoot of VIEWER_PRIVILEGE_ROOTS) {
    for (const { abs, rel } of listFilesFromCtx(repoRoot, relRoot, ctx)) {
      const lines = readFromCtx(abs, ctx).split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const match = VIEWER_PRIVILEGE_PATTERN.exec(lines[i]);
        if (match) violations.push({ file: rel, line: i + 1, token: match[0] });
      }
    }
  }
  return violations;
};

const shadowAshfoxLexerViolations = (repoRoot, ctx = null) => {
  const violations = [];
  for (const relRoot of SOURCE_ROOTS) {
    for (const { abs, rel } of listFilesFromCtx(repoRoot, relRoot, ctx)) {
      if (
        rel.includes('.test.') ||
        rel.startsWith('scripts/quality/') ||
        rel.startsWith('packages/engine-core/') ||
        rel === 'packages/asset-build/src/node/stdlib.ts' ||
        LEGACY_SHADOW_LEXER_FILES.has(rel)
      ) {
        continue;
      }
      if (SHADOW_LEXER_PATTERN.test(readFromCtx(abs, ctx))) violations.push({ file: rel });
    }
  }
  return violations;
};

const rawGlbMagicViolations = (repoRoot, ctx = null) => {
  const violations = [];
  for (const relRoot of SOURCE_ROOTS) {
    for (const { abs, rel } of listFilesFromCtx(repoRoot, relRoot, ctx)) {
      if (
        rel.includes('.test.') ||
        rel === 'scripts/quality/fitness.js' ||
        ALLOWED_GLB_MAGIC_FILES.has(rel)
      ) {
        continue;
      }
      if (RAW_GLB_MAGIC_PATTERN.test(readFromCtx(abs, ctx))) violations.push({ file: rel });
    }
  }
  return violations;
};

const stringCoordinateKeyViolations = (files, sources, repoRoot) => {
  const violations = [];
  for (const file of files) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    if (!rel.startsWith('packages/engine-core/src/') || LEGACY_COORD_KEY_FILES.has(rel)) continue;
    if (COORD_KEY_PATTERN.test(sources.get(file))) violations.push({ file: rel });
  }
  return violations;
};

module.exports = {
  disableDirectiveViolations,
  rawGlbMagicViolations,
  scriptAndSiteLineViolations,
  shadowAshfoxLexerViolations,
  stringCoordinateKeyViolations,
  topLevelLetViolations,
  viewerPrivilegeViolations,
};
