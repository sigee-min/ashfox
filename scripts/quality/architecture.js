const fs = require('fs');
const path = require('path');
const ts = require('typescript');
const { readJson } = require('../shared');
const { getSourceAst } = require('./astCache');
const { readDevelopmentManifest } = require('./manifest');
const { compareText } = require('../shared');
const {
  ownerCodeFiles,
  ownerContractViolations,
  testLayoutViolations,
} = require('./layout');
const { dependencyGraph: buildDependencyGraph, importSpecifiers } = require('./moduleGraph');
const { createWorkspaceContext } = require('./workspaceContext');
const {
  ashfoxLineLengthViolations,
  compiledWorldDogfoodViolations,
  disableDirectiveViolations,
  topLevelLetViolations,
} = require('./fitness');

const repoRoot = path.resolve(__dirname, '..', '..');
const developmentManifest = readDevelopmentManifest(repoRoot);
const architecturePolicy = developmentManifest.architecture;
const qualityPolicy = developmentManifest.quality;
const tsConfigPath = path.join(repoRoot, 'tsconfig.json');
const tsConfig = ts.readConfigFile(tsConfigPath, ts.sys.readFile);
if (tsConfig.error) {
  throw new Error(ts.flattenDiagnosticMessageText(tsConfig.error.messageText, '\n'));
}
const compilerOptions = ts.parseJsonConfigFileContent(tsConfig.config, ts.sys, repoRoot).options;
const dependencyGraph = (files, sources) =>
  buildDependencyGraph(files, sources, compilerOptions, [], { includeTypes: true });
const workspaceOwnersIn = (scope) =>
  fs
    .readdirSync(path.join(repoRoot, scope), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => compareText(left.name, right.name))
    .map((entry) => path.join(repoRoot, scope, entry.name))
    .filter((directory) => fs.existsSync(path.join(directory, 'package.json')))
    .map((directory) => ({ directory }));

const workspacePackagesIn = (scope) =>
  workspaceOwnersIn(scope)
    .map(({ directory }) => directory)
    .filter((directory) => fs.existsSync(path.join(directory, 'src')))
    .map((directory) => {
      const manifest = readJson(path.join(directory, 'package.json'));
      return {
        name: manifest.name,
        directory,
        sourceRoot: path.join(directory, 'src'),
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

const workspacePackages = architecturePolicy.workspaceSourceScopes.flatMap(workspacePackagesIn);
const ownerWorkspaces = architecturePolicy.workspaceSourceScopes.flatMap(workspaceOwnersIn);
const maxFunctionLines = qualityPolicy.maxFunctionLines;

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
  const unsafeEscapes = [];
  for (const file of files) {
    const sourceFile = getSourceAst(file, sources.get(file));
    const rel = relativePath(file);
    const reportEscape = (node, kind) => {
      unsafeEscapes.push({
        file: rel,
        line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1,
        kind,
      });
    };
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
      if (node.kind === ts.SyntaxKind.AnyKeyword) reportEscape(node, 'explicit any');
      if (
        ts.isAsExpression(node) &&
        ts.isAsExpression(node.expression) &&
        (node.expression.type.kind === ts.SyntaxKind.UnknownKeyword ||
          node.expression.type.kind === ts.SyntaxKind.AnyKeyword)
      ) {
        reportEscape(node, 'double assertion');
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return { oversized, unsafeEscapes };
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
    for (const specifier of importSpecifiers(sources.get(file))) {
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

const collectLayoutFindings = (namedFiles) => {
  const relativeNamed = namedFiles.map(relativePath);
  return {
    contractLayoutRegressions: ownerContractViolations(
      relativeNamed,
      qualityPolicy.ownerLayout.contractFile,
    ),
    testLayoutRegressions: testLayoutViolations(relativeNamed, qualityPolicy.ownerLayout),
  };
};

const collectSourceAndGraphFindings = (files, sources, ctx = null) => {
  const graph = ctx ? ctx.dependencyGraph(compilerOptions) : dependencyGraph(files, sources);
  const { oversized, unsafeEscapes } = collectFileAstFindings(files, sources);
  return {
    oversized,
    unsafeEscapes,
    cycles: dependencyCycles(graph),
    directionViolations: dependencyDirectionViolations(graph),
    undeclaredDependencies: undeclaredWorkspaceDependencies(files, sources),
    topLevelLets: topLevelLetViolations(files, sources, repoRoot),
    compiledWorldDogfood: compiledWorldDogfoodViolations(repoRoot, ctx),
    disableDirectives: disableDirectiveViolations(repoRoot, ctx),
    overlongAshfoxLines: ashfoxLineLengthViolations(repoRoot),
  };
};

const collectArchitectureFindings = (ctx = createWorkspaceContext(repoRoot)) => {
  const files = ctx.sourceFiles();
  const namedFiles = ctx.ownerWorkspaces().flatMap(ownerCodeFiles);
  const sources = ctx.sourcesMap(files);
  return {
    ...collectLayoutFindings(namedFiles),
    ...collectSourceAndGraphFindings(files, sources, ctx),
  };
};

const printFindings = (items, format) => {
  for (const item of items) console.error(format(item));
};

const reportArchitectureFindings = (findings) => {
  printFindings(findings.contractLayoutRegressions, (f) => `architecture: ${f.reason}: ${f.file}`);
  printFindings(findings.testLayoutRegressions, (f) => `architecture: ${f.reason}: ${f.file}`);
  printFindings(
    findings.oversized,
    (f) =>
      `architecture: function ${f.file}:${f.start} ${f.name} has ${f.lines} lines (max ${maxFunctionLines})`,
  );
  printFindings(findings.unsafeEscapes, (f) => `architecture: ${f.kind} ${f.file}:${f.line}`);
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
  printFindings(
    findings.compiledWorldDogfood,
    (f) => `architecture: use compiled Ashfox assets instead of ${f.token} in ${f.file}:${f.line}`,
  );
  printFindings(
    findings.disableDirectives,
    (f) => `architecture: forbidden disable directive in ${f.file}:${f.line}`,
  );
  printFindings(
    findings.overlongAshfoxLines,
    (f) =>
      `architecture: .ashfox line ${f.file}:${f.line} has ${f.length} chars (max ${f.maxLength}); format cleanly instead of minifying`,
  );
};

const main = () => {
  const findings = collectArchitectureFindings();
  if (Object.values(findings).every((items) => items.length === 0)) {
    console.log(
        `ashfox architecture gate ok: functions <= ${maxFunctionLines}, unsafe type escapes 0, cycles 0, ` +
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
  ashfoxLineLengthViolations,
  dependencyCycles,
  dependencyDirectionViolations,
  dependencyGraph,
  disableDirectiveViolations,
  topLevelLetViolations,
};
