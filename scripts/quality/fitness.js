const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { compareText } = require('../shared');
const { getSourceAst } = require('./astCache');

const SOURCE_ROOTS = ['packages', 'apps', 'scripts'];
const ASHFOX_SOURCE_ROOTS = ['packages/library', 'docs/showcase'];
const CODE_EXTENSIONS = /\.(?:[cm]?js|tsx?)$/u;
const ASHFOX_EXTENSION = /\.ashfox$/u;
const MAX_ASHFOX_LINE_LENGTH = 300;
const SKIP_DIRS = new Set(['dist', 'node_modules']);
const DISABLE_DIRECTIVE = new RegExp(`\\beslint-${'disable'}(?:-next-line|-line)?\\b`);
const SCOPED_LET_PREFIXES = [
  'packages/engine-core/src/compiler/',
  'packages/engine-core/src/export/',
];
const walkFilesByPattern = (root, repoRoot, pattern) => {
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
      else if (entry.isFile() && pattern.test(entry.name)) results.push(target);
    }
  };
  visit(root);
  return results.map((file) => ({
    abs: file,
    rel: path.relative(repoRoot, file).replace(/\\/g, '/'),
  }));
};

const walkCodeFiles = (root, repoRoot) => walkFilesByPattern(root, repoRoot, CODE_EXTENSIONS);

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

const ashfoxLineLengthViolations = (repoRoot, maxLength = MAX_ASHFOX_LINE_LENGTH) => {
  const violations = [];
  for (const relRoot of ASHFOX_SOURCE_ROOTS) {
    for (const { abs, rel } of walkFilesByPattern(
      path.join(repoRoot, relRoot),
      repoRoot,
      ASHFOX_EXTENSION,
    )) {
      const lines = fs.readFileSync(abs, 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        if (line.length > maxLength) {
          violations.push({
            file: rel,
            line: i + 1,
            length: line.length,
            maxLength,
          });
        }
      }
    }
  }
  return violations;
};

const WORLD_EXPORT = 'packages/engine-core/src/export/targets/gltf/world';
const SDK_ROOT = 'packages/library/sdk';
const RAW_GEOMETRY = /^(?:Box|Cylinder|Sphere|Cone|Capsule)Geometry$/u;

// Permit one exact construction per owner. A second use in the same file still fails.
const SDK_EFFECTS = new Map([
  // The atmosphere shader projects sky radiance onto a camera-centred dome.
  [
    `${SDK_ROOT}/three/core/worldAtmo.ts`,
    ['createAshfoxWorldAtmosphere', 'new THREE.SphereGeometry(tuning.skyRadius, 256, 128)'],
  ],
  // The pooled emissive marker follows night walkers and supplies their handheld glow.
  [
    `${SDK_ROOT}/three/core/worldLifeNpcs.ts`,
    ['createNpcLanterns', 'new THREE.BoxGeometry(0.12, 0.16, 0.12)'],
  ],
]);

const geometryName = (expression, aliases) => {
  const target = ts.skipParentheses(expression);
  if (ts.isIdentifier(target)) return aliases.get(target.text) ?? target.text;
  if (ts.isPropertyAccessExpression(target)) return target.name.text;
  if (ts.isElementAccessExpression(target) && ts.isStringLiteral(target.argumentExpression)) {
    return target.argumentExpression.text;
  }
};

const geometryAliases = (ast) => {
  const aliases = new Map();
  for (const stmt of ast.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const item of bindings.elements) {
      if (item.propertyName && RAW_GEOMETRY.test(item.propertyName.text)) {
        aliases.set(item.name.text, item.propertyName.text);
      }
    }
  }
  return aliases;
};

const dogfoodToken = (node, world, aliases) => {
  if (ts.isNewExpression(node)) {
    const name = geometryName(node.expression, aliases);
    if (RAW_GEOMETRY.test(name)) return name;
  }
  if (!world || !ts.isIdentifier(node)) return;
  if (/^(?:PropBox|PixelSprite\d+)$/u.test(node.text)) return node.text;
  if (node.text !== 'setCell') return;
  const parent = node.parent;
  const target = ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
  if (ts.isCallExpression(target.parent) && target.parent.expression === target) return node.text;
  if (ts.isFunctionLike(parent) && parent.name === node) return node.text;
};

const compiledWorldDogfoodViolations = (repoRoot, ctx) => {
  const violations = [];
  const inspect = ({ abs, rel }, world) => {
    const ast = getSourceAst(abs, readFromCtx(abs, ctx));
    const aliases = geometryAliases(ast);
    let effect = SDK_EFFECTS.get(rel);
    const visit = (node) => {
      const token = dogfoodToken(node, world, aliases);
      if (token) {
        const owner = effect && ts.findAncestor(node, ts.isFunctionDeclaration);
        if (effect && owner?.name?.text === effect[0] && node.getText(ast) === effect[1]) {
          effect = undefined;
        } else {
          const { line } = ast.getLineAndCharacterOfPosition(node.getStart(ast));
          violations.push({ file: rel, line: line + 1, token });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  };
  for (const file of listFilesFromCtx(repoRoot, WORLD_EXPORT, ctx)) inspect(file, true);
  for (const file of listFilesFromCtx(repoRoot, SDK_ROOT, ctx)) {
    if (!/\/(?:__tests__|tests)\/|\.(?:test|spec)\.[^.]+$/u.test(file.rel)) inspect(file, false);
  }
  return violations.sort((a, b) => compareText(a.file, b.file) || a.line - b.line);
};

module.exports = {
  ashfoxLineLengthViolations,
  compiledWorldDogfoodViolations,
  disableDirectiveViolations,

  topLevelLetViolations,
};
