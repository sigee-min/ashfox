import type { PlayableLight, StructureGrid } from '../contract';
import { structureFrameOffset } from './frame';

const KEY = {
  color: '#ff9e52',
  intensity: 68,
  radius: 13,
  kind: 'hearth',
} as const;
const FILL = {
  color: '#ffbf86',
  intensity: 32,
  radius: 9,
  kind: 'lantern',
} as const;
const ACCENT = {
  color: '#ffc480',
  intensity: 10,
  radius: 5,
  kind: 'emissive_prop',
} as const;

const profileFor = (fixture: string, kind: string | undefined) => {
  if (kind === 'fireplace' || /hearth|forge|fireplace|flame/.test(fixture)) return KEY;
  if (/pendant|chandelier|lantern/.test(kind ?? fixture)) return FILL;
  return ACCENT;
};

/** Interior toggle-light hooks as playable lights, after the lights already collected. */
export const collectInteriorLights = (
  grid: StructureGrid,
  existing: readonly PlayableLight[],
): readonly PlayableLight[] => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const seen = new Set(existing.map((l) => l.id));
  const out: PlayableLight[] = [...existing];
  for (const room of grid.interiors ?? []) {
    const kinds = new Map(room.input.props?.map((prop) => [prop.id, prop.kind]));
    for (const hook of room.playable_meta.hooks) {
      if (hook.kind !== 'toggle_light' || seen.has(hook.light_id)) continue;
      seen.add(hook.light_id);
      const fixture = hook.light_id.slice(room.room_id.length + 1).split(':')[0] || hook.light_id;
      out.push({
        id: hook.light_id,
        position: [hook.position[0] + dx, hook.position[1] + dy, hook.position[2] + dz],
        ...profileFor(fixture, kinds.get(fixture)),
      });
    }
  }
  return out;
};
