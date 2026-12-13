'use strict';

/**
 * Public instance interface verification for emitted SDKs. Three follows the
 * exported runtime factory's loadWorld/spawn return chains to the actual
 * handle constructions. Godot and Unity require instance methods on the
 * exact script/class/namespace owners of those handles.
 */

const ts = require('typescript');

const REQUIRED_INTERFACE_METHODS = Object.freeze({
  three: Object.freeze([
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'setTimeStage' }),
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'setWeather' }),
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'setWetness' }),
    Object.freeze({ owner: 'AshfoxActor', method: 'equip' }),
    Object.freeze({ owner: 'AshfoxActor', method: 'setDamageState' }),
  ]),
  godot: Object.freeze([
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'set_time_stage' }),
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'set_weather' }),
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'set_camera' }),
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'set_quality' }),
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'set_wetness' }),
    Object.freeze({ owner: 'AshfoxActor', method: 'equip' }),
    Object.freeze({ owner: 'AshfoxActor', method: 'set_damage_state' }),
  ]),
  unity: Object.freeze([
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'SetTimeStage' }),
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'SetWeather' }),
    Object.freeze({ owner: 'AshfoxWorldHandle', method: 'SetWetness' }),
    Object.freeze({ owner: 'AshfoxAssetActor', method: 'Equip' }),
    Object.freeze({ owner: 'AshfoxAssetActor', method: 'SetDamageState' }),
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
  AshfoxWorldHandle: 'loadWorld',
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
  const sf = ts.createSourceFile(file.fileName, file.content, ts.ScriptTarget.Latest, true);
  // Bind the self-contained emitted module without resolving host dependencies.
  const options = { noLib: true, noResolve: true, types: [] };
  const host = {
    ...ts.createCompilerHost(options),
    getSourceFile: (name) => (name === file.fileName ? sf : undefined),
    fileExists: (name) => name === file.fileName,
    readFile: (name) => (name === file.fileName ? file.content : undefined),
  };
  const checker = ts.createProgram([file.fileName], options, host).getTypeChecker();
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

const GODOT_OWNER_PATHS = Object.freeze({
  AshfoxWorldHandle: 'AshfoxRuntime.AshfoxWorldHandle',
  AshfoxActor: 'AshfoxActor',
});

const godotHasPublicMethod = (files, owner, method) => {
  const ownerPath = GODOT_OWNER_PATHS[owner];
  if (!ownerPath || method.startsWith('_')) return false;
  for (const file of files) {
    if (!file.fileName.endsWith('.gd')) continue;
    const lines = file.code.split('\n');
    let topClass = null;
    for (const line of lines) {
      if (/^[ \t]/.test(line)) continue;
      const match = /^class_name\s+([A-Za-z_][A-Za-z0-9_]*)\b/.exec(line);
      if (match) {
        topClass = match[1];
        break;
      }
    }
    const stack = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const indent = line.length - line.trimStart().length;
      while (stack.length > 0 && indent <= stack[stack.length - 1].headerIndent) stack.pop();
      if (stack.length > 0 && stack[stack.length - 1].memberIndent === null) {
        stack[stack.length - 1].memberIndent = indent;
      }
      const classMatch = /^class\s+([A-Za-z_][A-Za-z0-9_]*)\b.*:\s*$/.exec(trimmed);
      if (classMatch) {
        if (stack.length === 0 && indent !== 0) continue;
        stack.push({
          name: classMatch[1],
          headerIndent: indent,
          memberIndent: null,
        });
        continue;
      }
      const funcMatch = /^func\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(trimmed);
      if (!funcMatch || funcMatch[1] !== method) continue;
      const path = [topClass, ...stack.map((frame) => frame.name)].join('.');
      const memberIndent = stack.length ? stack[stack.length - 1].memberIndent : 0;
      if (path === ownerPath && indent === memberIndent) return true;
    }
  }
  return false;
};

const stripCSharpAttributes = (text) => {
  let s = text.trimStart();
  while (s.startsWith('[')) {
    let depth = 0;
    let i = 0;
    for (; i < s.length; i += 1) {
      if (s[i] === '[') depth += 1;
      else if (s[i] === ']') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
    }
    if (depth !== 0) break;
    s = s.slice(i).trimStart();
  }
  return s;
};

const CSHARP_TYPE_DECL =
  /^((?:(?:public|internal|private|protected|file|static|sealed|abstract|partial|readonly|unsafe|new|ref)\s+)*)(class|struct|interface|record)\s+([A-Za-z_][A-Za-z0-9_]*)\b/;

const CSHARP_PUBLIC_METHOD_HEAD =
  /^((?:(?:public|static|virtual|override|async|sealed|new|unsafe|extern|partial)\s+)+)([A-Za-z_][A-Za-z0-9_.<>,\s[\]?]*)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>{};=()]+>)?\s*\(/;

const csharpHeaderMatchesPublicMethod = (rawHeader, method, requireArrow) => {
  const header = stripCSharpAttributes(rawHeader);
  const parenIdx = header.indexOf('(');
  if (parenIdx < 0) return false;
  const beforeParen = header.slice(0, parenIdx + 1);
  if (beforeParen.includes('=')) return false;
  const match = CSHARP_PUBLIC_METHOD_HEAD.exec(beforeParen);
  if (!match) return false;
  const modifiers = match[1].trim().split(/\s+/);
  if (!modifiers.includes('public') || modifiers.includes('static')) return false;
  if (match[3] !== method) return false;
  if (requireArrow) {
    const afterParen = header.slice(parenIdx);
    return afterParen.includes('=>');
  }
  return true;
};

const CSHARP_NAMESPACE_DECL = /^namespace\s+([A-Za-z_]\w*(?:\s*\.\s*[A-Za-z_]\w*)*)\s*$/;

const unityHasPublicMethod = (files, owner, method) => {
  const ownerPath = `Ashfox.Runtime.${owner}`;
  for (const file of files) {
    if (!file.fileName.endsWith('.cs')) continue;
    const code = file.code;
    const stack = [];
    let fileNamespace = '';
    let segmentStart = 0;
    for (let i = 0; i < code.length; i += 1) {
      const c = code[i];
      if (c === '{') {
        const rawHeader = code.slice(segmentStart, i);
        const header = stripCSharpAttributes(rawHeader);
        const current = stack.length > 0 ? stack[stack.length - 1] : null;
        const namespace = CSHARP_NAMESPACE_DECL.exec(header);
        if (namespace) {
          stack.push({ kind: 'namespace', name: namespace[1].replace(/\s/g, '') });
        } else {
          const typeMatch = CSHARP_TYPE_DECL.exec(header);
          if (typeMatch) {
            const modifiers = typeMatch[1].trim() ? typeMatch[1].trim().split(/\s+/) : [];
            const path = [fileNamespace, ...stack.map((frame) => frame.name), typeMatch[3]]
              .filter(Boolean)
              .join('.');
            const isOwner =
              stack.every((frame) => frame.kind === 'namespace') &&
              path === ownerPath &&
              typeMatch[2] === 'class' &&
              modifiers.includes('public') &&
              !['private', 'internal', 'protected', 'file', 'static'].some((modifier) =>
                modifiers.includes(modifier),
              );
            stack.push({ kind: 'type', isOwner });
          } else {
            if (
              current?.kind === 'type' &&
              current.isOwner &&
              csharpHeaderMatchesPublicMethod(rawHeader, method, false)
            ) {
              return true;
            }
            stack.push({ kind: 'block' });
          }
        }
        segmentStart = i + 1;
      } else if (c === ';') {
        const current = stack.length > 0 ? stack[stack.length - 1] : null;
        const header = code.slice(segmentStart, i).trim();
        const namespace = CSHARP_NAMESPACE_DECL.exec(header);
        if (stack.length === 0 && namespace) fileNamespace = namespace[1].replace(/\s/g, '');
        if (
          current?.kind === 'type' &&
          current.isOwner &&
          csharpHeaderMatchesPublicMethod(header, method, true)
        ) {
          return true;
        }
        segmentStart = i + 1;
      } else if (c === '}') {
        if (stack.length > 0) stack.pop();
        segmentStart = i + 1;
      }
    }
  }
  return false;
};

const emittedOwnerHasPublicMethod = (engine, files, owner, method) => {
  if (engine === 'godot') return godotHasPublicMethod(files, owner, method);
  if (engine === 'unity') return unityHasPublicMethod(files, owner, method);
  return false;
};

const checkInterfaceMethods = ({
  emittedFiles,
  requiredInterface,
  adoption,
  adoptionPath,
  pendingSet,
}) => {
  const errors = [];
  let pending = 0;
  for (const [engine, entries] of Object.entries(requiredInterface)) {
    const files = emittedFiles[engine] ?? [];
    const staged = pendingSet(adoption, engine, 'interface');
    const hasMethod =
      engine === 'three'
        ? createThreeMethodCheck(files)
        : (owner, method) => emittedOwnerHasPublicMethod(engine, files, owner, method);
    for (const { owner, method } of entries) {
      const present = hasMethod(owner, method);
      if (present && staged.has(method)) {
        errors.push(
          `${adoptionPath}: ${engine}.interface '${method}' is adopted; remove it from pending`,
        );
      } else if (!present && !staged.has(method)) {
        errors.push(
          `${engine}: required cross-engine interface method '${owner}.${method}' is missing from emitted SDK`,
        );
      } else if (!present) {
        pending += 1;
      }
    }
  }
  return { errors, pending };
};

module.exports = Object.freeze({
  REQUIRED_INTERFACE_METHODS,
  checkInterfaceMethods,
});
