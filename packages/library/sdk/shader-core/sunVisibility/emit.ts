/**
 * Deterministic dialect emitter for `sunVisibility.core.glsl` across Three.js (GLSL),
 * Godot 4 (GDShader), and Unity 6 (HLSL) without modifying the shared `shader-core/emit.ts`.
 */
import { translateHlsl, type ShaderCoreDialect } from '../emit.ts';

const IMPURE_PATTERNS: readonly RegExp[] = [
  /\buniform\b/,
  /\bvarying\b/,
  /\battribute\b/,
  /\bsampler\w*\b/,
  /\btexture\w*\s*\(/,
  /^\s*#/m,
  /[`$]/,
];

function normalize(source: string): string {
  return source
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\s+$/, ''))
    .join('\n')
    .trim();
}

/** Emits the pure `sunVisibility` kernel in the requested shading dialect. */
export function emitSunVisibilityShader(source: string, dialect: ShaderCoreDialect): string {
  const impure = IMPURE_PATTERNS.find((re) => re.test(source));
  if (impure) {
    throw new Error(`sunVisibility kernel violates pure subset (${impure.source})`);
  }
  const header = `// Emitted from packages/library/sdk/shader-core/sunVisibility/sunVisibility.core.glsl (${dialect}); do not edit.`;
  const body = dialect === 'hlsl' ? translateHlsl(normalize(source)) : normalize(source);
  return `${header}\n${body}\n`;
}
