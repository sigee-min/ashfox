/**
 * Deterministic shader-core dialect emitter.
 *
 * Kernels in `*.core.glsl` are written in a pure GLSL subset: no engine I/O
 * (`uniform`, `varying`, samplers, textures, preprocessor) and scalar
 * broadcasts spelled `ashfoxVec3(s)`. Surface constants are projected from the
 * tier-invariant spec. The emitter translates the kernels mechanically
 * and splices them between `// @ashfox:generated-start <module>` and
 * `// @ashfox:generated-end <module>` markers inside engine shader files.
 */

import { AMBIENT_EMITTER_SHAPES, AMBIENT_SPRITE_SHAPES } from '../spec/ambient.ts';
import { CARD_LAYOUTS } from '../spec/cards.ts';
import { SURFACE_TUNING } from '../spec/surface.ts';

export type ShaderCoreDialect = 'glsl' | 'wgsl';

export type ShaderCoreModule =
  | 'noise'
  | 'aerial'
  | 'flora'
  | 'cards'
  | 'waterMotion'
  | 'waterOptics'
  | 'waterRefraction'
  | 'waterSurface'
  | 'wetness'
  | 'surface'
  | 'terrainCrevice'
  | 'terrainPom'
  | 'particles'
  | 'particleIds'
  | 'particleQuad'
  | 'particleSurface'
  | 'effect'
  | 'erosion'
  | 'particleMask'
  | 'weather'
  | 'weatherMask'
  | 'post'
  | 'filmGrade'
  | 'cloudDensity'
  | 'skyPhysical'
  | 'skyClouds';

const DEPENDENCIES: Readonly<Record<ShaderCoreModule, readonly ShaderCoreModule[]>> = {
  noise: [],
  aerial: [],
  flora: [],
  cards: [],
  waterMotion: [],
  waterOptics: [],
  waterRefraction: [],
  waterSurface: ['noise', 'waterOptics'],
  wetness: ['noise'],
  surface: ['noise'],
  terrainCrevice: [],
  terrainPom: ['surface', 'terrainCrevice'],
  particles: ['noise'],
  particleIds: [],
  particleQuad: ['particleIds'],
  particleSurface: [],
  effect: [],
  erosion: [],
  particleMask: ['particleIds'],
  weather: ['noise'],
  weatherMask: [],
  post: [],
  filmGrade: [],
  cloudDensity: [],
  skyPhysical: [],
  skyClouds: ['skyPhysical'],
};

export const SHADER_CORE_MODULES = Object.freeze(
  Object.keys(DEPENDENCIES),
) as readonly ShaderCoreModule[];

const MARKER_START = '// @ashfox:generated-start ';
const MARKER_END = '// @ashfox:generated-end ';

const IMPURE_KERNEL_PATTERNS: readonly RegExp[] = [
  /\buniform\b/,
  /\bvarying\b/,
  /\battribute\b/,
  /\bsampler\w*\b/,
  /\btexture\w*\s*\(/,
  /^\s*#/m,
  /[`$]/,
];

/** Throws when a kernel leaves the pure GLSL subset. */
export const assertPureKernel = (name: string, source: string): void => {
  const impure = IMPURE_KERNEL_PATTERNS.find((pattern) => pattern.test(source));
  if (impure)
    throw new Error(`shader-core: ${name} kernel violates the pure subset (${impure.source})`);
};

const isShaderCoreModule = (value: string): value is ShaderCoreModule =>
  Object.prototype.hasOwnProperty.call(DEPENDENCIES, value);

const closingParen = (source: string, open: number): number => {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    else if (source[i] === ')' && --depth === 0) return i;
  }
  throw new Error(`shader-core: unbalanced parentheses at offset ${open}`);
};

const replaceCalls = (source: string, name: string, render: (args: string) => string): string => {
  const pattern = new RegExp(`\\b${name}\\s*\\(`, 'g');
  let out = '';
  let cursor = 0;
  for (let match = pattern.exec(source); match; match = pattern.exec(source)) {
    const open = match.index + match[0].length - 1;
    const close = closingParen(source, open);
    const args = replaceCalls(source.slice(open + 1, close), name, render);
    out += `${source.slice(cursor, match.index)}${render(args)}`;
    cursor = close + 1;
    pattern.lastIndex = cursor;
  }
  return out + source.slice(cursor);
};

const splitTopLevelArgs = (args: string): string[] => {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < args.length; i += 1) {
    const ch = args[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === ',' && depth === 0) {
      out.push(args.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(args.slice(start).trim());
  return out;
};

const translateGlsl = (source: string): string =>
  replaceCalls(
    replaceCalls(
      replaceCalls(
        replaceCalls(source, 'ashfoxVec3', (args) => `vec3(${args})`),
        'saturate',
        (args) => `clamp(${args}, 0.0, 1.0)`,
      ),
      'ashfoxSelect',
      (args) => {
        const parts = splitTopLevelArgs(args);
        if (parts.length !== 3) throw new Error('shader-core: ashfoxSelect expects 3 arguments');
        return `((${parts[0]}) ? (${parts[1]}) : (${parts[2]}))`;
      },
    ),
    'ashfoxMulMat4Vec4',
    (args) => {
      const split = args.indexOf(',');
      return `((${args.slice(0, split).trim()}) * (${args.slice(split + 1).trim()}))`;
    },
  );

const WGSL_TYPES: Readonly<Record<string, string>> = {
  float: 'f32',
  int: 'i32',
  uint: 'u32',
  bool: 'bool',
  vec2: 'vec2<f32>',
  vec3: 'vec3<f32>',
  vec4: 'vec4<f32>',
  mat3: 'mat3x3<f32>',
  mat4: 'mat4x4<f32>',
};

const mapWgslType = (t: string): string => WGSL_TYPES[t] ?? t;

const lowerWgslExpr = (code: string): string =>
  code
    .replace(/\bmat3\b/g, 'mat3x3<f32>')
    .replace(/\bmat4\b/g, 'mat4x4<f32>')
    .replace(/\bvec2\b/g, 'vec2<f32>')
    .replace(/\bvec3\b/g, 'vec3<f32>')
    .replace(/\bvec4\b/g, 'vec4<f32>')
    .replace(/\bfloat\s*\(/g, 'f32(')
    .replace(/\bint\s*\(/g, 'i32(')
    .replace(/\buint\s*\(/g, 'u32(');

const lowerWgslParams = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  return trimmed
    .split(',')
    .map((part) => {
      const m = part.trim().match(/^(\w+)\s+(\w+)$/);
      if (!m) throw new Error(`shader-core: unsupported parameter '${part.trim()}' for wgsl`);
      return `${m[2]}: ${mapWgslType(m[1]!)}`;
    })
    .join(', ');
};

const lowerWgslBodyLine = (line: string, depth: number): string => {
  const indent = /^\s*/.exec(line)?.[0] ?? '';
  const body = line.slice(indent.length);
  if (body === '' || body.startsWith('//')) return line;
  const commentIdx = body.indexOf('//');
  const code = commentIdx >= 0 ? body.slice(0, commentIdx) : body;
  const comment = commentIdx >= 0 ? body.slice(commentIdx) : '';
  const c = code.trimEnd();
  const tail = code.slice(c.length) + comment;

  // for (int i = 0; i < N; i++) {
  const forM = c.match(
    /^for\s*\(\s*(?:int|uint)\s+(\w+)\s*=\s*([^;]+);\s*([^;]+);\s*(\w+)\+\+\s*\)\s*(\{?)$/,
  );
  if (forM) {
    const [, name, init, cond, inc, brace] = forM;
    return `${indent}for (var ${name}: i32 = ${lowerWgslExpr(init!)}; ${lowerWgslExpr(cond!)}; ${inc} += 1) ${brace}${tail}`;
  }
  // const declaration at global or function scope
  const constM = c.match(
    /^const\s+(float|int|uint|bool|vec2|vec3|vec4|mat3|mat4)\s+(\w+)\s*=\s*(.+)$/,
  );
  if (constM) {
    const [, ty, name, rest] = constM;
    const kw = depth === 0 ? 'const' : 'let';
    return `${indent}${kw} ${name}: ${mapWgslType(ty!)} = ${lowerWgslExpr(rest!)}${tail}`;
  }
  // local variable declaration
  const varM = c.match(/^(float|int|uint|bool|vec2|vec3|vec4|mat3|mat4)\s+(\w+)\s*=\s*(.+)$/);
  if (varM) {
    const [, ty, name, rest] = varM;
    return `${indent}var ${name}: ${mapWgslType(ty!)} = ${lowerWgslExpr(rest!)}${tail}`;
  }
  // single-line braceless if (...) stmt;
  if (c.startsWith('if (')) {
    const open = c.indexOf('(');
    const close = closingParen(c, open);
    const after = c.slice(close + 1).trim();
    if (after !== '' && !after.startsWith('{')) {
      return `${indent}if ${lowerWgslExpr(c.slice(open, close + 1))} { ${lowerWgslExpr(after)} }${tail}`;
    }
  }
  return `${indent}${lowerWgslExpr(c)}${tail}`;
};

const updateBraceDepth = (line: string, depth: number): number => {
  const codeOnly = line.replace(/\/\/[^\n]*$/, '');
  let next = depth;
  for (const ch of codeOnly) {
    if (ch === '{') next += 1;
    else if (ch === '}') next -= 1;
  }
  return next;
};

const finishFnSig = (
  sig: { ret: string; name: string; params: string[]; indent: string },
  line: string,
): string | null => {
  const trimmed = line.trim();
  if (!trimmed.endsWith(') {')) {
    sig.params.push(trimmed);
    return null;
  }
  const tail = trimmed.slice(0, -3).trim();
  if (tail) sig.params.push(tail);
  const params = sig.params
    .map((p) => p.replace(/,\s*$/, '').trim())
    .filter(Boolean)
    .map(lowerWgslParams)
    .join(', ');
  return `${sig.indent}fn ${sig.name}(${params}) -> ${mapWgslType(sig.ret)} {`;
};

const translateWgsl = (source: string): string => {
  const expanded = replaceCalls(
    replaceCalls(
      replaceCalls(source, 'ashfoxVec3', (args) => `vec3(${args})`),
      'saturate',
      (args) => `clamp(${args}, 0.0, 1.0)`,
    ),
    'ashfoxSelect',
    (args) => {
      const parts = splitTopLevelArgs(args);
      if (parts.length !== 3) throw new Error('shader-core: ashfoxSelect expects 3 arguments');
      return `select(${parts[2]}, ${parts[1]}, ${parts[0]})`;
    },
  );
  const lines = expanded.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let depth = 0;
  let inFnSig: { ret: string; name: string; params: string[]; indent: string } | null = null;
  for (const line of lines) {
    if (inFnSig) {
      const header = finishFnSig(inFnSig, line);
      if (header !== null) {
        out.push(header);
        inFnSig = null;
        depth += 1;
      }
      continue;
    }
    if (depth === 0) {
      const fnSingle = line.match(
        /^(\s*)(float|int|uint|bool|vec2|vec3|vec4|mat3|mat4)\s+(\w+)\s*\((.*)\)\s*\{\s*$/,
      );
      if (fnSingle) {
        const [, indent, ret, name, params] = fnSingle;
        out.push(`${indent}fn ${name}(${lowerWgslParams(params!)}) -> ${mapWgslType(ret!)} {`);
        depth += 1;
        continue;
      }
      const fnOpen = line.match(
        /^(\s*)(float|int|uint|bool|vec2|vec3|vec4|mat3|mat4)\s+(\w+)\s*\(\s*$/,
      );
      if (fnOpen) {
        const [, indent, ret, name] = fnOpen;
        inFnSig = { indent: indent!, ret: ret!, name: name!, params: [] };
        continue;
      }
    }
    const lowered = lowerWgslBodyLine(line, depth);
    out.push(lowered);
    depth = updateBraceDepth(lowered, depth);
  }
  return out.join('\n');
};

const TRANSLATORS: Readonly<Record<ShaderCoreDialect, (source: string) => string>> = {
  glsl: translateGlsl,
  wgsl: translateWgsl,
};

const normalizeLines = (source: string): string[] => {
  const lines = source
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''));
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
};

const projectSurfaceTuning = (source: string): string =>
  replaceCalls(source, 'ashfoxSurfaceTuning', (key) => {
    const entry = Object.entries(SURFACE_TUNING).find(([name]) => name === key);
    if (!entry) throw new Error(`shader-core: unknown surface tuning key ${key}`);
    const value = entry[1];
    return Number.isInteger(value) ? `${value}.0` : String(value);
  });

/** The rows of the card layouts as early returns, which both dialects can write. */
const projectCardLayouts = (source: string): string => {
  const row = (test: string, values: readonly number[]) =>
    `if (${test}) return vec4(${values.map((v) => (Number.isInteger(v) ? `${v}.0` : v)).join(', ')});`;
  const layouts = Object.values(CARD_LAYOUTS);
  const rows = {
    ashfoxCardSpreadRows: layouts.map(({ width, spread, jitter }, kind) =>
      row(`kind == ${kind}`, [...width, spread, jitter]),
    ),
    ashfoxCardPoseRows: layouts.flatMap(({ cards }, kind) =>
      cards.map(({ turn, offset, lean, height }, card) =>
        row(`kind == ${kind} && card == ${card}`, [turn, offset, lean, height]),
      ),
    ),
  };
  return Object.entries(rows).reduce(
    (text, [name, lines]) => replaceCalls(text, name, () => lines.join('\n  ')),
    source,
  );
};

const declarations = (module: ShaderCoreModule, _dialect: ShaderCoreDialect): string[] => {
  if (module !== 'particleIds') return [];
  const prefix = 'const int';
  const ids = (kind: string, names: readonly string[]) =>
    names.map((name, i) => `${prefix} ASHFOX_${kind}_${name.toUpperCase()} = ${i};`);
  return [...ids('EMITTER', AMBIENT_EMITTER_SHAPES), ...ids('SPRITE', AMBIENT_SPRITE_SHAPES), ''];
};

/** Emits one kernel module in `dialect`; identical inputs always produce identical bytes. */
export const emitShaderCore = (
  module: ShaderCoreModule,
  source: string,
  dialect: ShaderCoreDialect,
): string => {
  const translate = TRANSLATORS[dialect];
  if (!translate) throw new Error(`shader-core: dialect '${dialect}' has no registered translator`);
  assertPureKernel(module, source);
  const header = `// Generated from packages/library/sdk/shader-core/${module}.core.glsl (${dialect}); do not edit.`;
  const projected =
    module === 'surface'
      ? projectSurfaceTuning(source)
      : module === 'cards'
        ? projectCardLayouts(source)
        : source;
  const tile = declarations(module, dialect);
  const body = translate(projected);
  return [header, ...tile, ...normalizeLines(body)].join('\n');
};

/**
 * Returns the module named by a `marker` delimiter line, or null when the line
 * is not that delimiter. The delimiter is recognised before its module is
 * parsed, so a delimiter whose name was deleted or glued on fails loudly
 * instead of silently leaving stale generated text in place.
 */
const markerModule = (line: string, marker: string): string | null => {
  const trimmed = line.trim();
  const keyword = marker.trimEnd();
  if (!trimmed.startsWith(keyword)) return null;
  const rest = trimmed.slice(keyword.length);
  const name = rest.trim();
  if (name === '' || !/^\s/.test(rest))
    throw new Error(`shader-core: generated delimiter '${trimmed}' is missing its module name`);
  return name;
};

const openBlock = (line: string, seen: ReadonlySet<ShaderCoreModule>): ShaderCoreModule => {
  const name = markerModule(line, MARKER_START) ?? '';
  if (!isShaderCoreModule(name)) throw new Error(`shader-core: unknown generated module '${name}'`);
  const missing = DEPENDENCIES[name].find((dep) => !seen.has(dep));
  if (missing)
    throw new Error(`shader-core: block '${name}' requires an earlier '${missing}' block`);
  return name;
};

/**
 * Re-renders every marker-delimited block in `text` through `emit`, keeping
 * marker indentation and every byte outside the markers untouched.
 */
export const spliceGeneratedBlocks = (
  text: string,
  emit: (module: ShaderCoreModule) => string,
): string => {
  const lines = text.split('\n');
  const out: string[] = [];
  const seen = new Set<ShaderCoreModule>();
  let open: ShaderCoreModule | null = null;
  for (const line of lines) {
    const end = markerModule(line, MARKER_END);
    if (open === null && end !== null) throw new Error(`shader-core: stray end marker '${end}'`);
    if (open !== null) {
      if (markerModule(line, MARKER_START) !== null)
        throw new Error(`shader-core: nested block in '${open}'`);
      if (end === null) continue;
      if (end !== open) throw new Error(`shader-core: block '${open}' closed by '${end}'`);
      open = null;
      out.push(line);
      continue;
    }
    out.push(line);
    if (markerModule(line, MARKER_START) === null) continue;
    open = openBlock(line, seen);
    seen.add(open);
    const indent = /^\s*/.exec(line)?.[0] ?? '';
    for (const body of emit(open).split('\n')) out.push(body === '' ? '' : `${indent}${body}`);
  }
  if (open !== null) throw new Error(`shader-core: block '${open}' is missing its end marker`);
  return out.join('\n');
};
