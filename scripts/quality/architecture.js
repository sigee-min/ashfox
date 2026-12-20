const { createRequire, isBuiltin } = require('node:module');
const path = require('path');
const ts = require('typescript');
const { compareText, readJson } = require('../shared');
const { functionMetrics } = require('./complexity');
const { dependencyGraph: buildDependencyGraph, importSpecifiers } = require('./moduleGraph');
const {
  baselineRegressionViolations,
  compareCyclesToBaseline,
  compareMetricsToBaseline,
  limitsFromManifest,
  parseGateArgs,
  readBaseBaseline,
  readBaseline,
} = require('./ratchet');
const { createWorkspaceContext, getSourceAst } = require('./workspaceContext');

const SCOPED_LET_PREFIXES = Object.freeze([
  'packages/engine-core/src/compiler/',
  'packages/engine-core/src/export/',
]);

const topLevelLetViolations = (files, sources, root = repoRoot) => {
  const violations = [];
  for (const file of files) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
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

const repoRoot = path.resolve(__dirname, '..', '..');
const ctx = createWorkspaceContext(repoRoot);
const manifest = ctx.manifest();
const { architecture: architecturePolicy } = manifest;
const limits = limitsFromManifest(manifest);
const compilerOptions = ctx.compilerConfig().options;
const dependencyGraph = (files, sources) =>
  buildDependencyGraph(files, sources, compilerOptions, [], { includeTypes: true });
const workspacePackages = ctx.workspaceSourceRoots().map((sourceRoot) => {
  const pkgManifest = readJson(path.join(sourceRoot, '..', 'package.json'));
  return {
    name: pkgManifest.name,
    sourceRoot,
    dependencies: new Set(
      Object.keys({
        ...pkgManifest.dependencies,
        ...pkgManifest.devDependencies,
        ...pkgManifest.optionalDependencies,
        ...pkgManifest.peerDependencies,
      }),
    ),
  };
});

const maxFunctionLines = limits.lines;

const relativePath = (file) => path.relative(repoRoot, file).replace(/\\/g, '/');

const isTypeOnlyNamedImports = (clause) =>
  Boolean(
    clause &&
    !clause.name &&
    clause.namedBindings &&
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((el) => el.isTypeOnly),
  );

const isTypeOnlyNamedExports = (exportClause) =>
  Boolean(
    exportClause &&
    ts.isNamedExports(exportClause) &&
    exportClause.elements.length > 0 &&
    exportClause.elements.every((el) => el.isTypeOnly),
  );

const classifyImports = (source, file = 'module.ts') => {
  const sf = getSourceAst(file, source);
  const refs = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly = Boolean(
        node.importClause?.isTypeOnly || isTypeOnlyNamedImports(node.importClause),
      );
      refs.push({ specifier: node.moduleSpecifier.text, kind: typeOnly ? 'type' : 'runtime' });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const typeOnly = Boolean(node.isTypeOnly || isTypeOnlyNamedExports(node.exportClause));
      refs.push({ specifier: node.moduleSpecifier.text, kind: typeOnly ? 'type' : 'runtime' });
    } else if (ts.isExternalModuleReference(node) && ts.isStringLiteral(node.expression)) {
      refs.push({ specifier: node.expression.text, kind: 'runtime' });
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        /^require(?:\s*\.\s*resolve)?$/.test(node.expression.getText(sf)))
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg)) refs.push({ specifier: arg.text, kind: 'runtime' });
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      refs.push({ specifier: node.argument.literal.text, kind: 'type' });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return refs;
};

const resolveModuleTarget = (file, specifier, sourceSet, options, cache, root) => {
  if (specifier === '@ashfox/cli/dist/ashfox.cjs') {
    const entry = path.resolve(root, 'apps/cli/src/main.ts');
    return sourceSet.has(entry) ? entry : null;
  }
  if (specifier.startsWith('@ashfox/')) {
    try {
      const resolved = createRequire(file).resolve(specifier);
      if (sourceSet.has(resolved)) return resolved;
    } catch {
      // Fall through to TypeScript module resolution (handles path aliases and types).
    }
  }
  if (specifier.startsWith('.')) {
    const base = path.resolve(path.dirname(file), specifier.split(/[?#]/)[0]);
    const local = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, 'index.ts'),
      path.join(base, 'index.tsx'),
      `${base}.js`,
      `${base}.mjs`,
      `${base}.cjs`,
      path.join(base, 'index.js'),
    ].find((candidate) => sourceSet.has(candidate));
    if (local) return local;
  }
  const result = ts.resolveModuleName(specifier, file, options, ts.sys, cache).resolvedModule;
  const resolved = result && path.resolve(result.resolvedFileName);
  return resolved && sourceSet.has(resolved) ? resolved : null;
};

const typedDependencyGraph = (files, sources, options = compilerOptions, root = repoRoot) => {
  const sourceSet = new Set(files);
  const cache = ts.createModuleResolutionCache(root, (name) => name, options);
  const all = new Map();
  const runtime = new Map();
  const edgeKinds = new Map();
  for (const file of files) {
    const allTargets = new Set();
    const runtimeTargets = new Set();
    for (const ref of classifyImports(sources.get(file), file)) {
      if (isBuiltin(ref.specifier)) continue;
      const target = resolveModuleTarget(file, ref.specifier, sourceSet, options, cache, root);
      if (!target) continue;
      allTargets.add(target);
      if (ref.kind === 'runtime') runtimeTargets.add(target);
      const pair = `${path.relative(root, file).replace(/\\/g, '/')} -> ${path.relative(root, target).replace(/\\/g, '/')}`;
      if (ref.kind === 'runtime' || !edgeKinds.has(pair)) edgeKinds.set(pair, ref.kind);
    }
    all.set(file, [...allTargets].sort(compareText));
    runtime.set(file, [...runtimeTargets].sort(compareText));
  }
  return { all, runtime, edgeKinds };
};

const dependencyCycles = (graph) => {
  let nextIndex = 0;
  const indexes = new Map();
  const lowLinks = new Map();
  const stack = [];
  const stacked = new Set();
  const cycles = [];
  const visit = (file) => {
    indexes.set(file, nextIndex);
    lowLinks.set(file, nextIndex);
    nextIndex += 1;
    stack.push(file);
    stacked.add(file);
    for (const target of graph.get(file)) {
      if (!indexes.has(target)) {
        visit(target);
        lowLinks.set(file, Math.min(lowLinks.get(file), lowLinks.get(target)));
      } else if (stacked.has(target)) {
        lowLinks.set(file, Math.min(lowLinks.get(file), indexes.get(target)));
      }
    }
    if (lowLinks.get(file) !== indexes.get(file)) return;
    const component = [];
    let current;
    do {
      current = stack.pop();
      stacked.delete(current);
      component.push(current);
    } while (current !== file);
    if (component.length > 1 || graph.get(file).includes(file)) cycles.push(component);
  };
  for (const file of graph.keys()) {
    if (!indexes.has(file)) visit(file);
  }
  return cycles;
};

/**
 * Directional boundaries are stricter than cycle freedom. A dependency can
 * be acyclic and still invert the architecture, so keep the stable semantic
 * layers unaware of orchestration and mutation layers.
 */
const forbiddenDependencyRules = architecturePolicy.forbiddenDependencies;

const dependencyDirectionViolations = (graph) => {
  const violations = [];
  for (const [sourceFile, targets] of graph) {
    const source = relativePath(sourceFile);
    for (const rule of forbiddenDependencyRules) {
      if (!source.startsWith(rule.source)) continue;
      for (const targetFile of targets) {
        const target = relativePath(targetFile);
        if (rule.targets.some((prefix) => target.startsWith(prefix))) {
          violations.push({ source, target });
        }
      }
    }
  }
  return violations;
};

const undeclaredWorkspaceDependencies = (files, sources) => {
  const workspaceNames = workspacePackages
    .map(({ name }) => name)
    .filter((name) => typeof name === 'string')
    .sort((left, right) => right.length - left.length);
  const findings = new Map();
  for (const file of files) {
    const owner = workspacePackages.find(({ sourceRoot }) =>
      file.startsWith(`${sourceRoot}${path.sep}`),
    );
    if (!owner) continue;
    for (const specifier of importSpecifiers(sources.get(file), file)) {
      const target = workspaceNames.find(
        (name) => specifier === name || specifier.startsWith(`${name}/`),
      );
      if (!target || target === owner.name || owner.dependencies.has(target)) {
        continue;
      }
      const finding = {
        file: relativePath(file),
        owner: owner.name,
        target,
      };
      findings.set(`${finding.file}:${target}`, finding);
    }
  }
  return [...findings.values()];
};

const normalizeCycleComponents = (graph, edgeKinds, channel, root = repoRoot) => {
  const rel = (file) => path.relative(root, file).replace(/\\/g, '/');
  return dependencyCycles(graph)
    .map((component) => {
      const memberSet = new Set(component);
      const members = component.map(rel).sort(compareText);
      const edges = new Set();
      for (const file of component) {
        for (const target of graph.get(file) ?? []) {
          if (!memberSet.has(target)) continue;
          const pair = `${rel(file)} -> ${rel(target)}`;
          edges.add(channel === 'all' ? `${pair} [${edgeKinds.get(pair) ?? 'runtime'}]` : pair);
        }
      }
      return { members, edges: [...edges].sort(compareText) };
    })
    .sort((left, right) => compareText(left.members[0], right.members[0]));
};

const collectArchitectureFindings = ({ baselinePath, baseRef } = {}) => {
  const files = ctx.sourceFiles();
  const sources = ctx.sourcesMap(files);
  const { all, runtime, edgeKinds } = typedDependencyGraph(
    files,
    sources,
    compilerOptions,
    repoRoot,
  );
  const metrics = files
    .filter((file) => !file.endsWith('.d.ts'))
    .flatMap((file) => functionMetrics(relativePath(file), sources.get(file)));
  const cycles = {
    runtime: normalizeCycleComponents(runtime, edgeKinds, 'runtime', repoRoot),
    all: normalizeCycleComponents(all, edgeKinds, 'all', repoRoot),
  };
  const baseline = readBaseline(repoRoot, limits, baselinePath);
  const baseBaseline = readBaseBaseline(repoRoot, limits, baseRef);
  return {
    filesCount: files.length,
    cycles,
    findings: {
      baselineRegressions: baselineRegressionViolations(baseBaseline, baseline),
      lineViolations: compareMetricsToBaseline({
        metrics,
        baseline,
        metricNames: ['lines'],
        limits,
      }),
      cycleViolations: compareCyclesToBaseline({ cycles, baseline }),
      directionViolations: dependencyDirectionViolations(all),
      undeclaredDependencies: undeclaredWorkspaceDependencies(files, sources),
      topLevelLets: topLevelLetViolations(files, sources, repoRoot),
    },
  };
};

const printFindings = (items, format) => {
  for (const item of items) console.error(format(item));
};

const reportArchitectureFindings = (findings) => {
  printFindings(findings.baselineRegressions, (msg) => `architecture: ${msg}`);
  printFindings(findings.lineViolations, (msg) => `architecture: ${msg}`);
  printFindings(findings.cycleViolations, (msg) => `architecture: ${msg}`);
  printFindings(
    findings.directionViolations,
    (v) => `architecture: forbidden dependency ${v.source} -> ${v.target}`,
  );
  printFindings(
    findings.undeclaredDependencies,
    (f) => `architecture: ${f.owner} imports undeclared workspace ${f.target} in ${f.file}`,
  );
  printFindings(
    findings.topLevelLets,
    (f) =>
      `architecture: forbidden top-level mutable let "${f.name}" in ${f.file}:${f.line} (use explicit context or createLazyValue)`,
  );
};

const main = () => {
  try {
    const args = parseGateArgs(process.argv.slice(2));
    const { filesCount, cycles, findings } = collectArchitectureFindings(args);
    if (Object.values(findings).every((items) => items.length === 0)) {
      console.log(
        `ashfox architecture gate ok: ${filesCount} files, functions <= ${maxFunctionLines}, ` +
          `cycles ${cycles.runtime.length} runtime / ${cycles.all.length} all (ratcheted), ` +
          'layer direction and workspace manifests valid',
      );
      return;
    }
    reportArchitectureFindings(findings);
    process.exitCode = 1;
  } catch (error) {
    console.error(`architecture: ${error.message}`);
    process.exitCode = 1;
  }
};

if (require.main === module) main();

module.exports = {
  dependencyCycles,
  dependencyDirectionViolations,
  dependencyGraph,
  normalizeCycleComponents,
  topLevelLetViolations,
  typedDependencyGraph,
};
