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

import {
  AMBIENT_EMITTER_SHAPES,
  AMBIENT_SPRITE_SHAPES,
  VOLUME_NOISE_RANKS,
} from '../spec/ambient.ts';
import { SURFACE_TUNING } from '../spec/surface.ts';

export type ShaderCoreDialect = 'glsl' | 'gdshader' | 'hlsl' | 'wgsl';

export type ShaderCoreModule =
  | 'ssr'
  | 'noise'
  | 'sky'
  | 'aerial'
  | 'flora'
  | 'waterMotion'
  | 'waterOptics'
  | 'waterSurface'
  | 'wetness'
  | 'surface'
  | 'terrainPom'
  | 'volume'
  | 'particles'
  | 'particleIds'
  | 'particleQuad'
  | 'particleSurface'
  | 'effect'
  | 'particleMask'
  | 'weather'
  | 'weatherMask'
  | 'camera';

const DEPENDENCIES: Readonly<Record<ShaderCoreModule, readonly ShaderCoreModule[]>> = {
  ssr: [],
  noise: [],
  sky: ['noise'],
  aerial: [],
  flora: [],
  waterMotion: [],
  waterOptics: [],
  waterSurface: ['noise', 'waterOptics'],
  wetness: ['noise'],
  surface: ['noise'],
  terrainPom: ['surface'],
  volume: [],
  particles: ['noise'],
  particleIds: [],
  particleQuad: ['particleIds'],
  particleSurface: [],
  effect: [],
  particleMask: ['particleIds'],
  weather: ['noise'],
  weatherMask: [],
  camera: [],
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

const HLSL_TOKENS: readonly (readonly [RegExp, string])[] = [
  [/\buvec([234])\b/g, 'uint$1'],
  [/\bivec([234])\b/g, 'int$1'],
  [/\bvec([234])\b/g, 'float$1'],
  [/\bmat([234])\b/g, 'float$1x$1'],
  [/\bmix\s*\(/g, 'lerp('],
  [/\bfract\s*\(/g, 'frac('],
  [/\binversesqrt\s*\(/g, 'rsqrt('],
  [/\bmod\s*\(/g, 'fmod('],
];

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

const translateGlsl = (source: string): string =>
  replaceCalls(
    replaceCalls(source, 'ashfoxVec3', (args) => `vec3(${args})`),
    'saturate',
    (args) => `clamp(${args}, 0.0, 1.0)`,
  );

export const translateHlsl = (source: string): string =>
  HLSL_TOKENS.reduce(
    (text, [pattern, replacement]) => text.replace(pattern, replacement),
    replaceCalls(source, 'ashfoxVec3', (args) => `((vec3)(${args}))`),
  );

const TRANSLATORS: Readonly<Partial<Record<ShaderCoreDialect, (source: string) => string>>> = {
  glsl: translateGlsl,
  gdshader: translateGlsl,
  hlsl: translateHlsl,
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

const volumeRanks = (dialect: ShaderCoreDialect): string[] => {
  const values = VOLUME_NOISE_RANKS.join(',');
  const declaration =
    dialect === 'hlsl'
      ? `static const int ranks[64] = { ${values} };`
      : `const int ranks[64] = int[64](${values});`;
  return [declaration, ''];
};

const declarations = (module: ShaderCoreModule, dialect: ShaderCoreDialect): string[] => {
  if (module === 'volume') return volumeRanks(dialect);
  if (module !== 'particleIds') return [];
  const prefix = dialect === 'hlsl' ? 'static const int' : 'const int';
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
  const impure = IMPURE_KERNEL_PATTERNS.find((pattern) => pattern.test(source));
  if (impure)
    throw new Error(`shader-core: ${module} kernel violates the pure subset (${impure.source})`);
  const header = `// Generated from packages/library/sdk/shader-core/${module}.core.glsl (${dialect}); do not edit.`;
  const projected = module === 'surface' ? projectSurfaceTuning(source) : source;
  const tile = declarations(module, dialect);
  const translated = translate(projected);
  const body =
    module === 'ssr' && dialect === 'hlsl'
      ? translated
          .replace(/\bfloat([24])\(([\d.]+)\)/g, '((float$1)($2))')
          .replace('lessThan(first, ((float3)(0.0)))', 'first < ((float3)(0.0))')
          .replace('greaterThan(first, float3(size, 1.0))', 'first > float3(size, 1.0)')
      : translated;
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
