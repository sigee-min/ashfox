import path from 'node:path';
import ts from 'typescript';

const READ_FNS = new Set(
  'readFileSync readdirSync readFile readdir createReadStream openSync cpSync copyFileSync'.split(
    ' ',
  ),
);
export const TEMP_FNS = new Set(['mkdtempSync', 'mkdtemp', 'tmpdir']);
export const ITER_METHODS = new Set(['forEach', 'map', 'flatMap', 'filter']);
const WRAPS = new Set([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.SatisfiesExpression,
]);
export const TEMP_ENV_RE =
  /process\.env\.(?:ASHFOX_FIXTURE_CACHE_DIR|TMPDIR)\b|process\.env\[FIXTURE_CACHE_DIR_ENV\]/;
// A branch that exits on a failed prefix check declares the data root below it.
export const ROOT_GUARD =
  /^if\s*\(\s*!(\w+)\.startsWith\(\s*['"]((?:library|packages\/library|docs\/showcase)\/[^'"]*)['"]\s*\)\s*\)\s*(?:\{\s*)?(?:return|continue)\b/;

export const normRel = (p) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
export const toRepoRel = (abs, root) => {
  const rel = normRel(path.relative(root, abs));
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel;
};
const modKind = (m) =>
  ({ fs: 'fs', path: 'path', os: 'os' })[m.replace(/^node:|\/(?:promises|posix)$/g, '')];
export const unwrap = (e) => (e && WRAPS.has(e.kind) ? unwrap(e.expression) : e);
export const mergeVals = (vals) =>
  !vals.length || vals.some((v) => !v) || vals.flat().length > 64
    ? null
    : [...new Set(vals.flat())];
export const isSafeRelLiteral = (text) =>
  !path.isAbsolute(text) && !text.split(/[\\/]/).includes('..');
export const joinVals = (isResolve, parts, root) => {
  let states = [[]];
  for (const part of parts) {
    if (part?.[0] === 'T' && !states[0].length) return ['T'];
    const next = [];
    if (states.length * (part?.length ?? 1) > 64) return null;
    for (const s of states) for (const c of part ?? [null]) next.push([...s, c]);
    states = next;
  }
  const out = states.map((seq) => {
    if (!seq.length || seq[0] === 'T') return seq[0] === 'T' ? 'T' : null;
    let acc = null;
    let prefix = false;
    for (const atom of seq) {
      if (atom === 'T') return isResolve || acc === null ? 'T' : null;
      if (!atom) return null;
      if (atom === 'C') {
        if (acc !== null && toRepoRel(path.resolve(root, acc), root)) prefix = true;
        else return null;
      } else if (prefix) {
        const text = atom.slice(2);
        if (!isSafeRelLiteral(text)) return null;
      } else {
        const text = atom.slice(2);
        acc =
          acc === null ? text : isResolve ? path.resolve(root, acc, text) : path.join(acc, text);
        if (atom[0] === 'P') prefix = true;
      }
    }
    return acc === null ? null : `${prefix ? 'P' : 'E'}:${acc}`;
  });
  return out.includes(null) ? null : [...new Set(out)];
};
const requireKind = (expr) => {
  const init = unwrap(expr);
  if (
    !init ||
    !ts.isCallExpression(init) ||
    !ts.isIdentifier(init.expression) ||
    init.expression.text !== 'require'
  )
    return null;
  const arg = init.arguments[0];
  return arg && ts.isStringLiteralLike(arg) ? modKind(arg.text) : null;
};
const memberName = (node) => {
  if (ts.isPropertyAccessExpression(node)) return [node.expression, node.name.text];
  if (ts.isElementAccessExpression(node)) {
    const arg = node.argumentExpression;
    return [node.expression, ts.isStringLiteralLike(arg) ? arg.text : '*'];
  }
  return [];
};
export const callMember = (call, ns, direct) => {
  const expr = call.expression;
  if (ts.isIdentifier(expr)) return direct.get(expr.text);
  const [base, name] = memberName(expr);
  if (!base) return null;
  if (ts.isIdentifier(base) && ns.has(base.text)) return `${ns.get(base.text)}:${name}`;
  const required = requireKind(base);
  if (required) return `${required}:${name}`;
  const [owner, property] = memberName(base);
  return property === 'promises' && owner && ts.isIdentifier(owner) && ns.get(owner.text) === 'fs'
    ? `fs:${name}`
    : null;
};
export const collectBindings = (sf) => {
  const ns = new Map();
  const direct = new Map();
  const fns = new Map();
  const expFns = new Set();
  const imports = new Map();
  const named = (kind, elements) => {
    for (const element of elements)
      direct.set(
        element.name.text,
        `${kind}:${(element.propertyName ?? element.name).getText(sf)}`,
      );
  };
  for (const stmt of sf.statements) {
    const exported = stmt.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword);
    const register = (name, fn) => {
      fns.set(name, fn);
      if (exported) expFns.add(name);
    };
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.importClause
    ) {
      const kind = modKind(stmt.moduleSpecifier.text);
      const { name, namedBindings } = stmt.importClause;
      if (!kind) {
        if (namedBindings && ts.isNamedImports(namedBindings)) {
          for (const el of namedBindings.elements) {
            imports.set(el.name.text, {
              specifier: stmt.moduleSpecifier.text,
              exported: (el.propertyName ?? el.name).text,
            });
          }
        }
        continue;
      }
      if (name) ns.set(name.text, kind);
      if (namedBindings && ts.isNamespaceImport(namedBindings))
        ns.set(namedBindings.name.text, kind);
      if (namedBindings && ts.isNamedImports(namedBindings)) named(kind, namedBindings.elements);
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) register(stmt.name.text, stmt);
    if (!ts.isVariableStatement(stmt)) continue;
    for (const { name, initializer } of stmt.declarationList.declarations) {
      if (!initializer) continue;
      if (ts.isIdentifier(name) && ts.isFunctionLike(initializer)) register(name.text, initializer);
      const init = unwrap(initializer);
      const kind = requireKind(init) ?? (ts.isIdentifier(init) ? ns.get(init.text) : null);
      if (kind) {
        if (ts.isIdentifier(name)) ns.set(name.text, kind);
        if (ts.isObjectBindingPattern(name)) named(kind, name.elements);
        continue;
      }
      const [base, member] = memberName(init);
      if (ts.isIdentifier(name) && base && ts.isIdentifier(base) && ns.has(base.text)) {
        const owner = ns.get(base.text);
        if (owner === 'fs' && member === 'promises') ns.set(name.text, owner);
        else direct.set(name.text, `${owner}:${member}`);
      }
    }
  }
  return { ns, direct, fns, expFns, imports };
};

export const isRead = (node, ns, direct) => {
  if (!ts.isCallExpression(node)) return false;
  const method = callMember(node, ns, direct);
  return method?.startsWith('fs:') && (READ_FNS.has(method.slice(3)) || method === 'fs:*');
};

// File descriptor 0 is the subprocess's stdin, not a repository path.
// The slice reader follows declared workspace entries and imports in a
// temporary copy. Keep unknown expressions outside that contract conservative.
export const sliceRead = (scanner, input) => {
  if (
    toRepoRel(scanner.file, scanner.repoRoot) !==
    'apps/cli/tests/integration/support/showcaseslice.ts'
  )
    return false;
  if (
    !/^(?:file|dir|f|path\.join\((?:root|SHOWCASE), pkg\.root, entry\.path\)|path\.join\(root, '\.ashfoxworkspace'\))$/.test(
      input?.getText(scanner.sf),
    )
  )
    return false;
  scanner.roots.add('docs/showcase');
  scanner.roots.add('packages/library/std');
  return true;
};

export const isStdinRead = (node, input, ns, direct) => {
  const method = callMember(node, ns, direct);
  return (
    (method === 'fs:readFileSync' || method === 'fs:readFile') &&
    input &&
    ts.isNumericLiteral(input) &&
    input.text === '0'
  );
};

export const collectReads = (node, ns, direct, reads) => {
  if (isRead(node, ns, direct)) reads.add(node);
  ts.forEachChild(node, (child) => collectReads(child, ns, direct, reads));
};

export const evalPropOnNode = (target, propName, d) => {
  if (!target?.node || d > 14) return null;
  const { node, scanner } = target;
  if (ts.isObjectLiteralExpression(node)) {
    if (propName === '*') {
      const vals = [];
      for (const p of node.properties) {
        if (!ts.isPropertyAssignment(p)) return null;
        vals.push(unwrap(p.initializer));
      }
      return vals.length ? { nodes: vals, scanner } : null;
    }
    for (const p of node.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const key = ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) ? p.name.text : null;
      if (key === propName) return { val: scanner.evalExpr(p.initializer, scanner.topEnv, d + 1) };
    }
    return null;
  }
  if (ts.isArrayLiteralExpression(node)) {
    const vals = [];
    for (const el of node.elements) {
      const inner = unwrap(el);
      if (!ts.isObjectLiteralExpression(inner)) return null;
      const found = evalPropOnNode({ node: inner, scanner }, propName, d + 1);
      if (!found?.val) return null;
      vals.push(found.val);
    }
    return { val: mergeVals(vals) };
  }
  return null;
};

const resolveReExport = (sub, stmt, exported) => {
  for (const el of stmt.exportClause.elements) {
    if (el.name.text !== exported) continue;
    const orig = (el.propertyName ?? el.name).text;
    if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
      sub.imports.set(orig, { specifier: stmt.moduleSpecifier.text, exported: orig });
    }
    return sub.imports.has(orig) ? sub.resolveImportedConst(orig) : null;
  }
  return null;
};

export const resolveExportedDecl = (sub, exported) => {
  for (const stmt of sub.sf.statements) {
    if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      const re = resolveReExport(sub, stmt, exported);
      if (re) return re;
    }
    if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const))
      continue;
    const isExp = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    for (const decl of stmt.declarationList.declarations) {
      if (!decl.initializer || !ts.isIdentifier(decl.name)) continue;
      const ok = sub.isImmutableConst(decl.name.text, decl.initializer, sub.sf, decl.name);
      const val = ok ? sub.evalExpr(decl.initializer, sub.topEnv, 0) : null;
      sub.topEnv.set(decl.name.text, val);
      if (ok) sub.constNodes.set(decl.name.text, unwrap(decl.initializer));
      if (isExp && decl.name.text === exported) {
        return ok
          ? { val, node: unwrap(decl.initializer), scanner: sub }
          : { val: null, node: null, scanner: sub };
      }
    }
  }
  return null;
};

// The test workspace exposes the logical asset path. Change selection must
// follow the tracked files behind that same link.
export const testLibrary = Object.freeze({ logical: 'library', physical: 'packages/library' });
const physicalRoot = (rel) => {
  const { logical, physical } = testLibrary;
  return rel === logical || rel.startsWith(logical + '/')
    ? physical + rel.slice(logical.length)
    : rel;
};

export const recordPaths = (values, repoRoot, roots) => {
  let unresolved = !values;
  for (const atom of values ?? []) {
    if (atom === 'T') continue;
    const rel = toRepoRel(path.resolve(repoRoot, atom.slice(2)), repoRoot);
    if (!rel) unresolved = true;
    else roots.add(physicalRoot(rel));
  }
  return unresolved;
};
