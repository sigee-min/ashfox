'use strict';

const ts = require('typescript');

/**
 * Symbol-aware transitive reachability over a TypeScript program.
 * Barrel re-exports (`export { x } from ...` / `export * from ...`) only keep
 * target modules alive when at least one re-exported symbol is demanded.
 */
const collectFileDirectDeps = (source, checker, prodFiles, helpers) => {
  const { isDeclarationIdentifier, isNamespaceAccessBase, isNamespaceMemberAccess } = helpers;
  const info = { files: new Set(), symbols: new Set(), wildcardModules: new Set() };
  const nsMap = new Map();
  const resolveTarget = (specNode) => {
    const sym = checker.getSymbolAtLocation(specNode);
    const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
    const targetSf = decl?.getSourceFile();
    return targetSf && prodFiles.has(targetSf) ? targetSf : null;
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      const targetSf = resolveTarget(node.moduleSpecifier);
      if (!node.importClause) {
        if (targetSf) info.files.add(targetSf);
      } else {
        if (node.importClause.name) {
          const s = checker.getSymbolAtLocation(node.importClause.name);
          if (s) info.symbols.add(s);
          else if (targetSf) info.files.add(targetSf);
        }
        const b = node.importClause.namedBindings;
        if (b && ts.isNamedImports(b)) {
          for (const el of b.elements) {
            const s = checker.getSymbolAtLocation(el.name);
            if (s) info.symbols.add(s);
            else if (targetSf) info.files.add(targetSf);
          }
        } else if (b && ts.isNamespaceImport(b)) {
          const s = checker.getSymbolAtLocation(b.name);
          if (s) nsMap.set(s, node.moduleSpecifier);
        }
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg)) {
        const targetSf = resolveTarget(arg);
        if (targetSf) info.wildcardModules.add(targetSf);
      }
    } else if (ts.isIdentifier(node) && !isDeclarationIdentifier(node)) {
      const s = checker.getSymbolAtLocation(node);
      const nsSpec = s ? nsMap.get(s) : undefined;
      if (nsSpec && !isNamespaceAccessBase(node)) {
        const targetSf = resolveTarget(nsSpec);
        if (targetSf) info.wildcardModules.add(targetSf);
      } else if (s && isNamespaceMemberAccess(node)) {
        info.symbols.add(s);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return info;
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
