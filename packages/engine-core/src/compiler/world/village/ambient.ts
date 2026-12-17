import {
  effectRules,
  weatherResponse,
  type AmbientPresetId,
  type WorldAmbientPreset,
  type WorldAmbientPresetMap,
} from '../../../../../../packages/library/sdk/spec/ambient';
import type { ResolvedWorldAmbient } from '../ambientDesign';
import type { WorldLivingState } from '../contractWorldEnv';
import type { WorldAmbienceWire } from '../../../../../../packages/library/sdk/spec/ambience';
import type { WorldAmbientEmitter } from '../../../../../../packages/library/sdk/spec/worldManifest';
import { collectAudioAmbience, type AmbienceCollectInput } from './ambientAudio';
import type { LitBuilding } from './ambientShared';
import { collectVisualAmbientEmitters, type AmbientCollectContext } from './ambientVisual';

export type { AmbientCollectContext, AmbienceCollectInput, LitBuilding };

/** Collects deterministic, chunk-capped visual ambient VFX emitters from resolved rules. */
export const collectAmbientEmitters = (
  ctx: AmbientCollectContext,
): readonly WorldAmbientEmitter[] => collectVisualAmbientEmitters(ctx);

/** Collects deterministic, fail-closed world audio ambience emitters, enclosures, beds, and presets. */
export const collectWorldAmbience = (input: AmbienceCollectInput): WorldAmbienceWire =>
  collectAudioAmbience(input);

/** Projects resolved authored preset fields for emitters and weather presets in a compiled world. */
export const pickWorldAmbientPresets = (
  ambient: ResolvedWorldAmbient,
  emitters: readonly WorldAmbientEmitter[],
  weatherPresets: WorldLivingState['weatherPresets'] = [],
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
