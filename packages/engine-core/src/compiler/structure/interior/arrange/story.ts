import type { StructureCatalog } from '../../tiles/catalog';
import { STATION_HOOK } from '../contract';
import type { Vec3 } from '../../../../model/identity';
import type { InteriorStorySpec, PlayableInteriorHook, StyleDna, SubVoxelBoxIR } from '../contract';
import { hashSeed01 } from '../zoneRect';
import { orientLocalBox16 } from '../propFootprint';
import { propBoxRotation16 } from '../zoneRect';

interface StoryCompileResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly hooks: readonly PlayableInteriorHook[];
}

export const compileStoryVignette = (
  catalog: StructureCatalog,
  spec: InteriorStorySpec,
  styleDna: StyleDna,
  roomSeed: number,
  file = spec.id,
): StoryCompileResult => {
  const palette = catalog.style(styleDna.furn).furnishings;
  const mood = catalog.mood(styleDna.mood, file);
  const seed = spec.seed ?? roomSeed;
  const rotDeg = (hashSeed01(seed, `story:${spec.id}`) * 2 - 1) * 10 * styleDna.organic;
  const origin16: Vec3 = [spec.center_xz_16[0] - 8, spec.surface_y_16, spec.center_xz_16[1] - 8];
  const vignette = catalog.vignette(spec.kind, file);
  const rotation = propBoxRotation16([origin16[0] + 8, origin16[1], origin16[2] + 8], rotDeg);
  const boxes = vignette.parts.map(
    ({ name, from, to, role, surface, layer = 'opaque', glow, tint }, index): SubVoxelBoxIR => {
      const bounds = orientLocalBox16(from, to, origin16, 16, 16, spec.facing);
      const atBase = bounds.from_16[1] === origin16[1];
      const color = glow ? mood[glow] : tint;
      return {
        id: `${spec.id}:${name}:${index}`,
        ...bounds,
        collides: false,
        contactShade: atBase || vignette.contact_shade,
        lightSource: layer === 'emissive',
        tile_id: role ? palette[role] : surface!,
        layer,
        ...(color ? { color_tint: color } : {}),
        ...rotation,
        ...(atBase ? { contact_ao: 0.7 } : {}),
        semantic_tag: `story:${spec.kind}`,
        fixture: 'story',
      };
    },
  );
  const worldPos: Vec3 = [
    spec.center_xz_16[0] / 16,
    spec.surface_y_16 / 16,
    spec.center_xz_16[1] / 16,
  ];
  const hooks: PlayableInteriorHook[] = [
    {
      kind: STATION_HOOK,
      id: `${spec.id}:station`,
      position: worldPos,
      facing: spec.facing,
      station_kind: spec.kind,
    },
  ];
  return { boxes, hooks };
};
