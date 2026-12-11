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
const isSafeRelLiteral = (text) => !path.isAbsolute(text) && !text.split(/[\\/]/).includes('..');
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

class RuntimeReadScanner {
  constructor(file, source, repoRoot, loadModule = null) {
    this.file = file;
    this.source = source;
    this.repoRoot = repoRoot;
    this.loadModule = loadModule;
    this.sf = getSourceAst(file, source);
    Object.assign(this, collectBindings(this.sf));
    this.roots = new Set();
    this.unseen = new Set();
    this.called = new Set();
    this.active = new Set();
    this.topEnv = new Map();
    this.constNodes = new Map();
    this.importedExports = new Map();
    this.always = false;
  }

  resolveImportedConst(name) {
    if (!this.loadModule || !this.imports.has(name)) return null;
    if (this.importedExports.has(name)) return this.importedExports.get(name);
    this.importedExports.set(name, null);
    const { specifier, exported } = this.imports.get(name);
    const target = this.loadModule(this.file, specifier);
    if (!target) return null;
    const sub = new RuntimeReadScanner(target.file, target.source, this.repoRoot, this.loadModule);
    for (const stmt of sub.sf.statements) {
      if (
        ts.isExportDeclaration(stmt) &&
        stmt.exportClause &&
        ts.isNamedExports(stmt.exportClause)
      ) {
        for (const el of stmt.exportClause.elements) {
          if (el.name.text === exported) {
            const orig = (el.propertyName ?? el.name).text;
            if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
              sub.imports.set(orig, {
                specifier: stmt.moduleSpecifier.text,
                exported: orig,
              });
            }
            const resolved = sub.imports.has(orig) ? sub.resolveImportedConst(orig) : null;
            if (resolved) {
              this.importedExports.set(name, resolved);
              return resolved;
            }
          }
        }
      }
      if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const))
        continue;
      const isExp = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      for (const decl of stmt.declarationList.declarations) {
        if (!decl.initializer || !ts.isIdentifier(decl.name)) continue;
        const val = sub.evalExpr(decl.initializer, sub.topEnv, 0);
        sub.topEnv.set(decl.name.text, val);
        sub.constNodes.set(decl.name.text, unwrap(decl.initializer));
        if (isExp && decl.name.text === exported) {
          const resolved = {
            val,
            node: unwrap(decl.initializer),
            scanner: sub,
          };
          this.importedExports.set(name, resolved);
          return resolved;
        }
      }
    }
    return null;
  }

  resolveNode(rawExpr, env) {
    const expr = unwrap(rawExpr);
    if (!expr) return null;
    if (
      ts.isCallExpression(expr) &&
      expr.expression.getText(this.sf) === 'Object.freeze' &&
      expr.arguments[0]
    )
      return this.resolveNode(expr.arguments[0], env);
    if (ts.isArrayLiteralExpression(expr) || ts.isObjectLiteralExpression(expr))
      return { node: expr, scanner: this };
    if (ts.isIdentifier(expr)) {
      if (env.has(`__node:${expr.text}`)) return env.get(`__node:${expr.text}`);
      if (env !== this.topEnv && env.has(expr.text)) return null;
      if (this.constNodes.has(expr.text))
        return { node: this.constNodes.get(expr.text), scanner: this };
      const imp = this.resolveImportedConst(expr.text);
      return imp ? { node: imp.node, scanner: imp.scanner } : null;
    }
    return null;
  }

  evalPropOnNode(target, propName, d) {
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
        if (ts.isPropertyAssignment(p)) {
          const key =
            ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) ? p.name.text : null;
          if (key === propName)
            return {
              val: scanner.evalExpr(p.initializer, scanner.topEnv, d + 1),
            };
        }
      }
      return null;
    }
    if (ts.isArrayLiteralExpression(node)) {
      const vals = [];
      for (const el of node.elements) {
        const inner = unwrap(el);
        if (!ts.isObjectLiteralExpression(inner)) return null;
        const found = this.evalPropOnNode({ node: inner, scanner }, propName, d + 1);
        if (!found?.val) return null;
        vals.push(found.val);
      }
      return { val: mergeVals(vals) };
    }
    return null;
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
    if (m === 'fs:readdirSync' || m === 'fs:readdir') return ['C'];
    if (expr.expression.getText(this.sf) === 'Object.freeze' && a0)
      return this.evalExpr(a0, env, d + 1);
    if (expr.expression.getText(this.sf) === 'Object.keys' && a0) {
      const target = this.resolveNode(a0, env);
      if (target?.node && ts.isObjectLiteralExpression(target.node)) {
        const keys = [];
        for (const p of target.node.properties) {
          if (
            (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
            (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))
          )
            keys.push(`E:${p.name.text}`);
          else return null;
        }
        return keys.length ? keys : null;
      }
      return null;
    }
    if (
      ts.isPropertyAccessExpression(expr.expression) &&
      ['sort', 'filter', 'slice'].includes(expr.expression.name.text)
    ) {
      const recv = this.evalExpr(expr.expression.expression, env, d + 1);
      if (recv?.every((a) => a === 'C')) return ['C'];
    }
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
    return this.fns.has(expr.expression.text) && d < 10
      ? this.invokeFn(expr.expression.text, expr.arguments, env, d + 1)
      : null;
  }

  evalExpr(rawExpr, env, d = 0) {
    const expr = unwrap(rawExpr);
    if (!expr || d > 14) return null;
    if (ts.isStringLiteralLike(expr)) return [`E:${expr.text}`];
    if (ts.isTemplateExpression(expr)) {
      const h = expr.head.text;
      if (h.split(/[\\/]/).includes('..')) return null;
      const spanVals = expr.templateSpans.map((s) => ({
        val: this.evalExpr(s.expression, env, d + 1),
        lit: s.literal.text,
      }));
      if (spanVals.some((s) => !s.val || s.lit.split(/[\\/]/).includes('..'))) return null;
      if (spanVals.every((s) => s.val.length === 1 && s.val[0].startsWith('E:'))) {
        return [`E:${h}${spanVals.map((s) => `${s.val[0].slice(2)}${s.lit}`).join('')}`];
      }
      const isConfinedTail = (s) =>
        s.val.every(
          (a) =>
            a === 'C' ||
            ((a.startsWith('E:') || a.startsWith('P:')) && isSafeRelLiteral(a.slice(2))),
        );
      if (!h && spanVals.length) {
        const first = spanVals[0].val;
        const restOk = spanVals.slice(1).every(isConfinedTail);
        if (!restOk) return null;
        if (first.every((a) => a === 'C' || (a.startsWith('E:') && isSafeRelLiteral(a.slice(2)))))
          return ['C'];
        return first.map((a) => (a === 'T' ? 'T' : `P:${a.slice(2)}`));
      }
      if (!spanVals.every(isConfinedTail)) return null;
      if (h.includes('/')) return [`P:${h.slice(0, h.lastIndexOf('/') + 1)}`];
      return isSafeRelLiteral(h) ? ['C'] : null;
    }
    if (ts.isIdentifier(expr)) {
      if (expr.text === '__dirname') return [`E:${path.dirname(this.file)}`];
      if (expr.text === '__filename') return [`E:${this.file}`];
      if (env.has(expr.text)) return env.get(expr.text);
      if (this.topEnv.has(expr.text)) return this.topEnv.get(expr.text);
      return this.resolveImportedConst(expr.text)?.val ?? null;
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
      if (!l || !r) return null;
      if (l.length === 1 && l[0].startsWith('E:') && r.length === 1 && r[0].startsWith('E:'))
        return [`E:${l[0].slice(2) + r[0].slice(2)}`];
      const rConfined = r.every(
        (a) => a === 'C' || (a.startsWith('E:') && isSafeRelLiteral(a.slice(2))),
      );
      if (!rConfined) return null;
      if (l.length === 1 && l[0].startsWith('E:') && l[0].includes('/'))
        return [`P:${l[0].slice(2, l[0].lastIndexOf('/') + 1)}`];
      if (l.every((a) => a === 'C' || (a.startsWith('E:') && isSafeRelLiteral(a.slice(2)))))
        return ['C'];
      return null;
    }
    if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
      if (TEMP_ENV_RE.test(expr.getText(this.sf))) return ['T'];
      const owner = this.evalExpr(expr.expression, env, d + 1);
      if (owner?.[0] === 'T') return ['T'];
      if (
        ts.isPropertyAccessExpression(expr) &&
        expr.name.text === 'name' &&
        owner?.every((a) => a === 'C')
      )
        return ['C'];
      if (ts.isPropertyAccessExpression(expr)) {
        const prop = expr.name.text;
        const base = unwrap(expr.expression);
        if (ts.isIdentifier(base) && env.has(`__obj:${base.text}`)) {
          const res = this.evalPropOnNode(env.get(`__obj:${base.text}`), prop, d + 1);
          if (res?.val) return res.val;
        }
        if (ts.isElementAccessExpression(base)) {
          const target = this.resolveNode(base.expression, env);
          const entries = target ? this.evalPropOnNode(target, '*', d + 1) : null;
          if (entries?.nodes) {
            const vals = entries.nodes.map(
              (n) => this.evalPropOnNode({ node: n, scanner: entries.scanner }, prop, d + 1)?.val,
            );
            return mergeVals(vals);
          }
        }
      }
      return null;
    }
    return ts.isCallExpression(expr) ? this.evalCall(expr, env, d) : null;
  }

  invokeFn(name, argExprs, callerEnv, d = 0) {
    const entry = this.fns.get(name);
    const fn = entry?.body ? entry : entry?.fn;
    const baseEnv = entry?.env ?? this.topEnv;
    if (!fn?.body) return null;
    const args = fn.parameters.map((p, i) => {
      if (argExprs?.[i]) return this.evalExpr(argExprs[i], callerEnv, d + 1);
      return p.initializer ? this.evalExpr(p.initializer, baseEnv, d + 1) : null;
    });
    const sig = `${name}(${args.map((v) => (v ? v.join('|') : '?')).join(',')})`;
    this.called.add(name);
    if (this.active.has(sig)) return null;
    this.active.add(sig);
    const fnEnv = new Map(baseEnv);
    fn.parameters.forEach((p, i) => ts.isIdentifier(p.name) && fnEnv.set(p.name.text, args[i]));
    const rets = [];
    const pushed = new Map();
    fnEnv.set('__pushed', pushed);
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
            if (!isTop)
              this.fns.set(decl.name.text, {
                fn: decl.initializer,
                env: new Map(local),
              });
            continue;
          }
          this.visit(decl.initializer, local, rets, d);
          const val =
            stmt.declarationList.flags & ts.NodeFlags.Const
              ? this.evalExpr(decl.initializer, local, d)
              : null;
          if (ts.isIdentifier(decl.name)) {
            local.set(decl.name.text, val);
            if (stmt.declarationList.flags & ts.NodeFlags.Const) {
              const initNode = unwrap(decl.initializer);
              local.set(`__node:${decl.name.text}`, {
                node: initNode,
                scanner: this,
              });
              if (isTop) this.constNodes.set(decl.name.text, initNode);
            }
            if (isTop) this.topEnv.set(decl.name.text, val);
          }
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        if (!isTop) this.fns.set(stmt.name.text, { fn: stmt, env: new Map(local) });
      } else if (ts.isForOfStatement(stmt)) {
        this.visit(stmt.expression, local, rets, d);
        const loopEnv = new Map(local);
        const iter = this.evalExpr(stmt.expression, local, d);
        const iterTarget = this.resolveNode(stmt.expression, local);
        const decl = ts.isVariableDeclarationList(stmt.initializer)
          ? stmt.initializer.declarations[0]
          : null;
        if (decl && ts.isIdentifier(decl.name)) {
          if (iter) loopEnv.set(decl.name.text, iter);
          if (iterTarget?.node && ts.isArrayLiteralExpression(iterTarget.node))
            loopEnv.set(`__obj:${decl.name.text}`, iterTarget);
        } else if (
          decl &&
          ts.isArrayBindingPattern(decl.name) &&
          iterTarget?.node &&
          ts.isArrayLiteralExpression(iterTarget.node)
        ) {
          const tuples = iterTarget.node.elements.map(unwrap);
          if (tuples.length && tuples.every((t) => t && ts.isArrayLiteralExpression(t))) {
            decl.name.elements.forEach((el, idx) => {
              if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) return;
              const col = mergeVals(
                tuples.map((t) =>
                  t.elements[idx]
                    ? iterTarget.scanner.evalExpr(t.elements[idx], iterTarget.scanner.topEnv, d + 1)
                    : null,
                ),
              );
              if (col) loopEnv.set(el.name.text, col);
            });
          }
        }
        this.visit(stmt.statement, loopEnv, rets, d);
      } else if (ts.isReturnStatement(stmt) && stmt.expression) {
        this.visit(stmt.expression, local, rets, d);
        const expr = unwrap(stmt.expression);
        const pushed = local.get('__pushed');
        if (expr && ts.isIdentifier(expr) && pushed?.has(expr.text)) {
          rets.push(mergeVals(pushed.get(expr.text)));
        } else {
          rets.push(this.evalExpr(stmt.expression, local, d));
        }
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
      if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression)) {
        const method = p.expression.name.text;
        const paramIdx = ITER_METHODS.has(method) ? 0 : method === 'reduce' ? 1 : -1;
        if (paramIdx >= 0) {
          const arr = this.evalExpr(p.expression.expression, env, d);
          const arrTarget = this.resolveNode(p.expression.expression, env);
          if (node.parameters[paramIdx] && ts.isIdentifier(node.parameters[paramIdx].name)) {
            if (arr) fnEnv.set(node.parameters[paramIdx].name.text, arr);
            if (arrTarget?.node && ts.isArrayLiteralExpression(arrTarget.node))
              fnEnv.set(`__obj:${node.parameters[paramIdx].name.text}`, arrTarget);
          }
        }
      }
      return this.visit(node.body, fnEnv, [], d + 1);
    }
    if (ts.isCallExpression(node)) {
      if (this.isRead(node)) {
        this.unseen.delete(node);
        this.recordRead(node, env, d);
      }
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'push' &&
        ts.isIdentifier(node.expression.expression) &&
        node.arguments[0] &&
        env.get('__pushed')
      ) {
        const pushed = env.get('__pushed');
        const target = node.expression.expression.text;
        if (!pushed.has(target)) pushed.set(target, []);
        pushed.get(target).push(this.evalExpr(node.arguments[0], env, d + 1));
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

export const scanRuntimeReads = (file, source, repoRoot = ROOT, loadModule = null) =>
  new RuntimeReadScanner(file, source, repoRoot, loadModule).scan();
