const fs = require('node:fs');
const path = require('node:path');
const { createRequire, isBuiltin } = require('node:module');
const ts = require('typescript');
const { collectDirectoryFiles, collectTypeScriptFiles } = require('../shared');
const { getSourceAst } = require('./astCache');
const { domainLoadSpecifiers } = require('./ciDomainLoads');
const { analyzeModule, moduleHasEffects } = require('./moduleSyntax');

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

const resolveImport = (fromFile, specifier, knownFiles, compilerOptions, cache, host = ts.sys) => {
  if (specifier.startsWith('.')) {
    const base = path.resolve(path.dirname(fromFile), specifier.split(/[?#]/)[0]);
    const local = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
      `${base}.js`,
      `${base}.mjs`,
      `${base}.cjs`,
      `${base}.json`,
      path.join(base, 'index.js'),
    ].find((candidate) => knownFiles.has(candidate));
    if (local) return { resolvedFileName: local };
  }
  return ts.resolveModuleName(specifier, fromFile, compilerOptions, host, cache).resolvedModule;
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
      if (specifier === '@ashfox/cli/dist/ashfox.cjs') {
        const entry = path.join(rootDir, 'apps/cli/src/main.ts');
        return knownFiles.has(entry) ? entry : null;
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

const loadModuleGraph = (roots, repoRoot) =>
  loadModuleClosureIndex(roots, repoRoot, readCompilerOptions(repoRoot)).runtime;

/** Returns all files reachable from `entryFiles` in `graph`, or `null` when any reached dependency is unprovable. */
const reachableFiles = (graph, entryFiles) => {
  const entries = [...entryFiles].map((file) => path.resolve(file));
  if (entries.length === 0 || entries.some((entry) => !graph.has(entry))) return null;
  const visited = new Set(entries);
  const stack = [...entries];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!graph.has(current) || graph.unresolved.has(current)) return null;
    for (const next of graph.get(current)) {
      if (visited.has(next)) continue;
      visited.add(next);
      stack.push(next);
    }
  }
  return visited;
};

const exportNames = (modules) => {
  const cache = new Map();
  const read = (file, visiting = new Set()) => {
    if (cache.has(file)) return cache.get(file);
    const info = modules.get(file);
    if (!info || info.opaque || visiting.has(file)) return null;
    visiting.add(file);
    const names = new Set([...info.local, ...info.named.keys()]);
    for (const target of info.stars) {
      const nested = read(target, visiting);
      if (!nested) return null;
      for (const name of nested) if (name !== 'default') names.add(name);
    }
    visiting.delete(file);
    cache.set(file, names);
    return names;
  };
  return read;
};
const createModuleClosureIndex = ({
  files,
  sources,
  compilerOptions = {},
  rootDir = process.cwd(),
  assetFiles = [],
  overlay = new Map(),
}) => {
  const knownFiles = new Set([...files, ...assetFiles]);
  const cache = ts.createModuleResolutionCache(rootDir, (fileName) => fileName, compilerOptions);
  const directories = new Set([...overlay.keys()].map((file) => path.dirname(file)));
  for (const dir of directories) if (dir !== path.dirname(dir)) directories.add(path.dirname(dir));
  const host = {
    ...ts.sys,
    fileExists: (file) =>
      overlay.has(file) ? overlay.get(file) !== null : ts.sys.fileExists(file),
    directoryExists: (dir) => directories.has(dir) || ts.sys.directoryExists(dir),
  };
  const aliases = Object.keys(compilerOptions.paths ?? {}).map((pattern) => pattern.split('*')[0]);
  const resolveSource = (file, specifier) => {
    if (specifier === '@ashfox/cli/dist/ashfox.cjs') {
      const entry = path.join(rootDir, 'apps/cli/src/main.ts');
      return knownFiles.has(entry) ? entry : null;
    }
    const result = resolveImport(file, specifier, knownFiles, compilerOptions, cache, host);
    const target = result && path.resolve(result.resolvedFileName);
    return knownFiles.has(target) ? target : null;
  };
  const modules = new Map();
  // Product entries bind their own workers. Type-only and late-bound worker edges
  // still belong to the test graph, but do not pull world code into every bundle.
  const runtime = Object.assign(new Map(), { unresolved: new Set() });
  for (const file of files) {
    const source = sources.get(file);
    if (typeof source !== 'string') continue;
    let unresolved = false;
    let canLaunchDescendant = false;
    const targets = new Set();
    const resolve = (specifier, staticLoad = true) => {
      canLaunchDescendant ||= /^(?:node:)?(?:child_process|worker_threads)$/.test(specifier);
      const target = resolveSource(file, specifier);
      if (
        !target &&
        (specifier.startsWith('.') ||
          specifier.startsWith('@ashfox/') ||
          aliases.some((prefix) => specifier.startsWith(prefix)))
      )
        unresolved = true;
      if (staticLoad && target && sources.has(target)) targets.add(target);
      return target;
    };
    const info = analyzeModule(file, source, resolve, domainLoadSpecifiers(rootDir, file));
    runtime.set(file, [...targets]);
    if (unresolved) runtime.unresolved.add(file);
    info.unresolved = unresolved;
    info.unknown ||= unresolved;
    info.canLaunchDescendant = canLaunchDescendant;
    modules.set(file, info);
  }
  return {
    runtime,
    knownFiles,
    modules,
    sources,
    resolveSource,
    exportNames: exportNames(modules),
  };
};
const reExports = (info) =>
  [...info.stars, ...[...info.named.values()].map((entry) => entry.target)].filter(Boolean);
const resolveModuleClosure = (index, entryFile, binding) => {
  const { modules, knownFiles, exportNames: namesOf } = index;
  const files = new Set();
  const full = new Set();
  const barrels = new Set();
  const symbols = new Map();
  let hasDynamicSpecifier = false;

  const visit = (file, names = null) => {
    if (full.has(file)) return;
    files.add(file);
    const info = modules.get(file);
    if (!info) {
      hasDynamicSpecifier ||= !knownFiles.has(file);
      return;
    }
    if (binding && !info.transparent) return;
    hasDynamicSpecifier ||= info.unknown;
    if (!names || !info.transparent || info.stars.some((target) => !namesOf(target))) {
      full.add(file);
      for (const imp of info.imports) visit(imp.target, imp.names);
      for (const target of reExports(info)) visit(target);
      return;
    }
    sideEffects(file, info);
    if (!symbols.has(file)) symbols.set(file, new Set());
    for (const name of names) {
      if (symbols.get(file).has(name)) continue;
      symbols.get(file).add(name);
      if (!visitSymbol(name, info)) {
        visit(file);
        return;
      }
    }
  };

  const sideEffects = (file, info) => {
    if (barrels.has(file)) return;
    barrels.add(file);
    files.add(file);
    hasDynamicSpecifier ||= info.unknown;
    for (const imp of info.imports) if (imp.sideEffect) visit(imp.target);
    for (const binding of info.eagerBindings) {
      const imported = info.bindings.get(binding);
      if (imported) visit(imported.target, imported.names);
    }
    for (const target of reExports(info)) {
      const nested = modules.get(target);
      if (nested?.transparent) sideEffects(target, nested);
      else if (nested?.barrel) visit(target);
    }
  };

  const visitSymbol = (name, info) => {
    if (info.named.has(name)) {
      const entry = info.named.get(name);
      if (!entry.target) return false;
      visit(entry.target, entry.names);
      return true;
    }
    if (info.local.has(name)) {
      for (const imp of info.imports) visit(imp.target, imp.names);
      return true;
    }
    const matches = info.stars.filter((target) => name !== 'default' && namesOf(target)?.has(name));
    for (const target of matches) visit(target, new Set([name]));
    return matches.length > 0;
  };

  visit(entryFile, binding?.names);
  if (binding) return { files };
  const eager = eagerModuleClosure(index, entryFile);
  for (const file of eager) {
    const info = modules.get(file);
    if (!info ? !knownFiles.has(file) : info.unknown) hasDynamicSpecifier = true;
  }
  const opaqueReads = [...eager].some((file) => modules.get(file)?.opaqueReads);
  if (opaqueReads) eager.forEach((file) => files.add(file));
  return { files, hasDynamicSpecifier, eager, opaqueReads };
};
const eagerModuleClosure = (index, entryFile) => {
  const files = new Set([entryFile]);
  for (const file of files) {
    const info = index.modules.get(file);
    if (!info) continue;
    for (const target of [...info.imports.map((imp) => imp.target), ...reExports(info)])
      files.add(target);
  }
  return files;
};

// Reverse edges for value flow and for initialization are different. Resolve each
// named import through transparent re-exports before adding an edge. A side effect
// in a skipped sibling is still intersected with the entire eager load set.
const consumerCache = new WeakMap();
const indexConsumers = (index) => {
  if (consumerCache.has(index)) return consumerCache.get(index);
  const reverse = new Map();
  for (const [file, info] of index.modules) {
    const imports = [...info.imports];
    if (!info.transparent)
      for (const target of reExports(info)) imports.push({ target, names: null });
    for (const imp of imports) {
      const inputs = index.modules.get(imp.target)?.transparent
        ? resolveModuleClosure(index, imp.target, imp).files
        : [imp.target];
      for (const dep of inputs) {
        if (!reverse.has(dep)) reverse.set(dep, []);
        reverse.get(dep).push({ file, initializes: info.initializers?.has(imp.target) });
      }
    }
  }
  consumerCache.set(index, reverse);
  return reverse;
};

const affectedEffectfulModules = (index, changedFiles, baseSources = new Map()) => {
  const reverse = indexConsumers(index);
  const affected = new Set(changedFiles);
  const out = new Set();
  for (const file of changedFiles) {
    if (
      index.modules.get(file)?.effectful ||
      (baseSources.has(file) && moduleHasEffects(getSourceAst(file, baseSources.get(file))))
    )
      out.add(file);
  }
  for (const file of affected) {
    for (const edge of reverse.get(file) ?? []) {
      if (edge.initializes) out.add(edge.file);
      affected.add(edge.file);
    }
  }
  return out;
};
const loadModuleClosureIndex = (roots, rootDir, compilerOptions, overlay = new Map()) => {
  const options = {
    extensions: ['.ts', '.tsx', '.glsl', '.json', '.js', '.mjs', '.cjs'],
    ignoredDirs: ['dist', 'node_modules', '.ashfox', '.ashfox-cache'],
  };
  const assetFiles = roots.flatMap((root) =>
    fs.existsSync(root) ? collectDirectoryFiles(root, options).map((entry) => entry.fullPath) : [],
  );
  const inventory = new Set(assetFiles);
  const manifest = path.join(rootDir, 'package.json');
  if (fs.existsSync(manifest)) inventory.add(manifest);
  for (const [file, source] of overlay) {
    if (source === null) inventory.delete(file);
    else inventory.add(file);
  }
  const files = [...inventory].filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  const sources = new Map(
    files.map((file) => [file, overlay.get(file) ?? fs.readFileSync(file, 'utf8')]),
  );
  return createModuleClosureIndex({
    files,
    sources,
    compilerOptions,
    rootDir,
    assetFiles: inventory,
    overlay,
  });
};

module.exports = {
  affectedEffectfulModules,
  createModuleClosureIndex,
  dependencyGraph,
  eagerModuleClosure,
  importSpecifiers,
  indexConsumers,
  loadModuleClosureIndex,
  loadModuleGraph,
  reachableFiles,
  resolveModuleClosure,
  sourceFiles: collectTypeScriptFiles,
};
