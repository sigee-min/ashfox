const fs = require('node:fs');
const path = require('node:path');
const { createRequire, isBuiltin } = require('node:module');
const ts = require('typescript');
const { collectTypeScriptFiles } = require('../shared');

const importSpecifiers = (source, file = 'module.ts', includeTypes = false) => {
  const { importedFiles } = ts.preProcessFile(source, true, true);
  if (includeTypes) return importedFiles.map(({ fileName }) => fileName);
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const typeOnlyPositions = new Set();
  for (const statement of parsed.statements) {
    if (
      (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly) ||
      (ts.isExportDeclaration(statement) && statement.isTypeOnly && statement.moduleSpecifier)
    ) {
      typeOnlyPositions.add(statement.moduleSpecifier.getStart(parsed));
    }
  }
  return importedFiles
    .filter(({ pos }) => !typeOnlyPositions.has(pos))
    .map(({ fileName }) => fileName);
};

const resolveImport = (fromFile, specifier, knownFiles, compilerOptions, cache) => {
  if (specifier.startsWith('.')) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    const local = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
    ].find((candidate) => knownFiles.has(candidate));
    if (local) return { resolvedFileName: local };
  }
  return ts.resolveModuleName(specifier, fromFile, compilerOptions, ts.sys, cache).resolvedModule;
};

const runtimeTarget = (file, specifier) => {
  try {
    return createRequire(file).resolve(specifier);
  } catch {
    return null;
  }
};

const dependencyGraph = (
  files,
  sources,
  compilerOptions = {},
  sharedFiles = [],
  { includeTypes = false } = {},
) => {
  const knownFiles = new Set([...files, ...sharedFiles]);
  const sourceSet = new Set(files);
  const cache = ts.createModuleResolutionCache(
    process.cwd(),
    (fileName) => fileName,
    compilerOptions,
  );
  const graph = Object.assign(new Map(), { unresolved: new Set() });
  for (const file of files) {
    const targets = new Set();
    for (const specifier of importSpecifiers(sources.get(file), file, includeTypes)) {
      if (isBuiltin(specifier)) continue;
      if (specifier.startsWith('@ashfox/')) {
        const runtime = runtimeTarget(file, specifier);
        if (sourceSet.has(runtime)) targets.add(runtime);
        else if (!knownFiles.has(runtime)) graph.unresolved.add(file);
      }
      const result = resolveImport(file, specifier, knownFiles, compilerOptions, cache);
      const target = result && path.resolve(result.resolvedFileName);
      if (sourceSet.has(target)) targets.add(target);
      else if (knownFiles.has(target))
        continue; // Shared data is hashed independently.
      else if (
        result?.isExternalLibraryImport &&
        !specifier.startsWith('@ashfox/') &&
        !specifier.startsWith('.')
      )
        continue; // External packages are pinned by the lockfile.
      else graph.unresolved.add(file);
    }
    graph.set(file, [...targets]);
  }
  return graph;
};

const readCompilerOptions = (repoRoot, configName = 'tsconfig.json') => {
  const configPath = path.join(repoRoot, configName);
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  }
  return ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath)).options;
};

const loadModuleGraph = (roots, repoRoot, sharedFiles = []) => {
  const compilerOptions = readCompilerOptions(repoRoot);
  const files = collectTypeScriptFiles(roots);
  const sources = new Map(files.map((file) => [file, fs.readFileSync(file, 'utf8')]));
  return dependencyGraph(files, sources, compilerOptions, sharedFiles);
};

/** Returns all files reachable from `entryFiles` in `graph`, or `null` when any reached dependency is unprovable. */
const reachableFiles = (graph, entryFiles) => {
  const entries = [...entryFiles].map((file) => path.resolve(file));
  if (entries.length === 0 || entries.some((entry) => !graph.has(entry))) return null;
  const visited = new Set(entries);
  const stack = [...entries];
  while (stack.length > 0) {
    const current = stack.pop();
    if (graph.unresolved.has(current)) return null;
    for (const next of graph.get(current)) {
      if (visited.has(next)) continue;
      visited.add(next);
      stack.push(next);
    }
  }
  return visited;
};

module.exports = {
  dependencyGraph,
  importSpecifiers,
  loadModuleGraph,
  reachableFiles,
  sourceFiles: collectTypeScriptFiles,
};
