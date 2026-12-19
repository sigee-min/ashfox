import { round2 } from '@ashfox/internal-contracts';
import {
  ambienceWeatherRegion,
  type AmbiencePresetId,
  type WorldAmbienceBed,
} from '../../../../../../packages/library/sdk/spec/ambience';
import type { Vec3 } from '../../../model/identity';
import type { ResolvedWorldAmbience } from '../ambienceDesign';
import { type WorldCompiledSettlement, type WorldHeightfield } from '../contract';
import type { WorldWeatherPresetSpec } from '../contractWorldEnv';
import { worldChunkOrigin, worldGridIndex } from '../walkability';
import { environment } from '../weather';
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
const BED_HEIGHT_M = 10;
const MAX_PRESET_WIND_SPEED = Math.max(
  ...Object.values(environment.profiles).map(({ windSpeed }) => windSpeed),
);

const through = ([nx, ny, nz]: Vec3, [x, y, z]: Vec3): BedVolume['clipPlanes'][number] => [
  nx,
  ny,
  nz,
  nx * x + ny * y + nz * z,
];

const boulevardBedVolumes = ({
  axis: [ax, az],
  right: [rx, rz],
  frontage: {
    polylines: [left, right],
  },
  length,
  gradeProfile,
}: BoulevardSection): readonly BedVolume[] =>
  gradeProfile.slice(1).map((end, i) => {
    const start = gradeProfile[i]!;
    const t0 = start.station / length;
    const t1 = end.station / length;
    const lerp = ([[x0, z0], [x1, z1]]: typeof left, t: number) => [
      x0 + (x1 - x0) * t,
      z0 + (z1 - z0) * t,
    ];
    const [lx0, lz0] = lerp(left, t0);
    const [rx0, rz0] = lerp(right, t0);
    const [lx1, lz1] = lerp(left, t1);
    const [rx1, rz1] = lerp(right, t1);
    const slope = (end.y - start.y) / (end.station - start.station);
    const lo = (v: number) => Math.floor(v * 100) / 100;
    const hi = (v: number) => Math.ceil(v * 100) / 100;
    // These limits pass through the enclosure carver, which rounds to centimetres.
    return {
      min: [
        lo(Math.min(lx0, rx0, lx1, rx1)),
        lo(Math.min(start.y, end.y)),
        lo(Math.min(lz0, rz0, lz1, rz1)),
      ],
      max: [
        hi(Math.max(lx0, rx0, lx1, rx1)),
        hi(Math.max(start.y, end.y) + BED_HEIGHT_M),
        hi(Math.max(lz0, rz0, lz1, rz1)),
      ],
      clipPlanes: [
        through([-ax, 0, -az], [lx0, 0, lz0]),
        through([ax, 0, az], [lx1, 0, lz1]),
        through([-rx, 0, -rz], [lx0, 0, lz0]),
        through([rx, 0, rz], [rx0, 0, rz0]),
        through([ax * slope, -1, az * slope], [lx0, start.y, lz0]),
        through([-ax * slope, 1, -az * slope], [lx0, start.y + BED_HEIGHT_M, lz0]),
      ],
    };
  });

const emitPieces = (
  preset: AmbiencePresetId,
  region: string,
  clipPlanes: BedVolume['clipPlanes'],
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
      clipPlanes,
      gainScale,
      stageMask,
      seed: pieces.length === 1 ? seedPrefix : `${seedPrefix}_${i}`,
    });
  });
};

const emitCarved = (
  preset: AmbiencePresetId,
  region: string,
  volume: BedVolume,
  stageMask: number,
  seedPrefix: string,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void =>
  emitPieces(
    preset,
    region,
    volume.clipPlanes,
    1,
    stageMask,
    seedPrefix,
    carveBedAgainstEnclosures(volume, enclosures),
    out,
  );

const emitChunkAudioBeds = (
  cx: number,
  cz: number,
  drafts: ReadonlyMap<string, BoundsDraft>,
  ambience: ResolvedWorldAmbience,
  highlandEntries: readonly { readonly preset: AmbiencePresetId; readonly stageMask: number }[],
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  for (const [key, b] of drafts) {
    if (b.count < MIN_BIOME_SAMPLES) continue;
    const region = key === '__highland__' ? 'open_highland' : key;
    const entries = key === '__highland__' ? highlandEntries : (ambience.biomeRules[key] ?? []);
    const vol: BedVolume = {
      min: [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
      max: [Math.round(b.maxX), Math.round(b.maxY + 12), Math.round(b.maxZ)],
      clipPlanes: [],
    };
    for (const e of entries) {
      emitCarved(
        e.preset,
        region,
        vol,
        e.stageMask,
        `bed_${cx}_${cz}_${region}_${e.preset}`,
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
  const highlandEntries = ambience.areaKindRules.open_highland ?? [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    const z0 = worldChunkOrigin(hf, cz);
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const x0 = worldChunkOrigin(hf, cx);
      const drafts = new Map<string, BoundsDraft>();
      for (let iz = 0; iz < SAMPLES_PER_AXIS; iz += 1) {
        const wz = z0 + (iz + 0.5) * step;
        const row = worldGridIndex(hf, wz, origin) * hf.gridSize;
        for (let ix = 0; ix < SAMPLES_PER_AXIS; ix += 1) {
          const wx = x0 + (ix + 0.5) * step;
          const idx = row + worldGridIndex(hf, wx, origin);
          const biome = hf.biomeProfiles[hf.biomes[idx]!]!.id;
          const h = hf.heights[idx]!;
          if (ambience.biomeRules[biome]) addBoundsPoint(drafts, biome, wx, h, wz);
          if (highlandEntries.length && h >= hf.seaLevel + HIGHLAND_DELTA_M) {
            addBoundsPoint(drafts, '__highland__', wx, h, wz);
          }
        }
      }
      emitChunkAudioBeds(cx, cz, drafts, ambience, highlandEntries, enclosures, out);
    }
  }
};

/** Collects carved outdoor plaza and settlement beds from `AreaRules`. */
export const collectSettlementBeds = (
  settlements: readonly WorldCompiledSettlement[],
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const emitSquare = (
    entries: readonly { readonly preset: AmbiencePresetId; readonly stageMask: number }[],
    region: string,
    seedPrefix: string,
    cx: number,
    y0: number,
    cz: number,
    r: number,
  ) => {
    const vol: BedVolume = {
      min: [Math.round(cx - r), Math.round(y0), Math.round(cz - r)],
      max: [Math.round(cx + r), Math.round(y0 + BED_HEIGHT_M), Math.round(cz + r)],
      clipPlanes: [],
    };
    for (const e of entries) {
      emitCarved(e.preset, region, vol, e.stageMask, `${seedPrefix}_${e.preset}`, enclosures, out);
    }
  };
  for (const s of settlements) {
    const tag = s.theme?.tag ?? '';
    const v = s.village;
    const isModern = ambience.layout.broad.some((c) => c === tag);
    const hasPlaza = Boolean(v?.props.some((p) => ambience.layout.plazas.includes(p.kind)));
    const [cx, cz] = v ? v.plazaCenter : s.at;
    const y0 = v ? v.plazaElevation : s.padElevation;
    if (hasPlaza && v) {
      emitSquare(
        ambience.areaKindRules.plaza ?? [],
        `plaza:${s.name}`,
        `bed_plaza_${s.name}`,
        cx,
        y0,
        cz,
        Math.max(6, v.plazaRadius + 6),
      );
    }
    const entries = ambience.settlementKindRules[tag] ?? [];
    if (!entries.length || (!isModern && !hasPlaza)) continue;
    emitSquare(
      entries,
      `settlement:${s.name}`,
      `bed_settlement_${s.name}`,
      cx,
      y0,
      cz,
      isModern ? Math.max(12, s.radius * 0.75) : Math.max(8, (v?.plazaRadius ?? 6) + 10),
    );
  }
};

/** Collects carved beds over authored boulevard corridors. */
export const collectBoulevardBeds = (
  boulevards: readonly BoulevardSection[],
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const entries = ambience.areaKindRules.boulevard ?? [];
  if (!entries.length) return;
  for (const b of boulevards) {
    boulevardBedVolumes(b).forEach((vol, seg) => {
      for (const { preset, stageMask } of entries) {
        emitCarved(
          preset,
          `boulevard:${b.name}`,
          vol,
          stageMask,
          `bed_boulevard_${b.name}_${preset}_${seg}`,
          enclosures,
          out,
        );
      }
    });
  }
};

/** Collects carved outdoor weather beds from `WeatherRules`. */
export const collectWeatherBeds = (
  hf: WorldHeightfield,
  weatherPresets: readonly WorldWeatherPresetSpec[],
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const scales = new Map<string, number>();
  for (const w of weatherPresets) {
    scales.set(w.preset, Math.max(scales.get(w.preset) ?? 0, w.precipIntensity));
    scales.set(
      'wind',
      Math.max(scales.get('wind') ?? 0, Math.min(w.windSpeed / MAX_PRESET_WIND_SPEED, 1)),
    );
  }
  const layers = Array.from(scales).flatMap(([cond, scale]) => {
    const preset = ambience.weatherRules[cond];
    const gainScale = round2(scale);
    if (!preset || gainScale <= 0) return [];
    return [
      {
        preset,
        region: ambienceWeatherRegion(cond),
        gainScale,
        stageMask: ambience.presets[preset].stageMask,
        seed: `bed_weather_${cond}`,
      },
    ];
  });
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
        min: [low, bottom, low],
        max: [high, top, high],
        clipPlanes: [],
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
      const vol: BedVolume = {
        min: [x, bottom, z],
        max: [x + hf.chunkSize, top, z + hf.chunkSize],
        clipPlanes: [],
      };
      const pieces = carveBedAgainstEnclosures(vol, enclosures);
      for (const { preset, region, gainScale, stageMask, seed } of layers) {
        emitPieces(
          preset,
          region,
          vol.clipPlanes,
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
