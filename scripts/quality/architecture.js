const path = require('path');
const ts = require('typescript');
const { readJson } = require('../shared');
const { dependencyGraph: buildDependencyGraph, importSpecifiers } = require('./moduleGraph');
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
const { architecture: architecturePolicy, quality } = ctx.manifest();
const compilerOptions = ctx.compilerConfig().options;
const dependencyGraph = (files, sources) =>
  buildDependencyGraph(files, sources, compilerOptions, [], { includeTypes: true });
const workspacePackages = ctx.workspaceSourceRoots().map((sourceRoot) => {
  const manifest = readJson(path.join(sourceRoot, '..', 'package.json'));
  return {
    name: manifest.name,
    sourceRoot,
    dependencies: new Set(
      Object.keys({
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.optionalDependencies,
        ...manifest.peerDependencies,
      }),
    ),
  };
});

const maxFunctionLines = quality.maxFunctionLines;

const relativePath = (file) => path.relative(repoRoot, file).replace(/\\/g, '/');

const functionName = (node, sourceFile) => {
  if (node.name) return node.name.getText(sourceFile);
  if (node.parent && ts.isVariableDeclaration(node.parent) && node.parent.name) {
    return node.parent.name.getText(sourceFile);
  }
  return '<anonymous>';
};

const collectFileAstFindings = (files, sources) => {
  const oversized = [];
  for (const file of files) {
    const sourceFile = getSourceAst(file, sources.get(file));
    const rel = relativePath(file);
    const visit = (node) => {
      if (ts.isFunctionLike(node) && node.body) {
        const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
        const end = sourceFile.getLineAndCharacterOfPosition(node.end).line + 1;
        if (end - start + 1 > maxFunctionLines) {
          oversized.push({
            file: rel,
            name: functionName(node, sourceFile),
            start,
            lines: end - start + 1,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return oversized;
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
    if (component.length > 1) cycles.push(component);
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

const collectArchitectureFindings = () => {
  const files = ctx.sourceFiles();
  const sources = ctx.sourcesMap(files);
  const graph = ctx.dependencyGraph(compilerOptions);
  const oversized = collectFileAstFindings(files, sources);
  return {
    oversized,
    cycles: dependencyCycles(graph),
    directionViolations: dependencyDirectionViolations(graph),
    undeclaredDependencies: undeclaredWorkspaceDependencies(files, sources),
    topLevelLets: topLevelLetViolations(files, sources, repoRoot),
  };
};

const printFindings = (items, format) => {
  for (const item of items) console.error(format(item));
};

const reportArchitectureFindings = (findings) => {
  printFindings(
    findings.oversized,
    (f) =>
      `architecture: function ${f.file}:${f.start} ${f.name} has ${f.lines} lines (max ${maxFunctionLines})`,
  );
  printFindings(
    findings.cycles,
    (c) => `architecture: dependency cycle ${c.map(relativePath).join(' -> ')}`,
  );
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
  const findings = collectArchitectureFindings();
  if (Object.values(findings).every((items) => items.length === 0)) {
    console.log(
      `ashfox architecture gate ok: functions <= ${maxFunctionLines}, cycles 0, ` +
        'layer direction and workspace ' +
        'manifests valid',
    );
    return;
  }
  reportArchitectureFindings(findings);
  process.exitCode = 1;
};

if (require.main === module) main();

module.exports = {
  dependencyCycles,
  dependencyDirectionViolations,
  dependencyGraph,
  topLevelLetViolations,
};
