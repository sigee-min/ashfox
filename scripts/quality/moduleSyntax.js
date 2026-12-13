const ts = require('typescript');
const { getSourceAst } = require('./astCache');

const hasModifier = (node, kind) => node.modifiers?.some((mod) => mod.kind === kind) ?? false;
const exported = (node) => hasModifier(node, ts.SyntaxKind.ExportKeyword);
const defaultExport = (node) => hasModifier(node, ts.SyntaxKind.DefaultKeyword);
const unwrap = (expr) =>
  expr &&
  (ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isNonNullExpression(expr))
    ? unwrap(expr.expression)
    : expr;
const literal = (expr) =>
  expr &&
  (ts.isLiteralExpression(expr) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(
      expr.kind,
    ));
const pureInitializer = (raw) => {
  const expr = unwrap(raw);
  if (!expr) return false;
  if (literal(expr) || ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return true;
  if (ts.isSpreadElement(expr)) return pureInitializer(expr.expression);
  if (ts.isPrefixUnaryExpression(expr) && ts.isNumericLiteral(expr.operand))
    return [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(expr.operator);
  if (ts.isArrayLiteralExpression(expr)) return expr.elements.every(pureInitializer);
  if (ts.isTemplateExpression(expr))
    return expr.templateSpans.every((span) => pureInitializer(span.expression));
  if (ts.isObjectLiteralExpression(expr))
    return expr.properties.every((prop) =>
      ts.isSpreadAssignment(prop)
        ? pureInitializer(prop.expression)
        : ts.isPropertyAssignment(prop) &&
          !ts.isComputedPropertyName(prop.name) &&
          pureInitializer(prop.initializer),
    );
  return false;
};
const pureClass = (stmt) =>
  !stmt.heritageClauses?.length &&
  !ts.getDecorators(stmt)?.length &&
  stmt.members.every(
    (member) =>
      !ts.isClassStaticBlockDeclaration(member) &&
      !ts.getDecorators(member)?.length &&
      member.name?.kind !== ts.SyntaxKind.ComputedPropertyName &&
      (!hasModifier(member, ts.SyntaxKind.StaticKeyword) ||
        !member.initializer ||
        pureInitializer(member.initializer)),
  );
const statementEffect = (stmt) => {
  if (ts.isImportDeclaration(stmt)) {
    const clause = stmt.importClause;
    return (
      !clause ||
      (!clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) &&
        !clause.namedBindings.elements.length)
    );
  }
  if (
    ts.isExportDeclaration(stmt) ||
    ts.isFunctionDeclaration(stmt) ||
    ts.isInterfaceDeclaration(stmt) ||
    ts.isTypeAliasDeclaration(stmt) ||
    ts.isEmptyStatement(stmt)
  )
    return false;
  if (ts.isClassDeclaration(stmt)) return !pureClass(stmt);
  if (ts.isVariableStatement(stmt))
    return (
      !(stmt.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) ||
      stmt.declarationList.declarations.some(
        (decl) => !ts.isIdentifier(decl.name) || !pureInitializer(decl.initializer),
      )
    );
  if (ts.isExportAssignment(stmt)) return !pureInitializer(stmt.expression);
  return true;
};
const moduleHasEffects = (sourceFile) =>
  sourceFile.parseDiagnostics.length > 0 || sourceFile.statements.some(statementEffect);
const addImport = (stmt, resolve, info) => {
  if (!ts.isStringLiteral(stmt.moduleSpecifier)) return;
  const target = resolve(stmt.moduleSpecifier.text, !stmt.importClause?.isTypeOnly);
  if (!target) return;
  const clause = stmt.importClause;
  const bindings = clause?.namedBindings;
  if (!clause || (bindings && ts.isNamespaceImport(bindings))) {
    info.imports.push({ target, names: null, sideEffect: !clause });
    if (bindings && ts.isNamespaceImport(bindings)) info.opaqueReads = true;
    return;
  }
  const names = new Set(clause.name ? ['default'] : []);
  if (clause.name)
    info.bindings.set(clause.name.text, {
      target,
      names: new Set(['default']),
    });
  if (bindings)
    for (const element of bindings.elements) {
      const name = (element.propertyName ?? element.name).text;
      names.add(name);
      info.bindings.set(element.name.text, { target, names: new Set([name]) });
    }
  info.imports.push({
    target,
    names: names.size ? names : null,
    sideEffect: names.size === 0,
  });
};
const addExport = (stmt, resolve, info) => {
  const clause = stmt.exportClause;
  if (!stmt.moduleSpecifier || !ts.isStringLiteral(stmt.moduleSpecifier)) {
    info.mixed = true;
    if (clause && ts.isNamedExports(clause))
      for (const entry of clause.elements) info.local.add(entry.name.text);
    return;
  }
  const target = resolve(stmt.moduleSpecifier.text, !stmt.isTypeOnly);
  if (!clause) info.stars.push(target);
  else if (ts.isNamespaceExport(clause)) info.named.set(clause.name.text, { target, names: null });
  else
    for (const entry of clause.elements)
      info.named.set(entry.name.text, {
        target,
        names: new Set([(entry.propertyName ?? entry.name).text]),
      });
};
const bindingNames = (name, out) => {
  if (ts.isIdentifier(name)) out.add(name.text);
  else
    for (const element of name.elements)
      if (ts.isBindingElement(element)) bindingNames(element.name, out);
};
const addLocal = (stmt, info) => {
  if (defaultExport(stmt) || ts.isExportAssignment(stmt)) info.local.add('default');
  if (ts.isVariableStatement(stmt)) {
    for (const decl of stmt.declarationList.declarations) {
      bindingNames(decl.name, info.local);
      if (!ts.isIdentifier(decl.name)) info.mixed = true;
      const init = unwrap(decl.initializer);
      if (init && ts.isIdentifier(init)) info.eagerBindings.add(init.text);
      else if (!pureInitializer(init)) info.mixed = true;
    }
  } else if (stmt.name && ts.isIdentifier(stmt.name)) info.local.add(stmt.name.text);
  if (
    !ts.isVariableStatement(stmt) &&
    !ts.isFunctionDeclaration(stmt) &&
    !ts.isInterfaceDeclaration(stmt) &&
    !ts.isTypeAliasDeclaration(stmt)
  )
    info.mixed = true;
};
const addDynamicLoads = (sf, resolve, info, resolveDynamic) => {
  const namespaceCalls = new Set();
  const declarations = [];
  const enumerations = [];
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        /^require(?:\s*\.\s*resolve)?$/.test(node.expression.getText(sf)))
    ) {
      const arg = node.arguments[0];
      const specifiers = arg && ts.isStringLiteralLike(arg) ? [arg.text] : resolveDynamic?.(node);
      if (!specifiers?.length) info.unknown = true;
      for (const specifier of specifiers ?? []) {
        const target = resolve(specifier, Boolean(arg && ts.isStringLiteralLike(arg)));
        if (target) {
          info.imports.push({ target, names: null });
          if (!ts.isPropertyAccessExpression(node.expression)) namespaceCalls.add(node);
        }
      }
    }
    if (
      ts.isCallExpression(node) &&
      /^(?:Object\.(?:keys|values|entries|getOwnPropertyNames)|Reflect\.ownKeys)$/.test(
        node.expression.getText(sf),
      )
    )
      enumerations.push(node.arguments[0]);
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      const target = resolve(node.argument.literal.text, false);
      if (target) info.imports.push({ target, names: null });
    }
    if (
      (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    )
      declarations.push(node);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  // CommonJS interop may enumerate a namespace on import, even for a
  // property access. Cover the entire eager load set in that case.
  info.opaqueReads ||= enumeratesNamespace(namespaceCalls, declarations, enumerations);
};

// Track only namespace-valued bindings and simple local factories, not symbol
// usage. Unrelated Object.keys(data) must not widen a test's module closure.
const enumeratesNamespace = (calls, declarations, enumerations) => {
  if (!enumerations.length || !calls.size) return false;
  const names = new Set();
  const factories = new Set();
  const value = (raw) => {
    const expr = unwrap(raw);
    if (!expr) return false;
    if (calls.has(expr)) return true;
    if (ts.isIdentifier(expr)) return names.has(expr.text);
    if (ts.isAwaitExpression(expr)) return value(expr.expression);
    return (
      ts.isCallExpression(expr) &&
      ts.isIdentifier(expr.expression) &&
      factories.has(expr.expression.text)
    );
  };
  const returns = (body) => {
    if (!body) return false;
    if (!ts.isBlock(body)) return value(body);
    return body.statements.some((stmt) => ts.isReturnStatement(stmt) && value(stmt.expression));
  };
  let size;
  do {
    size = names.size + factories.size;
    for (const decl of declarations) {
      const init = ts.isFunctionDeclaration(decl) ? decl : unwrap(decl.initializer);
      if (init && ts.isFunctionLike(init) && returns(init.body)) factories.add(decl.name.text);
      else if (value(init)) names.add(decl.name.text);
    }
  } while (names.size + factories.size > size);
  return enumerations.some(value);
};
// Follow references from executed statements into local declarations. A function body
// alone does not run when a barrel loads its module. Keep all edges on opaque loads.
const initializationInputs = (sf, info) => {
  const used = new Set();
  const declarations = new Map();
  const collect = (node) => {
    if (ts.isIdentifier(node)) used.add(node.text);
    ts.forEachChild(node, collect);
  };
  for (const stmt of sf.statements) {
    if ((ts.isClassDeclaration(stmt) || ts.isFunctionDeclaration(stmt)) && stmt.name)
      declarations.set(stmt.name.text, stmt);
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations)
        if (ts.isIdentifier(decl.name)) declarations.set(decl.name.text, decl);
    }
    if (statementEffect(stmt)) collect(stmt);
  }
  for (const name of used) {
    if (declarations.has(name)) collect(declarations.get(name));
  }
  if (used.has('eval') || sf.parseDiagnostics.length)
    return new Set(info.imports.map((imp) => imp.target));
  const targets = new Set(info.imports.filter((imp) => !imp.names).map((imp) => imp.target));
  for (const [name, binding] of info.bindings) if (used.has(name)) targets.add(binding.target);
  return targets;
};

const analyzeModule = (file, source, resolve, resolveDynamic) => {
  const sf = getSourceAst(file, source);
  const info = {
    imports: [],
    bindings: new Map(),
    eagerBindings: new Set(),
    named: new Map(),
    stars: [],
    local: new Set(),
    mixed: false,
    opaqueReads: false,
    unknown: sf.parseDiagnostics.length > 0,
    effectful: moduleHasEffects(sf),
    opaque: /\b(?:module\.exports|exports\.|export\s*=)/.test(source),
  };
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) addImport(stmt, resolve, info);
    else if (ts.isExportDeclaration(stmt)) addExport(stmt, resolve, info);
    else if (exported(stmt) || ts.isExportAssignment(stmt)) addLocal(stmt, info);
    else if (ts.isImportEqualsDeclaration(stmt)) {
      const ref = stmt.moduleReference;
      if (
        ts.isExternalModuleReference(ref) &&
        ref.expression &&
        ts.isStringLiteral(ref.expression)
      ) {
        const target = resolve(ref.expression.text);
        if (target) {
          info.imports.push({ target, names: null });
          info.opaqueReads = true;
        }
      } else info.mixed = true;
    } else if (!ts.isEmptyStatement(stmt)) info.mixed = true;
  }
  addDynamicLoads(sf, resolve, info, resolveDynamic);
  if (info.effectful) info.initializers = initializationInputs(sf, info);
  info.barrel = info.named.size + info.stars.length > 0;
  info.transparent = info.barrel && !info.mixed && !info.unknown && !info.stars.includes(null);
  return info;
};

module.exports = { analyzeModule, moduleHasEffects };
