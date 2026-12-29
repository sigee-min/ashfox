import type { AnimationClip, MotionCue } from '../../model';
import { exportAdaptation, minecraftTimestampKey } from './shared';
import type { AnimationExportAdaptation } from './types';

export type MinecraftTarget = 'minecraft.bedrock' | 'minecraft.java.geckolib5';

interface CueGroup {
  readonly type: 'sound' | 'particle';
  readonly stamp: string;
  readonly cues: { index: number; cue: MotionCue }[];
}

/** Group effects by Minecraft timestamp while preserving authored order within each group. */
export const minecraftCueGroups = (clip: AnimationClip): readonly CueGroup[] => {
  const groups = new Map<string, CueGroup>();
  for (const [index, cue] of (clip.cues ?? []).entries()) {
    if (cue.kind === 'event') continue;
    const type = cue.kind === 'sound' ? 'sound' : 'particle';
    const stamp = minecraftTimestampKey(cue.time);
    const key = type + ':' + stamp;
    const group = groups.get(key);
    if (group) group.cues.push({ index, cue });
    else groups.set(key, { type, stamp, cues: [{ index, cue }] });
  }
  return [...groups.values()].sort((a, b) => Number(a.stamp) - Number(b.stamp));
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
