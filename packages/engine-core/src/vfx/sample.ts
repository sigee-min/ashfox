import { clamp01, smoothstep } from '@ashfox/internal-contracts';
import { fbm2d, valueNoise2d } from '../math/noise';
import { mixOklabHex } from '../textures/oklch';
import type { VfxPalette, VfxSampleExpr, VfxSampleProgram } from './contract';

/** Highest octave count of one `fbm`; with the operation cap it bounds the work per texel. */
export const MAX_VFX_SAMPLE_OCTAVES = 8;

const quantize = (v: number, bands: number): number => {
  if (bands < 2) return clamp01(v);
  const steps = Math.min(8, Math.round(bands));
  return Math.round(clamp01(v) * (steps - 1)) / (steps - 1);
};

const NOISE = { lattice: 'hash3d' } as const;
const FBM = { lattice: 'hash3d', signed: false, seedStep: 101 } as const;

/** One instruction of a sampler: it reads its operand registers and writes its target. */
type Instruction = () => void;

type Operation = (r: Float64Array, to: number, ...operands: number[]) => Instruction;

/** The scalar operations. Each takes the operand slots it declares after `r` and `o`. */
export const VFX_SAMPLE_OPS: Readonly<Record<string, Operation>> = Object.freeze({
  neg: (r, o, a) => () => void (r[o] = -r[a]!),
  '+': (r, o, a, b) => () => void (r[o] = r[a]! + r[b]!),
  '-': (r, o, a, b) => () => void (r[o] = r[a]! - r[b]!),
  '*': (r, o, a, b) => () => void (r[o] = r[a]! * r[b]!),
  '/': (r, o, a, b) => () => void (r[o] = r[a]! / r[b]!),
  '%': (r, o, a, b) => () => void (r[o] = r[a]! % r[b]!),
  '==': (r, o, a, b) => () => void (r[o] = +(r[a] === r[b])),
  '!=': (r, o, a, b) => () => void (r[o] = +(r[a] !== r[b])),
  '<': (r, o, a, b) => () => void (r[o] = +(r[a]! < r[b]!)),
  '<=': (r, o, a, b) => () => void (r[o] = +(r[a]! <= r[b]!)),
  '>': (r, o, a, b) => () => void (r[o] = +(r[a]! > r[b]!)),
  '>=': (r, o, a, b) => () => void (r[o] = +(r[a]! >= r[b]!)),
  abs: (r, o, a) => () => void (r[o] = Math.abs(r[a]!)),
  min: (r, o, a, b) => () => void (r[o] = Math.min(r[a]!, r[b]!)),
  max: (r, o, a, b) => () => void (r[o] = Math.max(r[a]!, r[b]!)),
  clamp: (r, o, v, lo, hi) => () => void (r[o] = Math.max(r[lo]!, Math.min(r[hi]!, r[v]!))),
  pow: (r, o, a, b) => () => void (r[o] = Math.pow(r[a]!, r[b]!)),
  exp: (r, o, a) => () => void (r[o] = Math.exp(r[a]!)),
  sin: (r, o, a) => () => void (r[o] = Math.sin(r[a]!)),
  cos: (r, o, a) => () => void (r[o] = Math.cos(r[a]!)),
  atan2: (r, o, a, b) => () => void (r[o] = Math.atan2(r[a]!, r[b]!)),
  hypot: (r, o, a, b) => () => void (r[o] = Math.hypot(r[a]!, r[b]!)),
  smoothstep: (r, o, a, b, c) => () => void (r[o] = smoothstep(r[a]!, r[b]!, r[c]!)),
  quantize: (r, o, a, b) => () => void (r[o] = quantize(r[a]!, r[b]!)),
  noise: (r, o, x, y, seed) => () => void (r[o] = valueNoise2d(r[x]!, r[y]!, r[seed]!, NOISE)),
  fbm: (r, o, x, y, seed, octaves, lacunarity, gain) => () =>
    void (r[o] = fbm2d(r[x]!, r[y]!, r[seed]!, r[octaves], r[lacunarity], r[gain], FBM)),
});

const finite = (value: number, what: string): number => {
  if (Number.isFinite(value)) return value;
  throw new RangeError(`"${what}" is not a finite number`);
};

const run = (code: readonly Instruction[]): void => {
  for (let i = 0; i < code.length; i += 1) code[i]!();
};

/** Flattens a program over a palette; an operation or `mix` on constants runs here, once. */
const assemble = (program: VfxSampleProgram, palette: VfxPalette) => {
  // Register capacity: one per operand of the program, plus `u` and `v`.
  const count = (expr: VfxSampleExpr): number =>
    typeof expr === 'object' ? expr.slice(1).reduce<number>((n, e) => n + count(e), 1) : 1;
  const all = [...program.steps.map(([, expr]) => expr), program.color, program.alpha];
  const r = new Float64Array(all.reduce<number>((n, expr) => n + count(expr), 2));
  const colors = [palette.core, palette.mid, palette.edge, palette.smoke];
  const roles = new Map(['core', 'mid', 'edge', 'smoke'].map((role, slot) => [role, slot]));
  const fixedColors = new Set(roles.values());
  const constant = [false, false];
  const bound = new Map([
    ['u', 0],
    ['v', 1],
  ]);
  let code: Instruction[] = [];

  const register = (value?: number): number => {
    const slot = constant.push(value !== undefined) - 1;
    r[slot] = value ?? 0;
    return slot;
  };
  /** Only the chosen branch runs, so an unused `mix` costs nothing. */
  const select = (
    [when, then, otherwise]: readonly VfxSampleExpr[],
    lower: (expr: VfxSampleExpr) => number,
    move: (from: number) => void,
  ): void => {
    const test = scalar(when!);
    const outer = code;
    const branch = (expr: VfxSampleExpr) => {
      code = [];
      const slot = lower(expr);
      return { code, slot };
    };
    const [yes, no] = [branch(then!), branch(otherwise!)];
    code = outer;
    code.push(() => {
      const taken = finite(r[test]!, 'select') !== 0 ? yes : no;
      run(taken.code);
      move(taken.slot);
    });
  };
  const scalar = (expr: VfxSampleExpr): number => {
    if (typeof expr === 'number') return register(expr);
    if (typeof expr === 'string') return bound.get(expr)!;
    const [name, ...operands] = expr;
    if (name === 'select') {
      const to = register();
      select(operands, scalar, (from) => (r[to] = r[from]!));
      return to;
    }
    const args = operands.map(scalar);
    const fixed = args.every((slot) => constant[slot]);
    const to = register();
    const instruction = VFX_SAMPLE_OPS[name]!(r, to, ...args);
    if (fixed) {
      instruction();
      constant[to] = true;
    } else code.push(instruction);
    return to;
  };
  const color = (expr: VfxSampleExpr): number => {
    if (typeof expr !== 'object') return roles.get(expr as string)!;
    const [name, ...operands] = expr;
    if (name === 'select') {
      const to = colors.push('') - 1;
      select(operands, color, (from) => (colors[to] = colors[from]!));
      return to;
    }
    const [from, to, t] = [color(operands[0]!), color(operands[1]!), scalar(operands[2]!)];
    const mixed = colors.push('') - 1;
    const mix = () => {
      colors[mixed] = mixOklabHex(colors[from]!, colors[to]!, finite(r[t]!, 'mix'));
    };
    if (fixedColors.has(from) && fixedColors.has(to) && constant[t] && Number.isFinite(r[t])) {
      mix();
      fixedColors.add(mixed);
    } else code.push(mix);
    return mixed;
  };

  const steps = program.steps.map(([name, expr]) => {
    const slot = scalar(expr);
    bound.set(name, slot);
    return slot;
  });
  const stepCode = code;
  code = [];
  const hex = color(program.color);
  const alpha = scalar(program.alpha);
  return { registers: r, colors, steps, stepCode, outputCode: code, hex, alpha };
};

/**
 * Binds a lowered program to a palette once; the result samples one texel at `(u, v)` into an
 * object that the next call overwrites.
 */
export const bindVfxSampler = (program: VfxSampleProgram, palette: VfxPalette) => {
  const { registers, colors, steps, stepCode, outputCode, hex, alpha } = assemble(program, palette);
  const names = program.steps.map(([name]) => name);
  const texel = { hex: '', alpha: 0 };
  return (u: number, v: number): Readonly<typeof texel> => {
    registers[0] = u;
    registers[1] = v;
    run(stepCode);
    for (let i = 0; i < steps.length; i += 1) finite(registers[steps[i]!]!, names[i]!);
    run(outputCode);
    texel.hex = colors[hex]!;
    texel.alpha = finite(registers[alpha]!, 'alpha');
    return texel;
  };
};
