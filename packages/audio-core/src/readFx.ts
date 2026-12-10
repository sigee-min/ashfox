import { type VoiceFxItem } from './contract';
import { FX_BOUNDS } from './fxBounds';
import { bool, choice, closed, fail, list, number } from './validate';

const readOptNum = (
  record: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
  path: string,
): number | undefined =>
  record[key] !== undefined ? number(record[key], min, max, `${path}.${key}`) : undefined;

const readChorusFx = (f: Record<string, unknown>, path: string): VoiceFxItem => {
  closed(f, ['kind', 'mix'], path, ['rate', 'depth']);
  const rate = readOptNum(f, 'rate', ...FX_BOUNDS.modulationRate, path);
  const depth = readOptNum(f, 'depth', ...FX_BOUNDS.chorusDepth, path);
  return {
    kind: 'chorus',
    mix: number(f.mix, ...FX_BOUNDS.mix, `${path}.mix`),
    ...(rate !== undefined ? { rate } : {}),
    ...(depth !== undefined ? { depth } : {}),
  };
};

const readPhaserFx = (f: Record<string, unknown>, path: string): VoiceFxItem => {
  closed(f, ['kind', 'mix'], path, ['rate', 'stages']);
  const rate = readOptNum(f, 'rate', ...FX_BOUNDS.modulationRate, path);
  const stages =
    f.stages !== undefined
      ? number(f.stages, ...FX_BOUNDS.phaserStages, `${path}.stages`, true)
      : undefined;
  return {
    kind: 'phaser',
    mix: number(f.mix, ...FX_BOUNDS.mix, `${path}.mix`),
    ...(rate !== undefined ? { rate } : {}),
    ...(stages !== undefined ? { stages } : {}),
  };
};

const readDelayFx = (f: Record<string, unknown>, path: string): VoiceFxItem => {
  closed(f, ['kind', 'mix', 'timeMs'], path, ['feedback', 'damping', 'pingPong']);
  const feedback = readOptNum(f, 'feedback', ...FX_BOUNDS.delayFeedback, path);
  const damping = readOptNum(f, 'damping', ...FX_BOUNDS.delayDamping, path);
  const pingPong = f.pingPong !== undefined ? bool(f.pingPong, `${path}.pingPong`) : undefined;
  return {
    kind: 'delay',
    mix: number(f.mix, ...FX_BOUNDS.mix, `${path}.mix`),
    timeMs: number(f.timeMs, ...FX_BOUNDS.delayTimeMs, `${path}.timeMs`),
    ...(feedback !== undefined ? { feedback } : {}),
    ...(damping !== undefined ? { damping } : {}),
    ...(pingPong !== undefined ? { pingPong } : {}),
  };
};

const readShimmerFx = (f: Record<string, unknown>, path: string): VoiceFxItem => {
  closed(f, ['kind', 'mix'], path, ['feedback', 'shiftSemitones']);
  const feedback = readOptNum(f, 'feedback', ...FX_BOUNDS.shimmerFeedback, path);
  const shiftSemitones = readOptNum(f, 'shiftSemitones', ...FX_BOUNDS.shimmerShiftSemitones, path);
  return {
    kind: 'shimmer',
    mix: number(f.mix, ...FX_BOUNDS.mix, `${path}.mix`),
    ...(feedback !== undefined ? { feedback } : {}),
    ...(shiftSemitones !== undefined ? { shiftSemitones } : {}),
  };
};

const FX_READERS: Readonly<
  Record<string, (f: Record<string, unknown>, path: string) => VoiceFxItem>
> = {
  chorus: readChorusFx,
  phaser: readPhaserFx,
  delay: readDelayFx,
  shimmer: readShimmerFx,
};

const readVoiceFxItem = (raw: unknown, path: string): VoiceFxItem => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail(path, 'expected fx item');
  const f = raw as Record<string, unknown>;
  const kind = choice(f.kind, ['chorus', 'phaser', 'delay', 'shimmer'], `${path}.kind`);
  return FX_READERS[kind]!(f, path);
};

export const readVoiceFx = (raw: unknown, path: string): readonly VoiceFxItem[] =>
  list(raw, 1, 6, path).map((item, i) => readVoiceFxItem(item, `${path}[${i}]`));
