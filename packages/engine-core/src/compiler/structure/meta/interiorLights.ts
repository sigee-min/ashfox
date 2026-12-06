import type { PlayableLight, StructureGrid } from '../contract';

/** Interior toggle-light hooks as playable lights, after the lights already collected. */
export const collectInteriorLights = (
  grid: StructureGrid,
  existing: readonly PlayableLight[],
): readonly PlayableLight[] => {
  const [w, , d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const originY = grid.originY ?? 0;
  const seen = new Set(existing.map((l) => l.id));
  const out: PlayableLight[] = [...existing];
  for (const room of grid.interiors ?? []) {
    for (const hook of room.playable_meta.hooks) {
      if (hook.kind !== 'toggle_light' || seen.has(hook.light_id)) continue;
      seen.add(hook.light_id);
      out.push({
        id: hook.light_id,
        position: [hook.position[0] - hw, hook.position[1] + originY, hook.position[2] - hd],
        color: hook.color,
        intensity: 1.5,
        radius: 6,
        kind:
          hook.light_id.includes('hearth') || hook.light_id.includes('flame')
            ? 'hearth'
            : 'emissive_prop',
      });
    }
  }
  return out;
};
