'use strict';

/**
 * Public instance interface verification for emitted SDKs. Three follows the
 * exported runtime factory's spawn return chains to the actual handle
 * constructions. Bevy requires its exported plugin group and generated hooks
 * constants in the emitted workspace.
 */

const ts = require('typescript');
const { getVirtualProgram } = require('./workspaceContext');

const REQUIRED_INTERFACE_METHODS = Object.freeze({
  three: Object.freeze([
    Object.freeze({ owner: 'AshfoxActor', method: 'equip' }),
    Object.freeze({ owner: 'AshfoxActor', method: 'setDamageState' }),
  ]),
  bevy: Object.freeze([
    Object.freeze({ owner: 'ashfox_bevy', method: 'AshfoxPlugins' }),
    Object.freeze({ owner: 'hooks', method: 'ASHFOX_ASSET_IDS' }),
    Object.freeze({ owner: 'hooks', method: 'ASHFOX_HOOK_SCHEMA_IDS' }),
  ]),
});

const hasModifier = (node, kind) =>
  Boolean(node.modifiers?.some((modifier) => modifier.kind === kind));

const unwrapExpression = (expr) => {
  let current = expr;
  while (current) {
    if (ts.isParenthesizedExpression(current)) current = current.expression;
    else if (ts.isAsExpression(current) || ts.isSatisfiesExpression(current))
      current = current.expression;
    else break;
  }
  return current;
};

const handleTypeSymbol = (typeNode, checker) => {
  if (!typeNode || !ts.isTypeReferenceNode(typeNode)) return undefined;
  if (
    ts.isIdentifier(typeNode.typeName) &&
    typeNode.typeName.text === 'Promise' &&
    typeNode.typeArguments?.length === 1
  ) {
    return handleTypeSymbol(typeNode.typeArguments[0], checker);
  }
  const symbol = checker.getSymbolAtLocation(typeNode.typeName);
  return symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
};

const propertyKeyName = (nameNode) => {
  if (nameNode && (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode))) {
    return nameNode.text;
  }
  return null;
};

const objectMember = (obj, name) => {
  if (!obj || !ts.isObjectLiteralExpression(obj)) return undefined;
  const member = obj.properties.findLast((prop) => propertyKeyName(prop.name) === name);
  if (member && ts.isPropertyAssignment(member)) return member.initializer;
  if (member && ts.isShorthandPropertyAssignment(member)) return member.name;
  if (member && ts.isMethodDeclaration(member)) return member;
  return undefined;
};

const THREE_RUNTIME_ENTRIES = Object.freeze({
  AshfoxActor: 'spawn',
});

const isFunctionValue = (node) => Boolean(node && ts.isFunctionLike(node) && node.body);

const enclosingScope = (node) => {
  let scope = node.parent;
  while (!ts.isFunctionLike(scope) && !ts.isSourceFile(scope)) scope = scope.parent;
  return scope;
};

/**
 * Trace only values feeding the public return expression, not every function
 * typed as a handle. Symbols preserve lexical identity across helper calls and
 * assignments. All candidate writes/returns must implement the method; an
 * unresolved value is retained as null so another valid path cannot mask it.
 */
const createThreeResolver = (checker) => {
  const scopes = new Map();
  const symbolOf = (name) =>
    ts.isShorthandPropertyAssignment(name.parent)
      ? checker.getShorthandAssignmentValueSymbol(name.parent)
      : checker.getSymbolAtLocation(name);

  const scopeInfo = (scope) => {
    if (scopes.has(scope)) return scopes.get(scope);
    const returns = [];
    const writes = new Map();
    const visit = (node) => {
      if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
      if (ts.isReturnStatement(node)) returns.push(node.expression);
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left)
      ) {
        const symbol = symbolOf(node.left);
        if (symbol) {
          if (!writes.has(symbol)) writes.set(symbol, []);
          writes.get(symbol).push(node.right);
        }
      }
      ts.forEachChild(node, visit);
    };
    if (ts.isSourceFile(scope)) ts.forEachChild(scope, visit);
    else if (scope.body && ts.isBlock(scope.body)) visit(scope.body);
    else if (scope.body) returns.push(scope.body);
    const info = { returns, writes };
    scopes.set(scope, info);
    return info;
  };

  const invoke = (functions, active = new Set()) =>
    functions.flatMap((fn) => {
      if (!isFunctionValue(fn) || active.has(fn)) return [null];
      active.add(fn);
      try {
        const { returns } = scopeInfo(fn);
        return returns.length ? returns.flatMap((expr) => resolve(expr, active)) : [null];
      } finally {
        active.delete(fn);
      }
    });

  const resolve = (expr, active = new Set()) => {
    const node = unwrapExpression(expr);
    if (!node || active.has(node)) return [null];
    active.add(node);
    try {
      if (ts.isObjectLiteralExpression(node) || isFunctionValue(node)) return [node];
      if (ts.isIdentifier(node)) {
        const symbol = symbolOf(node);
        const decl = symbol?.valueDeclaration;
        if (!decl) return [null];
        if (ts.isVariableDeclaration(decl)) {
          const writes = scopeInfo(enclosingScope(decl)).writes.get(symbol) ?? [];
          const values = [decl.initializer, ...writes].filter(
            (value) => value && value.getStart() < node.getStart(),
          );
          return values.length ? values.flatMap((value) => resolve(value, active)) : [null];
        }
        if (ts.isFunctionDeclaration(decl)) return resolve(decl, active);
      }
      if (ts.isAwaitExpression(node)) return resolve(node.expression, active);
      if (ts.isConditionalExpression(node)) {
        return [...resolve(node.whenTrue, active), ...resolve(node.whenFalse, active)];
      }
      if (ts.isCallExpression(node)) return invoke(resolve(node.expression, active), active);
      if (ts.isPropertyAccessExpression(node)) {
        return resolve(node.expression, active).flatMap((obj) =>
          resolve(objectMember(obj, node.name.text), active),
        );
      }
      if (ts.isNewExpression(node)) {
        const decl = checker.getSymbolAtLocation(node.expression)?.valueDeclaration;
        if (decl && ts.isClassDeclaration(decl)) return [decl];
      }
      return [null];
    } finally {
      active.delete(node);
    }
  };

  return { resolve, invoke };
};

const interfaceMethod = (member, method) =>
  !member.questionToken &&
  propertyKeyName(member.name) === method &&
  (ts.isMethodSignature(member) ||
    (ts.isPropertySignature(member) && member.type && ts.isFunctionTypeNode(member.type)));

const classInstanceMethod = (member, method, resolve) =>
  propertyKeyName(member.name) === method &&
  !hasModifier(member, ts.SyntaxKind.PrivateKeyword) &&
  !hasModifier(member, ts.SyntaxKind.ProtectedKeyword) &&
  !hasModifier(member, ts.SyntaxKind.StaticKeyword) &&
  (Boolean(ts.isMethodDeclaration(member) && member.body) ||
    (ts.isPropertyDeclaration(member) && resolve(member.initializer).every(isFunctionValue)));

const createThreeFileCheck = (file) => {
  // Bind the self-contained emitted module without resolving host dependencies.
  const { sourceFile: sf, checker } = getVirtualProgram(file.fileName, file.content, {
    noLib: true,
    noResolve: true,
    types: [],
  });
  const module = checker.getSymbolAtLocation(sf);
  const exports = module ? checker.getExportsOfModule(module) : [];
  const exported = (name) => {
    const symbol = exports.find((entry) => entry.name === name);
    return symbol && symbol.flags & ts.SymbolFlags.Alias
      ? checker.getAliasedSymbol(symbol)
      : symbol;
  };
  const { resolve, invoke } = createThreeResolver(checker);
  const factory = exported('createAshfoxRuntime')?.valueDeclaration;
  const functions = resolve(
    factory && ts.isVariableDeclaration(factory) ? factory.initializer : factory,
  );
  const runtimes = invoke(functions);
  const handlesByOwner = new Map();

  const exposesEntry = (fn, entry, ownerSymbol) => {
    if (!isFunctionValue(fn)) return false;
    const signature = checker.getSignatureFromDeclaration(fn);
    const runtimeType = signature && checker.getReturnTypeOfSignature(signature);
    const member = runtimeType && checker.getPropertyOfType(runtimeType, entry);
    if (!member || member.flags & ts.SymbolFlags.Optional) return false;
    const calls = checker.getSignaturesOfType(
      checker.getTypeOfSymbolAtLocation(member, fn),
      ts.SignatureKind.Call,
    );
    return (
      calls.length > 0 &&
      calls.every(
        (call) =>
          !call.declaration?.type ||
          handleTypeSymbol(call.declaration.type, checker) === ownerSymbol,
      )
    );
  };

  return (owner, method) => {
    const entry = THREE_RUNTIME_ENTRIES[owner];
    const symbol = exported(owner);
    if (!entry || !symbol || !functions.every((fn) => exposesEntry(fn, entry, symbol)))
      return false;
    const declarations = symbol.declarations ?? [];
    if (!handlesByOwner.has(owner)) {
      handlesByOwner.set(
        owner,
        invoke(runtimes.flatMap((runtime) => resolve(objectMember(runtime, entry)))),
      );
    }
    const handles = handlesByOwner.get(owner);
    const declaresMethod = declarations.some(
      (decl) =>
        ts.isInterfaceDeclaration(decl) &&
        decl.members.some((member) => interfaceMethod(member, method)),
    );
    return (
      handles.length > 0 &&
      handles.every((handle) => {
        if (handle && ts.isClassDeclaration(handle)) {
          return (
            declarations.includes(handle) &&
            handle.members.some((member) => classInstanceMethod(member, method, resolve))
          );
        }
        return declaresMethod && resolve(objectMember(handle, method)).every(isFunctionValue);
      })
    );
  };
};

const createThreeMethodCheck = (files) => {
  const runtime = files.filter((file) => file.fileName === 'ashfox-three.ts');
  return runtime.length === 1 ? createThreeFileCheck(runtime[0]) : () => false;
};

const bevyHasPublicSymbol = (files, owner, symbol) => {
  const targetFile = owner === 'hooks' ? 'bevy/src/hooks.rs' : 'bevy/src/lib.rs';
  const file = files.find((entry) => entry.fileName === targetFile);
  if (!file) return false;
  return new RegExp(`\\bpub\\s+(?:struct|enum|const|fn|mod)\\s+${symbol}\\b`).test(file.code);
};

const checkInterfaceMethods = ({ emittedFiles, requiredInterface }) => {
  const errors = [];
  for (const [engine, entries] of Object.entries(requiredInterface)) {
    const files = emittedFiles[engine] ?? [];
    const hasMethod =
      engine === 'three'
        ? createThreeMethodCheck(files)
        : (owner, method) => bevyHasPublicSymbol(files, owner, method);
    for (const { owner, method } of entries) {
      if (!hasMethod(owner, method)) {
        errors.push(
          `${engine}: required cross-engine interface method '${owner}.${method}' is missing from emitted SDK`,
        );
      }
    }
  }
  return { errors };
};

module.exports = Object.freeze({
  REQUIRED_INTERFACE_METHODS,
  checkInterfaceMethods,
});
