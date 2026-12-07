'use strict';

const ts = require('typescript');

const resolveModuleTarget = (checker, specNode, prodFiles) => {
  const sym = checker.getSymbolAtLocation(specNode);
  const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
  const targetSf = decl?.getSourceFile();
  return targetSf && prodFiles.has(targetSf) ? targetSf : null;
};

const recordNamedImport = (node, targetSf, checker, info, nsMap) => {
  if (!node.importClause) {
    if (targetSf) info.files.add(targetSf);
    return;
  }
  if (targetSf) info.files.add(targetSf);
  if (node.importClause.name) {
    const s = checker.getSymbolAtLocation(node.importClause.name);
    if (s) info.symbols.add(s);
  }
  const b = node.importClause.namedBindings;
  if (b && ts.isNamedImports(b)) {
    for (const el of b.elements) {
      const s = checker.getSymbolAtLocation(el.name);
      if (s) info.symbols.add(s);
    }
  } else if (b && ts.isNamespaceImport(b)) {
    const s = checker.getSymbolAtLocation(b.name);
    if (s) nsMap.set(s, node.moduleSpecifier);
  }
};

const recordNamedReExport = (node, targetSf, checker, reExportTargets) => {
  if (!targetSf || !node.exportClause || !ts.isNamedExports(node.exportClause)) return;
  for (const el of node.exportClause.elements) {
    const sym = checker.getSymbolAtLocation(el.name);
    if (sym) reExportTargets.set(sym, targetSf);
  }
};

const namespaceBaseIdentifier = (node) => {
  const p = node.parent;
  if (!p) return null;
  if (ts.isPropertyAccessExpression(p) && p.name === node && ts.isIdentifier(p.expression)) {
    return p.expression;
  }
  if (ts.isQualifiedName(p) && p.right === node && ts.isIdentifier(p.left)) {
    return p.left;
  }
  return null;
};

/**
 * Collects direct file/symbol dependencies and named re-export targets for one module.
 * Re-exports (`export { x } from ...` / `export * from ...`) only propagate reachability
 * when at least one re-exported symbol is demanded by a live consumer or entrypoint.
 */
const collectFileDirectDeps = (source, checker, prodFiles, helpers) => {
  const { isDeclarationIdentifier, isNamespaceAccessBase, isNamespaceMemberAccess } = helpers;
  const info = {
    files: new Set(),
    symbols: new Set(),
    wildcardModules: new Set(),
    reExportTargets: new Map(),
  };
  const nsMap = new Map();
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const targetSf = resolveModuleTarget(checker, node.moduleSpecifier, prodFiles);
      recordNamedImport(node, targetSf, checker, info, nsMap);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const targetSf = resolveModuleTarget(checker, node.moduleSpecifier, prodFiles);
      recordNamedReExport(node, targetSf, checker, info.reExportTargets);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg)) {
        const targetSf = resolveModuleTarget(checker, arg, prodFiles);
        if (targetSf) info.wildcardModules.add(targetSf);
      }
    } else if (ts.isIdentifier(node)) {
      const s = checker.getSymbolAtLocation(node);
      if (isNamespaceMemberAccess(node)) {
        if (s) info.symbols.add(s);
        const baseId = namespaceBaseIdentifier(node);
        const baseSym = baseId ? checker.getSymbolAtLocation(baseId) : undefined;
        const nsSpec = baseSym ? nsMap.get(baseSym) : undefined;
        const nsTarget = nsSpec ? resolveModuleTarget(checker, nsSpec, prodFiles) : null;
        if (nsTarget) info.files.add(nsTarget);
      } else if (!isDeclarationIdentifier(node)) {
        const nsSpec = s ? nsMap.get(s) : undefined;
        if (nsSpec && !isNamespaceAccessBase(node)) {
          const targetSf = resolveModuleTarget(checker, nsSpec, prodFiles);
          if (targetSf) info.wildcardModules.add(targetSf);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return info;
};

const buildReExportTargetMap = (depsByFile) => {
  const map = new Map();
  for (const info of depsByFile.values()) {
    for (const [sym, targetSf] of info.reExportTargets) map.set(sym, targetSf);
  }
  return map;
};

const transitiveUnreachableFromProgram = ({
  program,
  entryFiles,
  scripts = [],
  baseRoot,
  scopePrefixes,
  helpers,
}) => {
  const {
    buildScriptIndex,
    collectAliasChain,
    isRepoSourceFile,
    isTestPath,
    scriptConsumes,
    scriptTouchesModule,
  } = helpers;
  const checker = program.getTypeChecker();
  const prodFiles = new Map();
  for (const sf of program.getSourceFiles()) {
    const file = isRepoSourceFile(program, sf, baseRoot);
    if (!file || isTestPath(file)) continue;
    prodFiles.set(sf, file);
  }
  const depsByFile = new Map(
    [...prodFiles.keys()].map((sf) => [sf, collectFileDirectDeps(sf, checker, prodFiles, helpers)]),
  );
  const reExportTargets = buildReExportTargetMap(depsByFile);
  const reachedFiles = new Set();
  const reachedSymbols = new Set();
  const queue = [];
  const demandFile = (sf) => {
    if (reachedFiles.has(sf)) return;
    reachedFiles.add(sf);
    queue.push(sf);
  };
  const demandSymbol = (sym) => {
    for (const s of collectAliasChain(checker, sym)) {
      if (reachedSymbols.has(s)) continue;
      reachedSymbols.add(s);
      const reTarget = reExportTargets.get(s);
      if (reTarget) demandFile(reTarget);
      for (const d of s.declarations ?? []) {
        const targetSf = d.getSourceFile();
        if (prodFiles.has(targetSf)) demandFile(targetSf);
      }
    }
  };
  const demandModuleAll = (sf) => {
    demandFile(sf);
    const mod = checker.getSymbolAtLocation(sf);
    if (!mod) return;
    for (const exp of checker.getExportsOfModule(mod)) demandSymbol(exp);
  };
  const scriptIndex = buildScriptIndex(scripts);
  for (const [sf, file] of prodFiles) {
    if (entryFiles.has(file)) demandModuleAll(sf);
    else if (scriptTouchesModule(scriptIndex, file)) {
      const mod = checker.getSymbolAtLocation(sf);
      const exps = mod ? checker.getExportsOfModule(mod) : [];
      if (exps.length === 0) demandFile(sf);
      else {
        for (const exp of exps) {
          if (scriptConsumes(scriptIndex, { file, symbol: exp.name })) demandSymbol(exp);
        }
      }
    }
  }
  while (queue.length > 0) {
    const sf = queue.pop();
    const info = depsByFile.get(sf);
    if (!info) continue;
    for (const f of info.files) demandFile(f);
    for (const f of info.wildcardModules) demandModuleAll(f);
    for (const s of info.symbols) demandSymbol(s);
  }
  const unreachable = [];
  for (const [sf, file] of prodFiles) {
    if (reachedFiles.has(sf)) continue;
    if (scopePrefixes && !scopePrefixes.some((prefix) => file.startsWith(prefix))) continue;
    unreachable.push(file);
  }
  return unreachable.sort();
};

module.exports = Object.freeze({ transitiveUnreachableFromProgram });
