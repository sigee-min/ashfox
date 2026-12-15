import type { PlayableLight, StructureGrid } from '../contract';
import { structureFrameOffset } from './frame';

// A program distributes its target level across the room's actual emitters.
// Preserve authored hue by filtering the green and blue channels toward amber.
const tint = (color: string, warmth: number) => {
  if (!warmth || !/^#[0-9a-f]{6}$/i.test(color)) return color;
  const channel = (start: number, loss: number) =>
    Math.round(parseInt(color.slice(start, start + 2), 16) * (1 - warmth * loss))
      .toString(16)
      .padStart(2, '0');
  return color.slice(0, 3) + channel(3, 0.2) + channel(5, 0.5);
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
    const target = room.input.program?.light;
    const start = out.length;

    for (const hook of room.playable_meta.hooks) {
      if (hook.kind !== 'toggle_light' || seen.has(hook.light_id)) continue;
      seen.add(hook.light_id);

      out.push({
        id: hook.light_id,
        position: [hook.position[0] + dx, hook.position[1] + dy, hook.position[2] + dz],
        intensity: 12,
        kind: 'emissive_prop',
        radius: 6,
        ...hook.emission,
        color: hook.color,
      });
    }
    if (target) applyTarget(out, start, target);
  }
  return out;
};

const applyTarget = (
  lights: PlayableLight[],
  start: number,
  { level, warmth }: { level: number; warmth: number },
) => {
  let total = 0;
  for (let n = start; n < lights.length; n++) total += lights[n]!.intensity;
  if (!total) return;
  for (let n = start; n < lights.length; n++) {
    const light = lights[n]!;
    lights[n] = {
      ...light,
      color: tint(light.color, warmth),
      intensity: level * (light.intensity / total),
    };
  }
};
