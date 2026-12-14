import { type VfxCurveEasing, type VfxEmitterSpec, type VfxLifeStop } from './contract';
import { emitterBirthWindow } from './particles';

const MIN_SPAWN_WINDOW = 1 / 30;

/** Stable Molang numeric literal (at most 6 decimals). */
export const num = (value: number): string => {
  const rounded = Math.round(value * 1e6) / 1e6;
  return Object.is(rounded, -0) ? '0' : String(rounded);
};

/** Molang mirror of `applyEasing`; exhaustive so a new easing cannot silently lower as linear. */
const easeExpr = (f: string, easing: VfxCurveEasing | undefined): string => {
  const kind: VfxCurveEasing = easing ?? 'linear';
  switch (kind) {
    case 'linear':
      return f;
    case 'ease_out':
      return `(1 - math.pow(1 - ${f}, 2))`;
    case 'ease_in':
      return `math.pow(${f}, 2)`;
    case 'ease_in_out':
      return `(${f} * ${f} * (3 - 2 * ${f}))`;
    case 'snap':
      return `math.pow(${f}, 0.38)`;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
};

/** Molang mirror of `evalScalarLifeCurve` over normalized particle age. */
export const lifeCurveMolang = (stops: readonly VfxLifeStop<number>[]): string | number => {
  if (stops.length === 0) return 1;
  if (stops.length === 1) return stops[0]!.value;
  const t = '(variable.particle_age / variable.particle_lifetime)';
  let expr = num(stops[stops.length - 1]!.value);
  for (let i = stops.length - 2; i >= 0; i -= 1) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    const span = Math.max(1e-6, b.t - a.t);
    const f = `math.clamp((${t} - ${num(a.t)}) / ${num(span)}, 0, 1)`;
    const seg = `${num(a.value)} + ${num(b.value - a.value)} * ${easeExpr(f, b.easing ?? a.easing)}`;
    expr = `${t} <= ${num(b.t)} ? (${seg}) : (${expr})`;
  }
  return `${t} <= ${num(stops[0]!.t)} ? ${num(stops[0]!.value)} : (${expr})`;
};

/**
 * Birth window of the baked simulation (`emitterBirthWindow`), widened to one frame so a
 * single-burst `start..start` window still spawns under a steady rate.
 */
export const bedrockSpawnWindow = (emitter: VfxEmitterSpec): number =>
  Math.max(MIN_SPAWN_WINDOW, emitterBirthWindow(emitter));
