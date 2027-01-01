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
import type { StructureGrid } from '../../../../../compiler/structure/contract';
import type { WalkCell } from '../../../../../compiler/world/access';
import type { RegionalInput, RegionalPlan } from '../../../../../compiler/world/regional';
import { WATER_LAKE, WATER_OCEAN, WATER_STREAM } from '../../../../../compiler/world/regions';
import { resolveFixtures } from '../../../../../compiler/world/fixtureLights';
import { contentOf } from '../../../../../compiler/world/regional/lookup';
import { profileKey, profilesOf } from '../../../../../compiler/world/regional/media';
import { resolveWorldWaterModule } from '../../../../../compiler/world/waterLibrary';
import { applyBodyWaterSettings } from '../../../../../compiler/world/waterLook';
import { bindLookBlock } from '../../../../../project/directory/lookDecl';
import { capabilityPath } from '../../../../../project/stdlib/defaults';
import { POST_BLOOM, resolveQuality } from '../../../../../../../library/sdk/spec/quality';
import { SourceFailureError } from '../../../../../project/source/failure';
import { artPolicyDiagnostics, resolveArtDirection } from '../../../../../compiler/surface/palette';
import type { RecordScope } from '../../../../../project/stdlib/records';
import { failWorld } from '../../../../../project/world/failure';
import {
  atmosphereFromLook,
  deriveTimeStages,
} from '../../../../../../../library/sdk/spec/lookAtmosphere';
import {
  REGIONAL_WATER_BODY_CAPACITY,
  type RegionalScene,
  validateRegionalTimeline,
} from '../../../../../../../library/sdk/spec/regionalIndex';
import { ambienceWeatherRegion } from '../../../../../../../library/sdk/spec/ambience';
import { environment, AMBIENT_RAIN_CONDITION } from '../../../../../../../library/sdk/spec/ambient';
import type { WorldWeatherPresetSpec } from '../../../../../compiler/world/weather';
import { resolveDesigns } from './designs';

/** Where the sources are read from: the records of all the world reaches and of the std world. */
interface RegionalSources {
  readonly scope: RecordScope;
  readonly read: (path: string) => string | undefined;
  /** The compiled grid of a voxel file, with the rooms and tags the plan does not keep. */
  readonly gridOf: (file: string) => StructureGrid;
}

export interface ResolvedRegionalScene {
  readonly fixtures: ReturnType<typeof resolveFixtures>;
  readonly file: RegionalScene;
  /** By pack id. */
  readonly designs: ReturnType<typeof resolveDesigns>;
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

/** The body kind of each column water kind; a stream has the look of a river. */
const BODY_KINDS = {
  [WATER_OCEAN]: 'ocean',
  [WATER_LAKE]: 'lake',
  [WATER_STREAM]: 'river',
} as const;

const waterOf = (input: RegionalInput, plan: RegionalPlan, sources: RegionalSources) => {
  const { sourcePath, water: chosen } = input.intent;
  const { water } = resolveWorldWaterModule(sourcePath, sources.read, sources.scope, chosen);
  const stated = input.water ?? {};
  // A stated speed is a factor on the flow of the preset and on the clock of its waves.
  const speed = stated.flowSpeed ?? 1;
  const clock = speed === 1 ? {} : { waveClock: speed };
  const profiles = profilesOf(plan.field.fills);
  if (plan.waterKinds.length > REGIONAL_WATER_BODY_CAPACITY)
    return failWorld(
      input.intent.sourcePath,
      input.intent.span,
      'at most eight water profiles',
      String(plan.waterKinds.length),
    );
  return plan.waterKinds.map((column) => {
    const fill = profiles[column - 4];
    const kind = fill?.body ?? BODY_KINDS[column as keyof typeof BODY_KINDS];
    const preset = fill?.preset ?? water.rules.get(kind)!;
    if (!preset)
      return failWorld(
        sourcePath,
        chosen?.span ?? input.intent.span,
        'a water preset that derives ' + kind,
        'none',
      );
    const fields = water.presets[preset];
    if (!fields)
      return failWorld(
        input.intent.sourcePath,
        fill?.span ?? input.intent.span,
        'known water preset',
        preset,
      );
    const id = fill ? profileKey(fill) : kind;
    const emission: [number, number, number] = [0, 0, 0];
    if (fill?.material) {
      const block = sources.scope.records
        .all('block')
        .find((r) => r.value.palette_key === fill.material);
      const light = block?.value.emissive;
      if (!light)
        return failWorld(input.intent.sourcePath, fill.span, 'emissive material', fill.material);
      for (const i of [0, 1, 2] as const) emission[i] = light.color[i] * light.intensity;
    }
    const body = applyBodyWaterSettings({ id, kind, emission, ...fields }, stated);
    return { ...body, flowSpeedMps: body.flowSpeedMps * speed, ...clock };
  });
};

const soundscapeOf = (
  input: RegionalInput,
  plan: RegionalPlan,
  sources: RegionalSources,
  weatherPresets: readonly WorldWeatherPresetSpec[],
) => {
  const { ambience } = resolveWorldAmbience(input.intent.sourcePath, sources.read, sources.scope);
  const { records } = sources.scope;
  const rules = plan.field.ambience.map((rule) => {
    const { path, name } = rule.preset;
    const preset = records.get('ambience_preset', { file: path, id: name, target: path });
    return { ...rule, preset: presetLabel(records.binding(preset)), gainScale: 1, rainBed: false };
  });
  const weather = ambience.weatherRules;
  const used = [...rules.map((rule) => rule.preset), ...Object.values(weather)].sort();
  const presets = Object.fromEntries(
    used.map((id) => {
      const preset = ambience.presets[id];
      if (!preset) throw new Error(`Regional scene: no ambience preset "${id}"`);
      const layers = preset.layers.map(projectAmbienceLayerWire);
      return [id, { layers }];
    }),
  );
  const maxWind = Math.max(...Object.values(environment.profiles).map((p) => p.windSpeed));
  const scales = new Map<string, number>();
  for (const { preset, precipIntensity, windSpeed } of weatherPresets) {
    scales.set(preset, Math.max(scales.get(preset) ?? 0, precipIntensity));
    scales.set('wind', Math.max(scales.get('wind') ?? 0, Math.min(1, windSpeed / maxWind)));
  }
  for (const [condition, gainScale] of scales) {
    const preset = weather[condition];
    if (preset && gainScale > 0)
      rules.push({
        name: ambienceWeatherRegion(condition),
        preset,
        gainScale,
        rainBed: condition === AMBIENT_RAIN_CONDITION,
      });
  }
  return { rules, presets, acoustics: ambience.acoustics };
};

/** The look and the camera resolver that the named cameras of a world are resolved with. */
export const regionalViewContext = (input: RegionalInput, read: RegionalSources['read']) => {
  const { sourcePath } = input.intent;
  const cameraResolver = createCameraResolver(
    read(capabilityPath(read, 'camera', sourcePath))!,
    sourcePath,
  );
  const resolvePreset = createPresetLookResolver(sourcePath, read);
  return { cameraResolver, look: lookOf(input, read), file: sourcePath, resolvePreset };
};

/** The height of the eye of a standing viewer. */
export const EYE_METRES = 1.6;

/** The start of the plan with its camera, in blocks. */
const startOf = (
  input: RegionalInput,
  { start, terrain }: RegionalPlan,
  { read }: RegionalSources,
  previews: RegionalScene['previews'],
): RegionalScene['start'] => {
  const point = (value: unknown) => value as RegionalScene['start']['position'];
  if ('preview' in start) {
    const { properties } = input.intent.previews.find(({ name }) => name === start.preview)!;
    const { camera } = previews.find(({ name }) => name === start.preview)!;
    return { position: point(properties.at), target: point(properties.target), camera };
  }
  const eye = EYE_METRES / terrain.blockMeters;
  const above = ({ x, y, z }: WalkCell) => [x + 0.5, y / 2 + eye, z + 0.5] as const;
  const { cameraResolver, look, file } = regionalViewContext(input, read);
  const camera = cameraResolver.resolve('world_spawn', look.exposureEv, undefined, file);
  return { position: above(start.view.eye), target: above(start.view.middle), camera };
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
  const fixtures = resolveFixtures(sources.scope.records);
  const designs = resolveDesigns(input, plan, ambient, fixtures, sources.gridOf);
  const weatherPresets = [...ambient.weather.values()].map(({ profile }) => profile);
  const emitters = [...designs.values()].flatMap((design) =>
    (design.emitters ?? []).map(({ preset, position }) => {
      const always = { rateScale: 1, seed: '' };
      return { preset, position, shape: 'point' as const, ...always };
    }),
  );
  const ambientPresets = pickWorldAmbientPresets(ambient, emitters, weatherPresets);
  const previews = previewsOf(input, sources);
  const ref = input.intent.quality;
  const profile = ref
    ? contentOf(input.packs, ref, 'quality', input.intent.span).profile
    : undefined;
  const { artDirection, snowMaterial } = resolveArtDirection(
    sources.scope.records,
    profile?.clear_air,
  );
  const policy = profile?.art_policy ?? 'off';
  const warnings = policy === 'off' ? [] : artPolicyDiagnostics(artDirection);
  if (policy === 'error' && warnings.length)
    throw new SourceFailureError(
      warnings.map((message) => ({ file: ref!.packPath, code: 'art.policy', message })),
    );
  const base = profile?.base ?? 'balanced';
  const file: RegionalScene = {
    quality: {
      name: ref?.id ?? base,
      ...resolveQuality(base, profile),
      policy,
      warnings,
      bloom: {
        onset: profile?.bloom_onset ?? POST_BLOOM.onset,
        knee: profile?.bloom_knee ?? POST_BLOOM.knee,
        energy: profile?.bloom_energy ?? POST_BLOOM.energy,
      },
    },
    artDirection,
    id: name,
    atmosphere: atmosphereFromLook(look),
    seaLevel: plan.terrain.seaLevelMeters,
    water: waterOf(input, plan, sources),
    previews,
    start: startOf(input, plan, sources, previews),
    worldState: {
      snowMaterial,
      defaultStage: look.anchorStage,
      timeStages: deriveTimeStages(look),
      weatherPresets,
      life: { ambientPresets },
    },
    soundscape: soundscapeOf(input, plan, sources, weatherPresets),
  };
  try {
    validateRegionalTimeline(file);
  } catch (error) {
    failWorld(sourcePath, input.intent.span, 'valid timeline', String(error));
  }
  return { file, designs, fixtures };
};
