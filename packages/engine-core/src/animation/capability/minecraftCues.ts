import type { AnimationClip, MotionCue } from '../../model';
import { exportAdaptation, minecraftTimestampKey } from './shared';
import type { AnimationExportAdaptation } from './types';

type MinecraftTarget = 'minecraft.bedrock' | 'minecraft.java.geckolib5';

interface MinecraftCueEffect {
  readonly effect: string;
}

export interface MinecraftCueKey {
  readonly id: string;
  readonly timeSeconds: number;
  readonly value: MinecraftCueEffect | readonly MinecraftCueEffect[];
}

export interface MinecraftCueTrack {
  readonly id: string;
  readonly type: 'sound' | 'particle';
  readonly keys: readonly MinecraftCueKey[];
}

/** Trigger track ids reserved for authored motion cues lowered into Minecraft effects. */
const MINECRAFT_CUE_TRACK_IDS = {
  sound: 'ashfox_cue_sound',
  vfx: 'ashfox_cue_particle',
} as const;

const cueTrack = (
  type: 'sound' | 'particle',
  id: string,
  cues: readonly (readonly [number, MotionCue])[],
): MinecraftCueTrack | null => {
  const byStamp = new Map<string, { time: number; index: number; effects: MinecraftCueEffect[] }>();
  for (const [index, cue] of cues) {
    const stamp = minecraftTimestampKey(cue.time);
    const slot = byStamp.get(stamp) ?? { time: cue.time, index, effects: [] };
    slot.effects.push({ effect: cue.name });
    byStamp.set(stamp, slot);
  }
  if (byStamp.size === 0) return null;
  const keys = [...byStamp.values()]
    .sort((left, right) => left.time - right.time)
    .map((slot) => ({
      id: `cue_${slot.index}`,
      timeSeconds: slot.time,
      value: slot.effects.length === 1 ? slot.effects[0]! : slot.effects,
    }));
  return { id, type, keys };
};

/**
 * Lower a clip's `sound` / `vfx` cues into Minecraft `sound_effects` / `particle_effects`
 * tracks (one key per timestamp). `event` cues have no Minecraft form; see the adaptations.
 */
export const minecraftCueTracks = (clip: AnimationClip): readonly MinecraftCueTrack[] => {
  const indexed = (clip.cues ?? []).map((cue, index) => [index, cue] as const);
  return [
    cueTrack(
      'sound',
      MINECRAFT_CUE_TRACK_IDS.sound,
      indexed.filter(([, cue]) => cue.kind === 'sound'),
    ),
    cueTrack(
      'particle',
      MINECRAFT_CUE_TRACK_IDS.vfx,
      indexed.filter(([, cue]) => cue.kind === 'vfx'),
    ),
  ].filter((track): track is MinecraftCueTrack => track !== null);
};

/** Report every cue detail the Minecraft lowering cannot carry. */
export const minecraftCueAdaptations = (
  clip: AnimationClip,
  targetId: MinecraftTarget,
): readonly AnimationExportAdaptation[] =>
  (clip.cues ?? []).flatMap((cue, index): AnimationExportAdaptation[] => {
    const path = `animations.${clip.id}.cues[${index}]`;
    if (cue.kind === 'event') {
      return [
        exportAdaptation(
          targetId,
          clip,
          'omitted',
          'timeline_trigger',
          path,
          `Minecraft timelines take Molang, so event cue "${cue.name}" is omitted while the ashfox project keeps it.`,
        ),
      ];
    }
    const dropped = [
      ...(cue.anchor !== undefined ? [`anchor "${cue.anchor}" (plays at the entity origin)`] : []),
      ...(cue.endTime !== undefined ? ['endTime (one-shot effect)'] : []),
      ...(cue.payload !== undefined ? ['payload'] : []),
    ];
    if (dropped.length === 0) return [];
    return [
      exportAdaptation(
        targetId,
        clip,
        'converted',
        cue.kind === 'sound' ? 'sound_trigger' : 'particle_trigger',
        path,
        `Minecraft ${cue.kind} cue "${cue.name}" keeps its name and time but drops ${dropped.join(', ')}.`,
      ),
    ];
  });
