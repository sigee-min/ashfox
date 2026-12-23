/**
 * What holds for the whole of a regional world, resolved in one place for the writer: sky and
 * sun, the water look, the times of day and the weather, the sounds and the named cameras, and
 * beside them what each placed design declares.
 */
import {
  presetLabel,
  createPresetLookResolver,
  resolveLook,
} from '../../../../../compiler/look/resolve';
import {
  createCameraResolver,
  resolveWorldCameraViews,
} from '../../../../../compiler/camera/views';
import {
  pickWorldAmbientPresets,
  resolveAmbientEffects,
} from '../../../../../compiler/world/ambientEffects';
import {
  projectAmbienceLayerWire,
  resolveWorldAmbience,
} from '../../../../../compiler/world/ambienceDesign';
import { deriveTimeStages } from '../../../../../compiler/world/atmoLook';
import type { StructureGrid } from '../../../../../compiler/structure/contract';
import type { RegionalInput, RegionalPlan } from '../../../../../compiler/world/regional';
import { contentOf } from '../../../../../compiler/world/regional/lookup';
import { resolveWorldWaterModule } from '../../../../../compiler/world/waterLibrary';
import { bindLookBlock } from '../../../../../project/directory/lookDecl';
import { standardPath } from '../../../../../project/stdlib/defaults';
import type { RecordScope } from '../../../../../project/stdlib/records';
import { failWorld } from '../../../../../project/world/failure';
import { atmosphereFromLook } from '../../../../../../../library/sdk/spec/lookAtmosphere';
import type {
  RegionalDesign,
  RegionalScene,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import { WORLD_WATER_DEFAULT_SETTINGS } from '../../../../../../../library/sdk/spec/water';
import { resolveDesigns } from './designs';
import type { RoomLamps } from './types';

/** Where the sources are read from: the records of all the world reaches and of the std world. */
export interface RegionalSources {
  readonly scope: RecordScope;
  readonly read: (path: string) => string | undefined;
  /** The compiled grid of a voxel file, with the rooms and tags the plan does not keep. */
  readonly gridOf: (file: string) => StructureGrid;
}

export interface ResolvedRegionalScene {
  readonly file: RegionalScene;
  /** By pack id. */
  readonly designs: ReadonlyMap<string, RegionalDesign>;
  /** Indoor lamp sources by pack id. */
  readonly lamps: ReadonlyMap<string, RoomLamps>;
}

/** The look of the world, or the std look when it names none. */
const lookOf = ({ intent, packs }: RegionalInput, { read }: RegionalSources) => {
  const { look, sourcePath, span } = intent;
  if (!look) {
    const spec = bindLookBlock(null, [], span, sourcePath, failWorld);
    return resolveLook(spec, sourcePath, read).look;
  }
  const content = contentOf(packs, look, 'look', span);
  return resolveLook(content.look, content.sources[0]!, read).look;
};

const waterOf = (input: RegionalInput, plan: RegionalPlan, sources: RegionalSources) => {
  const { water } = resolveWorldWaterModule(input.intent.sourcePath, sources.read, sources.scope);
  const kind = plan.terrain.seaLevelMeters > 0 ? ('ocean' as const) : ('river' as const);
  const preset = water.rules.get(`${kind}__any__any`)!;
  const { godRayStrength, underwaterClarity } = WORLD_WATER_DEFAULT_SETTINGS;
  const look = { id: 'water', kind, ...water.presets[preset]! };
  return [{ ...look, godRayStrength, underwaterClarity }];
};

const soundscapeOf = (input: RegionalInput, plan: RegionalPlan, sources: RegionalSources) => {
  const { ambience } = resolveWorldAmbience(input.intent.sourcePath, sources.read, sources.scope);
  const rules = plan.ambience.map((rule) => ({ ...rule, preset: presetLabel(rule.preset.name) }));
  const weather = ambience.weatherRules;
  const used = [...rules.map((rule) => rule.preset), ...Object.values(weather)].sort();
  const presets = Object.fromEntries(
    used.map((id) => {
      const preset = ambience.presets[id];
      if (!preset) throw new Error(`Regional scene: no ambience preset "${id}"`);
      const layers = preset.layers.map(projectAmbienceLayerWire);
      return [id, { layers, stageMask: preset.stageMask }];
    }),
  );
  return { rules, presets, weather };
};

const previewsOf = (input: RegionalInput, sources: RegionalSources) => {
  const { previews, sourcePath } = input.intent;
  const { read } = sources;
  if (previews.length === 0) return [];
  const cameraResolver = createCameraResolver(read(standardPath(read, 'camera'))!, sourcePath);
  const resolvePreset = createPresetLookResolver(sourcePath, read);
  const context = { cameraResolver, look: lookOf(input, sources), file: sourcePath, resolvePreset };
  return resolveWorldCameraViews({ previews }, context).previews;
};

export const resolveRegionalScene = (
  input: RegionalInput,
  plan: RegionalPlan,
  sources: RegionalSources,
): ResolvedRegionalScene => {
  const { sourcePath, name } = input.intent;
  const look = lookOf(input, sources);
  const { ambient } = resolveAmbientEffects(sourcePath, sources.read, sources.scope);
  const { designs, lamps } = resolveDesigns(input, plan, ambient, sources.gridOf);
  const weatherPresets = [...ambient.weather.values()].map(({ profile }) => profile);
  const emitters = [...designs.values()].flatMap((design) =>
    (design.emitters ?? []).map(({ preset, position }) => {
      const always = { rateScale: 1, seed: '', stageMask: 15 };
      return { preset, position, shape: 'point' as const, ...always };
    }),
  );
  const ambientPresets = pickWorldAmbientPresets(ambient, emitters, weatherPresets);
  const file: RegionalScene = {
    id: name,
    atmosphere: atmosphereFromLook(look),
    seaLevel: plan.terrain.seaLevelMeters,
    water: waterOf(input, plan, sources),
    previews: previewsOf(input, sources),
    worldState: {
      urbanStageLighting: false,
      defaultStage: look.anchorStage,
      timeStages: deriveTimeStages(look),
      weatherPresets,
      life: { ambientPresets },
    },
    soundscape: soundscapeOf(input, plan, sources),
  };
  return { file, designs, lamps };
};
