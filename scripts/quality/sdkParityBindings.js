'use strict';

/**
 * Engine source scanning, comment/literal blanking, portable manifest key
 * binding detection, and emitted SDK inspection for the SDK parity gate.
 */

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { getSourceAst } = require('./workspaceContext');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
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
    const views = ctx
      .listFiles(dir, { extensions: HOST_FILE_EXTENSIONS, ignoredDirs: [] })
      .map(({ abs }) => read(abs));
    return {
      code: views.map((view) => view.code).join('\n'),
      files: views.map(({ code }) => code),
    };
  };
  return {
    generators: corpus(ENGINES[engine].generators),
    library: corpus(`packages/library/sdk/${engine}`),
  };
};

const boundTuningKeys = (sources, { source, specType }) => {
  const generators = sources.generators.code;
  const bound = new Set();
  addAliasKeyAccesses(generators, sourceAliases(generators, source), bound);
  for (const code of sources.library.files) {
    addAliasKeyAccesses(code, sourceAliases(code, source, specType), bound);
  }
  return bound;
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
