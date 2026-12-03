'use strict';

const ts = require('typescript');
const { compareText } = require('../shared');

/** Executable implementations for the manifest-owned source rules. */
const LINE_PATTERN_REGISTRY = Object.freeze({
  'as-any': /\bas any\b/,
  'as-unknown-as': /\bas unknown as\b/,
  'console-in-src': /\bconsole\.(log|warn|error|info|debug)\(/,
  'engine-core-host-dependency':
    /@ashfox\/blockbench-|@ashfox\/backend-|\bBlockbench\b|\bMCP\b|\/mcp\b|from ['"](?:react|next|three)['"]/,
  'ts-ignore': /@ts-ignore|@ts-expect-error/,
  'browser-authoring-contract': /window\.ashfox|data-ashfox-agent-manifest|agent-manifest\.json/,
});
const AST_PATTERN_IDS = Object.freeze(['double-assertion', 'explicit-any', 'vertex-color-owner']);

const VERTEX_COLOR_BRANDS = new Set(['LinearRgb', 'LinearVertexColors', 'SrgbRgb']);
/** Owner constructors whose return types are the brands (`ReturnType<typeof toLinear>`). */
const VERTEX_COLOR_CONSTRUCTORS = new Set([
  'createSrgbTexelAverage',
  'createVertexColorWriter',
  'linearFactor',
  'linearTintFromHex',
  'linearVertexColors',
  'optionalLinearVertexColors',
  'srgb',
  'srgbFromHex',
  'toLinear',
]);
const TRANSFER_FUNCTION_NAME = /^(srgb(channel)?(to)?lin(ear)?|lin(ear)?(channel)?tosrgb)$/i;
/** IEC 61966-2-1 constants: a transfer function under any name carries one of these. */
const TRANSFER_CONSTANTS = new Set([0.04045, 0.0031308, 12.92]);
const RAW_COLOR_PROPERTIES = new Set(['COLOR_0', 'instanceColor']);

const literalText = (expression) =>
  expression && ts.isStringLiteralLike(expression) ? expression.text : undefined;

const propertyNameText = (name) => {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return ts.isComputedPropertyName(name) ? literalText(name.expression) : undefined;
};

const entityRightText = (name) => (ts.isQualifiedName(name) ? name.right.text : name.text);

const isFunctionLike = (node) =>
  node !== undefined && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));

const isTransferFunction = (node) => {
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) {
    const name = propertyNameText(node.name);
    return name !== undefined && TRANSFER_FUNCTION_NAME.test(name);
  }
  if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) {
    const name = propertyNameText(node.name);
    return (
      name !== undefined && isFunctionLike(node.initializer) && TRANSFER_FUNCTION_NAME.test(name)
    );
  }
  return ts.isNumericLiteral(node) && TRANSFER_CONSTANTS.has(Number(node.text));
};

/** Names a property access or a string-literal element access, else undefined. */
const accessedName = (node) => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node)) return literalText(node.argumentExpression);
  return undefined;
};

const isRawThreeColorCall = (node) => {
  if (!ts.isCallExpression(node)) return false;
  const method = accessedName(node.expression);
  if (method === 'setColorAt') return true;
  if (method !== 'setAttribute') return false;
  const first = node.arguments[0];
  if (first === undefined) return false;
  const name = literalText(first);
  // A computed attribute name could be `color`; only literal names are provably other streams.
  return name === undefined || name === 'color';
};

const isRawColorAssignment = (node) => {
  if (
    !ts.isBinaryExpression(node) ||
    node.operatorToken.kind < ts.SyntaxKind.FirstAssignment ||
    node.operatorToken.kind > ts.SyntaxKind.LastAssignment
  ) {
    return false;
  }
  const target = node.left;
  const name = accessedName(target);
  if (name === undefined) return false;
  if (RAW_COLOR_PROPERTIES.has(name)) return true;
  return name === 'color' && accessedName(target.expression) === 'attributes';
};

/** True when the type mentions a vertex color brand, a local brand alias, or a brand constructor. */
const typeNamesBrand = (typeNode, brandAliases) => {
  let found = false;
  const visit = (node) => {
    if (found) return;
    if (ts.isTypeReferenceNode(node) || ts.isExpressionWithTypeArguments(node)) {
      const name = ts.isTypeReferenceNode(node) ? node.typeName : node.expression;
      const text = ts.isPropertyAccessExpression(name)
        ? name.name.text
        : ts.isIdentifier(name) || ts.isQualifiedName(name)
          ? entityRightText(name)
          : undefined;
      if (text !== undefined && (VERTEX_COLOR_BRANDS.has(text) || brandAliases.has(text))) {
        found = true;
        return;
      }
    }
    if (ts.isTypeQueryNode(node) && VERTEX_COLOR_CONSTRUCTORS.has(entityRightText(node.exprName))) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(typeNode);
  return found;
};

/** Local type aliases and interfaces that resolve to a brand, to a fixed point. */
const collectBrandAliases = (sourceFile) => {
  const declarations = [];
  const collect = (node) => {
    if (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) {
      declarations.push(node);
    }
    ts.forEachChild(node, collect);
  };
  collect(sourceFile);
  const aliases = new Set();
  let grew = true;
  while (grew) {
    grew = false;
    for (const declaration of declarations) {
      const name = declaration.name.text;
      if (aliases.has(name)) continue;
      const parts = ts.isTypeAliasDeclaration(declaration)
        ? [declaration.type]
        : (declaration.heritageClauses ?? []).flatMap((clause) => clause.types);
      if (parts.some((part) => typeNamesBrand(part, aliases))) {
        aliases.add(name);
        grew = true;
      }
    }
  }
  return aliases;
};

const hasExportModifier = (node) =>
  (ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []) : []).some(
    (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
  );

/**
 * Brand aliases must stay file-local so the assertion check can see them: exporting one,
 * or renaming a brand or owner constructor on import or export, would hide it.
 */
const isBrandLaundering = (node, brandAliases) => {
  if (ts.isImportSpecifier(node) || ts.isExportSpecifier(node)) {
    const original = node.propertyName ? propertyNameText(node.propertyName) : undefined;
    return (
      original !== undefined &&
      original !== node.name.text &&
      (VERTEX_COLOR_BRANDS.has(original) || VERTEX_COLOR_CONSTRUCTORS.has(original))
    );
  }
  return (
    (ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
    hasExportModifier(node) &&
    brandAliases.has(node.name.text)
  );
};

/**
 * Vertex colors are linear. Only the color-space owners may name COLOR_0, forge the color
 * brands, define sRGB transfer functions, or hand raw colors to three.js. `satisfies`
 * cannot forge a brand, so it stays allowed.
 */
const isVertexColorOwnerViolation = (node, brandAliases) => {
  if (
    (ts.isPropertyAssignment(node) ||
      ts.isShorthandPropertyAssignment(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node)) &&
    ts.isObjectLiteralExpression(node.parent) &&
    propertyNameText(node.name) === 'COLOR_0'
  ) {
    return true;
  }
  if (
    (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
    typeNamesBrand(node.type, brandAliases)
  ) {
    return true;
  }
  return (
    isTransferFunction(node) ||
    isRawThreeColorCall(node) ||
    isRawColorAssignment(node) ||
    isBrandLaundering(node, brandAliases)
  );
};

const registryIds = () =>
  [...Object.keys(LINE_PATTERN_REGISTRY), ...AST_PATTERN_IDS].sort(compareText);

const assertSourcePatternRegistryMatches = (policies) => {
  const declared = policies.map((policy) => policy.id).sort(compareText);
  const implemented = registryIds();
  if (JSON.stringify(declared) !== JSON.stringify(implemented)) {
    throw new Error(
      'quality: forbidden source rule implementations do not match ' + 'development-manifest.json',
    );
  }
};

const policyAppliesToPath = (policy, relativePath) =>
  policy.scope.some((prefix) => relativePath.startsWith(prefix)) &&
  !policy.allowedPaths.includes(relativePath);

const linePatternFindings = (relativePath, source, policiesById) => {
  const findings = [];
  const lines = source.split(/\r?\n/);
  for (const [id, pattern] of Object.entries(LINE_PATTERN_REGISTRY)) {
    const policy = policiesById.get(id);
    if (!policy || !policyAppliesToPath(policy, relativePath)) continue;
    for (let index = 0; index < lines.length; index += 1) {
      if (!pattern.test(lines[index])) continue;
      findings.push({
        file: relativePath,
        line: index + 1,
        rule: id,
        snippet: lines[index].trim().slice(0, 200),
      });
    }
  }
  return findings;
};

const astPatternFindings = (filePath, relativePath, source, policiesById) => {
  const active = new Set(
    AST_PATTERN_IDS.filter((id) => {
      const policy = policiesById.get(id);
      return policy && policyAppliesToPath(policy, relativePath);
    }),
  );
  if (active.size === 0) return [];
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const lines = source.split(/\r?\n/);
  const brandAliases = active.has('vertex-color-owner')
    ? collectBrandAliases(sourceFile)
    : new Set();
  const findings = [];
  const report = (node, rule) => {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    findings.push({
      file: relativePath,
      line,
      rule,
      snippet: lines[line - 1].trim().slice(0, 200),
    });
  };
  const visit = (node) => {
    if (active.has('explicit-any') && node.kind === ts.SyntaxKind.AnyKeyword) {
      report(node, 'explicit-any');
    }
    if (
      active.has('double-assertion') &&
      ts.isAsExpression(node) &&
      ts.isAsExpression(node.expression) &&
      (node.expression.type.kind === ts.SyntaxKind.UnknownKeyword ||
        node.expression.type.kind === ts.SyntaxKind.AnyKeyword)
    ) {
      report(node, 'double-assertion');
    }
    if (active.has('vertex-color-owner') && isVertexColorOwnerViolation(node, brandAliases)) {
      report(node, 'vertex-color-owner');
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
};

const sourcePatternFindings = (filePath, relativePath, source, policies) => {
  const policiesById = new Map(policies.map((policy) => [policy.id, policy]));
  return [
    ...linePatternFindings(relativePath, source, policiesById),
    ...astPatternFindings(filePath, relativePath, source, policiesById),
  ];
};

module.exports = {
  assertSourcePatternRegistryMatches,
  sourcePatternFindings,
};
