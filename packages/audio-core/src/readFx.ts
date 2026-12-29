import { soundSchemas } from './schema';
import { type VoiceFxItem } from './contract';
import { readOptNum, readOptNums } from './readControl';
import { bool, choice, soundBlock, fail, list, number } from './validate';

const FX_BOUNDS = {
  mix: [0, 1],
  modulationRate: [0.05, 8],
  chorusDepth: [0, 1],
  phaserStages: [2, 8],
  delayTimeMs: [1, 1000],
  delayFeedback: [0, 0.92],
  delayDamping: [300, 18000],
  shimmerFeedback: [0, 0.85],
  shimmerShiftSemitones: [0, 24],
} as const;

const readVoiceFxItem = (raw: unknown, path: string): VoiceFxItem => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(path, 'expected fx item');
  const f = raw as Record<string, unknown>;
  const kind = choice(f.kind, ['chorus', 'phaser', 'delay', 'shimmer'], `${path}.kind`);
  soundBlock(f, soundSchemas[kind], path);
  const mix = number(f.mix, ...FX_BOUNDS.mix, `${path}.mix`);
  switch (kind) {
    case 'chorus':
      return {
        kind,
        mix,
        ...readOptNums(f, path, [
          ['rate', ...FX_BOUNDS.modulationRate],
          ['depth', ...FX_BOUNDS.chorusDepth],
        ]),
      };
    case 'phaser': {
      const rate = readOptNum(f, 'rate', ...FX_BOUNDS.modulationRate, path);
      const stages =
        f.stages !== undefined
          ? number(f.stages, ...FX_BOUNDS.phaserStages, `${path}.stages`, true)
          : undefined;
      return {
        kind,
        mix,
        ...(rate !== undefined ? { rate } : {}),
        ...(stages !== undefined ? { stages } : {}),
      };
    }
    case 'delay': {
      const timeMs = number(f.timeMs, ...FX_BOUNDS.delayTimeMs, `${path}.timeMs`);
      const extras = readOptNums(f, path, [
        ['feedback', ...FX_BOUNDS.delayFeedback],
        ['damping', ...FX_BOUNDS.delayDamping],
      ]);
      const pingPong = f.pingPong !== undefined ? bool(f.pingPong, `${path}.pingPong`) : undefined;
      return { kind, mix, timeMs, ...extras, ...(pingPong !== undefined ? { pingPong } : {}) };
    }
    case 'shimmer':
      return {
        kind,
        mix,
        ...readOptNums(f, path, [
          ['feedback', ...FX_BOUNDS.shimmerFeedback],
          ['shiftSemitones', ...FX_BOUNDS.shimmerShiftSemitones],
        ]),
      };
  }
};

export const readVoiceFx = (raw: unknown, path: string): readonly VoiceFxItem[] =>
  list(raw, 1, 6, path).map((item, i) => readVoiceFxItem(item, `${path}[${i}]`));
