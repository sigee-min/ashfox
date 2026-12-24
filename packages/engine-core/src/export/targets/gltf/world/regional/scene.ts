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
import { applyBodyWaterSettings } from '../../../../../compiler/world/waterLook';
import { bindLookBlock } from '../../../../../project/directory/lookDecl';
import { SourceFailureError, sourceLocation } from '../../../../../project/source/failure';
import { standardPath } from '../../../../../project/stdlib/defaults';
import type { RecordScope } from '../../../../../project/stdlib/records';
import { failWorld } from '../../../../../project/world/failure';
import { atmosphereFromLook } from '../../../../../../../library/sdk/spec/lookAtmosphere';
import type {
  RegionalDesign,
  RegionalScene,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import { resolveDesigns } from './designs';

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
}

/** The look of the world, or the std look when it names none. */
const lookOf = ({ intent, packs }: RegionalInput, read: RegionalSources['read']) => {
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
  const stated = input.water ?? {};
  const body = applyBodyWaterSettings({ id: 'water', kind, ...water.presets[preset]! }, stated);
  // A stated speed is a factor on the flow of the preset and on the clock of its waves.
  const speed = stated.flowSpeed ?? 1;
  const clock = speed === 1 ? {} : { waveClock: speed };
  return [{ ...body, flowSpeedMps: body.flowSpeedMps * speed, ...clock }];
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

/** The look and the camera resolver that the named cameras of a world are resolved with. */
export const regionalViewContext = (input: RegionalInput, read: RegionalSources['read']) => {
  const { sourcePath } = input.intent;
  const cameraResolver = createCameraResolver(read(standardPath(read, 'camera'))!, sourcePath);
  const resolvePreset = createPresetLookResolver(sourcePath, read);
  return { cameraResolver, look: lookOf(input, read), file: sourcePath, resolvePreset };
};

/** The height of the eye of a standing viewer. */
const EYE_METRES = 1.6;

/**
 * Where a visitor starts: the first authored perspective preview that states `at` and `target`,
 * else the first plaza as seen from a street that enters it.
 */
const startOf = (
  input: RegionalInput,
  plan: RegionalPlan,
  { read }: RegionalSources,
  previews: RegionalScene['previews'],
): RegionalScene['start'] => {
  const { intent } = input;
  const point = (value: unknown) => value as RegionalScene['start']['position'];
  // The resolved blocks come in name order; their spans keep the order of the source.
  const offset = (preview: (typeof intent.previews)[number]) =>
    preview.fieldSpans?.['']?.start.offset ?? 0;
  const authored = [...intent.previews]
    .sort((a, b) => offset(a) - offset(b))
    .find(
      ({ properties: { at, target, camera = 'perspective' } }) =>
        at && target && camera === 'perspective',
    );
  if (authored) {
    const { at, target } = authored.properties;
    const { camera } = previews.find((preview) => preview.name === authored.name)!;
    return { position: point(at), target: point(target), camera };
  }
  const view = [...intent.plazas]
    .sort((a, b) => a.span.start.offset - b.span.start.offset)
    .map((plaza) => plan.zones.find((zone) => zone.id === plaza.in)?.view)
    .find((found) => found !== undefined);
  if (!view) {
    const message = 'No start view: the world has no plaza and no preview with at and target.';
    const file = intent.sourcePath;
    const location = sourceLocation(file, intent.span);
    throw new SourceFailureError([{ code: 'world.no-start-view', file, message, location }]);
  }
  const eye = EYE_METRES / plan.terrain.blockMeters;
  const above = ({ x, y, z }: typeof view.eye) => [x + 0.5, y / 2 + eye, z + 0.5] as const;
  const { cameraResolver, look, file } = regionalViewContext(input, read);
  const camera = cameraResolver.resolve('world_spawn', look.exposureEv, undefined, file);
  return { position: above(view.eye), target: above(view.middle), camera };
};

const previewsOf = (input: RegionalInput, { read }: RegionalSources) => {
  const { previews } = input.intent;
  if (previews.length === 0) return [];
  return resolveWorldCameraViews({ previews }, regionalViewContext(input, read)).previews;
};

export const resolveRegionalScene = (
  input: RegionalInput,
  plan: RegionalPlan,
  sources: RegionalSources,
): ResolvedRegionalScene => {
  const { sourcePath, name } = input.intent;
  const look = lookOf(input, sources.read);
  const { ambient } = resolveAmbientEffects(sourcePath, sources.read, sources.scope);
  const designs = resolveDesigns(input, plan, ambient, sources.gridOf);
  const weatherPresets = [...ambient.weather.values()].map(({ profile }) => profile);
  const emitters = [...designs.values()].flatMap((design) =>
    (design.emitters ?? []).map(({ preset, position }) => {
      const always = { rateScale: 1, seed: '', stageMask: 15 };
      return { preset, position, shape: 'point' as const, ...always };
    }),
  );
  const ambientPresets = pickWorldAmbientPresets(ambient, emitters, weatherPresets);
  const previews = previewsOf(input, sources);
  const file: RegionalScene = {
    id: name,
    atmosphere: atmosphereFromLook(look),
    seaLevel: plan.terrain.seaLevelMeters,
    water: waterOf(input, plan, sources),
    previews,
    start: startOf(input, plan, sources, previews),
    worldState: {
      urbanStageLighting: false,
      defaultStage: look.anchorStage,
      timeStages: deriveTimeStages(look),
      weatherPresets,
      life: { ambientPresets },
    },
    soundscape: soundscapeOf(input, plan, sources),
  };
  return { file, designs };
};
