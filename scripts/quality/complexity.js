'use strict';

const path = require('node:path');
const ts = require('typescript');
const { compareText } = require('../shared');
const {
  baselineRegressionViolations,
  compareMetricsToBaseline,
  limitsFromManifest,
  parseGateArgs,
  readBaseBaseline,
  readBaseline,
} = require('./ratchet');
const { getSourceAst } = require('./workspaceContext');

const ROOT = path.resolve(__dirname, '..', '..');
const LOGICAL_OPERATORS = new Set([
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);
const METRICS = Object.freeze(['nesting', 'cognitive']);

const isFunction = (node) => ts.isFunctionLike(node) && Boolean(node.body);

const isLoop = (node) =>
  ts.isForStatement(node) ||
  ts.isForInStatement(node) ||
  ts.isForOfStatement(node) ||
  ts.isWhileStatement(node) ||
  ts.isDoStatement(node);

const isElseIf = (node) =>
  ts.isIfStatement(node) && ts.isIfStatement(node.parent) && node.parent.elseStatement === node;

const unwrap = (node) => (ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node);

const isLogical = (node) =>
  ts.isBinaryExpression(node) && LOGICAL_OPERATORS.has(node.operatorToken.kind);

const scopeName = (node, sourceFile) => {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (node.name && !ts.isComputedPropertyName(node.name)) return node.name.getText(sourceFile);
  const parent = node.parent;
  if (parent && (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent))) {
    return parent.name.getText(sourceFile);
  }
  if (parent && ts.isPropertyDeclaration(parent)) return parent.name.getText(sourceFile);
  if (parent && ts.isCallExpression(parent)) {
    const callee = ts.isPropertyAccessExpression(parent.expression)
      ? parent.expression.name.getText(sourceFile)
      : parent.expression.getText(sourceFile);
    return `<${callee.slice(0, 40)} callback>`;
  }
  return '<anonymous>';
};

/** Maximum depth of nested control statements in one function body. */
const nestingDepth = (body) => {
  let max = 0;
  const visit = (node, depth) => {
    if (isFunction(node)) return;
    let next = depth;
    if (
      (ts.isIfStatement(node) && !isElseIf(node)) ||
      isLoop(node) ||
      ts.isSwitchStatement(node) ||
      ts.isTryStatement(node)
    ) {
      next = depth + 1;
      max = Math.max(max, next);
    }
    ts.forEachChild(node, (child) => visit(child, next));
  };
  visit(body, 0);
  return max;
};

const logicalSequences = (node) => {
  const operators = [];
  const collect = (value) => {
    const current = unwrap(value);
    if (!isLogical(current)) return;
    collect(current.left);
    operators.push(current.operatorToken.kind);
    collect(current.right);
  };
  collect(node);
  return operators.filter((operator, index) => index === 0 || operators[index - 1] !== operator)
    .length;
};

const logicalOperands = (node) => {
  const current = unwrap(node);
  return isLogical(current)
    ? [...logicalOperands(current.left), ...logicalOperands(current.right)]
    : [current];
};

/** Cognitive complexity (SonarSource model) including nested callbacks. */
const cognitiveComplexity = (body) => {
  let total = 0;
  const visit = (node, nesting) => {
    if (isLogical(node)) {
      total += logicalSequences(node);
      for (const operand of logicalOperands(node)) visit(operand, nesting);
      return;
    }
    if (ts.isIfStatement(node)) {
      total += isElseIf(node) ? 1 : 1 + nesting;
      visit(node.expression, nesting);
      visit(node.thenStatement, nesting + 1);
      if (node.elseStatement && ts.isIfStatement(node.elseStatement)) {
        visit(node.elseStatement, nesting);
      } else if (node.elseStatement) {
        total += 1;
        visit(node.elseStatement, nesting + 1);
      }
      return;
    }
    if (isLoop(node) || ts.isSwitchStatement(node) || ts.isCatchClause(node)) {
      total += 1 + nesting;
      ts.forEachChild(node, (child) => visit(child, nesting + 1));
      return;
    }
    if (ts.isConditionalExpression(node)) {
      total += 1 + nesting;
      visit(node.condition, nesting);
      visit(node.whenTrue, nesting + 1);
      visit(node.whenFalse, nesting + 1);
      return;
    }
    if ((ts.isBreakStatement(node) || ts.isContinueStatement(node)) && node.label) total += 1;
    const next = isFunction(node) ? nesting + 1 : nesting;
    ts.forEachChild(node, (child) => visit(child, next));
  };
  visit(body, 0);
  return total;
};

/** Measures every function in one source file. */
const functionMetrics = (file, source) => {
  const sourceFile = getSourceAst(file, source);
  const results = [];
  const ordinals = new Map();
  const visit = (node, names, insideFunction) => {
    const named = isFunction(node) || ts.isClassLike(node);
    const chain = named ? [...names, scopeName(node, sourceFile)] : names;
    if (isFunction(node)) {
      const qualified = chain.join('/');
      const ordinal = (ordinals.get(qualified) ?? 0) + 1;
      ordinals.set(qualified, ordinal);
      const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      const end = sourceFile.getLineAndCharacterOfPosition(node.end).line + 1;
      results.push({
        key: `${file}::${qualified}${ordinal > 1 ? `#${ordinal}` : ''}`,
        start,
        lines: end - start + 1,
        nesting: nestingDepth(node.body),
        // Nested functions contribute to their enclosing function's score.
        cognitive: insideFunction ? 0 : cognitiveComplexity(node.body),
      });
    }
    ts.forEachChild(node, (child) => visit(child, chain, insideFunction || isFunction(node)));
  };
  visit(sourceFile, [], false);
  return results;
};

const limitsOf = (policy) => ({
  nesting: policy.maxNestingDepth,
  cognitive: policy.maxCognitiveComplexity,
});

/** Metrics above their limit for every offending function, keyed and sorted. */
const exceedances = (metrics, policy) => {
  const limits = limitsOf(policy);
  const entries = metrics
    .map((metric) => [
      metric.key,
      Object.fromEntries(
        METRICS.filter((name) => metric[name] > limits[name]).map((name) => [name, metric[name]]),
      ),
    ])
    .filter(([, values]) => Object.keys(values).length > 0)
    .sort(([left], [right]) => compareText(left, right));
  return Object.fromEntries(entries);
};

const runComplexityVisitor = (ctx, { baselinePath, baseRef } = {}) => {
  const manifest = ctx.manifest();
  const policy = manifest.quality.complexity;
  const limits = limitsFromManifest(manifest);
  const baseline = readBaseline(ctx.repoRoot, limits, baselinePath);
  const baseBaseline = readBaseBaseline(ctx.repoRoot, limits, baseRef);
  const metrics = ctx
    .sourceFiles()
    .filter((file) => {
      if (file.endsWith('.d.ts')) return false;
      const rel = path.relative(ctx.repoRoot, file).replace(/\\/g, '/');
      return policy.scopes.some((scope) => rel.startsWith(scope));
    })
    .flatMap((file) =>
      functionMetrics(path.relative(ctx.repoRoot, file).replace(/\\/g, '/'), ctx.readSource(file)),
    );
  const findings = [
    ...baselineRegressionViolations(baseBaseline, baseline),
    ...compareMetricsToBaseline({ metrics, baseline, metricNames: METRICS, limits }),
  ];
  return { policy, metrics, findings };
};

const main = () => {
  try {
    const args = parseGateArgs(process.argv.slice(2));
    const { createWorkspaceContext } = require('./workspaceContext');
    const { policy, metrics, findings } = runComplexityVisitor(createWorkspaceContext(ROOT), args);
    if (findings.length) {
      console.error('ashfox complexity gate failed:');
      for (const finding of findings) console.error(`- ${finding}`);
      process.exitCode = 1;
      return;
    }
    console.log(
      `ashfox complexity gate ok: ${metrics.length} functions (limits: ` +
        `nesting ${policy.maxNestingDepth}, cognitive ${policy.maxCognitiveComplexity}, ratcheted)`,
    );
  } catch (error) {
    console.error(`ashfox complexity gate failed: ${error.message}`);
    process.exitCode = 1;
  }
};

if (require.main === module) main();

module.exports = Object.freeze({
  exceedances,
  functionMetrics,
});
