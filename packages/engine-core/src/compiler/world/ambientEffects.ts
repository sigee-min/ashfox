/**
 * The ambient records that hold for a whole world: particle effects, what props and chimneys give
 * off, and the weather profiles.
 */
import {
  effectRules,
  weatherResponse,
  type AmbientPresetId,
  type WorldAmbientPreset,
  type WorldAmbientPresetMap,
} from '../../../../../packages/library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../../packages/library/sdk/spec/worldManifest';
import type { Vec3 } from '../../model/identity';
import { type RecordScope, type RecordEntry } from '../../project/stdlib/records';
import { failWorld } from '../../project/world/failure';
import { presetLabel } from '../look/resolve';
import * as attachments from './attachments';
import { presetScope, ZERO_SPAN } from './presetScope';
import { resolveWeather, orderedRecords, type WorldWeatherPresetSpec } from './weather';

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

export interface AmbientEffects {
  readonly presets: Readonly<Record<AmbientPresetId, AmbientPresetSpec>>;
  readonly propRules: Readonly<Record<string, readonly AmbientPropRule[]>>;
  readonly structureChimneyPreset: AmbientPresetId;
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

const parseAmbientEffects = (scope: RecordScope, modulePath: string): AmbientEffects => {
  const unit = scope.module(modulePath);
  if (!unit) return failWorld(modulePath, ZERO_SPAN, 'ambient records', 'missing');
  const presets: Record<AmbientPresetId, AmbientPresetSpec> = Object.create(null);
  for (const row of orderedRecords(scope, scope.records.all('ambient_effect'), modulePath)) {
    const effect = projectEffect(row);
    if (Object.hasOwn(presets, effect.id))
      failWorld(row.file, scope.module(row.file)!.spans.get(row.id)!, 'unique effect', effect.id);
    presets[effect.id] = effect;
  }
  const layout = attachments.attachmentLayout(scope.records.all('particle_layout'), modulePath);
  const rules = attachments.attachmentFields(unit.designs, modulePath);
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
  return Object.freeze({
    presets: Object.freeze(presets),
    propRules: attachments.propAttachments(scope.records, rules(layout.props), modulePath, presets),
    layout,
    structureChimneyPreset: chimneyPreset as AmbientPresetId,
    weather: resolveWeather(scope, presets, modulePath),
  });
};

export const resolveAmbientEffects = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
) => {
  const { scope, modulePath } = presetScope('ambient', entryPath, readSource, workspace);
  return { ambient: parseAmbientEffects(scope, modulePath), modulePath, scope };
};

/** Projects resolved authored preset fields for emitters and weather presets in a compiled world. */
export const pickWorldAmbientPresets = (
  ambient: AmbientEffects,
  emitters: readonly WorldAmbientEmitter[],
  weatherPresets: readonly (WorldWeatherPresetSpec & {
    readonly precipPreset: AmbientPresetId | null;
  })[] = [],
): WorldAmbientPresetMap => {
  const used = new Set<AmbientPresetId>(emitters.map((e) => e.preset));
  for (const w of weatherPresets) {
    if (w.precipIntensity <= 0 || !w.precipPreset) continue;
    used.add(w.precipPreset);
    const impact = weatherResponse(w)?.impact;
    if (impact) used.add(impact);
  }
  const out: Partial<Record<AmbientPresetId, WorldAmbientPreset>> = Object.create(null);
  for (const p of Object.values(ambient.presets)) {
    const { id } = p;
    if (!used.has(id)) continue;

    const rule = effectRules[id];
    const standard =
      rule?.motion?.initSpeedY === p.motion.initSpeedY &&
      rule.motion.spreadSpeed === p.motion.spreadSpeed &&
      rule.requiresRadius === p.requiresRadius &&
      rule.weather === p.weather;
    out[id] = {
      ...(standard
        ? {}
        : {
            ...p.motion,
            requiresRadius: p.requiresRadius,
            ...(p.weather && { condition: p.weather }),
          }),
      spawnRate: p.spawnRate,
      lifetime: p.lifetime,
      sizeStart: p.sizeStart,
      sizeEnd: p.sizeEnd,
      colorStart: p.colorStart,
      colorEnd: p.colorEnd,
      alphaStart: p.alphaStart,
      alphaEnd: p.alphaEnd,
      blend: p.blend,
      buoyancy: p.buoyancy,
      drag: p.drag,
      windCoupling: p.windCoupling,
      curlStrength: p.curlStrength,
      lit: p.lit,
      emissiveGain: p.emissiveGain,
      softFade: p.softFade,
      sprite: p.sprite,
    };
  }
  return out;
};
