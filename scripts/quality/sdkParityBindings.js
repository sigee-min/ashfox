'use strict';

/**
 * Engine source scanning, comment/literal blanking, portable manifest key
 * binding detection, and emitted SDK inspection for the SDK parity gate.
 */

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { getSourceAst } = require('./workspaceContext');
const { loadSdkLibraryBundle } = require('../shared/sdkLibrary');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const THREE_PRODUCER_REGISTRY_REL = 'packages/library/sdk/three/core/temporalCamera/producers.ts';
const ENGINES = Object.freeze({
  three: { dialect: 'glsl', generators: 'packages/engine-core/src/sdk/three' },
  godot: { dialect: 'gdshader', generators: 'packages/engine-core/src/sdk/godot' },
  unity: { dialect: 'hlsl', generators: 'packages/engine-core/src/sdk/unity' },
});
const ENGINE_FILE_EXTENSIONS = Object.freeze([
  '.ts',
  '.glsl',
  '.gd',
  '.gdshader',
  '.gdshaderinc',
  '.cs',
  '.shader',
  '.hlsl',
  '.cginc',
]);
const HOST_FILE_EXTENSIONS = Object.freeze(['.ts', '.gd', '.cs']);
const HOST_EXT_SET = new Set(HOST_FILE_EXTENSIONS);
const GENERATOR_ENTRYPOINT = 'packages/engine-core/src/sdk/index.ts';
const SHARED_SPEC_PROJECTION = 'packages/library/sdk/spec/water.ts';
const SHARED_NATIVE_BINDINGS = 'packages/engine-core/src/sdk/shaderDefines.ts';
const IDENT = '[A-Za-z_$][A-Za-z0-9_$]*';

const requireViaTsRegister = (absPath) => {
  require('../tests/tsRegister').register();
  return require(absPath);
};

const loadSpecContract = () => {
  const { WORLD_LIGHT_BAKE } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/library/sdk/spec/worldManifest.ts'),
  );
  return {
    lightBake: {
      kind: 'key',
      source: 'WORLD_LIGHT_BAKE',
      specType: 'WorldLightBakeSpec',
      symbols: Object.keys(WORLD_LIGHT_BAKE),
    },
    lightTint: {
      kind: 'key',
      source: 'WORLD_FACE_EDGE',
      specType: 'WorldFaceEdgeSpec',
      symbols: ['tintBits'],
    },
  };
};

const blankPreservingNewlines = (text) => text.replace(/[^\n]/g, ' ');

/**
 * Blanks comments and string/template/regex literal bodies while preserving
 * newlines and offsets so binding expressions are matched only in executable
 * code. TypeScript files use the cached TS AST; Godot and Unity keep simple
 * non-TypeScript host scanning.
 */
const stripComments = (text, ext, fileName = `source${ext}`) => {
  if (ext === '.ts') {
    const sf = getSourceAst(fileName, text, ts.ScriptKind.TS);
    const chars = text.split('');
    const blankRange = (from, to) => {
      for (let i = from; i < to; i += 1) {
        if (chars[i] !== '\n') chars[i] = ' ';
      }
    };
    const visit = (node) => {
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        blankRange(node.getStart(sf) + 1, node.end);
      } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) {
        blankRange(node.getStart(sf) + 1, node.end - 2);
      } else if (ts.isTemplateTail(node)) {
        blankRange(node.getStart(sf) + 1, node.end);
      } else if (ts.isRegularExpressionLiteral(node)) {
        blankRange(node.getStart(sf), node.end);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return {
      code: chars.join('').replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, blankPreservingNewlines),
    };
  }
  const pattern =
    ext === '.gd'
      ? /#[^\n]*|"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'/g
      : /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"((?:\\.|[^"\\\n])*)"|'((?:\\.|[^'\\\n])*)'/g;
  return {
    code: text.replace(pattern, (match, dq, sq) =>
      dq !== undefined || sq !== undefined
        ? match[0] + blankPreservingNewlines(match.slice(1))
        : blankPreservingNewlines(match),
    ),
  };
};

const createSourceReader = (ctx) => {
  const cache = new Map();
  const reader = (file) => {
    if (!cache.has(file)) {
      cache.set(file, stripComments(ctx.readSource(file), path.extname(file), file));
    }
    return cache.get(file);
  };
  reader.reads = () => cache.size;
  return reader;
};

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const sourceAliases = (code, source, specType) => {
  const aliases = new Set([source]);
  const src = escapeRegExp(source);
  const aliasDecl = new RegExp(
    `(?<![A-Za-z0-9_$.])(${IDENT})(?:\\s*:\\s*[^=,;)]+)?\\s*=\\s*(?:[^;,\\n)]*\\?\\?\\s*)?${src}(?![A-Za-z0-9_$]|\\s*\\.)`,
    'g',
  );
  for (const match of code.matchAll(aliasDecl)) aliases.add(match[1]);
  if (specType) {
    const typed = new RegExp(
      `(?<![A-Za-z0-9_$.])(${IDENT})\\s*\\??\\s*:\\s*(?:Readonly<\\s*)?(?:Partial<\\s*)?${escapeRegExp(specType)}\\b`,
      'g',
    );
    for (const match of code.matchAll(typed)) aliases.add(match[1]);
  }
  return aliases;
};

const addAliasKeyAccesses = (code, aliases, bound) => {
  for (const alias of aliases) {
    const access = new RegExp(
      `(?<![A-Za-z0-9_$.])${escapeRegExp(alias)}\\s*\\.\\s*(${IDENT})`,
      'g',
    );
    for (const match of code.matchAll(access)) bound.add(match[1]);
  }
};

const engineSources = (ctx, engine, read) => {
  const corpus = (dir) => {
    const entries = ctx
      .listFiles(dir, { extensions: HOST_FILE_EXTENSIONS, ignoredDirs: [] })
      .map(({ abs }) => ({ abs, ...read(abs) }));
    return {
      code: entries.map((view) => view.code).join('\n'),
      files: entries.map(({ code }) => code),
      tsFiles: entries
        .filter(({ abs }) => path.extname(abs) === '.ts')
        .map(({ abs }) => ({ abs, text: ctx.readSource(abs) })),
    };
  };
  return {
    engine,
    ctx,
    generators: corpus(ENGINES[engine].generators),
    library: corpus(`packages/library/sdk/${engine}`),
  };
};

const stripTsExt = (filePath) => filePath.replace(/\.ts$/, '');

const readTsAst = (ctx, rel) => {
  const abs = path.join(ctx.repoRoot, rel);
  if (!fs.existsSync(abs)) return null;
  const text = ctx.readSource(abs);
  return { abs, sf: getSourceAst(abs, text, ts.ScriptKind.TS) };
};

const collectImportedNames = (sf, fromAbs, targetAbs) => {
  const target = stripTsExt(path.resolve(targetAbs));
  const map = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.startsWith('.')) continue;
    const resolved = stripTsExt(path.resolve(path.dirname(fromAbs), spec));
    if (resolved !== target) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const el of bindings.elements) {
      map.set(el.name.text, (el.propertyName ?? el.name).text);
    }
  }
  return map;
};

const exportedFunctions = (sf) => {
  const result = [];
  for (const stmt of sf.statements) {
    const exported = (ts.getCombinedModifierFlags(stmt) & ts.ModifierFlags.Export) !== 0;
    if (!exported) continue;
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      result.push({ name: stmt.name.text, params: stmt.parameters, body: stmt.body });
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const init = decl.initializer;
        if (
          ts.isIdentifier(decl.name) &&
          init &&
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        ) {
          result.push({ name: decl.name.text, params: init.parameters, body: init.body });
        }
      }
    }
  }
  return result;
};

const typeMatches = (typeNode, specType) => {
  if (!typeNode || !specType) return false;
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const name = typeNode.typeName.text;
    if (name === specType) return true;
    if ((name === 'Readonly' || name === 'Partial') && typeNode.typeArguments?.length === 1) {
      return typeMatches(typeNode.typeArguments[0], specType);
    }
  }
  return false;
};

const collectAstAliases = (root, source, specType) => {
  const aliases = new Set([source]);
  const isSourceRef = (expr) => {
    if (!expr) return false;
    if (ts.isIdentifier(expr) && expr.text === source) return true;
    return (
      ts.isBinaryExpression(expr) &&
      expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken &&
      ts.isIdentifier(expr.right) &&
      expr.right.text === source
    );
  };
  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (isSourceRef(node.initializer) || typeMatches(node.type, specType)) {
        aliases.add(node.name.text);
      }
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      if (isSourceRef(node.initializer) || typeMatches(node.type, specType)) {
        aliases.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return aliases;
};

const collectAstMemberAccesses = (root, names, out) => {
  const visit = (node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      names.has(node.expression.text)
    ) {
      out.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
};

const collectProjectionCalls = (root, imports, table, matchArg, out) => {
  if (imports.size === 0 || table.size === 0) return;
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const orig = imports.get(node.expression.text);
      const keys = orig ? table.get(orig) : undefined;
      if (keys && matchArg(node.arguments[0])) {
        for (const key of keys) out.add(key);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
};

const loadSharedProjections = (ctx, { source, specType }) => {
  const specInfo = readTsAst(ctx, SHARED_SPEC_PROJECTION);
  const specProjections = new Map();
  if (specInfo && specType) {
    for (const { name, params, body } of exportedFunctions(specInfo.sf)) {
      const paramNames = new Set(
        params
          .filter((p) => ts.isIdentifier(p.name) && typeMatches(p.type, specType))
          .map((p) => p.name.text),
      );
      if (paramNames.size === 0) continue;
      const keys = new Set();
      collectAstMemberAccesses(body, paramNames, keys);
      if (keys.size > 0) specProjections.set(name, keys);
    }
  }
  const nativeInfo = readTsAst(ctx, SHARED_NATIVE_BINDINGS);
  const nativeBindings = new Map();
  if (nativeInfo) {
    const specImports = specInfo
      ? collectImportedNames(nativeInfo.sf, nativeInfo.abs, specInfo.abs)
      : new Map();
    for (const { name, body } of exportedFunctions(nativeInfo.sf)) {
      const aliases = collectAstAliases(body, source);
      const keys = new Set();
      collectAstMemberAccesses(body, aliases, keys);
      collectProjectionCalls(
        body,
        specImports,
        specProjections,
        (arg) => arg && ts.isIdentifier(arg) && aliases.has(arg.text),
        keys,
      );
      if (keys.size > 0) nativeBindings.set(name, keys);
    }
  }
  return { specInfo, specProjections, nativeInfo, nativeBindings };
};

const boundTuningKeys = (sources, entry) => {
  const { source, specType } = entry;
  const generators = sources.generators.code;
  const bound = new Set();
  addAliasKeyAccesses(generators, sourceAliases(generators, source), bound);
  for (const code of sources.library.files) {
    addAliasKeyAccesses(code, sourceAliases(code, source, specType), bound);
  }
  if (!sources.ctx) return bound;
  const { specInfo, specProjections, nativeInfo, nativeBindings } = loadSharedProjections(
    sources.ctx,
    entry,
  );
  const scanTsFiles = (tsFiles, allowSpecType, allowNative) => {
    for (const { abs, text } of tsFiles ?? []) {
      const sf = getSourceAst(abs, text, ts.ScriptKind.TS);
      if (specInfo && specProjections.size > 0) {
        const specImports = collectImportedNames(sf, abs, specInfo.abs);
        const aliases = collectAstAliases(sf, source, allowSpecType ? specType : undefined);
        collectProjectionCalls(
          sf,
          specImports,
          specProjections,
          (arg) => arg && ts.isIdentifier(arg) && aliases.has(arg.text),
          bound,
        );
      }
      if (allowNative && nativeInfo && nativeBindings.size > 0) {
        const nativeImports = collectImportedNames(sf, abs, nativeInfo.abs);
        collectProjectionCalls(
          sf,
          nativeImports,
          nativeBindings,
          (arg) => arg && ts.isStringLiteral(arg) && arg.text === sources.engine,
          bound,
        );
      }
    }
  };
  scanTsFiles(sources.generators.tsFiles, false, true);
  scanTsFiles(sources.library.tsFiles, true, false);
  return bound;
};

const generateThreeProducerRegistry = (root) => {
  const { discoverLookPhase2Inventory, renderThreeProducerRegistry } = requireViaTsRegister(
    path.join(REPO_ROOT, 'packages/engine-core/src/sdk/temporalCamera/discovery.ts'),
  );
  const library = loadSdkLibraryBundle(root);
  const inventory = discoverLookPhase2Inventory('three', 'v185', library);
  return renderThreeProducerRegistry(inventory, { mode: 'module' });
};

const syncProducerRegistry = (root, write = false) => {
  const abs = path.join(root, THREE_PRODUCER_REGISTRY_REL);
  let next;
  try {
    next = generateThreeProducerRegistry(root);
  } catch (error) {
    return {
      written: false,
      errors: [`${THREE_PRODUCER_REGISTRY_REL}: ${error.message}`],
    };
  }
  const current = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n') : null;
  if (current === next) return { written: false, errors: [] };
  if (write) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, next);
    return { written: true, errors: [] };
  }
  return {
    written: false,
    errors: [
      `${THREE_PRODUCER_REGISTRY_REL}: generated Phase 2 producer registry drifted; run node scripts/quality/sdkParityBindings.js --write`,
    ],
  };
};

const emittedSdkOutputs = (root) => {
  const entry = path.join(root, GENERATOR_ENTRYPOINT);
  const files = Object.fromEntries(Object.keys(ENGINES).map((engine) => [engine, []]));
  if (!fs.existsSync(entry)) {
    return {
      files,
      errors: [`${GENERATOR_ENTRYPOINT}: SDK generator source is missing generateRuntimeSdk`],
    };
  }
  const errors = [];
  if (root === REPO_ROOT) {
    errors.push(...syncProducerRegistry(root, false).errors);
  }
  let generateRuntimeSdk;
  try {
    ({ generateRuntimeSdk } = requireViaTsRegister(entry));
    if (typeof generateRuntimeSdk !== 'function') {
      throw new Error('SDK generator source is missing generateRuntimeSdk');
    }
  } catch (error) {
    return { files, errors: [`${GENERATOR_ENTRYPOINT}: ${error.message}`] };
  }
  for (const engine of Object.keys(ENGINES)) {
    try {
      files[engine] = generateRuntimeSdk(engine)
        .filter((file) => HOST_EXT_SET.has(path.extname(file.fileName)))
        .map((file) => ({
          fileName: file.fileName,
          content: file.content,
          code: stripComments(file.content, path.extname(file.fileName), file.fileName).code,
        }));
    } catch (error) {
      errors.push(`${engine}: SDK generator failed: ${error.message}`);
    }
  }
  return { files, errors };
};

if (require.main === module) {
  const write = process.argv.includes('--write');
  const result = syncProducerRegistry(REPO_ROOT, write);
  if (result.written) {
    process.stdout.write(`sdk-parity: regenerated ${THREE_PRODUCER_REGISTRY_REL}\n`);
  }
  if (result.errors.length > 0) {
    for (const err of result.errors) process.stderr.write(`sdk-parity: ${err}\n`);
    process.exitCode = 1;
  } else if (!result.written) {
    process.stdout.write(`sdk-parity: ${THREE_PRODUCER_REGISTRY_REL} ok\n`);
  }
}

module.exports = Object.freeze({
  ENGINES,
  ENGINE_FILE_EXTENSIONS,
  REPO_ROOT,
  boundTuningKeys,
  createSourceReader,
  emittedSdkOutputs,
  engineSources,
  loadSpecContract,
  requireViaTsRegister,
});
