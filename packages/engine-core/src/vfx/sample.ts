import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import { fbm2d, valueNoise2d } from '../math/noise';
import { mixOklabHex } from '../textures/oklch';
import type { VfxPalette, VfxPaletteRole, VfxSampleExpr, VfxSampleProgram } from './contract';

/** Highest octave count of one `fbm`; with the operation cap it bounds the work per texel. */
export const MAX_VFX_SAMPLE_OCTAVES = 8;

const quantize = (v: number, bands: number): number => {
  if (bands < 2) return clamp01(v);
  const steps = Math.min(8, Math.round(bands));
  return Math.round(clamp01(v) * (steps - 1)) / (steps - 1);
};

/** The scalar operations. Each takes exactly as many operands as its function declares. */
export const VFX_SAMPLE_OPS: Readonly<Record<string, (...n: number[]) => number>> = Object.freeze({
  neg: (a: number) => -a,
  '+': (a: number, b: number) => a + b,
  '-': (a: number, b: number) => a - b,
  '*': (a: number, b: number) => a * b,
  '/': (a: number, b: number) => a / b,
  '%': (a: number, b: number) => a % b,
  '==': (a: number, b: number) => Number(a === b),
  '!=': (a: number, b: number) => Number(a !== b),
  '<': (a: number, b: number) => Number(a < b),
  '<=': (a: number, b: number) => Number(a <= b),
  '>': (a: number, b: number) => Number(a > b),
  '>=': (a: number, b: number) => Number(a >= b),
  abs: Math.abs,
  min: Math.min,
  max: Math.max,
  clamp: (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v)),
  pow: Math.pow,
  exp: Math.exp,
  sin: Math.sin,
  cos: Math.cos,
  atan2: Math.atan2,
  hypot: Math.hypot,
  smoothstep,
  quantize,
  noise: (x: number, y: number, seed: number) => valueNoise2d(x, y, seed, { lattice: 'hash3d' }),
  fbm: (x: number, y: number, seed: number, octaves: number, lacunarity: number, gain: number) =>
    fbm2d(x, y, seed, octaves, lacunarity, gain, {
      lattice: 'hash3d',
      signed: false,
      seedStep: 101,
    }),
});

type Read = () => number;
type ReadColor = () => string;

const applied = (apply: (...n: number[]) => number, args: readonly Read[]): Read => {
  const [a, b, c] = args;
  if (args.length === 1) return () => apply(a!());
  if (args.length === 2) return () => apply(a!(), b!());
  if (args.length === 3) return () => apply(a!(), b!(), c!());
  return () => apply(...args.map((read) => read()));
};

const scalarReader = (registers: Float64Array, slots: ReadonlyMap<string, number>) => {
  const read = (expr: VfxSampleExpr): Read => {
    if (typeof expr === 'number') return () => expr;
    if (typeof expr === 'string') {
      const slot = slots.get(expr)!;
      return () => registers[slot]!;
    }
    const [name, ...operands] = expr;
    const args = operands.map(read);
    if (name === 'select') {
      const [when, then, otherwise] = args;
      return () => (when!() ? then!() : otherwise!());
    }
    return applied(VFX_SAMPLE_OPS[name]!, args);
  };
  return read;
};

const finite = (value: number, what: string): number => {
  if (Number.isFinite(value)) return value;
  throw new RangeError(`"${what}" is not a finite number`);
};

const colorReader = (palette: VfxPalette, scalar: (expr: VfxSampleExpr) => Read) => {
  const read = (expr: VfxSampleExpr): ReadColor => {
    if (typeof expr !== 'object') {
      const hex = palette[expr as VfxPaletteRole];
      return () => hex;
    }
    const [name, first, second, third] = expr;
    if (name === 'mix') {
      const [from, to, t] = [read(first!), read(second!), scalar(third!)];
      return () => mixOklabHex(from(), to(), finite(t(), 'mix'));
    }
    const [when, then, otherwise] = [scalar(first!), read(second!), read(third!)];
    return () => (when() ? then() : otherwise());
  };
  return read;
};

/** Binds a lowered program to a palette once; the result samples one texel at `(u, v)`. */
export const bindVfxSampler = (program: VfxSampleProgram, palette: VfxPalette) => {
  const names = ['u', 'v', ...program.steps.map(([name]) => name)];
  const slots = new Map(names.map((name, slot) => [name, slot]));
  const registers = new Float64Array(names.length);
  const scalar = scalarReader(registers, slots);
  const steps = program.steps.map(([, expr]) => scalar(expr));
  const color = colorReader(palette, scalar)(program.color);
  const alpha = scalar(program.alpha);
  return (u: number, v: number): { readonly hex: string; readonly alpha: number } => {
    registers[0] = u;
    registers[1] = v;
    for (let i = 0; i < steps.length; i += 1) {
      registers[i + 2] = finite(steps[i]!(), names[i + 2]!);
    }
    return { hex: color(), alpha: finite(alpha(), 'alpha') };
  };
};
