import type { Vec3 } from '../../../model/identity';
import type {
  InteriorStoryKind,
  InteriorStorySpec,
  PlayableInteriorHook,
  StyleDna,
  SubVoxelBoxIR,
} from './contract';
import {
  box16,
  finalizeLocalBoxes,
  materialsForStyle,
  signedSeed,
  type LocalBoxDraft,
  type StyleMaterials,
} from './propsGeo';
import type { HouseholdProfile } from './roomProfile';

const buildTavernMeal = (mat: StyleMaterials): readonly LocalBoxDraft[] => [
  box16('plate', 3, 0, 4, 10, 0.5, 11, mat.trim),
  box16('plate_inlay', 3.6, 0.5, 4.6, 9.4, 0.8, 10.4, 'plaster_cream'),
  box16('roast', 4.6, 0.8, 5.6, 8.4, 2.6, 9.4, 'terracotta'),
  box16('garnish', 8.0, 0.8, 6.2, 9.2, 1.6, 8.8, 'leaves'),
  box16('mug', 11, 0, 5, 13.5, 3.8, 7.5, mat.trim),
  box16('mug_band', 10.9, 1.2, 4.9, 13.6, 1.8, 7.6, mat.metal),
  box16('mug_handle', 13.5, 1, 5.8, 14.3, 3, 6.7, mat.metal),
  box16('candlestick', 3.6, 0, 11.6, 5.9, 0.7, 13.9, mat.metal),
  box16('candle', 4.1, 0.7, 12.1, 5.4, 3.6, 13.4, 'plaster_cream'),
  box16('flame_halo', 4.2, 3.6, 12.2, 5.3, 4.9, 13.3, 'hearth_ember', 'emissive', mat.emberColor),
  box16(
    'flame_core',
    4.5,
    3.8,
    12.5,
    5.0,
    5.3,
    13.0,
    'hearth_ember',
    'emissive',
    mat.emberCoreColor,
  ),
];

const buildTeaCeremony = (mat: StyleMaterials): readonly LocalBoxDraft[] => [
  box16('tray', 2, 0, 3, 14, 0.6, 13, mat.darkWood),
  box16('tray_rim_n', 2, 0.6, 3, 14, 1.1, 3.6, mat.trim),
  box16('tray_rim_s', 2, 0.6, 12.4, 14, 1.1, 13, mat.trim),
  box16('teapot', 6, 0.6, 6, 10, 4.2, 10, mat.metal),
  box16('teapot_lid', 6.8, 4.2, 6.8, 9.2, 4.9, 9.2, mat.accent),
  box16('teapot_handle', 4.8, 1.5, 7.5, 6, 3.6, 8.5, mat.metal),
  box16('spout', 10, 2, 7.5, 11.8, 3.5, 8.5, mat.metal),
  box16('cup_a', 3.2, 0.6, 4.5, 5.1, 2.3, 6.4, 'plaster_cream'),
  box16('cup_b', 3.2, 0.6, 9.5, 5.1, 2.3, 11.4, 'plaster_cream'),
  box16('caddy', 11.2, 0.6, 4.6, 13.2, 3.2, 6.6, mat.wood),
  box16('whisk', 11.2, 0.6, 10, 13, 3.6, 11.8, 'birch_planks'),
];

const buildScholarStudy = (mat: StyleMaterials): readonly LocalBoxDraft[] => [
  box16('book_spine', 6.6, 0, 4.8, 7.4, 0.9, 11.2, mat.darkWood),
  box16('book_l', 2.8, 0.2, 5, 6.8, 1.2, 11, 'plaster_white'),
  box16('book_r', 7.2, 0.2, 5, 11.2, 1.2, 11, 'plaster_white'),
  box16('stack_1', 11.5, 0, 4, 15, 1.3, 8.5, mat.fabric),
  box16('stack_2', 11.8, 1.3, 4.3, 14.8, 2.6, 8.2, mat.darkWood),
  box16('stack_3', 12.1, 2.6, 4.6, 14.6, 3.6, 7.8, mat.trim),
  box16('inkwell', 3, 0, 12, 4.5, 1.8, 13.5, mat.metal),
  box16('quill', 3.5, 1.8, 12.5, 4.2, 4.2, 13.2, 'plaster_cream'),
  box16('lamp_base', 11.4, 0, 10.8, 14.2, 0.8, 13.6, mat.metal),
  box16('lamp_stem', 12.4, 0.8, 11.8, 13.2, 3.6, 12.6, mat.metal),
  box16(
    'lamp_glow',
    11.8,
    3.6,
    11.2,
    13.8,
    5.2,
    13.2,
    'stained_glass',
    'emissive',
    mat.emissiveColor,
  ),
  box16('lamp_cap', 11.4, 5.0, 10.8, 14.2, 5.9, 13.6, mat.metal),
];

const buildModernWorkspace = (mat: StyleMaterials): readonly LocalBoxDraft[] => [
  box16('desk_mat', 3.4, 0, 2.6, 12.8, 0.25, 11.8, mat.darkWood),
  box16('laptop_base', 4, 0.25, 6, 11.8, 0.8, 11, mat.metal),
  box16('laptop_keys', 4.6, 0.8, 6.5, 11.2, 0.95, 9.8, mat.darkWood),
  box16('laptop_bezel', 3.9, 0.8, 10.7, 11.9, 5.9, 11.3, mat.metal),
  box16(
    'laptop_screen',
    4.2,
    1.1,
    10.5,
    11.6,
    5.6,
    10.8,
    'stained_glass',
    'emissive',
    mat.emissiveColor,
  ),
  box16('mouse', 12.1, 0.25, 6.5, 13.2, 0.9, 8.2, mat.metal),
  box16('mug', 12.6, 0, 3.6, 14.6, 2.8, 5.6, 'plaster_white'),
  box16('mug_handle', 14.6, 0.7, 4.3, 15.2, 2.2, 4.9, mat.metal),
  box16('succulent', 1.8, 0, 9, 3.8, 2.2, 11, 'terracotta'),
  box16('leaf', 2.0, 2.2, 9.2, 3.6, 3.8, 10.8, 'leaves'),
];

const buildScifiDiagnostics = (mat: StyleMaterials): readonly LocalBoxDraft[] => [
  box16('pad', 2.8, 0, 4, 9.2, 0.8, 9, mat.metal),
  box16('pad_rim', 2.8, 0.8, 4, 9.2, 1.1, 4.5, mat.darkWood),
  box16('pad_glow', 3.4, 0.8, 4.6, 8.6, 1.15, 8.5, 'stained_glass', 'emissive', mat.emissiveColor),
  box16('holo_ring', 9.5, 0, 6, 13.5, 1.2, 10, mat.metal),
  box16('holo_core', 10.5, 1.2, 7, 12.5, 2.0, 9, 'stained_glass', 'emissive', mat.emissiveColor),
  box16('holo_proj', 10, 2.0, 6.5, 13, 6.2, 9.5, 'stained_glass', 'translucent', mat.emissiveColor),
  box16(
    'holo_band',
    9.8,
    4.2,
    6.3,
    13.2,
    4.9,
    9.7,
    'stained_glass',
    'emissive',
    mat.emberCoreColor,
  ),
  box16('vial_rack', 3.4, 0, 10.2, 7.6, 1.2, 12.8, mat.metal),
  box16('vial_a', 3.8, 1.2, 10.7, 5.2, 4.2, 12.1, 'stained_glass', 'emissive', mat.emissiveColor),
  box16('vial_b', 5.8, 1.2, 10.7, 7.2, 3.8, 12.1, 'hearth_ember', 'emissive', mat.emberColor),
];

const buildHearthPrep = (mat: StyleMaterials): readonly LocalBoxDraft[] => [
  box16('board', 2, 0, 4, 9, 1.1, 11, mat.wood),
  box16('loaf', 3.6, 1.1, 5.8, 7.2, 2.9, 9.0, 'oak_planks'),
  box16('knife_blade', 7.6, 1.1, 5.2, 8.4, 1.4, 8.4, mat.metal),
  box16('knife_handle', 7.7, 1.1, 8.4, 8.3, 1.5, 10.2, mat.darkWood),
  box16('cauldron', 10, 0, 6, 14.5, 4.2, 10.5, mat.metal),
  box16('cauldron_rim', 9.7, 4.0, 5.7, 14.8, 4.6, 10.8, mat.metal),
  box16(
    'cauldron_glow',
    10.6,
    4.1,
    6.6,
    13.9,
    4.5,
    9.9,
    'hearth_ember',
    'emissive',
    mat.emberColor,
  ),
  box16('herbs', 3, 0, 12, 7, 2.2, 14, 'leaves'),
];

const buildAlchemyBrew = (mat: StyleMaterials): readonly LocalBoxDraft[] => [
  box16('stand_base', 2.8, 0, 4.8, 7.2, 0.7, 9.2, mat.metal),
  box16('stand_post', 2.8, 0.7, 6.6, 3.6, 5.6, 7.4, mat.metal),
  box16('burner', 4.3, 0.7, 6.3, 5.7, 1.3, 7.7, 'hearth_ember', 'emissive', mat.emberColor),
  box16('flask', 3.7, 1.5, 5.7, 6.3, 4.8, 8.3, 'window_glow', 'translucent', '#82ff6b'),
  box16('core', 4.2, 1.8, 6.2, 5.8, 3.5, 7.8, 'window_glow', 'emissive', '#82ff6b'),
  box16('mortar', 9, 0, 5, 12, 2.5, 8, mat.stone),
  box16('pestle', 10.2, 2.0, 6.0, 11.4, 3.8, 7.2, mat.trim),
  box16('scroll', 8, 0, 10, 13.5, 1.2, 12.5, 'plaster_cream'),
  box16('wax_seal', 10.2, 1.2, 10.8, 11.4, 1.5, 11.8, mat.fabric),
];

const STORY_BUILDERS: Readonly<
  Record<InteriorStoryKind, (mat: StyleMaterials) => readonly LocalBoxDraft[]>
> = {
  tavern_meal: buildTavernMeal,
  tea_ceremony: buildTeaCeremony,
  scholar_study: buildScholarStudy,
  modern_workspace: buildModernWorkspace,
  scifi_diagnostics: buildScifiDiagnostics,
  hearth_prep: buildHearthPrep,
  alchemy_brew: buildAlchemyBrew,
};

const HAS_EMISSIVE_STORY = new Set<InteriorStoryKind>([
  'tavern_meal',
  'scholar_study',
  'modern_workspace',
  'scifi_diagnostics',
  'hearth_prep',
  'alchemy_brew',
]);

interface StoryCompileResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly hooks: readonly PlayableInteriorHook[];
}

const buildHouseholdOverlays = (
  profile: HouseholdProfile | undefined,
  mat: StyleMaterials,
): readonly LocalBoxDraft[] => {
  if (!profile) return [];
  const out: LocalBoxDraft[] = [];
  if (profile.householdSize >= 3) {
    out.push(
      box16('extra_mug', 0.8, 0, 1.2, 2.6, 2.8, 3.0, mat.trim),
      box16('extra_bowl', 12.2, 0, 12.0, 14.8, 1.2, 14.6, mat.wood),
    );
  }
  if (profile.wealth === 'prosperous') {
    out.push(box16('brass_goblet', 1.2, 0, 12.4, 2.8, 3.0, 14.0, 'gold_block'));
  }
  if (profile.trade === 'smith') {
    out.push(box16('smith_horseshoe', 12.2, 0, 1.2, 14.8, 0.9, 3.6, mat.metal));
  } else if (profile.trade === 'merchant' || profile.trade === 'innkeeper') {
    out.push(box16('coin_stack', 13.0, 0, 1.2, 14.4, 1.3, 2.6, 'gold_block'));
  } else if (profile.trade === 'farmer') {
    out.push(box16('herb_sprig', 0.8, 0, 11.8, 3.2, 1.2, 14.2, 'leaves'));
  }
  return out;
};

/** Compiles a household-profile-driven narrative vignette seated at exact 1/16 surface_y_16. */
export const compileStoryVignette = (
  spec: InteriorStorySpec,
  styleDna: StyleDna,
  roomSeed: number,
  household?: HouseholdProfile,
): StoryCompileResult => {
  const mat = materialsForStyle(styleDna.furn, styleDna.mood);
  const seed = spec.seed ?? roomSeed;
  const rotDeg = signedSeed(seed, `story:${spec.id}`) * 10 * styleDna.organic;
  const origin16: Vec3 = [spec.center_xz_16[0] - 8, spec.surface_y_16, spec.center_xz_16[1] - 8];
  const drafts = [...STORY_BUILDERS[spec.kind](mat), ...buildHouseholdOverlays(household, mat)];
  const boxes = finalizeLocalBoxes(spec.id, drafts, origin16, 16, 16, spec.facing, rotDeg).map(
    (b) => ({ ...b, semantic_tag: `story:${spec.kind}` }),
  );
  const worldPos: Vec3 = [
    spec.center_xz_16[0] / 16,
    spec.surface_y_16 / 16,
    spec.center_xz_16[1] / 16,
  ];
  const hooks: PlayableInteriorHook[] = [
    {
      kind: 'station',
      id: `${spec.id}:station`,
      position: worldPos,
      facing: spec.facing,
      station_kind: spec.kind,
    },
  ];
  if (HAS_EMISSIVE_STORY.has(spec.kind)) {
    hooks.push({
      kind: 'toggle_light',
      id: `${spec.id}:light`,
      position: worldPos,
      color: mat.emissiveColor,
      default_on: true,
      light_id: `${spec.id}:flame`,
    });
  }
  return { boxes, hooks };
};
