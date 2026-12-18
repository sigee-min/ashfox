'use strict';

const path = require('node:path');
const ts = require('typescript');

const normalizePath = (value) => value.replace(/\\/g, '/').replace(/^\.\//, '');
const exportKey = (file, symbol) => `${file}:${symbol}`;
const isTestPath = (file) =>
  file.endsWith('Test.mjs') ||
  file.startsWith('tests/') ||
  file.includes('/tests/') ||
  file.includes('.test.');
const scriptModuleKey = (file) =>
  file.replace(/^(packages|apps)\//, '').replace(/\.(d\.)?tsx?$/, '');

const buildScriptIndex = (scripts) =>
  scripts.map((text) => ({ text, tokens: new Set(text.match(/[A-Za-z0-9_$]+/g) ?? []) }));

const scriptConsumes = (scriptIndex, file, symbol) => {
  const key = scriptModuleKey(file);
  return scriptIndex.some((entry) => entry.text.includes(key) && entry.tokens.has(symbol));
};

const scriptTouchesModule = (scriptIndex, file) => {
  const key = scriptModuleKey(file);
  return scriptIndex.some((entry) => entry.text.includes(key));
};

const repoSourceFiles = (program, baseRoot, includeDeclarations = false) => {
  const entries = [];
  for (const source of program.getSourceFiles()) {
    if (
      (!includeDeclarations && source.isDeclarationFile) ||
      program.isSourceFileDefaultLibrary(source) ||
      program.isSourceFileFromExternalLibrary(source)
    ) {
      continue;
    }
    const file = normalizePath(path.relative(baseRoot, source.fileName));
    if (!file.startsWith('..') && !file.startsWith('node_modules/')) {
      entries.push({ source, file });
    }
  }
  return entries;
};

const collectAliasChain = (checker, symbol) => {
  const chain = [];
  const seen = new Set();
  for (let cur = symbol; cur && !seen.has(cur);) {
    seen.add(cur);
    chain.push(cur);
    if ((cur.flags & ts.SymbolFlags.Alias) === 0) break;
    cur = checker.getImmediateAliasedSymbol(cur);
  }
  return chain;
};

const publicExportGraphFromProgram = (program, checker, entryFiles, baseRoot) => {
  const targetOf = (symbol) =>
    (symbol.flags & ts.SymbolFlags.Alias) === 0 ? symbol : checker.getAliasedSymbol(symbol);
  const publicTargets = new Set();
  for (const entry of entryFiles) {
    const source = program.getSourceFile(path.resolve(baseRoot, entry));
    if (!source) {
      if (/\.tsx?$/.test(entry)) throw new Error(`public export entry is not compiled: ${entry}`);
      continue;
    }
    const mod = checker.getSymbolAtLocation(source);
    if (mod) {
      for (const symbol of checker.getExportsOfModule(mod)) publicTargets.add(targetOf(symbol));
    }
  }
  const publicExports = new Set();
  for (const { source, file } of repoSourceFiles(program, baseRoot, true)) {
    const mod = checker.getSymbolAtLocation(source);
    if (!mod) continue;
    for (const symbol of checker.getExportsOfModule(mod)) {
      if (publicTargets.has(targetOf(symbol))) publicExports.add(exportKey(file, symbol.name));
    }
  }
  return publicExports;
};

const declarationLineFor = (source, symbol) => {
  const decl =
    symbol.declarations?.find((d) => d.getSourceFile() === source) ?? symbol.declarations?.[0];
  return decl && decl.getSourceFile() === source
    ? source.getLineAndCharacterOfPosition(decl.getStart(source)).line + 1
    : 1;
};

const isDeclarationIdentifier = (node) => {
  const p = node.parent;
  if (!p || ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) return false;
  if (
    ts.isImportClause(p) ||
    ts.isImportSpecifier(p) ||
    ts.isNamespaceImport(p) ||
    ts.isExportSpecifier(p)
  ) {
    return true;
  }
  return (ts.isImportEqualsDeclaration(p) && p.name === node) || ('name' in p && p.name === node);
};

const isNamespaceAccessBase = (node) => {
  const p = node.parent;
  return Boolean(
    p &&
    ((ts.isPropertyAccessExpression(p) && p.expression === node) ||
      (ts.isQualifiedName(p) && p.left === node)),
  );
};

const isNamespaceMemberAccess = (node) => {
  const p = node.parent;
  return Boolean(
    p &&
    ((ts.isPropertyAccessExpression(p) && p.name === node) ||
      (ts.isQualifiedName(p) && p.right === node)),
  );
};

const namespaceBaseIdentifier = (node) => {
  const p = node.parent;
  if (!p) return null;
  if (ts.isPropertyAccessExpression(p) && p.name === node && ts.isIdentifier(p.expression)) {
    return p.expression;
  }
  if (ts.isQualifiedName(p) && p.right === node && ts.isIdentifier(p.left)) return p.left;
  return null;
};

const resolveModuleTarget = (checker, specNode, prodFiles) => {
  const sym = checker.getSymbolAtLocation(specNode);
  const targetSf = (sym?.valueDeclaration ?? sym?.declarations?.[0])?.getSourceFile();
  return targetSf && prodFiles.has(targetSf) ? targetSf : null;
};

/**
 * Single-pass AST scanner collecting both export-usage signals and symbol-aware
 * direct dependencies (for transitive reachability through barrels and namespaces).
 */
const scanSourceFile = (source, checker, isTest, state) => {
  const { symbolUsage, moduleExports, prodFiles, reExportTargets } = state;
  const trackReach = !isTest && prodFiles;
  const info = trackReach
    ? { files: new Set(), symbols: new Set(), wildcardModules: new Set() }
    : null;
  const namespaces = new Map();

  const markSymbol = (sym) => {
    if (!sym || !symbolUsage) return;
    for (const target of collectAliasChain(checker, sym)) {
      const usage = symbolUsage.get(target);
      if (usage) isTest ? (usage.test = true) : (usage.prod = true);
    }
  };

  const markModule = (specifier) => {
    if (symbolUsage) {
      const modSym = checker.getSymbolAtLocation(specifier);
      for (const exp of (modSym && moduleExports.get(modSym)) ?? []) markSymbol(exp);
    }
    if (info) {
      const targetSf = resolveModuleTarget(checker, specifier, prodFiles);
      if (targetSf) info.wildcardModules.add(targetSf);
    }
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      if (info) {
        const targetSf = resolveModuleTarget(checker, node.moduleSpecifier, prodFiles);
        if (targetSf) info.files.add(targetSf);
      }
      const clause = node.importClause;
      if (clause?.name) {
        const s = checker.getSymbolAtLocation(clause.name);
        markSymbol(s);
        if (info && s) info.symbols.add(s);
      }
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const s = checker.getSymbolAtLocation(el.name);
          markSymbol(s);
          if (info && s) info.symbols.add(s);
        }
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        const nsSym = checker.getSymbolAtLocation(bindings.name);
        if (nsSym) namespaces.set(nsSym, node.moduleSpecifier);
      }
    } else if (ts.isExportDeclaration(node)) {
      if (
        info &&
        node.moduleSpecifier &&
        node.exportClause &&
        ts.isNamedExports(node.exportClause)
      ) {
        const targetSf = resolveModuleTarget(checker, node.moduleSpecifier, prodFiles);
        if (targetSf) {
          for (const el of node.exportClause.elements) {
            const sym = checker.getSymbolAtLocation(el.name);
            if (sym) reExportTargets.set(sym, targetSf);
          }
        }
      }
      return;
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg)) markModule(arg);
    } else if (ts.isIdentifier(node)) {
      if (isNamespaceMemberAccess(node)) {
        const sym = checker.getSymbolAtLocation(node);
        const usage = symbolUsage?.get(sym);
        if (usage) usage.ownFiles.add(source);
        markSymbol(sym);
        if (info) {
          if (sym) info.symbols.add(sym);
          const baseId = namespaceBaseIdentifier(node);
          const nsSpec = baseId ? namespaces.get(checker.getSymbolAtLocation(baseId)) : undefined;
          const nsTarget = nsSpec ? resolveModuleTarget(checker, nsSpec, prodFiles) : null;
          if (nsTarget) info.files.add(nsTarget);
        }
      } else if (!isDeclarationIdentifier(node)) {
        const sym = checker.getSymbolAtLocation(node);
        const nsSpec = sym ? namespaces.get(sym) : undefined;
        if (nsSpec && !isNamespaceAccessBase(node)) {
          markModule(nsSpec);
          return;
        }
        const usage = symbolUsage?.get(sym);
        if (usage) usage.ownFiles.add(source);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return info;
};

const signatureRootsForStatement = (stmt) => {
  if (ts.isFunctionDeclaration(stmt) && stmt.name) {
    return [[stmt.name, [stmt.typeParameters, stmt.parameters, stmt.type]]];
  }
  if (ts.isInterfaceDeclaration(stmt)) {
    return [[stmt.name, [stmt.typeParameters, stmt.heritageClauses, stmt.members]]];
  }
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

const propagateSignatureTypes = (repoFiles, checker, symbolUsage, publicExports) => {
  const edges = new Map();
  const queue = [];
  for (const [sym, usage] of symbolUsage) {
    if (usage.prod) queue.push(sym);
  }
  for (const { source, file } of repoFiles) {
    const mod = checker.getSymbolAtLocation(source);
    if (mod) {
      for (const exp of checker.getExportsOfModule(mod)) {
        if (publicExports.has(exportKey(file, exp.name))) {
          queue.push(...collectAliasChain(checker, exp));
        }
      }
    }
    if (isTestPath(file)) continue;
    for (const stmt of source.statements) {
      for (const [nameNode, parts] of signatureRootsForStatement(stmt)) {
        const ownerSym = checker.getSymbolAtLocation(nameNode);
        if (!ownerSym) continue;
        const targets = edges.get(ownerSym) ?? new Set();
        const visitType = (cur) => {
          if (ts.isTypeReferenceNode(cur) || ts.isExpressionWithTypeArguments(cur)) {
            const sym = checker.getSymbolAtLocation(
              ts.isTypeReferenceNode(cur) ? cur.typeName : cur.expression,
            );
            if (sym) {
              for (const target of collectAliasChain(checker, sym)) {
                if (target.declarations?.some((d) => d.getSourceFile() === source)) {
                  targets.add(target);
                }
              }
            }
          }
          ts.forEachChild(cur, visitType);
        };
        for (const part of parts) {
          if (!part) continue;
          for (const item of Array.isArray(part) ? part : [part]) visitType(item);
        }
        if (targets.size > 0) edges.set(ownerSym, targets);
      }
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

const computeUnreachable = ({
  checker,
  prodFiles,
  depsByFile,
  reExportTargets,
  entryFiles,
  scriptIndex,
  scopePrefixes,
}) => {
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
    if (mod) for (const exp of checker.getExportsOfModule(mod)) demandSymbol(exp);
  };
  for (const [sf, file] of prodFiles) {
    if (entryFiles.has(file)) demandModuleAll(sf);
    else if (scriptTouchesModule(scriptIndex, file)) {
      const mod = checker.getSymbolAtLocation(sf);
      const exps = mod ? checker.getExportsOfModule(mod) : [];
      if (exps.length === 0) demandFile(sf);
      else {
        for (const exp of exps) {
          if (scriptConsumes(scriptIndex, file, exp.name)) demandSymbol(exp);
        }
      }
    }
  }
  while (queue.length > 0) {
    const info = depsByFile.get(queue.pop());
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

/**
 * Analyzes unused exports and/or transitive module reachability in one AST pass.
 */
const analyzeProgram = ({
  program,
  entryFiles,
  scripts = [],
  baseRoot,
  scopePrefixes,
  includeUnused = true,
  includeReachability = true,
}) => {
  const checker = program.getTypeChecker();
  const repoFiles = repoSourceFiles(program, baseRoot);
  const scriptIndex = buildScriptIndex(scripts);
  const prodFiles = includeReachability
    ? new Map(
        repoFiles.filter(({ file }) => !isTestPath(file)).map(({ source, file }) => [source, file]),
      )
    : null;
  const reExportTargets = includeReachability ? new Map() : null;
  const depsByFile = includeReachability ? new Map() : null;

  let publicExports = null;
  let records = null;
  let symbolUsage = null;
  let moduleExports = null;
  if (includeUnused) {
    publicExports = publicExportGraphFromProgram(program, checker, entryFiles, baseRoot);
    records = [];
    symbolUsage = new Map();
    moduleExports = new Map();
    const ensureUsage = (sym) => {
      let usage = symbolUsage.get(sym);
      if (!usage) {
        usage = { prod: false, test: false, ownFiles: new Set() };
        symbolUsage.set(sym, usage);
      }
      return usage;
    };
    for (const { source, file } of repoFiles) {
      const mod = checker.getSymbolAtLocation(source);
      if (!mod) continue;
      const exported = checker.getExportsOfModule(mod);
      moduleExports.set(mod, exported);
      for (const sym of exported) {
        const chain = collectAliasChain(checker, sym);
        for (const s of chain) ensureUsage(s);
        if (publicExports.has(exportKey(file, sym.name))) continue;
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
  }

  const state = { symbolUsage, moduleExports, prodFiles, reExportTargets };
  for (const { source, file } of repoFiles) {
    const isTest = isTestPath(file);
    if (!includeUnused && isTest) continue;
    const info = scanSourceFile(source, checker, isTest, state);
    if (info) depsByFile.set(source, info);
  }

  let unusedExports = [];
  if (includeUnused) {
    propagateSignatureTypes(repoFiles, checker, symbolUsage, publicExports);
    unusedExports = records
      .map((rec) => {
        const expU = symbolUsage.get(rec.exportSym);
        const tgtU = symbolUsage.get(rec.targetSym);
        const usedByProd = Boolean(expU?.prod || tgtU?.prod);
        const usedByTest = Boolean(expU?.test || tgtU?.test);
        const usedInOwn = Boolean(
          expU?.ownFiles.has(rec.sourceFile) || tgtU?.ownFiles.has(rec.sourceFile),
        );
        const usedByScript =
          !rec.file.endsWith('.d.ts') && scriptConsumes(scriptIndex, rec.file, rec.symbol);
        const kind =
          !usedByProd && !usedByTest && !usedInOwn && !usedByScript
            ? 'unused'
            : !usedByProd && !usedByTest && usedInOwn && !usedByScript
              ? 'module-local'
              : !usedByProd && usedByTest && !usedByScript
                ? 'test-only'
                : null;
        if (!kind) return null;
        return {
          file: rec.file,
          line: rec.line,
          symbol: rec.symbol,
          usedInModule: usedInOwn,
          kind,
          source: `${rec.file}:${rec.line} - ${rec.symbol}${usedInOwn ? ' (used in module)' : ''}`,
        };
      })
      .filter(Boolean);
  }

  const unreachable = includeReachability
    ? computeUnreachable({
        checker,
        prodFiles,
        depsByFile,
        reExportTargets,
        entryFiles,
        scriptIndex,
        scopePrefixes,
      })
    : [];
  return { unusedExports, unreachable };
};

const analyzeProgramUnusedExports = (opts) =>
  analyzeProgram({ ...opts, includeUnused: true, includeReachability: false }).unusedExports;

const transitiveUnreachableFromProgram = (opts) =>
  analyzeProgram({ ...opts, includeUnused: false, includeReachability: true }).unreachable;

module.exports = {
  analyzeProgram,
  analyzeProgramUnusedExports,
  isTestPath,
  normalizePath,
  publicExportGraphFromProgram,
  transitiveUnreachableFromProgram,
};
