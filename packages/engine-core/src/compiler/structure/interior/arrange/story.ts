import type { StructureCatalog } from '../../tiles/catalog';
import { STATION_HOOK } from '../contract';
import type { Vec3 } from '../../../../model/identity';
import type { InteriorStorySpec, PlayableInteriorHook, StyleDna, SubVoxelBoxIR } from '../contract';
import { box16, finalizeLocalBoxes, signedSeed } from '../propsGeo';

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
  const rotDeg = signedSeed(seed, `story:${spec.id}`) * 10 * styleDna.organic;
  const origin16: Vec3 = [spec.center_xz_16[0] - 8, spec.surface_y_16, spec.center_xz_16[1] - 8];
  const vignette = catalog.vignette(spec.kind, file);
  const drafts = vignette.parts.map(({ name, from, to, role, surface, layer, glow, tint }) =>
    box16(name, ...from, ...to, role ? palette[role] : surface!, layer, glow ? mood[glow] : tint),
  );
  const boxes = finalizeLocalBoxes(spec.id, drafts, origin16, 16, 16, spec.facing, rotDeg).map(
    (b): SubVoxelBoxIR => ({
      ...b,
      collides: false,
      fixture: 'story',
      contactShade: b.contact_ao !== undefined || vignette.contact_shade,
      semantic_tag: `story:${spec.kind}`,
    }),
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
