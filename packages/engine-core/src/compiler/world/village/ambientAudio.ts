import { compareText, round2 } from '@ashfox/internal-contracts';
import { tagMatcher } from '../../assets/tagQuery';
import {
  AMBIENCE_REVERB_SPACES,
  type AmbiencePresetId,
  type AmbienceReverbSpace,
  type WorldAmbienceBed,
  type WorldAmbienceEmitter,
  type WorldAmbiencePresetWire,
  type WorldAmbienceWire,
} from '../../../../../../packages/library/sdk/spec/ambience';
import type { Vec3 } from '../../../model/identity';
import { ambienceReverbAssetId } from '../ambienceAssets';
import { projectAmbienceLayerWire } from '../ambienceDesign';
import type { AmbienceWaterRule, ResolvedWorldAmbience } from '../ambienceDesign';
import {
  type WorldCompiledCave,
  type WorldCompiledPoi,
  type WorldCompiledSettlement,
  type WorldHeightfield,
  type WorldRiver,
  type WorldScatterInstance,
  type WorldWaterfall,
} from '../contract';
import type { WorldWeatherPresetSpec } from '../weather';
import { placementWorldPoint } from '../footprint';
import {
  collectBiomeAndHighlandBeds,
  collectBoulevardBeds,
  collectSettlementBeds,
  collectWeatherBeds,
} from './ambientBeds';
import {
  collectAmbienceEnclosures,
  enclosureIndexAt,
  type EnclosureIndex,
} from './ambientEnclosures';
import {
  capEmittersPerChunk,
  compareByPresetAnchor,
  forEachScatterPose,
  propOffsetWorld,
  roundPoint,
  type LitBuilding,
  type PropPose,
} from './ambientShared';
import type { BoulevardSection } from './boulevard/contract';
import type { WorldAnimal } from './lifeTypes';
import { collectShorePaths, type ShoreMasks } from './shorePaths';

export interface AmbienceCollectInput {
  readonly ambience: ResolvedWorldAmbience;
  readonly heightfield: WorldHeightfield;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly boulevards: readonly BoulevardSection[];
  readonly buildingsBySettlement: ReadonlyMap<string, readonly LitBuilding[]>;
  readonly pois: readonly WorldCompiledPoi[];
  readonly scatters: readonly WorldScatterInstance[];
  readonly rivers: readonly WorldRiver[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly shoreMasks: ShoreMasks;
  readonly caves: readonly WorldCompiledCave[];
  readonly animals: readonly WorldAnimal[];
  readonly weatherPresets: readonly WorldWeatherPresetSpec[];
}

const RIVER_SAMPLE_STEP_M = 16;
const MAX_AUDIO_EMITTERS_PER_CHUNK = 24;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

const simplifyRiver = (points: readonly Vec3[]): readonly Vec3[] => {
  const out = [roundPoint(points[0]!)];
  let last = points[0]!;
  for (const pt of points.slice(1, -1)) {
    if (Math.hypot(pt[0] - last[0], pt[2] - last[2]) < RIVER_SAMPLE_STEP_M) continue;
    out.push(roundPoint(pt));
    last = pt;
  }
  out.push(roundPoint(points[points.length - 1]!));
  return out;
};

const emitWaterPath = (
  rule: AmbienceWaterRule,
  ambience: ResolvedWorldAmbience,
  points: readonly Vec3[],
  seed: string,
  gainScale: number,
  enclosure = -1,
): WorldAmbienceEmitter => {
  const base = {
    preset: rule.preset,
    gainScale,
    seed,
    stageMask: ambience.presets[rule.preset].stageMask,
    enclosure,
  };
  if (rule.shape === 'polyline') return { ...base, shape: 'polyline', points };
  if (rule.shape === 'box') {
    const min: [number, number, number] = [...points[0]!];
    const max: [number, number, number] = [...min];
    for (const p of points) {
      for (const a of [0, 1, 2] as const) {
        min[a] = Math.min(min[a], p[a]);
        max[a] = Math.max(max[a], p[a]);
      }
    }
    return { ...base, shape: 'box', min, max };
  }
  return { ...base, shape: 'point', position: points[Math.floor(points.length / 2)]! };
};

const pushPropAudio = (
  prop: PropPose,
  key: string,
  enclosures: EnclosureIndex,
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  for (const rule of ambience.propRules[prop.asset] ?? []) {
    const position = propOffsetWorld(prop, rule.offset);
    out.push({
      preset: rule.preset,
      shape: 'point',
      position,
      gainScale: 1,
      seed: `prop_${key}_${rule.preset}`,
      stageMask: ambience.presets[rule.preset].stageMask,
      enclosure: enclosureIndexAt(enclosures, position),
    });
  }
};

const compareAudioEmitters = (a: WorldAmbienceEmitter, b: WorldAmbienceEmitter): number => {
  const pa = a.enclosure >= 0 ? 0 : a.shape === 'polyline' ? 1 : 2;
  const pb = b.enclosure >= 0 ? 0 : b.shape === 'polyline' ? 1 : 2;
  return pa !== pb ? pa - pb : compareByPresetAnchor(a, b);
};

const pushWaterAudio = (
  input: AmbienceCollectInput,
  spatial: EnclosureIndex,
  out: WorldAmbienceEmitter[],
): void => {
  const { ambience, heightfield } = input;
  const { riverHighFlow, riverLowFlow, waterfall } = ambience.waterRules;
  for (const river of input.rivers) {
    if (river.points.length < 2) continue;
    const rule = river.maxFlow >= riverHighFlow.minFlow ? riverHighFlow : riverLowFlow;
    const pts = rule.shape === 'polyline' ? simplifyRiver(river.points) : river.points;
    out.push(
      emitWaterPath(
        rule,
        ambience,
        pts,
        `water_river_${river.id}`,
        round2(clamp(0.75 + river.width * 0.05, 0.75, 1.45)),
      ),
    );
  }
  for (const wf of input.waterfalls) {
    const gain = round2(clamp(0.85 + wf.drop * 0.05, 0.85, 1.75));
    const seed = `water_waterfall_${wf.id}`;
    if (waterfall.shape !== 'point') {
      out.push(
        emitWaterPath(waterfall, ambience, [roundPoint(wf.top), roundPoint(wf.bottom)], seed, gain),
      );
      continue;
    }
    const position = roundPoint([
      (wf.top[0] + wf.bottom[0]) * 0.5,
      wf.bottom[1] + Math.min(2, wf.drop * 0.35),
      (wf.top[2] + wf.bottom[2]) * 0.5,
    ]);
    out.push({
      preset: waterfall.preset,
      shape: 'point',
      position,
      gainScale: gain,
      seed,
      stageMask: ambience.presets[waterfall.preset].stageMask,
      enclosure: enclosureIndexAt(spatial, position),
    });
  }
  for (const { kind, points, seed } of collectShorePaths(heightfield, input.shoreMasks)) {
    out.push(emitWaterPath(ambience.waterRules[kind], ambience, points, seed, 1));
  }
};

const pushBuildingAudio = (
  s: WorldCompiledSettlement,
  b: LitBuilding,
  collected: ReturnType<typeof collectAmbienceEnclosures>,
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const first = collected.firstByBuilding.get(`${s.name}/${b.placement.alias}`) ?? -1;
  const room = collected.enclosures[first];
  const sound = ambience.layout.buildings.find((r) =>
    tagMatcher(r.query)(b.placement.building?.tags ?? []),
  );
  const fire = b.lights.find((l) => ambience.lightPresets[l.kind]);
  const emitHearth = fire && !sound?.exclusive && ambience.lightPresets[fire.kind];
  if (!sound?.preset && !emitHearth) return;
  const anchor: Vec3 = fire
    ? placementWorldPoint(b.placement, fire.position)
    : room
      ? [
          (room.min[0] + room.max[0]) * 0.5,
          (room.min[1] + room.max[1]) * 0.5,
          (room.min[2] + room.max[2]) * 0.5,
        ]
      : placementWorldPoint(b.placement, [0, 1.6, 0]);
  const enc = enclosureIndexAt(collected.spatial, anchor);
  const enclosure = enc >= 0 ? enc : first;
  if (sound?.preset) {
    out.push({
      preset: sound.preset,
      shape: 'point',
      position: anchor,
      gainScale: 1,
      seed: `role_${s.name}_${b.placement.alias}_${sound.preset}`,
      stageMask: ambience.presets[sound.preset].stageMask,
      enclosure,
    });
  }
  if (emitHearth) {
    out.push({
      preset: emitHearth,
      shape: 'point',
      position: anchor,
      gainScale: 1,
      seed: `hearth_${s.name}_${b.placement.alias}`,
      stageMask: ambience.presets[emitHearth].stageMask,
      enclosure,
    });
  }
};

/**
 * Collects the closed declarative `WorldAmbienceWire` section from resolved `std/core/ambience`
 * presets/rules, compiled structure rooms, hydrology, settlements, props, and weather.
 */
export const collectAudioAmbience = (input: AmbienceCollectInput): WorldAmbienceWire => {
  const { ambience, heightfield, settlements, buildingsBySettlement } = input;
  const collected = collectAmbienceEnclosures(settlements, buildingsBySettlement, input.caves);
  const { spatial } = collected;
  const emitters: WorldAmbienceEmitter[] = [];
  pushWaterAudio(input, spatial, emitters);

  for (const [index, room] of collected.enclosures.entries()) {
    const tonePreset = ambience.structureSpaceRules[room.space];
    if (!tonePreset) continue;
    emitters.push({
      preset: tonePreset,
      shape: 'box',
      min: room.min,
      max: room.max,
      gainScale: 1,
      seed: `room_${room.id}`,
      stageMask: ambience.presets[tonePreset].stageMask,
      enclosure: index,
    });
  }
  for (const s of settlements) {
    for (const b of buildingsBySettlement.get(s.name) ?? []) {
      pushBuildingAudio(s, b, collected, ambience, emitters);
    }
    for (const prop of s.village?.props ?? []) {
      pushPropAudio(prop, `${s.name}_${prop.id}`, spatial, ambience, emitters);
    }
  }
  for (const poi of input.pois) pushPropAudio(poi, `poi_${poi.name}`, spatial, ambience, emitters);
  forEachScatterPose(input.scatters, (prop, key) => {
    if (ambience.propRules[prop.asset]) pushPropAudio(prop, key, spatial, ambience, emitters);
  });

  const farmRules = ambience.areaKindRules.farmyard ?? [];
  if (farmRules.length) {
    const byYard = new Map<string, Vec3[]>();
    for (const a of input.animals) {
      const key = `${a.settlement}/${a.yard}`;
      const list = byYard.get(key) ?? [];
      list.push(a.loops[0]!.points[0]!);
      byYard.set(key, list);
    }
    for (const [key, pts] of byYard) {
      const mean = (axis: 0 | 1 | 2) => pts.reduce((acc, p) => acc + p[axis], 0) / pts.length;
      const position = roundPoint([mean(0), mean(1) + 0.5, mean(2)]);
      for (const { preset, stageMask } of farmRules) {
        emitters.push({
          preset,
          stageMask,
          position,
          shape: 'point',
          gainScale: 1,
          seed: `farm_${key}_${preset}`,
          enclosure: -1,
        });
      }
    }
  }

  emitters.sort(compareAudioEmitters);
  const cappedEmitters = capEmittersPerChunk(
    heightfield,
    emitters,
    MAX_AUDIO_EMITTERS_PER_CHUNK,
    (e) => e.enclosure >= 0 || e.shape !== 'point',
  );

  const beds: WorldAmbienceBed[] = [];
  collectBiomeAndHighlandBeds(heightfield, ambience, spatial, beds);
  collectSettlementBeds(settlements, ambience, spatial, beds);
  collectBoulevardBeds(input.boulevards, ambience, spatial, beds);
  collectWeatherBeds(heightfield, input.weatherPresets, ambience, spatial, beds);
  beds.sort(
    (a, b) =>
      compareText(a.preset, b.preset) ||
      compareText(a.region, b.region) ||
      a.min[0] - b.min[0] ||
      a.min[2] - b.min[2] ||
      compareText(a.seed, b.seed),
  );

  const usedPresets = new Set<AmbiencePresetId>();
  for (const e of cappedEmitters) usedPresets.add(e.preset);
  for (const b of beds) usedPresets.add(b.preset);
  const presets: Record<AmbiencePresetId, WorldAmbiencePresetWire> = {};
  for (const id of [...usedPresets].sort(compareText)) {
    presets[id] = { layers: ambience.presets[id].layers.map(projectAmbienceLayerWire) };
  }

  const reverb: Partial<Record<AmbienceReverbSpace, string>> = {};
  for (const enc of collected.enclosures) {
    if ((AMBIENCE_REVERB_SPACES as readonly string[]).includes(enc.space)) {
      reverb[enc.space as AmbienceReverbSpace] = ambienceReverbAssetId(
        enc.space as AmbienceReverbSpace,
      );
    }
  }
  return {
    emitters: cappedEmitters,
    enclosures: collected.enclosures,
    beds,
    presets,
    ...(Object.keys(reverb).length ? { reverb } : {}),
  };
};
