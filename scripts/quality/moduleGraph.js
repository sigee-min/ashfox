const fs = require('node:fs');
const path = require('node:path');
const { createRequire, isBuiltin } = require('node:module');
const ts = require('typescript');
const { collectDirectoryFiles } = require('../shared');
const { getSourceAst } = require('./astCache');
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
      if (specifier === '@ashfox/cli/dist/ashfox.cjs') {
        const entry = path.resolve('apps/cli/src/main.ts');
        if (sourceSet.has(entry)) targets.add(entry);
        else graph.unresolved.add(file);
        continue;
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

// Only statically bound loads contribute to each product cache key.
// Dynamic domain entry points are owned by the product oracle.
function visitLoads(sf, resolve) {
  const visit = (node) => {
    if (ts.isImportDeclaration(node))
      resolve(node.moduleSpecifier.text, !node.importClause?.isTypeOnly);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier)
      resolve(node.moduleSpecifier.text, !node.isTypeOnly);
    else if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression))
      resolve(node.expression.text, true);
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        /^require(?:\s*\.\s*resolve)?$/.test(node.expression.getText(sf)))
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) resolve(arg.text, true);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    )
      resolve(node.argument.literal.text, false);
    ts.forEachChild(node, visit);
  };
  visit(sf);
}
const loadModuleGraph = (roots, rootDir) => {
  const compilerOptions = readCompilerOptions(rootDir);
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

  const cache = ts.createModuleResolutionCache(rootDir, (name) => name, compilerOptions);
  const aliases = Object.keys(compilerOptions.paths ?? {}).map((pattern) => pattern.split('*')[0]);
  const files = new Set([...inventory].filter((file) => /\.[cm]?[jt]sx?$/.test(file)));
  const runtime = Object.assign(new Map(), { unresolved: new Set() });
  for (const file of files) {
    const targets = new Set();
    visitLoads(getSourceAst(file, fs.readFileSync(file, 'utf8')), (specifier, staticLoad) => {
      const result = resolveImport(file, specifier, inventory, compilerOptions, cache);
      const target = result && path.resolve(result.resolvedFileName);
      if (
        !inventory.has(target) &&
        (specifier.startsWith('.') ||
          specifier.startsWith('@ashfox/') ||
          aliases.some((prefix) => specifier.startsWith(prefix)))
      )
        runtime.unresolved.add(file);
      if (staticLoad && files.has(target)) targets.add(target);
    });
    runtime.set(file, [...targets]);
  }
  return runtime;
};
module.exports = { dependencyGraph, importSpecifiers, loadModuleGraph, reachableFiles };
