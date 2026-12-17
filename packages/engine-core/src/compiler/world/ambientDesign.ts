import { orderedRecords, presetScope, ZERO_SPAN } from './contract';
import {
  AMBIENCE_ACOUSTIC_SPACES,
  AMBIENCE_EMITTER_SHAPES,
  AMBIENCE_REVERB_SPACES,
  type AmbienceAcousticSpace,
  type AmbienceEmitterShape,
  type AmbiencePresetId,
  type AmbienceReverbSpace,
  type WorldAmbienceLayerWire,
  type WorldAmbienceWire,
} from '../../../../library/sdk/spec/ambience';
import {
  AMBIENT_STAGE_BITS,
  type AmbientPresetId,
  type AmbientVolumePreset,
  weatherResponse,
  type WorldAmbientPreset,
} from '../../../../library/sdk/spec/ambient';
import type { ResolvedLook } from '../../../../library/sdk/spec/look';
import { WORLD_TIME_STAGES } from '../../../../library/sdk/spec/timeStages';
import type { Vec3 } from '../../model/identity';
import type { DirectoryFile } from '../../project/directory/contract';
import type { AshfoxExpr, AshfoxStatement } from '../../project/program/syntax/blockAst';
import { registerImportAlias } from '../../project/program/syntax/blockLowering';
import type { TypedDesign } from '../../project/program/syntax/schemas';
import type { SourceSpan } from '../../project/source/contract';
import type { RecordEntry, RecordScope } from '../../project/stdlib/records';
import { isVirtualLibrarySpecifier } from '../../project/stdlib/resolve';
import { failWorld } from '../../project/world/parseSpec';
import { tagMatcher } from '../assets/tagQuery';
import type { DirectoryFileIndex } from '../directory/imports';
import { compilePreparedSound, prepareDirectorySound } from '../directory/sound';
import { presetLabel } from '../presetDesignName';
import type {
  FixtureCatalog,
  WorldProduct,
  WorldTimeStageSpec,
  WorldWeatherPresetSpec,
} from './contract';
import { type Growth, resolveGrowth, resolvePlants } from './flora';
import * as attachments from './footprint';
import type { DressingKits } from './village/contract';
import { resolveDressingKits } from './village/dressing';
import { resolveFixtures } from './village/fixtures';
import { renderSpaceImpulseResponse, type SoundProduct } from '@ashfox/audio-core';
import { compareText, fnv1a32, round2 } from '@ashfox/internal-contracts';
export { environment } from '../../../../library/sdk/spec/ambient';
export interface AmbientPresetSpec extends WorldAmbientPreset {
  readonly motion: { readonly initSpeedY: number; readonly spreadSpeed: number };
  readonly weather: string;
  readonly requiresRadius: boolean;
  readonly attachLight: boolean;
  readonly height: number;
  readonly surface: boolean;
  readonly id: AmbientPresetId;
  readonly stageMask: number;
}

export interface AmbientPropRule {
  readonly preset: AmbientPresetId;
  readonly offset: Vec3;
}

export type AmbientAreaKind = string;

export interface AmbientAreaRule {
  readonly kind: AmbientAreaKind;
  readonly preset: AmbientVolumePreset;
  readonly stageMask: number;
}

export interface ResolvedWorldAmbient {
  readonly growth: Growth;
  readonly plants: ReturnType<typeof resolvePlants>;
  readonly fixtures: FixtureCatalog;
  readonly kits: DressingKits;
  readonly presets: Readonly<Record<AmbientPresetId, AmbientPresetSpec>>;
  readonly propRules: Readonly<Record<string, readonly AmbientPropRule[]>>;
  readonly structureChimneyPreset: AmbientPresetId;
  readonly areaRules: readonly AmbientAreaRule[];
  readonly layout: RecordEntry<'particle_layout'>['value'];
  readonly weather: ReturnType<typeof resolveWeather>;
}

const projectEffect = (row: RecordEntry<'ambient_effect'>): AmbientPresetSpec => {
  const v = row.value;
  return Object.freeze({
    id: presetLabel(row.id) as AmbientPresetId,
    motion: { initSpeedY: v.initial_speed ?? 0, spreadSpeed: v.spread ?? 0 },
    weather: v.condition ?? '',
    requiresRadius: v.requires_radius ?? false,
    attachLight: v.attach_light ?? false,
    height: v.height,
    surface: v.surface ?? false,
    spawnRate: v.spawn_rate,
    lifetime: v.lifetime,
    sizeStart: v.size_start,
    sizeEnd: v.size_end,
    colorStart: v.color_start.toLowerCase(),
    colorEnd: v.color_end.toLowerCase(),
    alphaStart: v.alpha_start,
    alphaEnd: v.alpha_end,
    blend: v.blend,
    buoyancy: v.buoyancy,
    drag: v.drag,
    windCoupling: v.wind_coupling,
    curlStrength: v.curl_strength,
    lit: v.lit,
    emissiveGain: v.emissive_gain,
    softFade: v.soft_fade,
    stageMask: attachments.stageMaskFor(v.stages.join(','), row.file, row.id),
    sprite: v.sprite,
  });
};

const parseAreaRules = (
  presets: ResolvedWorldAmbient['presets'],
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): readonly AmbientAreaRule[] => {
  const out: AmbientAreaRule[] = [];
  for (const kind of fields.keys()) {
    const raw = attachments.readStr(fields, kind, file, 'region attachments');
    const [preset, stages] = raw.split(':');
    if (
      !preset ||
      !Object.hasOwn(presets, preset) ||
      presets[preset as AmbientPresetId].requiresRadius ||
      !stages
    ) {
      failWorld(file, ZERO_SPAN, `AreaRules.${kind} "<preset>:<stages>"`, raw);
    }
    out.push(
      Object.freeze({
        kind,
        preset: preset as AmbientVolumePreset,
        stageMask: attachments.stageMaskFor(stages, file, `AreaRules.${kind}`),
      }),
    );
  }
  return Object.freeze(out);
};

const parseAmbientModule = (scope: RecordScope, modulePath: string): ResolvedWorldAmbient => {
  const unit = scope.module(modulePath);
  if (!unit) return failWorld(modulePath, ZERO_SPAN, 'ambient records', 'missing');
  const { designs } = unit;
  const presets: Record<AmbientPresetId, AmbientPresetSpec> = Object.create(null);
  for (const row of orderedRecords(scope, scope.records.all('ambient_effect'), modulePath)) {
    const effect = projectEffect(row);
    if (Object.hasOwn(presets, effect.id))
      failWorld(row.file, scope.module(row.file)!.spans.get(row.id)!, 'unique effect', effect.id);
    presets[effect.id] = effect;
  }
  const layout = attachments.attachmentLayout(scope.records.all('particle_layout'), modulePath);
  const rules = attachments.attachmentFields(designs, modulePath);
  const structureFields = rules(layout.structures);
  const chimneyPreset = attachments.readStr(
    structureFields,
    'chimney',
    modulePath,
    'building attachments',
  );
  if (!Object.hasOwn(presets, chimneyPreset)) {
    failWorld(modulePath, ZERO_SPAN, 'StructureRules.chimney ambient preset', chimneyPreset);
  }
  const growth = resolveGrowth(scope);
  const fixtures = resolveFixtures(scope.records);
  return Object.freeze({
    fixtures,
    growth,
    plants: resolvePlants(scope),
    kits: resolveDressingKits(scope.records, fixtures, growth),
    presets: Object.freeze(presets),
    propRules: attachments.propAttachments(scope.records, rules(layout.props), modulePath, presets),
    layout,
    structureChimneyPreset: chimneyPreset as AmbientPresetId,
    areaRules: parseAreaRules(presets, rules(layout.areas), modulePath),
    weather: resolveWeather(scope, presets, modulePath),
  });
};

export const resolveWorldAmbient = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
): { readonly ambient: ResolvedWorldAmbient; readonly modulePath: string } => {
  const { scope, modulePath } = presetScope('ambient', entryPath, readSource, workspace);
  return { ambient: parseAmbientModule(scope, modulePath), modulePath };
};

/** Projects the canonical SDK environment payload directly from `std` ambient records. */
export const projectSdkEnvironment = (
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
) => {
  const { presets, weather } = resolveWorldAmbient(
    'environment.ashfox',
    readSource,
    workspace,
  ).ambient;
  return {
    effects: Object.fromEntries(
      Object.entries(presets).map(([id, { motion, weather: condition, requiresRadius }]) => [
        id,
        { motion, weather: condition, requiresRadius },
      ]),
    ),
    profiles: Object.fromEntries(
      Array.from(weather, ([id, { profile, impact, wetness, cloud }]) => {
        const { response: _ignored, ...base } = profile as typeof profile & { response?: unknown };
        return [id, { ...base, impact, wetness, cloud }];
      }),
    ),
  };
};
type List = RecordEntry<'ambience_rules'>;

type Rule = RecordEntry<'ambience_rule'>['value'];

type Kind = keyof Rule['when'];

type Areas = Record<string, { preset: string; stageMask: number }[]>;

const subjects = ['biome', 'settlement', 'weather'] as const;

const targets = (scope: RecordScope, kind: Kind, rule: Rule) => {
  const query = rule.when[kind]!;
  const match = tagMatcher(query);
  if (kind === 'biome')
    return scope.records
      .all('biome')
      .filter(({ id, value }) => match([id, ...(value.tags ?? [])]))
      .map((row) => row.id);
  if (kind === 'settlement')
    return [...new Set(scope.records.all('settlement_theme').map((row) => row.value.tag))].filter(
      (id) => match([id]),
    );
  const weather = scope.records.all('weather_preset');
  const tags = new Map(weather.map(({ value }) => [value.label, value.tags]));
  if (!weather.length) for (const id of [...query.any, ...query.all]) tags.set(id, []);
  tags.set('wind', []);
  return [...tags].filter(([id, set]) => match([id, ...set])).map(([id]) => id);
};

const addArea = (areas: Areas, key: string, preset: string, stageMask: number) => {
  const entries = (areas[key] ??= []);
  const i = entries.findIndex((e) => e.preset === preset);
  if (i < 0) entries.push({ preset, stageMask });
  else entries[i] = { preset, stageMask: entries[i]!.stageMask | stageMask };
};

type Presets = Readonly<Record<string, { stageMask: number }>>;

const resolveRule = (scope: RecordScope, row: List, ref: string, presets: Presets) => {
  const {
    file,
    value: rule,
    id: ruleName,
  } = scope.records.get('ambience_rule', { file: row.file, id: ref });
  const span = scope.module(file)!.spans.get(ruleName)!;
  const keys = subjects.filter((key) => rule.when[key]);
  if (keys.length !== 1) return failWorld(file, span, 'one ambience condition', keys.join(','));
  const kind = keys[0]!;
  const target = scope.records.get('ambience_preset', { file, id: rule.preset });
  const preset = presetLabel(target.id);
  const ids = targets(scope, kind, rule);
  const stageMask =
    rule.stages?.reduce(
      (mask, s) => mask | AMBIENT_STAGE_BITS[s as keyof typeof AMBIENT_STAGE_BITS],
      0,
    ) ?? presets[preset]!.stageMask;
  if (!stageMask || (kind === 'weather' && rule.stages))
    return failWorld(file, span, 'nonempty stages only on area rules', rule.preset);
  return { file, kind, preset, ids, stageMask };
};

const bindAmbienceRules = (
  scope: RecordScope,
  standard: string,
  extra: List | undefined,
  presets: Presets,
) => {
  const biomeRules: Areas = Object.create(null),
    settlementKindRules: Areas = Object.create(null);
  const weatherRules: Record<string, string> = Object.create(null);
  const selections: { file: string; name: string; kind: Kind; ids: readonly string[] }[] = [];
  const lists = scope.records.all('ambience_rules').filter((row) => row.file === standard);
  if (extra && extra.file !== standard) lists.push(extra);
  for (const selection of lists.flatMap((row) =>
    row.value.rules.map((ref, i) => ({
      ...resolveRule(scope, row, ref, presets),
      name: row.id + '.rules[' + i + ']',
    })),
  )) {
    const { kind, preset, stageMask, ids } = selection;
    selections.push(selection);
    for (const key of ids) {
      if (kind === 'weather') weatherRules[key] = preset;
      else addArea(kind === 'biome' ? biomeRules : settlementKindRules, key, preset, stageMask);
    }
  }
  return { biomeRules, settlementKindRules, weatherRules, selections };
};

export const unmatchedAmbienceRules = (
  ambient: Pick<ReturnType<typeof bindAmbienceRules>, 'selections'>,
  world: WorldProduct,
) => {
  const present = {
    biome: new Set<string>(
      [...new Set(world.heightfield.biomes)].map((i) => world.heightfield.biomeProfiles[i]!.id),
    ),
    settlement: new Set<string>(world.settlements.flatMap((s) => s.theme?.tag ?? [])),
    weather: new Set(
      world.worldState.weatherPresets.filter((w) => w.precipIntensity > 0).map((w) => w.preset),
    ),
  };
  if (world.worldState.weatherPresets.some((w) => w.windSpeed > 0)) present.weather.add('wind');
  return ambient.selections
    .filter(({ kind, ids }) => !ids.some((id) => present[kind].has(id)))
    .map(({ name, kind, file }) => ({
      file,
      severity: 'warning' as const,
      code: 'ambience.unmatched',
      message: name + ' matches no ' + kind + ' in ' + world.id,
    }));
};
export interface AmbienceLayerSpec extends WorldAmbienceLayerWire {
  readonly moduleSpecifier: string;
  readonly voice: string;
}

export interface AmbiencePresetSpec {
  readonly id: AmbiencePresetId;
  readonly layers: readonly AmbienceLayerSpec[];
  /** Union of all layer stage masks. */
  readonly stageMask: number;
}

export interface AmbiencePropRule {
  readonly preset: AmbiencePresetId;
  readonly offset: Vec3;
}

export interface AmbienceAreaRuleEntry {
  readonly preset: AmbiencePresetId;
  readonly stageMask: number;
}

export interface AmbienceWaterRule {
  readonly preset: AmbiencePresetId;
  readonly shape: AmbienceEmitterShape;
  readonly minFlow: number;
}

export interface AmbienceWaterRuleSet {
  readonly riverHighFlow: AmbienceWaterRule;
  readonly riverLowFlow: AmbienceWaterRule;
  readonly waterfall: AmbienceWaterRule;
  readonly lake: AmbienceWaterRule;
  readonly oceanShore: AmbienceWaterRule;
}

export interface ResolvedWorldAmbience {
  readonly layout: Extract<TypedDesign, { schema: 'sound_layout' }>['value'];
  readonly selections: ReturnType<typeof bindAmbienceRules>['selections'];
  readonly imports: Readonly<Record<string, string>>;
  readonly presets: Readonly<Record<AmbiencePresetId, AmbiencePresetSpec>>;
  readonly propRules: Readonly<Record<string, readonly AmbiencePropRule[]>>;
  readonly lightPresets: Readonly<Record<string, AmbiencePresetId>>;
  readonly structureSpaceRules: Readonly<Partial<Record<AmbienceAcousticSpace, AmbiencePresetId>>>;
  readonly biomeRules: Readonly<Record<string, readonly AmbienceAreaRuleEntry[]>>;
  readonly areaKindRules: Readonly<Record<string, readonly AmbienceAreaRuleEntry[]>>;
  readonly settlementKindRules: Readonly<Record<string, readonly AmbienceAreaRuleEntry[]>>;
  readonly waterRules: AmbienceWaterRuleSet;
  readonly weatherRules: Readonly<Record<string, AmbiencePresetId>>;
}

const isAmbienceSpace = (value: string): value is AmbienceAcousticSpace =>
  (AMBIENCE_ACOUSTIC_SPACES as readonly string[]).includes(value);

const isAmbienceShape = (value: string): value is AmbienceEmitterShape =>
  (AMBIENCE_EMITTER_SHAPES as readonly string[]).includes(value);

const readImports = (
  statements: readonly AshfoxStatement[],
  file: string,
): Readonly<Record<string, string>> => {
  const aliases = new Set<string>();
  const out: Record<string, string> = Object.create(null);
  for (const stmt of statements) {
    if (stmt.kind !== 'import') continue;
    if (!isVirtualLibrarySpecifier(stmt.path) || stmt.path.split('/')[1] !== 'sound') {
      failWorld(file, stmt.span, 'standard sound import specifier', stmt.path);
    }
    registerImportAlias(aliases, stmt, file, failWorld);
    out[stmt.alias] = stmt.path;
  }
  return Object.freeze(out);
};

type Preset = Extract<TypedDesign, { schema: 'ambience_preset' }>['value'];

const resolveLayer = (
  layer: Preset['layers'][number],
  imports: Readonly<Record<string, string>>,
  file: string,
  name: string,
): AmbienceLayerSpec => {
  const {
    sound,
    gain,
    radius: [innerRadius, outerRadius],
    weather: [rainCoupling, windCoupling],
    interval: intervalS,
    stages,
  } = layer;
  const [alias, voice] = sound.split('.');
  if (innerRadius <= 0 || innerRadius >= outerRadius)
    failWorld(file, ZERO_SPAN, name + ' increasing positive radii', String(layer.radius));
  if (rainCoupling < 0 || windCoupling < 0)
    failWorld(file, ZERO_SPAN, name + ' nonnegative weather', String(layer.weather));
  if (intervalS && (intervalS[0] <= 0 || intervalS[0] >= intervalS[1]))
    failWorld(file, ZERO_SPAN, name + ' increasing positive interval', String(intervalS));
  if (!stages.length) failWorld(file, ZERO_SPAN, name + ' nonempty stages', '[]');
  const stageMask = attachments.stageMaskFor(stages, file, name, ZERO_SPAN);
  return Object.freeze({
    moduleSpecifier: imports[alias!]!,
    voice: voice!,
    sound: `ambience/${alias}/${voice}`,
    gain,
    innerRadius,
    outerRadius,
    stageMask,
    rainCoupling,
    windCoupling,
    ...(intervalS ? { intervalS } : {}),
  });
};

const parsePresetDesign = (
  name: string,
  design: Extract<TypedDesign, { schema: 'ambience_preset' }>,
  imports: Readonly<Record<string, string>>,
  file: string,
): AmbiencePresetSpec => {
  const id = presetLabel(name);
  const layers = Object.freeze(
    design.value.layers.map((layer) => resolveLayer(layer, imports, file, name)),
  );
  if (!layers.length) failWorld(file, ZERO_SPAN, name + '.layers non-empty', '[]');
  const stageMask = layers.reduce((mask, layer) => mask | layer.stageMask, 0);
  return Object.freeze({ id, layers, stageMask });
};

const parseStructureRules = (fields: ReadonlyMap<string, AshfoxExpr>, file: string) => {
  const structureSpaceRules: Partial<Record<AmbienceAcousticSpace, AmbiencePresetId>> = {};
  const lightPresets: Record<string, AmbiencePresetId> = Object.create(null);
  for (const [key, expr] of fields) {
    const preset = attachments.readStr(fields, key, file, 'structures attachments');
    if (key.startsWith('light_')) lightPresets[key.slice('light_'.length)] = preset;
    else if (key.startsWith('space_')) {
      const space = key.slice('space_'.length);
      if (!isAmbienceSpace(space)) failWorld(file, expr.span, 'AcousticSpace', space);
      structureSpaceRules[space as AmbienceAcousticSpace] = preset as AmbiencePresetId;
    } else {
      failWorld(file, expr.span, 'StructureRules key light_* or space_*', key);
    }
  }
  return {
    lightPresets: Object.freeze(lightPresets),
    structureSpaceRules: Object.freeze(structureSpaceRules),
  };
};

const parseAreaList = (
  raw: string,
  file: string,
  label: string,
  span: SourceSpan,
): readonly AmbienceAreaRuleEntry[] => {
  // Each AreaRules key owns one region and geometry. Only stages vary within a preset.
  const masks = new Map<AmbiencePresetId, number>();
  for (const item of raw.split('|')) {
    const { preset, parts } = attachments.ruleComponents(item.trim(), 2, file, span, label);
    const stages = parts[1]!.split(',').map((stage) => stage.trim());
    masks.set(
      preset,
      (masks.get(preset) ?? 0) | attachments.stageMaskFor(stages, file, label, span),
    );
  }
  return Object.freeze(
    Array.from(masks, ([preset, stageMask]) => Object.freeze({ preset, stageMask })),
  );
};

const parseAmbienceAreaRules = (fields: ReadonlyMap<string, AshfoxExpr>, file: string) => {
  const areaKindRules: Record<string, readonly AmbienceAreaRuleEntry[]> = {};
  for (const [key, expr] of fields) {
    const entries = parseAreaList(
      attachments.readStr(fields, key, file, 'areas attachments'),
      file,
      `AreaRules.${key}`,
      expr.span,
    );
    if (!key.startsWith('area_')) failWorld(file, expr.span, 'AreaRules key area_*', key);
    areaKindRules[key.slice('area_'.length)] = entries;
  }
  return Object.freeze(areaKindRules);
};

const parseWaterRule = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  key: string,
  file: string,
): AmbienceWaterRule => {
  const raw = attachments.readStr(fields, key, file, 'water attachments');
  const span = fields.get(key)!.span;
  const label = 'WaterRules.' + key;
  const { preset, parts } = attachments.ruleComponents(raw, 3, file, span, label);
  const shape = parts[1]!;
  const minFlow = Number(parts[2]);
  if (!isAmbienceShape(shape) || !Number.isFinite(minFlow) || minFlow < 0)
    return failWorld(file, span, label + ' "<preset>:<shape>:<minFlow>"', raw);
  return Object.freeze({ preset, shape, minFlow });
};

const parseWaterRules = (
  fields: ReadonlyMap<string, AshfoxExpr>,
  file: string,
): AmbienceWaterRuleSet => {
  const remaining = new Map(fields);
  const take = (key: string) => {
    const rule = parseWaterRule(remaining, key, file);
    remaining.delete(key);
    return rule;
  };
  const rules = Object.freeze({
    riverHighFlow: take('river_high_flow'),
    riverLowFlow: take('river_low_flow'),
    waterfall: take('waterfall'),
    lake: take('lake'),
    oceanShore: take('ocean_shore'),
  });
  for (const [key, expr] of remaining) failWorld(file, expr.span, 'known WaterRules field', key);
  return rules;
};

const parseAmbienceModule = (
  scope: RecordScope,
  modulePath: string,
  extra?: import('../../project/stdlib/records').RecordEntry<'ambience_rules'>,
): ResolvedWorldAmbience => {
  const unit = scope.module(modulePath);
  if (!unit) return failWorld(modulePath, ZERO_SPAN, 'module with typed presets', 'missing');
  const imports = readImports(unit.statements, modulePath);
  const { designs } = unit;
  const presets: Record<string, AmbiencePresetSpec> = Object.create(null);
  const sources = new Map([[modulePath, imports]]);
  for (const row of scope.records.all('ambience_preset')) {
    const voices =
      sources.get(row.file) ?? readImports(scope.module(row.file)!.statements, row.file);
    sources.set(row.file, voices);
    const preset = parsePresetDesign(row.id, row, voices, row.file);
    if (Object.hasOwn(presets, preset.id))
      failWorld(
        row.file,
        scope.module(row.file)!.spans.get(row.id)!,
        'unique ambience preset label',
        preset.id,
      );
    presets[preset.id] = preset;
  }
  const layout = attachments.attachmentLayout(scope.records.all('sound_layout'), modulePath);
  for (const rule of layout.buildings)
    if (!Object.hasOwn(presets, rule.preset))
      failWorld(modulePath, ZERO_SPAN, 'building sound preset', rule.preset);
  const rules = attachments.attachmentFields(designs, modulePath, presets);
  const structure = parseStructureRules(rules(layout.structures), modulePath);
  const area = parseAmbienceAreaRules(rules(layout.areas), modulePath);
  return Object.freeze({
    imports,
    presets: Object.freeze(presets),
    propRules: attachments.propAttachments(scope.records, rules(layout.props), modulePath),
    ...structure,
    layout,
    areaKindRules: area,
    ...bindAmbienceRules(scope, modulePath, extra, presets),
    waterRules: parseWaterRules(rules(layout.water), modulePath),
  });
};

export const resolveWorldAmbience = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  records?: RecordScope | Iterable<string>,
  ruleList?: string,
): {
  readonly ambience: ResolvedWorldAmbience;
  readonly modulePath: string;
} => {
  const { scope, modulePath } = presetScope('ambience', entryPath, readSource, records);
  const rules = ruleList
    ? scope.records.get('ambience_rules', { file: entryPath, id: ruleList })
    : undefined;
  return { ambience: parseAmbienceModule(scope, modulePath, rules), modulePath };
};
export interface AmbienceCompiledSound {
  /** Game-manifest `kind: 'sound'` asset id (e.g. `ambience/nature/river_current`). */
  readonly id: string;
  readonly sounds: readonly SoundProduct[];
}

interface LayerSoundTarget {
  readonly id: string;
  readonly moduleSpecifier: string;
  readonly voice: string;
  readonly loop: boolean;
}

const isReverbSpace = (value: string): value is AmbienceReverbSpace =>
  (AMBIENCE_REVERB_SPACES as readonly string[]).includes(value);

/** Canonical game-manifest asset id for a compiled enclosure reverb impulse response. */
export const ambienceReverbAssetId = (space: AmbienceReverbSpace): string =>
  `ambience/reverb/${space}`;

const collectLayerTargets = (
  ambience: WorldAmbienceWire,
  resolved: ResolvedWorldAmbience,
): readonly LayerSoundTarget[] => {
  const byId = new Map<string, LayerSoundTarget>();
  for (const presetId of Object.keys(ambience.presets).sort(compareText)) {
    const spec = resolved.presets[presetId as AmbiencePresetId];
    const wire = ambience.presets[presetId as AmbiencePresetId];
    if (!spec || !wire || wire.layers.length !== spec.layers.length) {
      throw new Error(`Ambience preset "${presetId}" does not match its source`);
    }
    for (const [index, layer] of spec.layers.entries()) {
      if (wire.layers[index]?.sound !== layer.sound) {
        throw new Error(
          `Unresolved ambience sound "${wire.layers[index]?.sound}" in "${presetId}"`,
        );
      }
      const existing = byId.get(layer.sound);
      const isLoop = layer.intervalS === undefined;
      if (!existing || (isLoop && !existing.loop)) {
        byId.set(layer.sound, {
          id: layer.sound,
          moduleSpecifier: layer.moduleSpecifier,
          voice: layer.voice,
          loop: isLoop,
        });
      }
    }
  }
  return [...byId.values()].sort((a, b) => compareText(a.id, b.id));
};

const synthAmbienceSoundSource = (target: LayerSoundTarget): string => {
  const hash = (fnv1a32(target.id) >>> 0).toString(36).slice(0, 6);
  const stem = target.voice.toLowerCase().slice(0, 20);
  const unitId = `amb_${stem}_${hash}`;
  const seed = (fnv1a32(target.id) % 899_999) + 1001;
  const duration = target.loop ? '3.2s' : '1.5s';
  const stepDur = target.loop ? '3.05s' : '1.35s';
  const loopDecl = target.loop ? '\n  loop { at = 0.35s..2.75s; xfade = 80ms; }' : '';
  const baseVar = (seed % 900) + 17;
  const bodyGain = target.loop
    ? 'gain = smooth(0: 0.68 -> 0.5: 0.78 -> 1: 0.68);'
    : 'gain { env = ad; attack = 6ms; peak = 0.48; curve = exp; }';
  const airGain = target.loop
    ? 'gain = smooth(0: 0.28 -> 0.5: 0.36 -> 1: 0.28);'
    : 'gain { env = ad; attack = 6ms; peak = 0.78; curve = exp; }';
  return [
    'ashfox 1',
    `sound ${unitId} {`,
    `  import "${target.moduleSpecifier}" as src;`,
    '  profile = ambient;',
    `  duration = ${duration};`,
    '  channels = 2;',
    `  seed = ${seed};`,
    '  space { preset = courtyard; mix = 14%; }',
    '  voice env_body : noise {',
    '    color = pink;',
    '    highpass = 75hz;',
    '    lowpass = 1200hz;',
    '    eq { low = (180hz, 3db); }',
    '    drift { target = pan; depth = 22%; rate = 0.24hz; }',
    `    ${bodyGain}`,
    '  }',
    '  voice env_air : noise {',
    '    color = white;',
    '    filter : bandpass { cutoff = 5000hz; q = 1.6; }',
    '    highpass = 3400hz;',
    '    lowpass = 6200hz;',
    '    drift { target = pan; depth = 28%; rate = 0.31hz; }',
    `    ${airGain}`,
    '  }',
    '  seq main {',
    '    start = 0ms;',
    `    step main_voice { voice = src.${target.voice}; at = 0ms; duration = ${stepDur}; vary_gain = 90%..110%; }`,
    `    step body_bed { voice = env_body; at = 0ms; duration = ${stepDur}; gain = 0.9; vary_gain = 92%..108%; }`,
    `    step air_bed { voice = env_air; at = 0ms; duration = ${stepDur}; gain = 0.95; vary_gain = 92%..108%; }`,
    '  }',
    `  variants { base = ${baseVar}; alternate = ${baseVar + 1}; }${loopDecl}`,
    '  master { target = -14lufs; peak = -1.5db; warmth = 18%; air = 18%; glue = 18%; limit = true; }',
    '}',
  ].join('\n');
};

const compileLayerSound = (
  target: LayerSoundTarget,
  files: Map<string, DirectoryFile>,
): AmbienceCompiledSound => {
  const entryPath = `assets/sounds/${target.id.split('/').join('_')}.ashfox`;
  const source = synthAmbienceSoundSource(target);
  const previous = files.get(entryPath);
  files.set(entryPath, { path: entryPath, source });
  const prepared = prepareDirectorySound(files, entryPath);
  if (previous) files.set(entryPath, previous);
  else files.delete(entryPath);
  const compiled = compilePreparedSound(prepared, entryPath);
  return Object.freeze({ id: target.id, sounds: compiled.sounds });
};

/**
 * Compiles every std sound module voice referenced by `ambience.presets` and every reverb IR
 * referenced by `ambience.reverb` deterministically through `@ashfox/audio-core`.
 */
export const compileAmbienceSoundAssets = (
  ambience: WorldAmbienceWire,
  resolved: ResolvedWorldAmbience,
  sourceFiles: DirectoryFileIndex,
): readonly AmbienceCompiledSound[] => {
  const files = new Map(sourceFiles);
  const out: AmbienceCompiledSound[] = collectLayerTargets(ambience, resolved).map((target) =>
    compileLayerSound(target, files),
  );
  for (const [space, assetId] of Object.entries(ambience.reverb ?? {}).sort(([a], [b]) =>
    compareText(a, b),
  )) {
    if (!assetId || !isReverbSpace(space)) continue;
    out.push(
      Object.freeze({ id: assetId, sounds: Object.freeze([renderSpaceImpulseResponse(space)]) }),
    );
  }
  out.sort((a, b) => compareText(a.id, b.id));
  return Object.freeze(out);
};

/** Strips compiler-only module metadata from a resolved layer for the closed wire manifest. */
export const projectAmbienceLayerWire = (layer: AmbienceLayerSpec) => ({
  sound: layer.sound,
  gain: layer.gain,
  innerRadius: layer.innerRadius,
  outerRadius: layer.outerRadius,
  stageMask: layer.stageMask,
  rainCoupling: layer.rainCoupling,
  windCoupling: layer.windCoupling,
  ...(layer.intervalS ? { intervalS: layer.intervalS } : {}),
});
type Rgb = readonly [number, number, number];

type TimeStage = WorldTimeStageSpec['stage'];

const byteHex = (v: number): string =>
  Math.max(0, Math.min(255, Math.round(v)))
    .toString(16)
    .padStart(2, '0');

const rgbHex = (rgb: Rgb): string => `#${byteHex(rgb[0])}${byteHex(rgb[1])}${byteHex(rgb[2])}`;

const wrapDeg = (deg: number): number => round2(((deg % 360) + 360) % 360);

const roundDensity = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Canonical diurnal cycle: each stage's own sun, sky, fog and ambient. A world's look replaces
 * its anchor stage; the other stages are offset from these by the authored sun and fog.
 */
const CANONICAL_STAGES: Readonly<Record<TimeStage, Omit<WorldTimeStageSpec, 'stage'>>> = {
  dawn: {
    sunElevationDeg: 10,
    sunAzimuthDeg: 95,
    skyColor: '#6f87b2',
    horizonColor: '#f2b88a',
    fogColor: '#dfb89c',
    fogDensity: 0.0024,
    ambientRgb: [0.68, 0.62, 0.72],
  },
  noon: {
    sunElevationDeg: 52,
    sunAzimuthDeg: 210,
    skyColor: '#4880ca',
    horizonColor: '#cfe4f7',
    fogColor: '#cfe4f7',
    fogDensity: 0.0012,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  golden_hour: {
    sunElevationDeg: 22,
    sunAzimuthDeg: 235,
    skyColor: '#485c8c',
    horizonColor: '#ffc280',
    fogColor: '#e8c49e',
    fogDensity: 0.0022,
    ambientRgb: [0.82, 0.72, 0.62],
  },
  night: {
    sunElevationDeg: -14,
    sunAzimuthDeg: 315,
    skyColor: '#12182b',
    horizonColor: '#243052',
    fogColor: '#1d2642',
    fogDensity: 0.0028,
    ambientRgb: [0.24, 0.3, 0.46],
  },
};

/** The anchor stage a look describes: its sun, sky, fog and ambient. */
const lookStage = (stage: TimeStage, look: ResolvedLook): WorldTimeStageSpec => ({
  stage,
  sunElevationDeg: look.sun.elevationDeg,
  sunAzimuthDeg: wrapDeg(look.sun.azimuthDeg),
  skyColor: rgbHex(look.sky.zenithRgb),
  horizonColor: rgbHex(look.sky.horizonRgb),
  fogColor: look.fog.color,
  fogDensity: look.fog.density,
  ambientRgb: look.bounce.ambientRgb,
});

/**
 * Urban non-anchor atmospheric perspective defaults: crisp daytime sky-haze and deep-indigo
 * city-glow night horizon so distant coarse LOD towers soften cleanly into aerial scatter.
 */
const URBAN_STAGE_OVERRIDES: Readonly<
  Partial<
    Record<
      TimeStage,
      Pick<
        WorldTimeStageSpec,
        'skyColor' | 'horizonColor' | 'fogColor' | 'fogDensity' | 'ambientRgb'
      >
    >
  >
> = {
  noon: {
    skyColor: '#4c84cc',
    horizonColor: '#c4daf0',
    fogColor: '#bed3e8',
    fogDensity: 0.0022,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  night: {
    skyColor: '#0e1428',
    horizonColor: '#262f59',
    fogColor: '#1d2547',
    fogDensity: 0.0034,
    ambientRgb: [0.26, 0.31, 0.5],
  },
};

/**
 * Derives the runtime time stages from the resolved look: the look's anchor stage carries the
 * look's sun, fog and sky; the other canonical stages keep their elevation and look, rotated by
 * the look's sun azimuth and scaled by its fog density relative to the canonical anchor stage.
 */
export const deriveTimeStages = (
  look: ResolvedLook,
  urban = false,
): readonly WorldTimeStageSpec[] => {
  const anchor = CANONICAL_STAGES[look.anchorStage];
  const azDelta = look.sun.azimuthDeg - anchor.sunAzimuthDeg;
  const fogScale = look.fog.density / anchor.fogDensity;
  return WORLD_TIME_STAGES.map((stage) => {
    if (stage === look.anchorStage) return lookStage(stage, look);
    const s = CANONICAL_STAGES[stage];
    const base = {
      stage,
      ...s,
      sunAzimuthDeg: wrapDeg(s.sunAzimuthDeg + azDelta),
      fogDensity: roundDensity(s.fogDensity * fogScale),
    };
    const urbanLook = urban ? URBAN_STAGE_OVERRIDES[stage] : undefined;
    if (!urbanLook) return base;
    return {
      ...base,
      skyColor: urbanLook.skyColor,
      horizonColor: urbanLook.horizonColor,
      fogColor: urbanLook.fogColor,
      fogDensity: Math.max(base.fogDensity, urbanLook.fogDensity),
      ambientRgb: urbanLook.ambientRgb,
    };
  });
};
type Effects = Readonly<Record<string, { readonly requiresRadius: boolean }>>;

const response = (scope: RecordScope, row: RecordEntry<'weather_preset'>, effects: Effects) => {
  const { file, value: v, id } = row;
  const unit = scope.module(file)!;
  const stmt = unit.statements.find((s) => s.kind === 'export' && s.declaration.name === id);
  const resolve = (field: 'effect' | 'impact') => {
    const name = v[field];
    if (!name) return null;
    const effect = effects[name];
    if (
      Object.hasOwn(effects, name) &&
      effect &&
      !effect.requiresRadius &&
      v.precipitation !== 'none' &&
      (field === 'effect' || v.effect)
    )
      return name as AmbientVolumePreset;
    const assign =
      stmt?.kind === 'export' &&
      stmt.declaration.block.statements.find((s) => s.kind === 'assign' && s.path === field);
    return failWorld(
      file,
      assign && assign.kind === 'assign' ? assign.value.span : unit.spans.get(id)!,
      'volume effect for enabled precipitation',
      name,
    );
  };
  const climates = scope.records.all('climate_profile').map((r) => r.value.label);
  const profile = {
    preset: v.label,
    climates: v.climates.map(
      (name) =>
        climates.find((c) => c === name) ??
        failWorld(file, unit.spans.get(id)!, 'known climate', name, climates),
    ),
    fogMultiplier: v.fog,
    windSpeed: v.wind,
    precipIntensity: v.intensity,
    precipKind: v.precipitation,
    precipPreset: resolve('effect'),
  } satisfies WorldWeatherPresetSpec & { precipPreset: AmbientVolumePreset | null };
  const values = { impact: resolve('impact'), wetness: v.wetness, cloud: v.cloud };
  const defaults = weatherResponse(profile);
  const same =
    defaults &&
    defaults.impact === values.impact &&
    defaults.wetness === values.wetness &&
    defaults.cloud === values.cloud;
  return { profile: same ? profile : { ...profile, response: values }, ...values };
};

const resolveWeather = (scope: RecordScope, effects: Effects, standard: string) => {
  const profiles = new Map<string, ReturnType<typeof response>>();
  for (const row of orderedRecords(scope, scope.records.all('weather_preset'), standard)) {
    const data = response(scope, row, effects);
    const key = data.profile.preset;
    if (profiles.has(key))
      failWorld(row.file, scope.module(row.file)!.spans.get(row.id)!, 'unique weather label', key);
    profiles.set(key, data);
  }
  return profiles;
};
