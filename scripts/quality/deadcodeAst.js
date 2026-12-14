'use strict';

const path = require('node:path');
const ts = require('typescript');
const { transitiveUnreachableFromProgram: runTransitiveReach } = require('./deadcodeReach');

const normalizePath = (value) => value.replace(/\\/g, '/').replace(/^\.\//, '');
const exportKey = ({ file, symbol }) => `${file}:${symbol}`;
const isDeclarationFile = (file) => file.endsWith('.d.ts');
const isTestPath = (file) =>
  file.endsWith('Test.mjs') ||
  file.startsWith('tests/') ||
  file.includes('/tests/') ||
  file.includes('.test.');
const scriptModuleKey = (file) =>
  file.replace(/^(packages|apps)\//, '').replace(/\.(d\.)?tsx?$/, '');

const buildScriptIndex = (scripts) =>
  scripts.map((text) => ({
    text,
    tokens: new Set(text.match(/[A-Za-z0-9_$]+/g) ?? []),
  }));

const scriptConsumes = (scriptIndex, { file, symbol }) => {
  const key = scriptModuleKey(file);
  return scriptIndex.some((entry) => entry.text.includes(key) && entry.tokens.has(symbol));
};

const scriptTouchesModule = (scriptIndex, file) => {
  const key = scriptModuleKey(file);
  return scriptIndex.some((entry) => entry.text.includes(key));
};

const isRepoSourceFile = (program, source, baseRoot) => {
  if (
    source.isDeclarationFile ||
    program.isSourceFileDefaultLibrary(source) ||
    program.isSourceFileFromExternalLibrary(source)
  ) {
    return null;
  }
  const file = normalizePath(path.relative(baseRoot, source.fileName));
  return file.startsWith('..') || file.startsWith('node_modules/') ? null : file;
};

const collectAliasChain = (checker, symbol) => {
  const chain = [];
  let cur = symbol;
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    if ((cur.flags & ts.SymbolFlags.Alias) === 0) break;
    const next = checker.getImmediateAliasedSymbol(cur);
    if (!next) break;
    cur = next;
  }
  return chain;
};

const publicExportGraphFromProgram = (program, checker, entryFiles, baseRoot) => {
  const publicExports = new Set();
  const targetOf = (symbol) =>
    (symbol.flags & ts.SymbolFlags.Alias) === 0 ? symbol : checker.getAliasedSymbol(symbol);
  const publicTargets = new Set();
  for (const entry of entryFiles) {
    const source = program.getSourceFile(path.resolve(baseRoot, entry));
    if (!source) {
      if (!/\.tsx?$/.test(entry)) continue;
      throw new Error(`public export entry is not compiled: ${entry}`);
    }
    const mod = checker.getSymbolAtLocation(source);
    if (!mod) continue;
    for (const symbol of checker.getExportsOfModule(mod)) publicTargets.add(targetOf(symbol));
  }
  for (const source of program.getSourceFiles()) {
    if (
      program.isSourceFileDefaultLibrary(source) ||
      program.isSourceFileFromExternalLibrary(source)
    ) {
      continue;
    }
    const file = normalizePath(path.relative(baseRoot, source.fileName));
    if (file.startsWith('..') || file.startsWith('node_modules/')) continue;
    const mod = checker.getSymbolAtLocation(source);
    if (!mod) continue;
    for (const symbol of checker.getExportsOfModule(mod)) {
      if (!publicTargets.has(targetOf(symbol))) continue;
      publicExports.add(exportKey({ file, symbol: symbol.name }));
    }
  }
  return publicExports;
};

const declarationLineFor = (source, symbol) => {
  const ownDecl = symbol.declarations?.find((d) => d.getSourceFile() === source);
  if (ownDecl) return source.getLineAndCharacterOfPosition(ownDecl.getStart(source)).line + 1;
  const fallback = symbol.declarations?.[0];
  if (!fallback) return 1;
  const fallbackSf = fallback.getSourceFile();
  return fallbackSf === source
    ? source.getLineAndCharacterOfPosition(fallback.getStart(source)).line + 1
    : 1;
};

const collectDeclaredExportState = (program, checker, baseRoot, publicExports) => {
  const records = [];
  const symbolUsage = new Map();
  const moduleExports = new Map();
  const ensureUsage = (sym) => {
    let usage = symbolUsage.get(sym);
    if (!usage) {
      usage = { prod: false, test: false, ownFiles: new Set() };
      symbolUsage.set(sym, usage);
    }
    return usage;
  };
  for (const source of program.getSourceFiles()) {
    const file = isRepoSourceFile(program, source, baseRoot);
    if (!file) continue;
    const mod = checker.getSymbolAtLocation(source);
    if (!mod) continue;
    const exported = checker.getExportsOfModule(mod);
    moduleExports.set(mod, exported);
    for (const sym of exported) {
      const chain = collectAliasChain(checker, sym);
      for (const s of chain) ensureUsage(s);
      if (publicExports.has(exportKey({ file, symbol: sym.name }))) continue;
      records.push({
        file,
        line: declarationLineFor(source, sym),
        symbol: sym.name,
        sourceFile: source,
        exportSym: sym,
        targetSym: chain[chain.length - 1],
      });
    }
  }
  return { records, symbolUsage, moduleExports };
};

const isDeclarationIdentifier = (node) => {
  const p = node.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) return false;
  if (ts.isImportClause(p) || ts.isImportSpecifier(p) || ts.isNamespaceImport(p)) return true;
  if (ts.isExportSpecifier(p)) return true;
  if (ts.isImportEqualsDeclaration(p) && p.name === node) return true;
  return 'name' in p && p.name === node;
};

const isNamespaceAccessBase = (node) => {
  const p = node.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.expression === node) return true;
  return ts.isQualifiedName(p) && p.left === node;
};

const isNamespaceMemberAccess = (node) => {
  const p = node.parent;
  if (!p) return false;
  return (
    (ts.isPropertyAccessExpression(p) && p.name === node) ||
    (ts.isQualifiedName(p) && p.right === node)
  );
};

const markModuleUsed = (checker, symbolUsage, moduleExports, specifier, isTest) => {
  const modSym = checker.getSymbolAtLocation(specifier);
  if (!modSym) return;
  for (const exp of moduleExports.get(modSym) ?? []) {
    for (const target of collectAliasChain(checker, exp)) {
      const u = symbolUsage.get(target);
      if (u) isTest ? (u.test = true) : (u.prod = true);
    }
  }
};

const markExternalSymbol = (checker, symbolUsage, sym, isTest) => {
  if (!sym) return;
  for (const target of collectAliasChain(checker, sym)) {
    const usage = symbolUsage.get(target);
    if (usage) uProdOrTest(usage, isTest);
  }
};

const uProdOrTest = (usage, isTest) => {
  if (isTest) usage.test = true;
  else usage.prod = true;
};

const recordImportReferences = (node, ctx) => {
  const clause = node.importClause;
  if (!clause) return;
  if (clause.name) {
    markExternalSymbol(
      ctx.checker,
      ctx.symbolUsage,
      ctx.checker.getSymbolAtLocation(clause.name),
      ctx.isTest,
    );
  }
  const bindings = clause.namedBindings;
  if (!bindings) return;
  if (ts.isNamedImports(bindings)) {
    for (const el of bindings.elements) {
      markExternalSymbol(
        ctx.checker,
        ctx.symbolUsage,
        ctx.checker.getSymbolAtLocation(el.name),
        ctx.isTest,
      );
    }
  } else if (ts.isNamespaceImport(bindings)) {
    const nsSym = ctx.checker.getSymbolAtLocation(bindings.name);
    if (nsSym) ctx.namespaces.set(nsSym, node.moduleSpecifier);
  }
};

const recordIdentifierReference = (node, ctx) => {
  if (isDeclarationIdentifier(node)) return;
  const sym = ctx.checker.getSymbolAtLocation(node);
  if (!sym) return;
  const nsSpec = ctx.namespaces.get(sym);
  if (nsSpec && !isNamespaceAccessBase(node)) {
    markModuleUsed(ctx.checker, ctx.symbolUsage, ctx.moduleExports, nsSpec, ctx.isTest);
    return;
  }
  const usage = ctx.symbolUsage.get(sym);
  if (usage) usage.ownFiles.add(ctx.source);
  if (isNamespaceMemberAccess(node)) {
    markExternalSymbol(ctx.checker, ctx.symbolUsage, sym, ctx.isTest);
  }
};

const scanFileReferences = (source, checker, symbolUsage, moduleExports, isTest) => {
  const ctx = { source, checker, symbolUsage, moduleExports, isTest, namespaces: new Map() };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) recordImportReferences(node, ctx);
    else if (ts.isExportDeclaration(node)) return;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg)) {
        markModuleUsed(checker, symbolUsage, moduleExports, arg, isTest);
      }
    } else if (ts.isIdentifier(node)) recordIdentifierReference(node, ctx);
    ts.forEachChild(node, visit);
  };
  visit(source);
};

const collectTypeNodeTargets = (node, checker, source, out) => {
  const visitType = (cur) => {
    if (ts.isTypeReferenceNode(cur) || ts.isExpressionWithTypeArguments(cur)) {
      const sym = checker.getSymbolAtLocation(
        ts.isTypeReferenceNode(cur) ? cur.typeName : cur.expression,
      );
      if (sym) {
        for (const target of collectAliasChain(checker, sym)) {
          if (target.declarations?.some((d) => d.getSourceFile() === source)) out.add(target);
        }
      }
    }
    ts.forEachChild(cur, visitType);
  };
  visitType(node);
};

const signatureRootsForStatement = (stmt) => {
  if (ts.isFunctionDeclaration(stmt) && stmt.name) {
    return [[stmt.name, [stmt.typeParameters, stmt.parameters, stmt.type]]];
  }
  if (ts.isInterfaceDeclaration(stmt))
    return [[stmt.name, [stmt.typeParameters, stmt.heritageClauses, stmt.members]]];
  if (ts.isTypeAliasDeclaration(stmt)) return [[stmt.name, [stmt.typeParameters, stmt.type]]];
  if (ts.isClassDeclaration(stmt) && stmt.name) {
    return [[stmt.name, [stmt.typeParameters, stmt.heritageClauses]]];
  }
  if (ts.isVariableStatement(stmt)) {
    return stmt.declarationList.declarations
      .filter((d) => ts.isIdentifier(d.name) && d.type)
      .map((d) => [d.name, [d.type]]);
  }
  return [];
};

const collectSignatureEdges = (source, checker) => {
  const edges = new Map();
  for (const stmt of source.statements) {
    for (const [nameNode, parts] of signatureRootsForStatement(stmt)) {
      const ownerSym = checker.getSymbolAtLocation(nameNode);
      if (!ownerSym) continue;
      const targets = edges.get(ownerSym) ?? new Set();
      for (const part of parts) {
        if (!part) continue;
        const list = Array.isArray(part) ? part : [part];
        for (const item of list) collectTypeNodeTargets(item, checker, source, targets);
      }
      if (targets.size > 0) edges.set(ownerSym, targets);
    }
  }
  return edges;
};

const propagateSignatureTypes = (program, checker, symbolUsage, publicExports, baseRoot) => {
  const edges = new Map();
  for (const source of program.getSourceFiles()) {
    const file = isRepoSourceFile(program, source, baseRoot);
    if (!file || isTestPath(file)) continue;
    for (const [sym, targets] of collectSignatureEdges(source, checker)) {
      const existing = edges.get(sym) ?? new Set();
      for (const t of targets) existing.add(t);
      edges.set(sym, existing);
    }
  }
  const queue = [];
  for (const [sym, usage] of symbolUsage) {
    if (usage.prod) queue.push(sym);
  }
  for (const source of program.getSourceFiles()) {
    const file = isRepoSourceFile(program, source, baseRoot);
    if (!file) continue;
    const mod = checker.getSymbolAtLocation(source);
    if (!mod) continue;
    for (const exp of checker.getExportsOfModule(mod)) {
      if (!publicExports.has(exportKey({ file, symbol: exp.name }))) continue;
      for (const s of collectAliasChain(checker, exp)) queue.push(s);
    }
  }
  const visited = new Set();
  while (queue.length > 0) {
    const cur = queue.pop();
    if (!cur || visited.has(cur)) continue;
    visited.add(cur);
    for (const dep of edges.get(cur) ?? []) {
      const u = symbolUsage.get(dep);
      if (u) u.prod = true;
      if (!visited.has(dep)) queue.push(dep);
    }
  }
};

const classifyExportFinding = (rec, symbolUsage, scriptIndex) => {
  const expU = symbolUsage.get(rec.exportSym);
  const tgtU = symbolUsage.get(rec.targetSym);
  const usedByProd = Boolean(expU?.prod || tgtU?.prod);
  const usedByTest = Boolean(expU?.test || tgtU?.test);
  const usedInOwn = Boolean(
    expU?.ownFiles.has(rec.sourceFile) || tgtU?.ownFiles.has(rec.sourceFile),
  );
  const usedByScript = !isDeclarationFile(rec.file) && scriptConsumes(scriptIndex, rec);
  let kind = null;
  if (!usedByProd && !usedByTest && !usedInOwn && !usedByScript) kind = 'unused';
  else if (!usedByProd && !usedByTest && usedInOwn && !usedByScript) kind = 'module-local';
  else if (!usedByProd && usedByTest && !usedByScript) kind = 'test-only';
  if (!kind) return null;
  const suffix = usedInOwn ? ' (used in module)' : '';
  return {
    file: rec.file,
    line: rec.line,
    symbol: rec.symbol,
    usedInModule: usedInOwn,
    kind,
    source: `${rec.file}:${rec.line} - ${rec.symbol}${suffix}`,
  };
};

const analyzeProgramUnusedExports = ({ program, entryFiles, scripts = [], baseRoot }) => {
  const checker = program.getTypeChecker();
  const publicExports = publicExportGraphFromProgram(program, checker, entryFiles, baseRoot);
  const { records, symbolUsage, moduleExports } = collectDeclaredExportState(
    program,
    checker,
    baseRoot,
    publicExports,
  );
  for (const source of program.getSourceFiles()) {
    const file = isRepoSourceFile(program, source, baseRoot);
    if (!file) continue;
    scanFileReferences(source, checker, symbolUsage, moduleExports, isTestPath(file));
  }
  propagateSignatureTypes(program, checker, symbolUsage, publicExports, baseRoot);
  const scriptIndex = buildScriptIndex(scripts);
  return records.map((rec) => classifyExportFinding(rec, symbolUsage, scriptIndex)).filter(Boolean);
};

/**
 * Computes transitively unreachable production files via symbol-aware AST reachability
 * so barrel re-exports (`export { x } from ...` / `export * from ...`) only keep targets
 * alive when at least one re-exported symbol is demanded by a live consumer or entrypoint.
 */
const transitiveUnreachableFromProgram = (opts) =>
  runTransitiveReach({
    ...opts,
    helpers: {
      buildScriptIndex,
      collectAliasChain,
      isDeclarationIdentifier,
      isNamespaceAccessBase,
      isNamespaceMemberAccess,
      isRepoSourceFile,
      isTestPath,
      scriptConsumes,
      scriptTouchesModule,
    },
  });

module.exports = {
  isTestPath,
  analyzeProgramUnusedExports,
  buildScriptIndex,
  exportKey,
  isDeclarationFile,
  normalizePath,
  publicExportGraphFromProgram,
  scriptConsumes,
  transitiveUnreachableFromProgram,
};
