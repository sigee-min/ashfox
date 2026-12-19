import { resolvePlants } from './flora/product';
import { resolveGrowth, type Growth } from './growth';
import { resolveDressingKits, type DressingKits } from './dressing/kits';
import { resolveFixtures, type FixtureCatalog } from './village/propCatalog';
import * as attachments from './attachments';
import { presetScope, ZERO_SPAN } from './presetScope';
import {
  type AmbientPresetId,
  type AmbientVolumePreset,
  type WorldAmbientPreset,
} from '../../../../../packages/library/sdk/spec/ambient';
import { type RecordScope, type RecordEntry } from '../../project/stdlib/records';
import { presetLabel } from '../look/resolve';
import { resolveWeather, orderedRecords } from './weather';
import type { Vec3 } from '../../model/identity';
import type { AshfoxExpr } from '../../project/program/syntax/blockAst';
import { failWorld } from '../../project/world/parseSpec';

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
      Array.from(weather, ([id, { profile, impact, wetness, cloud, puddleLevel, rippleRate }]) => {
        const { response: _ignored, ...base } = profile as typeof profile & { response?: unknown };
        return [id, { ...base, impact, wetness, cloud, puddleLevel, rippleRate }];
      }),
    ),
  };
};
