import { compareText } from '@ashfox/internal-contracts';
import type { WorldCompiledLane, WorldCompiledRoad, WorldVillageProp } from '../contract';
import { fbm2d, hash2d } from '../../../math/noise';
import { gridWorldCoord } from '../noise';
import {
  distToSegment2d,
  isWetCell,
  type PlannedVillage,
  type BuildingMask,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { PLAZA_CORE, plazaSurface, vergeSurfaceOf } from './paving';
import { roadSurfaceAt, streetSection, surfaceIndexOf } from '../roadSurface';
import { isCorridorHardProtected } from '../corridorClearance';

/** Not a paving: the cell goes back to the ground it was cut from. */
const TURF = -1;

type Course = 'avenue' | 'lane' | 'path';
type WearVillage = Pick<
  PlannedVillage,
  'at' | 'radius' | 'center' | 'plazaCenter' | 'plazaRadius' | 'theme'
>;

/** Where a cell lies across the widest street that covers or borders it. */
interface StreetBand {
  readonly id: string;
  readonly course: Course;
  readonly surface: number;
  readonly wear: number;
  readonly authored: boolean;
  /** Metres from the centre line, and from the paving's edge (negative on the street). */
  readonly centerM: number;
  readonly edgeM: number;
}

type Street = Pick<WorldCompiledLane, 'width' | 'points'> & {
  readonly id: string;
  readonly course: Course;
  readonly surface: number;
  readonly wear: number;
  readonly authored: boolean;
};

/** Border course beyond the paving that verge, gutter spill and weeds share. */
const MARGIN_M = 1.3;
/** Past the margin a street's mask fades out over grass; plants may have that strip back. */
const FADE_M = 2.6;
/** Road mask below which a cell already shows its natural ground. */
const BARE_MASK = 0.36;
const COURSE_RANK: Readonly<Record<Course, number>> = {
  avenue: 2,
  lane: 1,
  path: 0,
};
const TURF_MASK = 0.06;
/** Road mask of a street's own paving; a neighbour's street running past is not ours to turf. */
const STREET_CORE = 0.9;
/** A street keeps this much of its middle paved whatever grows in from the sides. */
const CORRIDOR_HALF_M = 1.1;

const streetsOf = (
  lanes: readonly WorldCompiledLane[],
  roads: readonly WorldCompiledRoad[],
  theme: WearVillage['theme'],
): readonly Street[] => [
  ...lanes.map((l): Street => {
    const section = streetSection(theme, l);
    return {
      id: l.id,
      width: l.width,
      surface: section.code,
      wear: section.wear,
      authored: false,
      points: l.points,
      course: l.targetAlias ? 'path' : l.rank === 'avenue' ? 'avenue' : 'lane',
    };
  }),
  ...roads
    .filter((r) => r.routeKind !== 'ferry')
    .map((r): Street => ({
      id: `road:${r.name}`,
      width: r.width,
      surface: surfaceIndexOf(r.surface),
      wear: theme.avenue.wear,
      course: 'avenue',
      authored: true,
      points: r.points,
    })),
];

const authoredCore = (band?: StreetBand): boolean => !!band?.authored && band.edgeM <= 0;

const outranks = (a: StreetBand, b: StreetBand | undefined): boolean => {
  if (!b) return true;
  if (authoredCore(a) !== authoredCore(b)) return authoredCore(a);
  if (a.edgeM <= 0 !== b.edgeM <= 0) return a.edgeM <= 0;
  const rank = COURSE_RANK[a.course] - COURSE_RANK[b.course];
  if (a.edgeM <= 0 && rank !== 0) return rank > 0;
  if (Math.abs(a.edgeM - b.edgeM) > 1e-6) return a.edgeM < b.edgeM;
  return compareText(a.id, b.id) < 0;
};

const gridRange = (env: VillageTerrainEnv, lo: number, hi: number): Xz => {
  const half = env.size * 0.5;
  return [
    Math.max(0, Math.floor((lo + half) / env.cellSize)),
    Math.min(env.gridSize - 1, Math.ceil((hi + half) / env.cellSize)),
  ];
};

const surveySegment = (
  street: Street,
  a: Xz,
  b: Xz,
  env: VillageTerrainEnv,
  bands: Map<number, StreetBand>,
  village: WearVillage,
): void => {
  const reach = street.width * 0.5 + FADE_M;
  const [[cx, cz], radius] = [village.at, street.authored ? village.radius + 8 : Infinity];
  const [x0, x1] = gridRange(
    env,
    Math.max(cx - radius, Math.min(a[0], b[0]) - reach),
    Math.min(cx + radius, Math.max(a[0], b[0]) + reach),
  );
  const [z0, z1] = gridRange(
    env,
    Math.max(cz - radius, Math.min(a[1], b[1]) - reach),
    Math.min(cz + radius, Math.max(a[1], b[1]) + reach),
  );
  for (let gz = z0; gz <= z1; gz += 1) {
    for (let gx = x0; gx <= x1; gx += 1) {
      const at: Xz = [
        gridWorldCoord(gx, env.gridSize, env.size),
        gridWorldCoord(gz, env.gridSize, env.size),
      ];
      const centerM = distToSegment2d(at, a, b);
      if (centerM > reach || (street.authored && Math.hypot(at[0] - cx, at[1] - cz) > radius))
        continue;
      const band = {
        id: street.id,
        course: street.course,
        surface: street.surface,
        wear: street.wear,
        authored: street.authored,
        centerM,
        edgeM: centerM - street.width * 0.5,
      };
      const idx = gz * env.gridSize + gx;
      if (outranks(band, bands.get(idx))) bands.set(idx, band);
    }
  }
};

/** Cross-section position of every cell on or beside a street. */
const surveyStreets = (
  streets: readonly Street[],
  env: VillageTerrainEnv,
  village: WearVillage,
): Map<number, StreetBand> => {
  const bands = new Map<number, StreetBand>();
  for (const s of streets) {
    for (let i = 1; i < s.points.length; i += 1) {
      const [a, b] = [s.points[i - 1]!, s.points[i]!];
      surveySegment(s, [a[0], a[2]], [b[0], b[2]], env, bands, village);
    }
  }
  return bands;
};

const worn = (fraction: number, idx: number, n: number) =>
  fraction === 1 || hash2d(idx % n, Math.floor(idx / n), 11987139, 'decimeter') < fraction;

const patchAt = (x: number, z: number): number => fbm2d(x * 0.27, z * 0.27, 6113, 2);

/** Keeps variation subordinate to the authored road family; only unpaved trails weather to their verge. */
const wearFamilySurface = (surface: number, patch: number, edgeBias: boolean): number => {
  if (roadSurfaceAt(surface).slope.profile !== 'trail') return surface;
  const verge = vergeSurfaceOf(surface);
  if (verge === surface) return surface;
  return patch > (edgeBias ? 0.1 : 0.25) ? verge : surface;
};

/** Grass meets paved curbs cleanly; unpaved trails feather through their family verge. */
const marginSurface = (surface: number, course: Course, patch: number): number => {
  if (roadSurfaceAt(surface).slope.profile !== 'trail') return TURF;
  const trodden = course === 'avenue' ? 0.2 : 0.26;
  return patch < trodden ? TURF : vergeSurfaceOf(surface);
};

const bandSurface = (band: StreetBand, patch: number, cellSurf: number): number => {
  const surface = band.course === 'path' ? cellSurf : band.surface;
  if (band.edgeM > 0.05) return marginSurface(surface, band.course, patch);
  return wearFamilySurface(surface, patch, band.edgeM > -0.75);
};

/** Grass rim round the square where its stalls, lamps and benches stand. */
const GREEN_RIM_M = 1.2;

/** Radius the square is really paved to; only streets cross the green rim outside it. */
export const pavedSquareM = (village: Pick<PlannedVillage, 'plazaRadius'>): number =>
  village.plazaRadius - GREEN_RIM_M;

/** Plaza trees stand in a bed of their own, never straight out of the paving. */
const GREEN_BED_M = 2.3;

/** Beds round the plaza trees, less whatever a street's middle or the centrepiece needs. */
export const createBedTest = (
  props: readonly WorldVillageProp[],
): ((at: Xz, fromCenterM: number, fromStreetM: number) => boolean) => {
  const beds = props
    .filter((p) => p.kind === 'tree')
    .map((p): Xz => [p.position[0] + 0.5, p.position[2] + 0.5]);
  return (at, fromCenterM, fromStreetM) =>
    fromCenterM > 2.4 &&
    fromStreetM > CORRIDOR_HALF_M &&
    beds.some((b) => Math.hypot(at[0] - b[0], at[1] - b[1]) <= GREEN_BED_M);
};

const isLevel = (env: VillageTerrainEnv, idx: number): boolean => {
  const [n, y] = [env.gridSize, Math.round(env.heights[idx]!)];
  return [-n - 1, -n, -n + 1, -1, 1, n - 1, n, n + 1].every(
    (o) => Math.round(env.heights[idx + o] ?? NaN) === y,
  );
};

const lay = (env: VillageTerrainEnv, idx: number, surface: number, mask: number): void => {
  if (surface === TURF) {
    if (
      isCorridorHardProtected(env.roadMask, idx) ||
      !isLevel(env, idx) ||
      env.roadMask[idx]! >= STREET_CORE
    ) {
      return;
    }
    env.roadMask[idx] = TURF_MASK;
  } else {
    if (env.roadSurface[idx] === surface && env.roadMask[idx]! >= mask) return;
    env.roadSurface[idx] = surface;
    env.roadMask[idx] = Math.max(env.roadMask[idx]!, mask);
  }
  if (isCorridorHardProtected(env.roadMask, idx)) return;
  if (env.roadTiles?.[idx]) delete env.roadTiles[idx];
  if (env.curbProfile?.cells[idx] !== undefined) delete env.curbProfile.cells[idx];
};

interface SquareCell {
  readonly at: Xz;
  readonly distM: number;
  readonly band: StreetBand | undefined;
}

const wearSquareCell = (
  env: VillageTerrainEnv,
  idx: number,
  { at, distM, band }: SquareCell,
  paved: number,
  plazaSurf: number,
  inBed: ReturnType<typeof createBedTest>,
): void => {
  const patch = patchAt(...at);
  const onStreet = (band?.edgeM ?? 1) <= 0.05;
  if (inBed(at, distM, band?.centerM ?? Infinity)) lay(env, idx, TURF, 0);
  else if (distM > paved && !onStreet) {
    lay(env, idx, marginSurface(plazaSurf, 'avenue', patch), 0.62);
  } else {
    lay(env, idx, wearFamilySurface(plazaSurf, patch, distM > paved * PLAZA_CORE), 0.84);
  }
};

const wearPlaza = (
  village: WearVillage,
  env: VillageTerrainEnv,
  buildings: BuildingMask,
  bands: Map<number, StreetBand>,
  inBed: ReturnType<typeof createBedTest>,
): void => {
  if (village.center === 'none') return;
  const [[cx, cz], r] = [village.plazaCenter, village.plazaRadius + 1.05];
  const plazaSurf = plazaSurface(village as PlannedVillage);
  const [x0, x1] = gridRange(env, cx - r, cx + r);
  const [z0, z1] = gridRange(env, cz - r, cz + r);
  for (let gz = z0; gz <= z1; gz += 1) {
    for (let gx = x0; gx <= x1; gx += 1) {
      const idx = gz * env.gridSize + gx;
      const at: Xz = [
        gridWorldCoord(gx, env.gridSize, env.size),
        gridWorldCoord(gz, env.gridSize, env.size),
      ];
      const distM = Math.hypot(at[0] - cx, at[1] - cz);
      if (distM > r || buildings[idx] || isWetCell(env, idx)) continue;
      const band = bands.get(idx);
      bands.delete(idx);
      if (authoredCore(band)) continue;
      if (!worn(band?.wear ?? village.theme.road.wear, idx, env.gridSize)) continue;
      wearSquareCell(env, idx, { at, distM, band }, pavedSquareM(village), plazaSurf, inBed);
    }
  }
};

const wearStreetCell = (
  env: VillageTerrainEnv,
  buildings: BuildingMask,
  idx: number,
  band: StreetBand,
): void => {
  const isMargin = band.edgeM > 0.05;
  if (band.authored && !isMargin) return;
  if (buildings[idx] || isWetCell(env, idx)) return;
  if (isMargin && env.roadMask[idx]! >= STREET_CORE) return;
  if (band.edgeM > MARGIN_M) {
    if (env.roadMask[idx]! < BARE_MASK) env.roadMask[idx] = Math.min(TURF_MASK, env.roadMask[idx]!);
    return;
  }
  const gx = idx % env.gridSize;
  const x = gridWorldCoord(gx, env.gridSize, env.size);
  const z = gridWorldCoord((idx - gx) / env.gridSize, env.gridSize, env.size);
  lay(env, idx, bandSurface(band, patchAt(x, z), env.roadSurface[idx]!), isMargin ? 0.62 : 0.94);
};

/**
 * Wears a settlement's streets and square within their authored material families while letting
 * turf frame paved edges and tree beds. Graded ground and paved cores remain unchanged.
 */
export const wearStreets = (
  village: WearVillage,
  lanes: readonly WorldCompiledLane[],
  roads: readonly WorldCompiledRoad[],
  props: readonly WorldVillageProp[],
  env: VillageTerrainEnv,
  buildings: BuildingMask,
): void => {
  const { road, avenue } = village.theme;
  if (!road.wear && !avenue.wear) return;
  const bands = surveyStreets(streetsOf(lanes, roads, village.theme), env, village);
  wearPlaza(village, env, buildings, bands, createBedTest(props));
  for (const [idx, band] of bands) {
    if (worn(band.wear, idx, env.gridSize)) wearStreetCell(env, buildings, idx, band);
  }
};
