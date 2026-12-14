import type { WaveSpec } from './contract';
import { evaluateBreath, evaluateFlap, evaluatePeriodicSimplex } from './waveforms';

interface WaveSample {
  readonly value: number;
  readonly comLift: number;
}

/** Evaluate any WaveSpec at `time` over clip `duration`. */
export const evaluateWave = (spec: WaveSpec, time: number, duration: number): WaveSample => {
  const period = spec.period > 1e-6 ? spec.period : Math.max(0.1, duration);
  const amp = spec.amp ?? 1;
  if (spec.kind === 'breath') {
    return {
      value: evaluateBreath(time, period, spec.inhale ?? 0.42) * amp,
      comLift: 0,
    };
  }
  if (spec.kind === 'flap') {
    const flap = evaluateFlap(time, period, spec.downRatio ?? 0.38, spec.comLiftAmp ?? 0.5 * amp);
    return {
      value: flap.wing * amp,
      comLift: flap.comLift,
    };
  }
  return {
    value: evaluatePeriodicSimplex(time, period, spec.freq ?? 1, amp, spec.seed ?? 0),
    comLift: 0,
  };
};
