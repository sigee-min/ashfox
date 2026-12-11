import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const { getSourceAst } = require('./astCache');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const READ_FNS = new Set(
  'readFileSync readdirSync readFile readdir createReadStream openSync cpSync copyFileSync'.split(
    ' ',
  ),
);
const TEMP_FNS = new Set(['mkdtempSync', 'mkdtemp', 'tmpdir']);
const ITER_METHODS = new Set(['forEach', 'map', 'flatMap', 'filter']);
const WRAPS = new Set([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.SatisfiesExpression,
]);
const TEMP_ENV_RE =
  /process\.env\.(?:ASHFOX_FIXTURE_CACHE_DIR|TMPDIR)\b|process\.env\[FIXTURE_CACHE_DIR_ENV\]/;
// A branch that exits on a failed prefix check declares the data root below it.
const ROOT_GUARD =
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
const unwrap = (e) => (e && WRAPS.has(e.kind) ? unwrap(e.expression) : e);
const mergeVals = (vals) =>
  !vals.length || vals.some((v) => !v) || vals.flat().length > 64
    ? null
    : [...new Set(vals.flat())];
const joinVals = (isResolve, parts, root) => {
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
      if (atom === 'T') return 'T';
      if (!atom) {
        if (acc !== null && toRepoRel(path.resolve(root, acc), root)) prefix = true;
        else return null;
      } else if (prefix) {
        if (atom[0] === 'E' && atom.slice(2).includes('..')) return null;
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
const callMember = (call, ns, direct) => {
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
const collectBindings = (sf) => {
  const ns = new Map();
  const direct = new Map();
  const fns = new Map();
  const expFns = new Set();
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
      if (!kind) continue;
      const { name, namedBindings } = stmt.importClause;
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
  return { ns, direct, fns, expFns };
};

class RuntimeReadScanner {
  constructor(file, source, repoRoot) {
    this.file = file;
    this.source = source;
    this.repoRoot = repoRoot;
    this.sf = getSourceAst(file, source);
    Object.assign(this, collectBindings(this.sf));
    this.roots = new Set();
    this.unseen = new Set();
    this.called = new Set();
    this.active = new Set();
    this.topEnv = new Map();
    this.always = false;
  }

  isRead(node) {
    if (!ts.isCallExpression(node)) return false;
    const method = callMember(node, this.ns, this.direct);
    return method?.startsWith('fs:') && (READ_FNS.has(method.slice(3)) || method === 'fs:*');
  }

  collectReads(node) {
    if (this.isRead(node)) this.unseen.add(node);
    ts.forEachChild(node, (child) => this.collectReads(child));
  }

  recordPath(vals) {
    if (!vals) this.always = true;
    for (const atom of vals ?? []) {
      if (atom === 'T') continue;
      const rel = toRepoRel(path.resolve(this.repoRoot, atom.slice(2)), this.repoRoot);
      if (!rel) this.always = true;
      else this.roots.add(normRoot(rel));
    }
  }

  recordRead(node, env, depth) {
    const input = unwrap(node.arguments[0]);
    const method = callMember(node, this.ns, this.direct);
    // File descriptor 0 is the subprocess's stdin, not a repository path.
    if (
      (method === 'fs:readFileSync' || method === 'fs:readFile') &&
      input &&
      ts.isNumericLiteral(input) &&
      input.text === '0'
    )
      return;
    this.recordPath(this.evalExpr(input, env, depth));
  }

  evalCall(expr, env, d) {
    const m = callMember(expr, this.ns, this.direct);
    const a0 = expr.arguments[0];
    if (m && TEMP_FNS.has(m.split(':')[1])) return ['T'];
    if (m === 'path:join' || m === 'path:resolve') {
      return joinVals(
        m === 'path:resolve',
        expr.arguments.map((a) => this.evalExpr(a, env, d + 1)),
        this.repoRoot,
      );
    }
    if (m === 'path:dirname' && a0) {
      const inner = this.evalExpr(a0, env, d + 1);
      if (inner?.every((a) => a === 'T' || a.startsWith('E:'))) {
        return inner.map((a) => (a === 'T' ? 'T' : `E:${path.dirname(a.slice(2))}`));
      }
      return null;
    }
    if (m === 'fs:realpathSync' && a0) return this.evalExpr(a0, env, d + 1);
    if (!ts.isIdentifier(expr.expression)) return null;
    if (expr.expression.text === 'virtualLibraryLogicalPath') return ['P:library/std'];
    return this.fns.has(expr.expression.text) && d < 6
      ? this.invokeFn(expr.expression.text, expr.arguments, env, d + 1)
      : null;
  }

  evalExpr(rawExpr, env, d = 0) {
    const expr = unwrap(rawExpr);
    if (!expr || d > 14) return null;
    if (ts.isStringLiteralLike(expr)) return [`E:${expr.text}`];
    if (ts.isTemplateExpression(expr)) {
      const h = expr.head.text;
      if (!h && expr.templateSpans.length) {
        return (
          this.evalExpr(expr.templateSpans[0].expression, env, d + 1)?.map((a) =>
            a === 'T' ? 'T' : `P:${a.slice(2)}`,
          ) ?? null
        );
      }
      return h && !h.includes('..') && h.includes('/')
        ? [`P:${h.slice(0, h.lastIndexOf('/') + 1)}`]
        : null;
    }
    if (ts.isIdentifier(expr)) {
      if (expr.text === '__dirname') return [`E:${path.dirname(this.file)}`];
      if (expr.text === '__filename') return [`E:${this.file}`];
      return env.has(expr.text) ? env.get(expr.text) : (this.topEnv.get(expr.text) ?? null);
    }
    if (ts.isObjectLiteralExpression(expr)) {
      const allTemp = expr.properties.every(
        (p) => ts.isPropertyAssignment(p) && this.evalExpr(p.initializer, env, d + 1)?.[0] === 'T',
      );
      return expr.properties.length && allTemp ? ['T'] : null;
    }
    if (ts.isArrayLiteralExpression(expr)) {
      return mergeVals(
        expr.elements.map((el) =>
          this.evalExpr(ts.isSpreadElement(el) ? el.expression : el, env, d + 1),
        ),
      );
    }
    if (ts.isConditionalExpression(expr)) {
      return mergeVals([
        this.evalExpr(expr.whenTrue, env, d + 1),
        this.evalExpr(expr.whenFalse, env, d + 1),
      ]);
    }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const [l, r] = [this.evalExpr(expr.left, env, d + 1), this.evalExpr(expr.right, env, d + 1)];
      if (l?.[0] === 'T') return ['T'];
      if (l?.length !== 1 || !l[0].startsWith('E:')) return null;
      if (r?.length === 1 && r[0].startsWith('E:')) return [`E:${l[0].slice(2) + r[0].slice(2)}`];
      return l[0].includes('/') ? [`P:${l[0].slice(2, l[0].lastIndexOf('/') + 1)}`] : null;
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      return TEMP_ENV_RE.test(expr.getText(this.sf)) ||
        this.evalExpr(expr.expression, env, d + 1)?.[0] === 'T'
        ? ['T']
        : null;
    }
    return ts.isCallExpression(expr) ? this.evalCall(expr, env, d) : null;
  }

  invokeFn(name, argExprs, callerEnv, d = 0) {
    const fn = this.fns.get(name);
    if (!fn?.body) return null;
    const args = fn.parameters.map((p, i) => {
      if (argExprs?.[i]) return this.evalExpr(argExprs[i], callerEnv, d + 1);
      return p.initializer ? this.evalExpr(p.initializer, this.topEnv, d + 1) : null;
    });
    const sig = `${name}(${args.map((v) => (v ? v.join('|') : '?')).join(',')})`;
    this.called.add(name);
    if (this.active.has(sig)) return null;
    this.active.add(sig);
    const fnEnv = new Map(this.topEnv);
    fn.parameters.forEach((p, i) => ts.isIdentifier(p.name) && fnEnv.set(p.name.text, args[i]));
    const rets = [];
    this.visit(fn.body, fnEnv, rets, d + 1);
    if (!ts.isBlock(fn.body)) rets.push(this.evalExpr(fn.body, fnEnv, d + 1));
    this.active.delete(sig);
    return mergeVals(rets);
  }

  visitBlock(node, env, rets, d) {
    const local = new Map(env);
    const isTop = ts.isSourceFile(node);
    for (const stmt of node.statements) {
      const guard = ts.isIfStatement(stmt) && ROOT_GUARD.exec(stmt.getText(this.sf));
      if (guard) local.set(guard[1], [`P:${guard[2]}`]);
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!decl.initializer) {
            if (ts.isIdentifier(decl.name)) local.set(decl.name.text, null);
            continue;
          }
          if (ts.isIdentifier(decl.name) && ts.isFunctionLike(decl.initializer)) {
            if (!isTop) this.fns.set(decl.name.text, decl.initializer);
            continue;
          }
          this.visit(decl.initializer, local, rets, d);
          const val =
            stmt.declarationList.flags & ts.NodeFlags.Const
              ? this.evalExpr(decl.initializer, local, d)
              : null;
          if (ts.isIdentifier(decl.name)) {
            local.set(decl.name.text, val);
            if (isTop) this.topEnv.set(decl.name.text, val);
          }
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        if (!isTop) this.fns.set(stmt.name.text, stmt);
      } else if (ts.isForOfStatement(stmt)) {
        this.visit(stmt.expression, local, rets, d);
        const loopEnv = new Map(local);
        const iter = this.evalExpr(stmt.expression, local, d);
        const decl = ts.isVariableDeclarationList(stmt.initializer)
          ? stmt.initializer.declarations[0]
          : null;
        if (iter && decl && ts.isIdentifier(decl.name)) loopEnv.set(decl.name.text, iter);
        this.visit(stmt.statement, loopEnv, rets, d);
      } else if (ts.isReturnStatement(stmt) && stmt.expression) {
        this.visit(stmt.expression, local, rets, d);
        rets.push(this.evalExpr(stmt.expression, local, d));
      } else this.visit(stmt, local, rets, d);
    }
  }

  visit(node, env, rets, d) {
    if (!node || d > 14) return;
    if (ts.isSourceFile(node) || ts.isBlock(node)) return this.visitBlock(node, env, rets, d);
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      const fnEnv = new Map(env);
      for (const param of node.parameters)
        if (ts.isIdentifier(param.name)) fnEnv.set(param.name.text, null);
      const p = node.parent;
      if (
        ts.isCallExpression(p) &&
        ts.isPropertyAccessExpression(p.expression) &&
        ITER_METHODS.has(p.expression.name.text)
      ) {
        const arr = this.evalExpr(p.expression.expression, env, d);
        if (arr && node.parameters[0] && ts.isIdentifier(node.parameters[0].name))
          fnEnv.set(node.parameters[0].name.text, arr);
      }
      return this.visit(node.body, fnEnv, [], d + 1);
    }
    if (ts.isCallExpression(node)) {
      if (this.isRead(node)) {
        this.unseen.delete(node);
        this.recordRead(node, env, d);
      }
      if (ts.isIdentifier(node.expression) && this.fns.has(node.expression.text))
        this.invokeFn(node.expression.text, node.arguments, env, d + 1);
    }
    ts.forEachChild(node, (child) => this.visit(child, env, rets, d));
  }

  scan() {
    this.collectReads(this.sf);
    this.visit(this.sf, new Map(), [], 0);
    for (const name of [...this.expFns, ...this.fns.keys()])
      if (this.expFns.has(name) || !this.called.has(name)) this.invokeFn(name, [], this.topEnv, 0);
    return {
      roots: this.roots,
      spawnsCli: /(?:dist\/ashfox\.cjs|apps\/cli\/run\.js)/.test(this.source),
      always: this.always || this.unseen.size > 0,
    };
  }
}

export const scanRuntimeReads = (file, source, repoRoot = ROOT) =>
  new RuntimeReadScanner(file, source, repoRoot).scan();
