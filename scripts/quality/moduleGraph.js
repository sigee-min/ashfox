const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { collectTypeScriptFiles } = require('../shared');

const importSpecifiers = (source) => {
  const values = [];
  const pattern = /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?)['"]([^'"]+)['"]/g;
  let match;
  while ((match = pattern.exec(source)) !== null) values.push(match[1]);
  return values;
};

const resolveImport = (fromFile, specifier, knownFiles, compilerOptions, cache) => {
  if (specifier.startsWith('.')) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    return (
      [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')].find(
        (candidate) => knownFiles.has(candidate),
      ) ?? null
    );
  }
  const resolved = ts.resolveModuleName(specifier, fromFile, compilerOptions, ts.sys, cache)
    .resolvedModule?.resolvedFileName;
  if (!resolved) return null;
  const target = path.resolve(resolved);
  return knownFiles.has(target) ? target : null;
};

const dependencyGraph = (files, sources, compilerOptions = {}) => {
  const knownFiles = new Set(files);
  const cache = ts.createModuleResolutionCache(
    process.cwd(),
    (fileName) => fileName,
    compilerOptions,
  );
  return new Map(
    files.map((file) => [
      file,
      importSpecifiers(sources.get(file))
        .map((specifier) => resolveImport(file, specifier, knownFiles, compilerOptions, cache))
        .filter((target) => target !== null),
    ]),
  );
};

const readCompilerOptions = (repoRoot, configName = 'tsconfig.json') => {
  const configPath = path.join(repoRoot, configName);
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  }
  return ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath)).options;
};

const loadModuleGraph = (roots, repoRoot, compilerOptions = readCompilerOptions(repoRoot)) => {
  const files = collectTypeScriptFiles(roots);
  const sources = new Map(files.map((file) => [file, fs.readFileSync(file, 'utf8')]));
  return dependencyGraph(files, sources, compilerOptions);
};

/** Returns all files reachable from `entryFiles` in `graph`, or `null` when an entry is missing. */
const reachableFiles = (graph, entryFiles) => {
  const entries = [...entryFiles].map((file) => path.resolve(file));
  if (entries.length === 0 || entries.some((entry) => !graph.has(entry))) return null;
  const visited = new Set(entries);
  const stack = [...entries];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const next of graph.get(current) ?? []) {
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
