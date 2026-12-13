import { round2 } from '@ashfox/internal-contracts';
import type {
  AmbiencePresetId,
  WorldAmbienceBed,
} from '../../../../../../packages/library/sdk/spec/ambience';
import type { Vec3 } from '../../../model/identity';
import type { ResolvedWorldAmbience } from '../ambienceDesign';
import { WORLD_BIOME_IDS, type WorldCompiledSettlement, type WorldHeightfield } from '../contract';
import type { WorldWeatherPresetSpec } from '../contractWorldEnv';
import { worldChunkOrigin, worldGridIndex } from '../walkability';
import { WORLD_WEATHER_PRESETS } from '../weather';
import { boulevardBedVolumes } from './ambientCorridor';
import {
  carveBedAgainstEnclosures,
  type BedVolume,
  type EnclosureIndex,
} from './ambientEnclosures';
import { addBoundsPoint, type BoundsDraft } from './ambientShared';
import type { BoulevardSection } from './boulevard/contract';

const SAMPLES_PER_AXIS = 8;
const MIN_BIOME_SAMPLES = 6;
const HIGHLAND_DELTA_M = 18;
const MAX_PRESET_WIND_SPEED = Math.max(
  ...Object.values(WORLD_WEATHER_PRESETS).map(({ windSpeed }) => windSpeed),
);

const boxBedVolume = (min: Vec3, max: Vec3): BedVolume => ({ min, max, clipPlanes: [] });

const emitCarvedBed = (
  preset: AmbiencePresetId,
  region: string,
  volume: BedVolume,
  gainScale: number,
  stageMask: number,
  seedPrefix: string,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  emitPieces(
    preset,
    region,
    volume,
    gainScale,
    stageMask,
    seedPrefix,
    carveBedAgainstEnclosures(volume, enclosures),
    out,
  );
};

const emitPieces = (
  preset: AmbiencePresetId,
  region: string,
  volume: BedVolume,
  gainScale: number,
  stageMask: number,
  seedPrefix: string,
  pieces: ReturnType<typeof carveBedAgainstEnclosures>,
  out: WorldAmbienceBed[],
): void => {
  pieces.forEach((box, i) => {
    out.push({
      preset,
      region,
      min: box.min,
      max: box.max,
      clipPlanes: volume.clipPlanes,
      gainScale,
      stageMask,
      seed: pieces.length === 1 ? seedPrefix : `${seedPrefix}_${i}`,
    });
  });
};

const sampleChunkAudioBiomes = (
  hf: WorldHeightfield,
  cx: number,
  cz: number,
  origin: number,
  step: number,
  ambience: ResolvedWorldAmbience,
  hasHighland: boolean,
): Map<string, BoundsDraft> => {
  const drafts = new Map<string, BoundsDraft>();
  const z0 = worldChunkOrigin(hf, cz);
  const x0 = worldChunkOrigin(hf, cx);
  for (let iz = 0; iz < SAMPLES_PER_AXIS; iz += 1) {
    const wz = z0 + (iz + 0.5) * step;
    const row = worldGridIndex(hf, wz, origin) * hf.gridSize;
    for (let ix = 0; ix < SAMPLES_PER_AXIS; ix += 1) {
      const wx = x0 + (ix + 0.5) * step;
      const idx = row + worldGridIndex(hf, wx, origin);
      const biome = WORLD_BIOME_IDS[hf.biomes[idx]!]!;
      const h = hf.heights[idx]!;
      if (ambience.biomeRules[biome]) addBoundsPoint(drafts, biome, wx, h, wz);
      if (hasHighland && h >= hf.seaLevel + HIGHLAND_DELTA_M) {
        addBoundsPoint(drafts, '__highland__', wx, h, wz);
      }
    }
  }
  return drafts;
};

const emitChunkAudioBeds = (
  cx: number,
  cz: number,
  drafts: ReadonlyMap<string, BoundsDraft>,
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const highlandEntries = ambience.areaKindRules.open_highland ?? [];
  for (const [biomeKey, b] of drafts) {
    if (b.count < MIN_BIOME_SAMPLES) continue;
    const entries =
      biomeKey === '__highland__' ? highlandEntries : (ambience.biomeRules[biomeKey] ?? []);
    const region = biomeKey === '__highland__' ? 'open_highland' : biomeKey;
    for (const entry of entries) {
      emitCarvedBed(
        entry.preset,
        region,
        boxBedVolume(
          [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
          [Math.round(b.maxX), Math.round(b.maxY + 12), Math.round(b.maxZ)],
        ),
        1,
        entry.stageMask,
        `bed_${cx}_${cz}_${region}_${entry.preset}`,
        enclosures,
        out,
      );
    }
  }
};

/** Collects carved outdoor biome and highland beds from `AreaRules`. */
export const collectBiomeAndHighlandBeds = (
  hf: WorldHeightfield,
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const origin = worldChunkOrigin(hf, 0);
  const step = hf.chunkSize / SAMPLES_PER_AXIS;
  const hasHighland = (ambience.areaKindRules.open_highland?.length ?? 0) > 0;
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const drafts = sampleChunkAudioBiomes(hf, cx, cz, origin, step, ambience, hasHighland);
      emitChunkAudioBeds(cx, cz, drafts, ambience, enclosures, out);
    }
  }
};

const emitSquareAreaBeds = (
  entries: readonly { readonly preset: AmbiencePresetId; readonly stageMask: number }[],
  region: string,
  seedPrefix: string,
  cx: number,
  y0: number,
  cz: number,
  r: number,
  seen: Set<AmbiencePresetId>,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  for (const entry of entries) {
    if (seen.has(entry.preset)) continue;
    seen.add(entry.preset);
    emitCarvedBed(
      entry.preset,
      region,
      boxBedVolume(
        [Math.round(cx - r), Math.round(y0), Math.round(cz - r)],
        [Math.round(cx + r), Math.round(y0 + 10), Math.round(cz + r)],
      ),
      1,
      entry.stageMask,
      `${seedPrefix}_${entry.preset}`,
      enclosures,
      out,
    );
  }
};

const emitOneSettlementBeds = (
  s: WorldCompiledSettlement,
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const regime = s.regime ?? 'rural';
  const v = s.village;
  const isModern = regime === 'modern_urban';
  const hasPlaza = Boolean(
    v?.props.some((p) => p.kind === 'market_stall' || p.kind === 'well' || p.kind === 'fountain'),
  );
  const seen = new Set<AmbiencePresetId>();
  const [cx, cz] = v ? v.plazaCenter : s.at;
  const y0 = v ? v.plazaElevation : s.padElevation;
  if (hasPlaza && v) {
    emitSquareAreaBeds(
      ambience.areaKindRules.plaza ?? [],
      `plaza:${s.name}`,
      `bed_plaza_${s.name}`,
      cx,
      y0,
      cz,
      Math.max(6, v.plazaRadius + 6),
      seen,
      enclosures,
      out,
    );
  }
  const entries = ambience.settlementKindRules[regime] ?? [];
  if (entries.length === 0 || (!isModern && !hasPlaza)) return;
  const r = isModern ? Math.max(12, s.radius * 0.75) : Math.max(8, (v?.plazaRadius ?? 6) + 10);
  emitSquareAreaBeds(
    entries,
    `settlement:${s.name}`,
    `bed_settlement_${s.name}`,
    cx,
    y0,
    cz,
    r,
    seen,
    enclosures,
    out,
  );
};

/** Collects carved outdoor plaza and settlement beds from `AreaRules`. */
export const collectSettlementBeds = (
  settlements: readonly WorldCompiledSettlement[],
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  for (const s of settlements) emitOneSettlementBeds(s, ambience, enclosures, out);
};

/** Collects carved beds over authored boulevard corridors. */
export const collectBoulevardBeds = (
  boulevards: readonly BoulevardSection[],
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const entries = ambience.areaKindRules.boulevard ?? [];
  if (entries.length === 0) return;
  for (const boulevard of boulevards) {
    boulevardBedVolumes(boulevard).forEach((volume, segment) => {
      for (const { preset, stageMask } of entries) {
        emitCarvedBed(
          preset,
          `boulevard:${boulevard.name}`,
          volume,
          1,
          stageMask,
          `bed_boulevard_${boulevard.name}_${preset}_${segment}`,
          enclosures,
          out,
        );
      }
    });
  }
};

const weatherBedScales = (
  weatherPresets: readonly WorldWeatherPresetSpec[],
): ReadonlyMap<string, number> => {
  const scales = new Map<string, number>();
  for (const weather of weatherPresets) {
    scales.set(weather.preset, Math.max(scales.get(weather.preset) ?? 0, weather.precipIntensity));
    scales.set(
      'wind',
      Math.max(scales.get('wind') ?? 0, Math.min(weather.windSpeed / MAX_PRESET_WIND_SPEED, 1)),
    );
  }
  return scales;
};

const weatherLayers = (
  weatherPresets: readonly WorldWeatherPresetSpec[],
  ambience: ResolvedWorldAmbience,
) =>
  Array.from(weatherBedScales(weatherPresets)).flatMap(([condition, scale]) => {
    const preset = ambience.weatherRules[condition];
    const gainScale = round2(scale);
    if (!preset || gainScale <= 0) return [];
    const stageMask = ambience.presets[preset].stageMask;
    return [
      {
        preset,
        region: `weather:${condition}`,
        gainScale,
        stageMask,
        seed: `bed_weather_${condition}`,
      },
    ];
  });

/** Collects carved outdoor weather beds from `WeatherRules`. */
export const collectWeatherBeds = (
  hf: WorldHeightfield,
  weatherPresets: readonly WorldWeatherPresetSpec[],
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const layers = weatherLayers(weatherPresets, ambience);
  if (!layers.length) return;
  const low = worldChunkOrigin(hf, 0);
  const bottom = Math.round(hf.seaLevel);
  const top = Math.round(hf.heightMax + 24);
  if (enclosures.size === 0) {
    const high = worldChunkOrigin(hf, hf.chunksPerAxis);
    for (const { preset, region, gainScale, stageMask, seed } of layers) {
      out.push({
        preset,
        region,
        ...boxBedVolume([low, bottom, low], [high, top, high]),
        gainScale,
        stageMask,
        seed: `${seed}_${preset}`,
      });
    }
    return;
  }
  for (let cz = 0; cz < hf.chunksPerAxis; cz++) {
    const z = worldChunkOrigin(hf, cz);
    for (let cx = 0; cx < hf.chunksPerAxis; cx++) {
      const x = worldChunkOrigin(hf, cx);
      const volume = boxBedVolume([x, bottom, z], [x + hf.chunkSize, top, z + hf.chunkSize]);
      const pieces = carveBedAgainstEnclosures(volume, enclosures);
      for (const { preset, region, gainScale, stageMask, seed } of layers) {
        emitPieces(
          preset,
          region,
          volume,
          gainScale,
          stageMask,
          `${seed}_${cx}_${cz}`,
          pieces,
          out,
        );
      }
    }
  }
};
