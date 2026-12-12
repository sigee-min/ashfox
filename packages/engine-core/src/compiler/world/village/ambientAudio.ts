import { compareText } from '@ashfox/internal-contracts';
import {
  AMBIENCE_REVERB_SPACES,
  type AmbiencePresetId,
  type AmbienceReverbSpace,
  type WorldAmbienceBed,
  type WorldAmbienceEmitter,
  type WorldAmbienceEnclosure,
  type WorldAmbiencePresetWire,
  type WorldAmbienceWire,
} from '../../../../../../packages/library/sdk/spec/ambience';
import type { Vec3 } from '../../../model/identity';
import { ambienceReverbAssetId, projectAmbienceLayerWire } from '../ambienceAssets';
import type { ResolvedWorldAmbience } from '../ambienceDesign';
import {
  type WorldCompiledCave,
  type WorldCompiledPoi,
  type WorldCompiledSettlement,
  type WorldHeightfield,
  type WorldRiver,
  type WorldScatterInstance,
  type WorldWaterfall,
} from '../contract';
import type { WorldWeatherPresetSpec } from '../contractWorldEnv';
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
  type CollectedEnclosures,
} from './ambientEnclosures';
import { chunkKey, roundPoint, type LitBuilding } from './ambientShared';
import type { BoulevardSection } from './boulevard/contract';
import { collectWaterAmbienceEmitters } from './ambientWater';
import type { ShoreMasks } from './shorePaths';
import type { WorldAnimal } from './lifeTypes';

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

type PropPose = Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'> & {
  readonly stretchX?: number;
};

const MAX_AUDIO_EMITTERS_PER_CHUNK = 24;

const isReverbSpace = (space: string): space is AmbienceReverbSpace =>
  (AMBIENCE_REVERB_SPACES as readonly string[]).includes(space);

const pushPropAudio = (
  prop: PropPose,
  key: string,
  enclosures: readonly WorldAmbienceEnclosure[],
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  for (const rule of ambience.propRules[prop.asset] ?? []) {
    const [x, y, z] = rule.offset;
    const pos = roundPoint(
      placementWorldPoint(prop, [
        x * prop.scale * (prop.stretchX ?? 1),
        y * prop.scale,
        z * prop.scale,
      ]),
    );
    out.push({
      preset: rule.preset,
      shape: 'point',
      position: pos,
      gainScale: 1,
      seed: `prop_${key}_${rule.preset}`,
      stageMask: ambience.presets[rule.preset].stageMask,
      enclosure: enclosureIndexAt(enclosures, pos),
    });
  }
};

const collectPropAudio = (
  input: AmbienceCollectInput,
  enclosures: readonly WorldAmbienceEnclosure[],
  out: WorldAmbienceEmitter[],
): void => {
  for (const s of input.settlements) {
    for (const prop of s.village?.props ?? []) {
      pushPropAudio(prop, `${s.name}_${prop.id}`, enclosures, input.ambience, out);
    }
  }
  for (const poi of input.pois) {
    pushPropAudio(poi, `poi_${poi.name}`, enclosures, input.ambience, out);
  }
  input.scatters.forEach((prop, i) => {
    if (!input.ambience.propRules[prop.asset]) return;
    pushPropAudio(
      { ...prop, facingDeg: (prop.rotationY * 180) / Math.PI },
      `scatter_${prop.scatterName}_${i}`,
      enclosures,
      input.ambience,
      out,
    );
  });
};

const emitBuildingRoleAndHearth = (
  settlementName: string,
  b: LitBuilding,
  collected: CollectedEnclosures,
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const { enclosures, records } = collected;
  const buildingKey = `${settlementName}/${b.placement.alias}`;
  const firstRec = records.find((r) => r.buildingKey === buildingKey);
  const rolePreset = b.placement.role ? ambience.structureRoleRules[b.placement.role] : undefined;
  const fire = b.lights.find((l) => l.kind === 'hearth');
  if (rolePreset) {
    const anchor = roundPoint(
      fire
        ? placementWorldPoint(b.placement, fire.position)
        : firstRec
          ? [
              (firstRec.enclosure.min[0] + firstRec.enclosure.max[0]) * 0.5,
              (firstRec.enclosure.min[1] + firstRec.enclosure.max[1]) * 0.5,
              (firstRec.enclosure.min[2] + firstRec.enclosure.max[2]) * 0.5,
            ]
          : placementWorldPoint(b.placement, [0, 1.6, 0]),
    );
    const enc = enclosureIndexAt(enclosures, anchor);
    out.push({
      preset: rolePreset,
      shape: 'point',
      position: anchor,
      gainScale: 1,
      seed: `role_${settlementName}_${b.placement.alias}_${rolePreset}`,
      stageMask: ambience.presets[rolePreset].stageMask,
      enclosure: enc >= 0 ? enc : (firstRec?.index ?? -1),
    });
  }
  if (fire && b.placement.role !== 'forge') {
    const pos = roundPoint(placementWorldPoint(b.placement, fire.position));
    const enc = enclosureIndexAt(enclosures, pos);
    out.push({
      preset: 'hearth_fire',
      shape: 'point',
      position: pos,
      gainScale: 1,
      seed: `hearth_${settlementName}_${b.placement.alias}`,
      stageMask: ambience.presets.hearth_fire.stageMask,
      enclosure: enc >= 0 ? enc : (firstRec?.index ?? -1),
    });
  }
};

const collectRoomAndRoleAudio = (
  input: AmbienceCollectInput,
  collected: CollectedEnclosures,
  out: WorldAmbienceEmitter[],
): void => {
  const { ambience, settlements, buildingsBySettlement } = input;
  for (const rec of collected.records) {
    const tonePreset = ambience.structureSpaceRules[rec.enclosure.space];
    if (!tonePreset) continue;
    out.push({
      preset: tonePreset,
      shape: 'box',
      min: rec.enclosure.min,
      max: rec.enclosure.max,
      gainScale: 1,
      seed: `room_${rec.enclosure.id}`,
      stageMask: ambience.presets[tonePreset].stageMask,
      enclosure: rec.index,
    });
  }
  for (const s of settlements) {
    for (const b of buildingsBySettlement.get(s.name) ?? []) {
      emitBuildingRoleAndHearth(s.name, b, collected, ambience, out);
    }
  }
};

const collectFarmyardAudio = (
  animals: readonly WorldAnimal[],
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const rules = ambience.areaKindRules.farmyard ?? [];
  if (rules.length === 0) return;
  const byYard = new Map<string, Vec3[]>();
  for (const a of animals) {
    const key = `${a.settlement}/${a.yard}`;
    const list = byYard.get(key) ?? [];
    list.push(a.loops[0]!.points[0]!);
    byYard.set(key, list);
  }
  for (const [key, pts] of byYard) {
    const mean = (axis: 0 | 1 | 2): number => pts.reduce((acc, p) => acc + p[axis], 0) / pts.length;
    const position = roundPoint([mean(0), mean(1) + 0.5, mean(2)]);
    for (const { preset, stageMask } of rules) {
      out.push({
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
};

const audioAnchor = (e: WorldAmbienceEmitter): Vec3 =>
  e.shape === 'point'
    ? e.position
    : e.shape === 'box'
      ? [(e.min[0] + e.max[0]) * 0.5, (e.min[1] + e.max[1]) * 0.5, (e.min[2] + e.max[2]) * 0.5]
      : e.points[0]!;

const compareAudioEmitters = (a: WorldAmbienceEmitter, b: WorldAmbienceEmitter): number => {
  const pa = a.enclosure >= 0 ? 0 : a.shape === 'polyline' ? 1 : 2;
  const pb = b.enclosure >= 0 ? 0 : b.shape === 'polyline' ? 1 : 2;
  if (pa !== pb) return pa - pb;
  const byPreset = compareText(a.preset, b.preset);
  if (byPreset !== 0) return byPreset;
  const [ax, ay, az] = audioAnchor(a);
  const [bx, by, bz] = audioAnchor(b);
  return ax - bx || az - bz || ay - by || compareText(a.seed, b.seed);
};

const compareBeds = (a: WorldAmbienceBed, b: WorldAmbienceBed): number =>
  compareText(a.preset, b.preset) ||
  compareText(a.region, b.region) ||
  a.min[0] - b.min[0] ||
  a.min[2] - b.min[2] ||
  compareText(a.seed, b.seed);

const capAudioPerChunk = (
  hf: WorldHeightfield,
  sorted: readonly WorldAmbienceEmitter[],
): readonly WorldAmbienceEmitter[] => {
  const counts = new Map<string, number>();
  const kept: WorldAmbienceEmitter[] = [];
  for (const e of sorted) {
    const [x, , z] = audioAnchor(e);
    const key = chunkKey(hf, x, z);
    const count = counts.get(key) ?? 0;
    if (e.enclosure < 0 && e.shape === 'point' && count >= MAX_AUDIO_EMITTERS_PER_CHUNK) continue;
    counts.set(key, count + 1);
    kept.push(e);
  }
  return kept;
};

/**
 * Collects the closed declarative `WorldAmbienceWire` section from resolved `std/core/ambience`
 * presets/rules, compiled structure rooms, hydrology, settlements, props, and weather.
 */
export const collectAudioAmbience = (input: AmbienceCollectInput): WorldAmbienceWire => {
  const collected = collectAmbienceEnclosures(
    input.settlements,
    input.buildingsBySettlement,
    input.caves,
  );
  const emitters: WorldAmbienceEmitter[] = [];
  collectWaterAmbienceEmitters(
    input.heightfield,
    input.rivers,
    input.waterfalls,
    input.shoreMasks,
    collected.enclosures,
    input.ambience,
    emitters,
  );
  collectRoomAndRoleAudio(input, collected, emitters);
  collectPropAudio(input, collected.enclosures, emitters);
  collectFarmyardAudio(input.animals, input.ambience, emitters);
  emitters.sort(compareAudioEmitters);
  const cappedEmitters = capAudioPerChunk(input.heightfield, emitters);

  const beds: WorldAmbienceBed[] = [];
  collectBiomeAndHighlandBeds(input.heightfield, input.ambience, collected.enclosures, beds);
  collectSettlementBeds(input.settlements, input.ambience, collected.enclosures, beds);
  collectBoulevardBeds(input.boulevards, input.ambience, collected.enclosures, beds);
  collectWeatherBeds(
    input.heightfield,
    input.weatherPresets,
    input.ambience,
    collected.enclosures,
    beds,
  );
  beds.sort(compareBeds);

  const usedPresets = new Set<AmbiencePresetId>();
  for (const e of cappedEmitters) usedPresets.add(e.preset);
  for (const b of beds) usedPresets.add(b.preset);
  const presets: Partial<Record<AmbiencePresetId, WorldAmbiencePresetWire>> = {};
  for (const id of [...usedPresets].sort(compareText)) {
    presets[id] = {
      layers: input.ambience.presets[id].layers.map(projectAmbienceLayerWire),
    };
  }

  const reverb: Partial<Record<AmbienceReverbSpace, string>> = {};
  for (const enc of collected.enclosures) {
    if (isReverbSpace(enc.space)) reverb[enc.space] = ambienceReverbAssetId(enc.space);
  }
  const hasReverb = Object.keys(reverb).length > 0;
  return {
    emitters: cappedEmitters,
    enclosures: collected.enclosures,
    beds,
    presets,
    ...(hasReverb ? { reverb } : {}),
  };
};
