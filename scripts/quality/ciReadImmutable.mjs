import ts from 'typescript';
import { unwrap } from './ciReadSyntax.mjs';

const READ_ONLY_METHODS = new Set([
  'at',
  'concat',
  'entries',
  'every',
  'filter',
  'find',
  'findIndex',
  'flatMap',
  'forEach',
  'includes',
  'indexOf',
  'join',
  'keys',
  'lastIndexOf',
  'map',
  'reduce',
  'slice',
  'some',
  'values',
]);

const CALLBACK_METHODS = new Set([
  'every',
  'filter',
  'find',
  'findIndex',
  'flatMap',
  'forEach',
  'map',
  'reduce',
  'some',
]);

const PATH_STRING_FNS = new Set(['join', 'resolve', 'dirname', 'basename', 'extname', 'normalize']);

const WRAP_KINDS = new Set([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.SatisfiesExpression,
]);

const ALLOWLISTED_CALLS = new Set([
  'Object.keys',
  'Object.freeze',
  'Object.hasOwn',
  'Object.prototype.hasOwnProperty.call',
  'Array.isArray',
]);

const unwrapFreeze = (raw) => {
  const expr = unwrap(raw);
  if (
    expr &&
    ts.isCallExpression(expr) &&
    ts.isPropertyAccessExpression(expr.expression) &&
    ts.isIdentifier(expr.expression.expression) &&
    expr.expression.expression.text === 'Object' &&
    expr.expression.name.text === 'freeze' &&
    expr.arguments[0]
  ) {
    return unwrapFreeze(expr.arguments[0]);
  }
  return expr;
};

const isPathStringCall = (expr) => {
  if (!ts.isCallExpression(expr)) return false;
  if (ts.isPropertyAccessExpression(expr.expression)) {
    return (
      ts.isIdentifier(expr.expression.expression) &&
      expr.expression.expression.text === 'path' &&
      PATH_STRING_FNS.has(expr.expression.name.text)
    );
  }
  return ts.isIdentifier(expr.expression) && PATH_STRING_FNS.has(expr.expression.text);
};

const isPrimitiveExpr = (raw) => {
  const expr = unwrap(raw);
  if (!expr) return false;
  return (
    ts.isStringLiteralLike(expr) ||
    ts.isNumericLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(expr) && expr.text === 'undefined') ||
    ts.isTemplateExpression(expr) ||
    isPathStringCall(expr)
  );
};

const isPrimitiveOrPrimitiveArray = (raw) => {
  if (isPrimitiveExpr(raw)) return true;
  const inner = unwrapFreeze(raw);
  return Boolean(
    inner && ts.isArrayLiteralExpression(inner) && inner.elements.every(isPrimitiveExpr),
  );
};

const isFlatObjectLiteral = (node) =>
  ts.isObjectLiteralExpression(node) &&
  node.properties.every((p) => ts.isPropertyAssignment(p) && isPrimitiveExpr(p.initializer));

const objectContainerKind = (node) => {
  if (isFlatObjectLiteral(node)) return 'flat-object';
  if (
    node.properties.every(
      (p) => ts.isPropertyAssignment(p) && isFlatObjectLiteral(unwrapFreeze(p.initializer)),
    )
  ) {
    return 'flat-object-map';
  }
  if (
    node.properties.every(
      (p) => ts.isPropertyAssignment(p) && isPrimitiveOrPrimitiveArray(p.initializer),
    )
  ) {
    return 'primitive-array-map';
  }
  return 'complex';
};

export const containerKind = (rawInit) => {
  const node = unwrapFreeze(rawInit);
  if (!node) return null;
  if (ts.isObjectLiteralExpression(node)) return objectContainerKind(node);
  if (!ts.isArrayLiteralExpression(node)) return null;
  if (
    node.elements.every(
      (el) => isPrimitiveExpr(el) || (ts.isSpreadElement(el) && ts.isCallExpression(el.expression)),
    )
  ) {
    return 'primitive-array';
  }
  if (node.elements.every((el) => isFlatObjectLiteral(unwrapFreeze(el)))) {
    return 'flat-object-array';
  }
  if (
    node.elements.every((el) => {
      const inner = unwrapFreeze(el);
      return (
        inner &&
        ts.isArrayLiteralExpression(inner) &&
        inner.elements.every(isPrimitiveOrPrimitiveArray)
      );
    })
  ) {
    return 'primitive-tuple-array';
  }
  return 'complex';
};

const climbWraps = (node) => {
  let cur = node;
  while (cur.parent && WRAP_KINDS.has(cur.parent.kind)) cur = cur.parent;
  return cur;
};

const isWriteTarget = (raw) => {
  let node = climbWraps(raw);
  let parent = node.parent;
  // Destructuring targets can be nested in arrays, objects, and rest elements.
  while (
    parent &&
    (ts.isArrayLiteralExpression(parent) ||
      ts.isObjectLiteralExpression(parent) ||
      ts.isSpreadElement(parent) ||
      ts.isSpreadAssignment(parent) ||
      (ts.isPropertyAssignment(parent) && parent.initializer === node))
  ) {
    node = climbWraps(parent);
    parent = node.parent;
  }
  if (!parent) return false;
  if (ts.isBinaryExpression(parent) && parent.left === node) {
    return (
      parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    );
  }
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent))
    return parent.initializer === node;
  if (ts.isDeleteExpression(parent) && parent.expression === node) return true;
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    return (
      parent.operator === ts.SyntaxKind.PlusPlusToken ||
      parent.operator === ts.SyntaxKind.MinusMinusToken
    );
  }
  return false;
};

const isPropertyOrTypeName = (id) => {
  const p = id.parent;
  if (!p) return true;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return true;
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === id) return true;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) return true;
  if (ts.isImportClause(p) && p.name === id) return true;
  if (ts.isNamespaceImport(p) && p.name === id) return true;
  if (ts.isTypeNode(p) || ts.isTypeQueryNode(p) || ts.isTypeReferenceNode(p)) return true;
  return false;
};

const isAllowlistedCallArg = (sf, expr, call) =>
  call.arguments.includes(expr) && ALLOWLISTED_CALLS.has(call.expression.getText(sf));

const isSafeLocalCallArg = (sf, expr, call, kind, fns, seen) => {
  if (!fns || !ts.isIdentifier(call.expression)) return false;
  const idx = call.arguments.indexOf(expr);
  if (idx < 0) return false;
  const entry = fns.get(call.expression.text);
  const fn = entry?.body ? entry : entry?.fn;
  const param = fn?.parameters?.[idx];
  if (!fn?.body || !param || !ts.isIdentifier(param.name)) return false;
  const key = `${call.expression.text}:${idx}`;
  if (seen.has(key)) return true;
  seen.add(key);
  return isBindingImmutable(sf, param.name.text, fn.body, kind, param.name, fns, seen);
};

const isSafeCallbackUse = (call, method, kind) => {
  // Callbacks over objects can escape or mutate an element, including via the
  // result of an iterator such as find or filter.
  if (kind !== 'primitive-array') return false;
  const cb = unwrap(call.arguments[0]);
  // Only inline arrows without a named or rest binding for the backing array
  // can be proved safe here. Ordinary functions can access it via arguments.
  return (
    cb &&
    ts.isArrowFunction(cb) &&
    cb.parameters.length <= (method === 'reduce' ? 3 : 2) &&
    cb.parameters.every((param) => ts.isIdentifier(param.name) && !param.dotDotDotToken)
  );
};

const isSafeForOfUse = (sf, stmt, kind, fns, seen) => {
  if (kind === 'primitive-array') return true;
  const decl = ts.isVariableDeclarationList(stmt.initializer)
    ? stmt.initializer.declarations[0]
    : null;
  if (!decl) return false;
  if (kind === 'primitive-tuple-array') {
    return (
      ts.isArrayBindingPattern(decl.name) &&
      decl.name.elements.every((el) => ts.isBindingElement(el) && ts.isIdentifier(el.name))
    );
  }
  if (kind === 'flat-object-array' && ts.isIdentifier(decl.name)) {
    return isBindingImmutable(
      sf,
      decl.name.text,
      stmt.statement,
      'flat-object',
      decl.name,
      fns,
      seen,
    );
  }
  return false;
};

const isSafeNestedElementRead = (parent, kind) => {
  const outer = climbWraps(parent);
  const grand = outer.parent;
  if (!grand) return false;
  if (kind === 'primitive-array-map') {
    if (
      ts.isPropertyAccessExpression(grand) &&
      grand.expression === outer &&
      ts.isCallExpression(grand.parent) &&
      grand.parent.expression === grand
    ) {
      const method = grand.name.text;
      return (
        READ_ONLY_METHODS.has(method) &&
        (!CALLBACK_METHODS.has(method) ||
          isSafeCallbackUse(grand.parent, method, 'primitive-array'))
      );
    }
    return ts.isForOfStatement(grand) && grand.expression === outer;
  }
  const isPropRead =
    (ts.isPropertyAccessExpression(grand) || ts.isElementAccessExpression(grand)) &&
    grand.expression === outer;
  return Boolean(isPropRead && !isWriteTarget(grand));
};

const isSafeMemberAccess = (parent, kind) => {
  if (isWriteTarget(parent)) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name.text === 'length') return true;
  if (kind === 'primitive-array') return ts.isElementAccessExpression(parent);
  if (kind === 'flat-object') return true;
  if (ts.isElementAccessExpression(parent)) return isSafeNestedElementRead(parent, kind);
  return false;
};

const isSafeUse = (sf, id, kind, fns, seen) => {
  const expr = climbWraps(id);
  const parent = expr.parent;
  if (!parent) return false;
  if (kind === 'dirent') {
    if (!ts.isPropertyAccessExpression(parent) || parent.expression !== expr) return false;
    const member = parent.name.text;
    if (member === 'isFile') {
      const call = parent.parent;
      return ts.isCallExpression(call) && call.expression === parent && call.arguments.length === 0;
    }
    return (member === 'name' || member === 'parentPath') && !isWriteTarget(parent);
  }
  if (kind === 'primitive-array' && ts.isSpreadElement(parent) && parent.expression === expr) {
    return true;
  }
  if (ts.isCallExpression(parent)) {
    return (
      isAllowlistedCallArg(sf, expr, parent) ||
      isSafeLocalCallArg(sf, expr, parent, kind, fns, seen)
    );
  }
  if (
    kind === 'primitive-array' &&
    ts.isParameter(parent) &&
    parent.initializer === expr &&
    ts.isIdentifier(parent.name) &&
    parent.parent.body
  ) {
    return isBindingImmutable(
      sf,
      parent.name.text,
      parent.parent.body,
      kind,
      parent.name,
      fns,
      seen,
    );
  }
  if (ts.isForOfStatement(parent) && parent.expression === expr) {
    return isSafeForOfUse(sf, parent, kind, fns, seen);
  }
  if (ts.isPropertyAccessExpression(parent) && parent.expression === expr) {
    const call = parent.parent;
    if (ts.isCallExpression(call) && call.expression === parent) {
      const method = parent.name.text;
      if (!READ_ONLY_METHODS.has(method)) return false;
      if (CALLBACK_METHODS.has(method)) return isSafeCallbackUse(call, method, kind);
      return kind === 'primitive-array';
    }
    return isSafeMemberAccess(parent, kind);
  }
  if (ts.isElementAccessExpression(parent) && parent.expression === expr) {
    return isSafeMemberAccess(parent, kind);
  }
  return false;
};

const shadowsName = (node, name, declNode) => {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    return node.name !== declNode && node.name.text === name;
  }
  if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
    return node.name !== declNode && node.name.text === name;
  }
  return false;
};

const blockDeclares = (block, name, declNode) => {
  for (const stmt of block.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    if (stmt.declarationList.declarations.some((d) => shadowsName(d, name, declNode))) return true;
  }
  return false;
};

export const isBindingImmutable = (
  sf,
  name,
  scopeNode,
  kind,
  declNode = null,
  fns = null,
  seen = new Set(),
) => {
  if (!kind || kind === 'complex' || !scopeNode) return false;
  let safe = true;
  const visit = (node) => {
    if (!safe || !node || ts.isTypeNode(node)) return;
    if (node !== scopeNode && ts.isBlock(node) && blockDeclares(node, name, declNode)) return;
    if (
      node !== scopeNode &&
      ts.isFunctionLike(node) &&
      node.parameters.some((p) => shadowsName(p, name, declNode))
    ) {
      return;
    }
    if (ts.isIdentifier(node) && node.text === name) {
      if (node === declNode || isPropertyOrTypeName(node)) return;
      if (!isSafeUse(sf, node, kind, fns, seen)) safe = false;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(scopeNode);
  return safe;
};
