'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const {
  collectDirectoryFiles,
  collectTypeScriptFiles,
  compareText,
  readJson,
  sha256,
} = require('../shared');
const { readDevelopmentManifest } = require('./manifest');

const CODE_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs', '.ts', '.tsx']);
const SKIP_DIRS = Object.freeze(['dist', 'node_modules']);
const MAX_CACHED_PROGRAMS = 32;

const astCache = new Map();
const programCache = new Map();

const scriptKindFor = (file, explicit) => {
  if (explicit !== undefined) return explicit;
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/u.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
};

const getSourceAst = (file, source, scriptKind) => {
  const kind = scriptKindFor(file, scriptKind);
  const key = `${kind}:${file}`;
  const cached = astCache.get(key);
  if (cached && cached.source === source) return cached.sourceFile;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
  astCache.set(key, { source, sourceFile });
  return sourceFile;
};

const readTsConfig = (repoRoot, name = 'tsconfig.json') => {
  const configPath = path.join(repoRoot, name);
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  }
  return ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath));
};

const canonicalOptionsKey = (options = {}) =>
  JSON.stringify(
    Object.keys(options)
      .sort(compareText)
      .map((key) => [key, options[key]]),
  );

const rememberProgram = (key, value) => {
  if (programCache.size >= MAX_CACHED_PROGRAMS) {
    programCache.delete(programCache.keys().next().value);
  }
  programCache.set(key, value);
  return value;
};

const contentRevisionFor = (files) => {
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(file);
    hash.update('\0');
    if (fs.existsSync(file)) hash.update(fs.readFileSync(file));
    hash.update('\0');
  }
  return hash.digest('hex');
};

const getProgram = ({ root, configName, fileNames, options }) => {
  const absRoot = path.resolve(root);
  const resolved = configName ? readTsConfig(absRoot, configName) : null;
  const files = [...(fileNames ?? resolved.fileNames)]
    .map((file) => path.resolve(absRoot, file))
    .sort(compareText);
  const mergedOptions = options ?? resolved.options;
  const key = JSON.stringify([
    'disk',
    absRoot,
    configName ?? '',
    canonicalOptionsKey(mergedOptions),
    files.length,
    contentRevisionFor(files),
  ]);
  const cached = programCache.get(key);
  if (cached) return cached;
  return rememberProgram(key, ts.createProgram(files, mergedOptions));
};

const getVirtualProgram = (
  fileName,
  content,
  options = { noLib: true, noResolve: true, types: [] },
  scriptKind,
) => {
  const kind = scriptKindFor(fileName, scriptKind);
  const key = JSON.stringify([
    'virtual',
    fileName,
    kind,
    canonicalOptionsKey(options),
    sha256(content),
  ]);
  const cached = programCache.get(key);
  if (cached) return cached;
  const sourceFile = ts.createSourceFile(fileName, content, ts.ScriptTarget.Latest, true, kind);
  const host = {
    ...ts.createCompilerHost(options),
    getSourceFile: (name) => (name === fileName ? sourceFile : undefined),
    fileExists: (name) => name === fileName,
    readFile: (name) => (name === fileName ? content : undefined),
  };
  const program = ts.createProgram([fileName], options, host);
  return rememberProgram(key, { program, sourceFile, checker: program.getTypeChecker() });
};

/**
 * Shared SSOT context for quality & architectural gates: normalized directory
 * inventory, cached source reads, script-kind-aware AST cache, import graph,
 * and content-keyed TypeScript program reuse (disk and isolated virtual).
 */
const createWorkspaceContext = (repoRoot = path.resolve(__dirname, '..', '..')) => {
  let manifestCache = null;
  const tsConfigs = new Map();
  let pkgRootsCache = null;
  let pkgWorkspacesCache = null;
  let sourceFilesCache = null;
  const sourceCache = new Map();
  const listCache = new Map();
  const graphCache = new Map();

  const manifest = () => {
    if (!manifestCache) manifestCache = readDevelopmentManifest(repoRoot);
    return manifestCache;
  };

  const readSource = (filePath) => {
    const abs = path.isAbsolute(filePath) ? filePath : path.join(repoRoot, filePath);
    let text = sourceCache.get(abs);
    if (text === undefined) {
      text = fs.readFileSync(abs, 'utf8');
      sourceCache.set(abs, text);
    }
    return text;
  };

  const compilerConfig = (name = 'tsconfig.json') => {
    let parsed = tsConfigs.get(name);
    if (!parsed) {
      parsed = readTsConfig(repoRoot, name);
      tsConfigs.set(name, parsed);
    }
    return parsed;
  };

  const workspacePackageRoots = () => {
    if (!pkgRootsCache) {
      const rootPkg = readJson(path.join(repoRoot, 'package.json'));
      pkgRootsCache = (rootPkg.workspaces ?? [])
        .map((workspace) => path.join(repoRoot, workspace))
        .filter((dir) => fs.existsSync(path.join(dir, 'package.json')));
    }
    return pkgRootsCache;
  };

  const workspaceSourceRoots = () => {
    if (!pkgWorkspacesCache) {
      pkgWorkspacesCache = manifest().architecture.workspaceSourceScopes.flatMap((scope) =>
        fs
          .readdirSync(path.join(repoRoot, scope), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .sort((a, b) => compareText(a.name, b.name))
          .map((entry) => path.join(repoRoot, scope, entry.name))
          .filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
          .map((dir) => path.join(dir, 'src'))
          .filter((dir) => fs.existsSync(dir)),
      );
    }
    return pkgWorkspacesCache;
  };

  const additionalSourceRoots = () => {
    const roots = manifest().architecture.additionalSourceRoots ?? [];
    if (!Array.isArray(roots)) {
      throw new Error('Invalid architecture.additionalSourceRoots: expected an array');
    }
    return roots.map((relRoot) => {
      if (typeof relRoot !== 'string' || relRoot.trim().length === 0) {
        throw new Error(`Invalid architecture.additionalSourceRoots entry: ${String(relRoot)}`);
      }
      const abs = path.join(repoRoot, relRoot);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
        throw new Error(`Missing architecture.additionalSourceRoots directory: ${relRoot}`);
      }
      return abs;
    });
  };

  const listSourceFiles = () => {
    if (!sourceFilesCache) {
      const roots = [...workspaceSourceRoots(), ...additionalSourceRoots()];
      sourceFilesCache = [...new Set(collectTypeScriptFiles(roots))];
    }
    return sourceFilesCache;
  };

  const sourcesMap = (files = listSourceFiles()) =>
    new Map(files.map((file) => [file, readSource(file)]));

  const ast = (file, source = readSource(file), scriptKind) =>
    getSourceAst(file, source, scriptKind);

  const dependencyGraph = (options = compilerConfig().options) => {
    if (!graphCache.has(options)) {
      const { dependencyGraph: buildDependencyGraph } = require('./moduleGraph');
      const files = listSourceFiles();
      graphCache.set(
        options,
        buildDependencyGraph(files, sourcesMap(files), options, [], { includeTypes: true }),
      );
    }
    return graphCache.get(options);
  };

  const listFiles = (relRoot, { extensions, exactNames, ignoredDirs = SKIP_DIRS } = {}) => {
    const key = JSON.stringify([relRoot, extensions ?? null, exactNames ?? null, ignoredDirs]);
    let list = listCache.get(key);
    if (!list) {
      const root = path.isAbsolute(relRoot) ? relRoot : path.join(repoRoot, relRoot);
      list = fs.existsSync(root)
        ? collectDirectoryFiles(root, { extensions, exactNames, ignoredDirs }).map((entry) => ({
            abs: entry.fullPath,
            rel: path.relative(repoRoot, entry.fullPath).replace(/\\/g, '/'),
          }))
        : [];
      listCache.set(key, list);
    }
    return list;
  };

  const codeFiles = (relRoot) => listFiles(relRoot, { extensions: CODE_EXTENSIONS });

  const deadcodeProgram = (tsconfigName = 'scripts/config/tsconfig.deadcode.json') =>
    getProgram({ root: repoRoot, configName: tsconfigName });

  return {
    additionalSourceRoots,
    ast,
    codeFiles,
    compilerConfig,
    deadcodeProgram,
    dependencyGraph,
    listFiles,
    manifest,
    readSource,
    repoRoot,
    sourceFiles: listSourceFiles,
    sourcesMap,
    workspacePackageRoots,
    workspaceSourceRoots,
  };
};

module.exports = Object.freeze({
  createWorkspaceContext,
  getProgram,
  getSourceAst,
  getVirtualProgram,
});
