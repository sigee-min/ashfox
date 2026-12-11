const path = require('path');
const ts = require('typescript');
const fs = require('fs');
const { collectDirectoryFiles, collectTypeScriptFiles } = require('../shared');
const { getSourceAst } = require('./astCache');

const importSpecifiers = (source) => {
  const values = [];
  const pattern = /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?)['"]([^'"]+)['"]/g;
  let match;
  while ((match = pattern.exec(source)) !== null) values.push(match[1]);
  return values;
};

const resolveImport = (fromFile, specifier, knownFiles, compilerOptions, cache) => {
  if (specifier.startsWith('.')) {
    const base = path.resolve(path.dirname(fromFile), specifier);
    const candidate = [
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
    ].find((file) => knownFiles.has(file));
    if (candidate) return candidate;
  }
  const resolved = ts.resolveModuleName(specifier, fromFile, compilerOptions, ts.sys, cache)
    .resolvedModule?.resolvedFileName;
  if (!resolved) return null;
  const target = path.resolve(resolved);
  return knownFiles.has(target) ? target : null;
};

const dependencyGraph = (files, sources, compilerOptions = {}) => {
  const knownFiles = new Set(files);
  const cache = ts.createModuleResolutionCache(
    process.cwd(),
    (fileName) => fileName,
    compilerOptions,
  );
  return new Map(
    files.map((file) => [
      file,
      importSpecifiers(sources.get(file))
        .map((specifier) => resolveImport(file, specifier, knownFiles, compilerOptions, cache))
        .filter((target) => target !== null),
    ]),
  );
};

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
  const target = resolve(stmt.moduleSpecifier.text);
  if (!target) return;
  const clause = stmt.importClause;
  const bindings = clause?.namedBindings;
  if (!clause || (bindings && ts.isNamespaceImport(bindings))) {
    info.imports.push({ target, names: null, sideEffect: !clause });
    if (bindings && ts.isNamespaceImport(bindings)) info.namespaceNames.add(bindings.name.text);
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
  const target = resolve(stmt.moduleSpecifier.text);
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
const addDynamicLoads = (sf, resolve, info) => {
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
      if (!arg || !ts.isStringLiteralLike(arg)) info.unknown = true;
      else {
        const target = resolve(arg.text);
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
      const target = resolve(node.argument.literal.text);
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
  info.opaqueReads = enumeratesNamespace(
    info.namespaceNames,
    namespaceCalls,
    declarations,
    enumerations,
  );
};

// Track only namespace-valued bindings and simple local factories, not symbol
// usage. Unrelated Object.keys(data) must not widen a test's module closure.
const enumeratesNamespace = (names, calls, declarations, enumerations) => {
  if (!enumerations.length || (!names.size && !calls.size)) return false;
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
const analyzeModule = (file, source, resolve) => {
  const sf = getSourceAst(file, source);
  const info = {
    imports: [],
    bindings: new Map(),
    eagerBindings: new Set(),
    named: new Map(),
    stars: [],
    local: new Set(),
    mixed: false,
    namespaceNames: new Set(),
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
          info.namespaceNames.add(stmt.name.text);
        }
      } else info.mixed = true;
    } else if (!ts.isEmptyStatement(stmt)) info.mixed = true;
  }
  addDynamicLoads(sf, resolve, info);
  info.barrel = info.named.size + info.stars.length > 0;
  info.transparent = info.barrel && !info.mixed && !info.unknown && !info.stars.includes(null);
  return info;
};
const exportNames = (modules) => {
  const cache = new Map();
  const read = (file, visiting = new Set()) => {
    if (cache.has(file)) return cache.get(file);
    const info = modules.get(file);
    if (!info || info.opaque || visiting.has(file)) return null;
    visiting.add(file);
    const names = new Set([...info.local, ...info.named.keys()]);
    for (const target of info.stars) {
      const nested = read(target, visiting);
      if (!nested) return null;
      for (const name of nested) if (name !== 'default') names.add(name);
    }
    visiting.delete(file);
    cache.set(file, names);
    return names;
  };
  return read;
};
const createModuleClosureIndex = ({
  files,
  sources,
  compilerOptions = {},
  rootDir = process.cwd(),
  assetFiles = [],
}) => {
  const knownFiles = new Set([...files, ...assetFiles]);
  const cache = ts.createModuleResolutionCache(rootDir, (fileName) => fileName, compilerOptions);
  const modules = new Map();
  for (const file of files) {
    const source = sources.get(file);
    if (typeof source !== 'string') continue;
    let unresolved = false;
    const resolve = (specifier) => {
      const target = resolveImport(file, specifier, knownFiles, compilerOptions, cache);
      if (!target && (specifier.startsWith('.') || specifier.startsWith('@ashfox/')))
        unresolved = true;
      return target;
    };
    const info = analyzeModule(file, source, resolve);
    info.unknown ||= unresolved;
    modules.set(file, info);
  }
  return { knownFiles, modules, sources, exportNames: exportNames(modules) };
};
const reExports = (info) =>
  [...info.stars, ...[...info.named.values()].map((entry) => entry.target)].filter(Boolean);
const resolveModuleClosure = (index, entryFile) => {
  const { modules, knownFiles, exportNames: namesOf } = index;
  const files = new Set();
  const full = new Set();
  const barrels = new Set();
  const symbols = new Map();
  let hasDynamicSpecifier = false;

  const visit = (file, names = null) => {
    if (full.has(file)) return;
    files.add(file);
    const info = modules.get(file);
    if (!info) {
      hasDynamicSpecifier ||= !knownFiles.has(file);
      return;
    }
    hasDynamicSpecifier ||= info.unknown;
    if (!names || !info.transparent || info.stars.some((target) => !namesOf(target))) {
      full.add(file);
      for (const imp of info.imports) visit(imp.target, imp.names);
      for (const target of reExports(info)) visit(target);
      return;
    }
    sideEffects(file, info);
    if (!symbols.has(file)) symbols.set(file, new Set());
    for (const name of names) {
      if (symbols.get(file).has(name)) continue;
      symbols.get(file).add(name);
      if (!visitSymbol(name, info)) {
        visit(file);
        return;
      }
    }
  };

  const sideEffects = (file, info) => {
    if (barrels.has(file)) return;
    barrels.add(file);
    files.add(file);
    hasDynamicSpecifier ||= info.unknown;
    for (const imp of info.imports) if (imp.sideEffect) visit(imp.target);
    for (const binding of info.eagerBindings) {
      const imported = info.bindings.get(binding);
      if (imported) visit(imported.target, imported.names);
    }
    for (const target of reExports(info)) {
      const nested = modules.get(target);
      if (nested?.transparent) sideEffects(target, nested);
      else if (nested?.barrel) visit(target);
    }
  };

  const visitSymbol = (name, info) => {
    if (info.named.has(name)) {
      const entry = info.named.get(name);
      if (!entry.target) return false;
      visit(entry.target, entry.names);
      return true;
    }
    if (info.local.has(name)) {
      for (const imp of info.imports) visit(imp.target, imp.names);
      return true;
    }
    const matches = info.stars.filter((target) => name !== 'default' && namesOf(target)?.has(name));
    for (const target of matches) visit(target, new Set([name]));
    return matches.length > 0;
  };

  visit(entryFile);
  const eager = eagerModuleClosure(index, entryFile);
  for (const file of eager) {
    const info = modules.get(file);
    if (!info ? !knownFiles.has(file) : info.unknown) hasDynamicSpecifier = true;
  }
  if ([...eager].some((file) => modules.get(file)?.opaqueReads))
    eager.forEach((file) => files.add(file));
  return { files, hasDynamicSpecifier, eager };
};
const eagerModuleClosure = (index, entryFile) => {
  const files = new Set([entryFile]);
  for (const file of files) {
    const info = index.modules.get(file);
    if (!info) continue;
    for (const target of [...info.imports.map((imp) => imp.target), ...reExports(info)])
      files.add(target);
  }
  return files;
};

// Traverse the static reverse-import graph, then intersect effectful modules with eager loads.
const effectCache = new WeakMap();
const affectedEffectfulModules = (index, changedFiles, baseSources = new Map()) => {
  if (!effectCache.has(index)) {
    const reverse = new Map();
    for (const [file, info] of index.modules) {
      for (const dep of [...info.imports.map((imp) => imp.target), ...reExports(info)]) {
        if (!reverse.has(dep)) reverse.set(dep, new Set());
        reverse.get(dep).add(file);
      }
    }
    effectCache.set(index, reverse);
  }
  const reverse = effectCache.get(index);
  const affected = new Set(changedFiles);
  for (const file of affected) {
    for (const importer of reverse.get(file) ?? []) affected.add(importer);
  }
  const out = new Set();
  for (const file of affected) {
    if (
      index.modules.get(file)?.effectful ||
      (baseSources.has(file) && moduleHasEffects(getSourceAst(file, baseSources.get(file))))
    )
      out.add(file);
  }
  return out;
};
const loadModuleClosureIndex = (roots, rootDir, compilerOptions) => {
  const options = {
    extensions: ['.ts', '.tsx', '.glsl', '.json', '.js', '.mjs', '.cjs'],
    ignoredDirs: ['dist', 'node_modules', 'build', '.ashfox', '.ashfox-cache'],
  };
  const assetFiles = roots.flatMap((root) =>
    fs.existsSync(root) ? collectDirectoryFiles(root, options).map((entry) => entry.fullPath) : [],
  );
  const files = assetFiles.filter((file) => /\.[cm]?[jt]sx?$/.test(file));
  const sources = new Map(files.map((file) => [file, fs.readFileSync(file, 'utf8')]));
  return createModuleClosureIndex({
    files,
    sources,
    compilerOptions,
    rootDir,
    assetFiles,
  });
};

module.exports = {
  affectedEffectfulModules,
  createModuleClosureIndex,
  dependencyGraph,
  eagerModuleClosure,
  importSpecifiers,
  loadModuleClosureIndex,
  resolveModuleClosure,
  sourceFiles: collectTypeScriptFiles,
};
