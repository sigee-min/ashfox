import * as fs from 'node:fs';
import * as path from 'node:path';
import { virtualLibrarySpecifierFromPath } from '../../../src';

/** Lightweight token scan of `library/std` used by the std export gates (tests only). */
export interface StdToken {
  readonly value: string;
  readonly kind: 'id' | 'str' | 'sym' | 'num';
}

export interface StdRequire {
  readonly role: 'rig' | 'surface' | 'socket';
  readonly param: string;
  readonly ref: StdRef;
}

export interface StdRef {
  readonly spec: string;
  readonly name: string;
}

export interface StdExport {
  readonly spec: string;
  readonly kind: string;
  readonly name: string;
  readonly forRef?: StdRef;
  readonly implementsRef?: StdRef;
  readonly body: readonly StdToken[];
}

export interface StdModule {
  readonly spec: string;
  readonly logicalPath: string;
  readonly source: string;
  readonly imports: ReadonlyMap<string, string>;
  readonly exports: readonly StdExport[];
}

const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const STD_DIR = path.join(REPO_ROOT, 'library', 'std');
const TOKEN_RE =
  /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\.)*"|[A-Za-z_][A-Za-z0-9_]*|[0-9][0-9.]*[A-Za-z%]*|\S/gu;

export const tokenize = (source: string): StdToken[] => {
  const out: StdToken[] = [];
  for (const match of source.matchAll(TOKEN_RE)) {
    const value = match[0];
    if (value.startsWith('//') || value.startsWith('/*')) continue;
    if (value.startsWith('"')) out.push({ value: value.slice(1, -1), kind: 'str' });
    else if (/^[A-Za-z_]/u.test(value)) out.push({ value, kind: 'id' });
    else if (/^[0-9]/u.test(value)) out.push({ value, kind: 'num' });
    else out.push({ value, kind: 'sym' });
  }
  return out;
};

const matchClose = (tokens: readonly StdToken[], open: number): number => {
  const [o, c] = tokens[open]!.value === '(' ? ['(', ')'] : ['{', '}'];
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (tokens[i]!.value === o) depth += 1;
    else if (tokens[i]!.value === c && --depth === 0) return i;
  }
  throw new Error(`Unbalanced ${o} at token ${open}`);
};

/** Reads `a.B` or `B` starting at `i`; returns the ref text and next index. */
const readRef = (tokens: readonly StdToken[], i: number): [string, number] =>
  tokens[i + 1]?.value === '.' && tokens[i + 2]?.kind === 'id'
    ? [`${tokens[i]!.value}.${tokens[i + 2]!.value}`, i + 3]
    : [tokens[i]!.value, i + 1];

export const resolveRef = (spec: string, imports: ReadonlyMap<string, string>, ref: string) => {
  const dot = ref.indexOf('.');
  if (dot < 0) return { spec, name: ref };
  const target = imports.get(ref.slice(0, dot));
  if (!target) throw new Error(`${spec}: unknown import alias in ${ref}`);
  return { spec: target, name: ref.slice(dot + 1) };
};

const parseExport = (
  spec: string,
  imports: ReadonlyMap<string, string>,
  tokens: readonly StdToken[],
  at: number,
): [StdExport, number] => {
  let i = at + 1;
  let kind = tokens[i++]!.value;
  if (tokens[i]?.value === 'contract') kind = `${kind} ${tokens[i++]!.value}`;
  const name = tokens[i++]!.value;
  let forRef: StdRef | undefined;
  let implementsRef: StdRef | undefined;
  while (tokens[i]!.value !== '{') {
    const word = tokens[i]!.value;
    if (word === '(') i = matchClose(tokens, i) + 1;
    else if (word === 'for' || word === 'implements') {
      const [ref, next] = readRef(tokens, i + 1);
      if (word === 'for') forRef = resolveRef(spec, imports, ref);
      else implementsRef = resolveRef(spec, imports, ref);
      i = next;
    } else i += 1;
  }
  const close = matchClose(tokens, i);
  const decl: StdExport = {
    spec,
    kind,
    name,
    ...(forRef ? { forRef } : {}),
    ...(implementsRef ? { implementsRef } : {}),
    body: tokens.slice(i + 1, close),
  };
  return [decl, close + 1];
};

const parseModule = (spec: string, logicalPath: string, source: string): StdModule => {
  const tokens = tokenize(source);
  const imports = new Map<string, string>();
  const decls: StdExport[] = [];
  const bodyOpen = tokens.findIndex((t) => t.value === '{');
  const bodyClose = matchClose(tokens, bodyOpen);
  let i = bodyOpen + 1;
  while (i < bodyClose) {
    const tok = tokens[i]!;
    if (tok.value === 'import' && tokens[i + 1]?.kind === 'str' && tokens[i + 2]?.value === 'as') {
      imports.set(tokens[i + 3]!.value, tokens[i + 1]!.value);
      i += 4;
    } else if (tok.value === 'export') {
      const [decl, next] = parseExport(spec, imports, tokens, i);
      decls.push(decl);
      i = next;
    } else if (tok.value === '{') i = matchClose(tokens, i) + 1;
    else i += 1;
  }
  return { spec, logicalPath, source, imports, exports: decls };
};

const walk = (dir: string, rel = '', out: string[] = []): string[] => {
  for (const entry of fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(path.join(dir, entry.name), next, out);
    else if (entry.name.endsWith('.ashfox')) out.push(next);
  }
  return out;
};

/** Scans every `library/std/**` module into token-level export records. */
export const scanStdLibrary = (): ReadonlyMap<string, StdModule> => {
  const modules = new Map<string, StdModule>();
  for (const rel of walk(STD_DIR)) {
    const logicalPath = `library/std/${rel}`;
    const spec = virtualLibrarySpecifierFromPath(logicalPath);
    if (!spec) throw new Error(`Non-canonical std path ${logicalPath}`);
    const source = fs.readFileSync(path.join(STD_DIR, rel), 'utf8');
    modules.set(spec, parseModule(spec, logicalPath, source));
  }
  return modules;
};

/** Top-level `requires <role> <param>: <ref>;` statements of an exported component body. */
export const componentRequires = (decl: StdExport, module: StdModule): StdRequire[] => {
  const out: StdRequire[] = [];
  const body = decl.body;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i]!.value === '{') {
      i = matchClose(body, i);
      continue;
    }
    if (body[i]!.value !== 'requires') continue;
    const role = body[i + 1]!.value as StdRequire['role'];
    const param = body[i + 2]!.value;
    const [ref] = readRef(body, i + 4);
    out.push({ role, param, ref: resolveRef(module.spec, module.imports, ref) });
  }
  return out;
};

/** Top-level `provides socket <id>: <ref>` statements of an exported component body. */
export const componentProvides = (decl: StdExport, module: StdModule): [string, StdRef][] => {
  const out: [string, StdRef][] = [];
  const body = decl.body;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i]!.value === '{') i = matchClose(body, i);
    else if (body[i]!.value === 'provides' && body[i + 1]?.value === 'socket') {
      const [ref] = readRef(body, i + 4);
      out.push([body[i + 2]!.value, resolveRef(module.spec, module.imports, ref)]);
    }
  }
  return out;
};

/** `[name, layout, coverage]` per contract chart and the surface contract's `material`. */
export const surfaceCharts = (decl: StdExport) => {
  const charts: [string, string, string][] = [];
  let material = 'opaque';
  const body = decl.body;
  for (let i = 0; i < body.length; i += 1) {
    const tok = body[i]!.value;
    if (tok === 'chart' && body[i + 3]?.value === '{') {
      const close = matchClose(body, i + 3);
      const inner = body.slice(i + 4, close).map((t) => t.value);
      const at = inner.indexOf('coverage');
      charts.push([body[i + 1]!.value, body[i + 2]!.value, at >= 0 ? inner[at + 2]! : 'opaque']);
      i = close;
    } else if (tok === 'material' && body[i + 1]?.value === '=') material = body[i + 2]!.value;
  }
  return { charts, material };
};

/** Root joint (`parent = none`) of a rig contract. */
export const rigRootJoint = (decl: StdExport): string => {
  const body = decl.body;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i]!.value !== 'joint' || body[i + 2]?.value !== '{') continue;
    const close = matchClose(body, i + 2);
    const inner = body.slice(i + 3, close).map((t) => t.value);
    const at = inner.indexOf('parent');
    if (at >= 0 && inner[at + 2] === 'none') return body[i + 1]!.value;
    i = close;
  }
  throw new Error(`${decl.spec}#${decl.name}: rig contract has no root joint`);
};

/** Cue ids that std motion bodies author: `cue <time> (sound|vfx) "<id>"`. */
export const motionCueIds = (decl: StdExport): [string, string][] => {
  const out: [string, string][] = [];
  const body = decl.body;
  for (let i = 0; i + 3 < body.length; i += 1) {
    if (body[i]!.value !== 'cue') continue;
    const kind = body[i + 2]!.value;
    if ((kind === 'sound' || kind === 'vfx') && body[i + 3]!.kind === 'str') {
      out.push([kind, body[i + 3]!.value]);
    }
  }
  return out;
};

export const findExport = (modules: ReadonlyMap<string, StdModule>, ref: StdRef): StdExport => {
  const hit = modules.get(ref.spec)?.exports.find((e) => e.name === ref.name);
  if (!hit) throw new Error(`Unresolved std export ${ref.spec}#${ref.name}`);
  return hit;
};

const SHOWCASE_DIR = path.join(REPO_ROOT, 'showcase');

/** `spec#Name` for every std export a showcase source references as `alias.Name`. */
export const showcaseStdRefs = (): ReadonlySet<string> => {
  const refs = new Set<string>();
  for (const rel of walk(SHOWCASE_DIR)) {
    const tokens = tokenize(fs.readFileSync(path.join(SHOWCASE_DIR, rel), 'utf8'));
    const aliases = new Map<string, string>();
    for (let i = 0; i + 3 < tokens.length; i += 1) {
      const spec = tokens[i + 1]!.value;
      if (
        tokens[i]!.value === 'import' &&
        spec.startsWith('std/') &&
        tokens[i + 2]!.value === 'as'
      ) {
        aliases.set(tokens[i + 3]!.value, spec);
      }
    }
    for (let i = 0; i + 2 < tokens.length; i += 1) {
      const spec = aliases.get(tokens[i]!.value);
      if (spec && tokens[i + 1]!.value === '.' && tokens[i + 2]!.kind === 'id') {
        refs.add(`${spec}#${tokens[i + 2]!.value}`);
      }
    }
  }
  return refs;
};
