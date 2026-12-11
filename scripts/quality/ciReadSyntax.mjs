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
  /^if\s*\(\s*!(\w+)\.startsWith\(\s*['"]((?:library|showcase)\/[^'"]*)['"]\s*\)\s*\)\s*(?:\{\s*)?(?:return|continue)\b/;

export const normRel = (p) => p.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
export const toRepoRel = (abs, root) => {
  const rel = normRel(path.relative(root, abs));
  return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? null : rel;
};
const normRoot = (rel) =>
  ['showcase', 'library/std', 'library/sdk'].find((r) => rel === r || rel.startsWith(`${r}/`)) ??
  rel;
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

export const recordPaths = (values, repoRoot, roots) => {
  let unresolved = !values;
  for (const atom of values ?? []) {
    if (atom === 'T') continue;
    const rel = toRepoRel(path.resolve(repoRoot, atom.slice(2)), repoRoot);
    if (!rel) unresolved = true;
    else roots.add(normRoot(rel));
  }
  return unresolved;
};
