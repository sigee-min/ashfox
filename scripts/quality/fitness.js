const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { compareText } = require('../shared');
const { getSourceAst } = require('./astCache');

const SCRIPT_AND_SITE_ROOTS = ['apps/site/src', 'apps/site/scripts', 'scripts'];
const SOURCE_ROOTS = ['packages', 'apps', 'scripts'];
const ASHFOX_SOURCE_ROOTS = ['packages/library', 'docs/showcase'];
const VIEWER_PRIVILEGE_ROOTS = ['scripts/landing/viewer', 'apps/site'];
const CODE_EXTENSIONS = /\.(?:[cm]?js|tsx?)$/u;
const ASHFOX_EXTENSION = /\.ashfox$/u;
const MAX_ASHFOX_LINE_LENGTH = 300;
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
const COORD_VAR = '(?:x|y|z|cx|cy|cz|wx|wy|wz|ix|iy|iz|gx|gz|tx|tz)';
const COORD_KEY_PATTERN = new RegExp(
  `\\b(?:const|export\\s+const)\\s+(?:cellKey|voxelKey|k)\\s*=\\s*\\([^)]*\\)\\s*(?::\\s*string\\s*)?=>\\s*\`\\$\\{[^}]+\\},\\$\\{[^}]+\\}|\\.(?:get|set|has)\\(\\s*\`\\$\\{${COORD_VAR}\\},\\$\\{${COORD_VAR}\\}(?:,\\$\\{${COORD_VAR}\\})?\``,
  'u',
);
const RAW_GLB_MAGIC_PATTERN = /\b0x46546c67\b/iu;
const ALLOWED_GLB_MAGIC_FILES = new Set([
  'packages/engine-core/src/export/targets/gltf/mesh/glb.ts',
]);
const INLINE_SDK_SHADER_PATTERN =
  /\b(?:gl_FragColor|gl_Position|shader_type|HLSLPROGRAM|CGPROGRAM|void\s+main\s*\(|ALBEDO\s*=|SV_Target)\b/u;
const INLINE_SDK_ARRAY_MIN_LINES = 15;
const EPIC_WATER_MODULE_TARGETS = Object.freeze([
  'packages/library/std/core/water',
  'packages/library/sdk/spec/water.ts',
  'packages/engine-core/src/compiler/world/waterLook.ts',
  'packages/engine-core/src/export/targets/gltf/world/worldWaterLook.ts',
  'packages/library/sdk/three/core/worldWater.ts',
  'packages/library/sdk/three/core/worldWaterMount.ts',
  'packages/library/sdk/three/core/worldFlora.ts',
  'packages/library/sdk/three/adapters/v185/shaders/worldWater.frag.glsl',
  'packages/library/sdk/three/adapters/v185/shaders/worldWater.vert.glsl',
  'packages/library/sdk/shader-core/waterOptics.core.glsl',
  'packages/library/sdk/shader-core/waterSurface.core.glsl',
  'packages/library/sdk/shader-core/waterCausticsV1.core.glsl',
]);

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
        rel === 'packages/asset-build/src/node/stdlib.ts'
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
    if (!rel.startsWith('packages/engine-core/src/')) continue;
    if (COORD_KEY_PATTERN.test(sources.get(file))) violations.push({ file: rel });
  }
  return violations;
};

const isJoinedNewlineArray = (node) =>
  ts.isPropertyAccessExpression(node.parent) &&
  node.parent.name.text === 'join' &&
  ts.isCallExpression(node.parent.parent) &&
  node.parent.parent.arguments.length === 1 &&
  ts.isStringLiteral(node.parent.parent.arguments[0]) &&
  node.parent.parent.arguments[0].text === '\n';

const hasLargeInlineSdkStringArray = (file, source) => {
  const ast = getSourceAst(file, source);
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isArrayLiteralExpression(node) && isJoinedNewlineArray(node)) {
      const staticLines = node.elements.filter(
        (el) => ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el),
      ).length;
      if (staticLines >= INLINE_SDK_ARRAY_MIN_LINES) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return found;
};

const inlineSdkStringViolations = (files, sources, repoRoot) => {
  const violations = [];
  for (const file of files) {
    const rel = path.relative(repoRoot, file).replace(/\\/g, '/');
    if (!rel.startsWith('packages/engine-core/src/sdk/')) continue;
    const source = sources.get(file);
    if (INLINE_SDK_SHADER_PATTERN.test(source) || hasLargeInlineSdkStringArray(file, source)) {
      violations.push({ file: rel });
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

const showcaseWorldIds = (repoRoot) => {
  const dir = path.join(repoRoot, 'docs/showcase/assets/worlds');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.ashfox'))
    .map((name) => name.slice(0, -'.ashfox'.length))
    .sort(compareText);
};

const collectTargetFiles = (repoRoot, targets) => {
  const files = [];
  for (const rel of targets) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    if (fs.statSync(abs).isDirectory()) {
      files.push(...walkFilesByPattern(abs, repoRoot, /\.(?:ashfox|ts|js|glsl|gdshader|shader)$/u));
    } else {
      files.push({ abs, rel });
    }
  }
  return files;
};

const epicWorldIdViolations = (repoRoot, targets = EPIC_WATER_MODULE_TARGETS) => {
  const ids = showcaseWorldIds(repoRoot);
  if (ids.length === 0) return [];
  const pattern = new RegExp(`\\b(?:${ids.join('|')})\\b`, 'u');
  const violations = [];
  for (const { abs, rel } of collectTargetFiles(repoRoot, targets)) {
    const lines = fs.readFileSync(abs, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const match = pattern.exec(lines[i]);
      if (match) violations.push({ file: rel, line: i + 1, worldId: match[0] });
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
  epicWorldIdViolations,
  inlineSdkStringViolations,
  rawGlbMagicViolations,
  scriptAndSiteLineViolations,
  shadowAshfoxLexerViolations,
  stringCoordinateKeyViolations,
  topLevelLetViolations,
  viewerPrivilegeViolations,
};
