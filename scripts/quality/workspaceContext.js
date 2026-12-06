'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { readDevelopmentManifest } = require('./manifest');
const { textCompare } = require('./manifest/contract');
const { getSourceAst } = require('./astCache');
const {
  dependencyGraph: buildDependencyGraph,
  sourceFiles: walkTsFiles,
} = require('./moduleGraph');

const CODE_EXTENSIONS = /\.(?:[cm]?js|tsx?)$/u;
const SKIP_DIRS = new Set(['dist', 'node_modules']);

const walkCodeRoot = (root, repoRoot) => {
  const results = [];
  if (!fs.existsSync(root)) return results;
  const visit = (directory) => {
    const entries = fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => textCompare(a.name, b.name));
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile() && CODE_EXTENSIONS.test(entry.name)) {
        results.push({ abs: target, rel: path.relative(repoRoot, target).replace(/\\/g, '/') });
      }
    }
  };
  visit(root);
  return results;
};

/**
 * Shared SSOT context for quality & architectural gates: one directory walk,
 * one cached read per source file, one TS AST parse per file, one module-resolution
 * cached import graph, and one TS program for deadcode visitors.
 */
const createWorkspaceContext = (repoRoot = path.resolve(__dirname, '..', '..')) => {
  let manifestCache = null;
  const tsConfigs = new Map();
  let ownerDirsCache = null;
  let pkgWorkspacesCache = null;
  let sourceFilesCache = null;
  const sourceCache = new Map();
  const codeRootCache = new Map();
  const graphCache = new Map();
  const programCache = new Map();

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
      const configPath = path.join(repoRoot, name);
      const read = ts.readConfigFile(configPath, ts.sys.readFile);
      if (read.error) {
        throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
      }
      parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath));
      tsConfigs.set(name, parsed);
    }
    return parsed;
  };

  const ownerWorkspaces = () => {
    if (!ownerDirsCache) {
      ownerDirsCache = manifest().architecture.workspaceSourceScopes.flatMap((scope) =>
        fs
          .readdirSync(path.join(repoRoot, scope), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .sort((a, b) => textCompare(a.name, b.name))
          .map((entry) => path.join(repoRoot, scope, entry.name))
          .filter((dir) => fs.existsSync(path.join(dir, 'package.json')))
          .map((directory) => ({ directory })),
      );
    }
    return ownerDirsCache;
  };

  const workspaceSourceRoots = () => {
    if (!pkgWorkspacesCache) {
      pkgWorkspacesCache = ownerWorkspaces()
        .map(({ directory }) => directory)
        .filter((dir) => fs.existsSync(path.join(dir, 'src')))
        .map((dir) => path.join(dir, 'src'));
    }
    return pkgWorkspacesCache;
  };

  const sourceFiles = () => {
    if (!sourceFilesCache) sourceFilesCache = workspaceSourceRoots().flatMap(walkTsFiles);
    return sourceFilesCache;
  };

  const sourcesMap = (files = sourceFiles()) =>
    new Map(files.map((file) => [file, readSource(file)]));

  const ast = (file, source = readSource(file)) => getSourceAst(file, source);

  const dependencyGraph = (options = compilerConfig().options) => {
    if (!graphCache.has(options)) {
      const files = sourceFiles();
      graphCache.set(options, buildDependencyGraph(files, sourcesMap(files), options));
    }
    return graphCache.get(options);
  };

  const codeFiles = (relRoot) => {
    let list = codeRootCache.get(relRoot);
    if (!list) {
      list = walkCodeRoot(path.join(repoRoot, relRoot), repoRoot);
      codeRootCache.set(relRoot, list);
    }
    return list;
  };

  const deadcodeProgram = (tsconfigName = 'config/tsconfig.deadcode.json') => {
    let program = programCache.get(tsconfigName);
    if (!program) {
      const cfg = compilerConfig(tsconfigName);
      program = ts.createProgram(cfg.fileNames, cfg.options);
      programCache.set(tsconfigName, program);
    }
    return program;
  };

  const runVisitors = (visitors) => {
    const context = api;
    return visitors.map((visitor) => visitor(context));
  };

  const api = {
    ast,
    codeFiles,
    compilerConfig,
    deadcodeProgram,
    dependencyGraph,
    manifest,
    ownerWorkspaces,
    readSource,
    repoRoot,
    runVisitors,
    sourceFiles,
    sourcesMap,
    workspaceSourceRoots,
  };
  return api;
};

module.exports = Object.freeze({
  createWorkspaceContext,
});
