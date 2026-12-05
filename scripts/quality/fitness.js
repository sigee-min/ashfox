const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { compareText } = require('../shared');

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

const topLevelLetViolations = (files, sources, repoRoot) => {
  const violations = [];
  for (const file of files) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    if (!SCOPED_LET_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
    const source = sources.get(file);
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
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

const scriptAndSiteLineViolations = (repoRoot, maxLines = 500) => {
  const violations = [];
  for (const relRoot of SCRIPT_AND_SITE_ROOTS) {
    for (const { abs, rel } of walkCodeFiles(path.join(repoRoot, relRoot), repoRoot)) {
      const lines = countLines(fs.readFileSync(abs, 'utf8'));
      if (lines > maxLines) violations.push({ file: rel, lines, maxLines });
    }
  }
  return violations;
};

const disableDirectiveViolations = (repoRoot) => {
  const violations = [];
  for (const relRoot of SOURCE_ROOTS) {
    for (const { abs, rel } of walkCodeFiles(path.join(repoRoot, relRoot), repoRoot)) {
      const lines = fs.readFileSync(abs, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (DISABLE_DIRECTIVE.test(lines[i])) {
          violations.push({ file: rel, line: i + 1 });
        }
      }
    }
  }
  return violations;
};

const viewerPrivilegeViolations = (repoRoot) => {
  const violations = [];
  for (const relRoot of VIEWER_PRIVILEGE_ROOTS) {
    for (const { abs, rel } of walkCodeFiles(path.join(repoRoot, relRoot), repoRoot)) {
      const lines = fs.readFileSync(abs, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const match = VIEWER_PRIVILEGE_PATTERN.exec(lines[i]);
        if (match) violations.push({ file: rel, line: i + 1, token: match[0] });
      }
    }
  }
  return violations;
};

module.exports = {
  disableDirectiveViolations,
  scriptAndSiteLineViolations,
  topLevelLetViolations,
  viewerPrivilegeViolations,
};
