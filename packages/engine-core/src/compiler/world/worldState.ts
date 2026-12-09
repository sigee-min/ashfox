import { round2 } from '@ashfox/internal-contracts';
import type { WorldSourceUnit } from '../../project/world/contract';
import { structureFrameOffset } from '../structure/meta/frame';
import { computeStructureLighting } from '../structure/mesh/lighting';
import { describeBlockState } from '../structure/tiles/blocks';
import type { Vec3 } from '../../model/identity';
import { climateAt } from './biome';
import { deriveTimeStages, WORLD_LIGHT_PRESETS } from './atmoLook';
import type {
  WorldCompiledCave,
  WorldCompiledLandmark,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldLivingState,
  WorldNightLight,
  WorldWeatherPresetSpec,
  WorldCompiledPlacement,
  WorldStructureRef,
  WorldVillageProp,
} from './contract';
import type { WorldLightEnclosure, WorldLightFixture, WorldSunShaft } from './contractWorldEnv';
import { placementWorldDirection, placementWorldPoint } from './footprint';
import { collectCaveSubterraneanLights } from './subExtras';
import { compileWorldLife } from './village/life';
import { isWorldPropAsset, propSpecOf } from './village/propCatalog';
import type { LitBuilding } from './village/smoke';
import type { WorldWalkContext } from './walkability';

const WEATHER_PRESETS: readonly WorldWeatherPresetSpec[] = [
  {
    preset: 'clear',
    climates: ['temperate', 'arid', 'tropical', 'tundra', 'volcanic'],
    fogMultiplier: 1,
    windSpeed: 2.5,
    precipIntensity: 0,
  },
  {
    preset: 'rain',
    climates: ['temperate', 'tropical'],
    fogMultiplier: 1.6,
    windSpeed: 7.5,
    precipIntensity: 0.72,
  },
  {
    preset: 'snowstorm',
    climates: ['tundra'],
    fogMultiplier: 2.1,
    windSpeed: 12,
    precipIntensity: 0.85,
  },
  {
    preset: 'ashfall',
    climates: ['volcanic'],
    fogMultiplier: 1.9,
    windSpeed: 5.5,
    precipIntensity: 0.6,
  },
];

const NEON_COLORS = ['#2ef2ff', '#ff4fd8', '#ffae33'] as const;
const STREETLIGHT_COLORS = ['#eef4ff', '#ffe6be'] as const;

/** A lit fixture's light, anchored at its lamp head in the prop's own (unscaled) frame. */
interface UrbanLightProfile {
  readonly color: string;
  readonly radius: number;
  readonly intensity: number;
  /** Lamp-head height above the prop's base. */
  readonly yOffset: number;
  /** Lamp-head reach along the prop's facing (its local `+Z`), for cantilevered heads. */
  readonly reachM: number;
  readonly fixture: WorldLightFixture;
  readonly flicker: number;
  readonly shadow: boolean;
}

const hashUrbanLightKey = (id: string, pos: readonly [number, number, number]): number => {
  let h =
    (Math.round(pos[0] * 4) * 374761393 +
      Math.round(pos[1] * 4) * 668265263 +
      Math.round(pos[2] * 4) * 2147483647) |
    0;
  for (let i = 0; i < id.length; i += 1) {
    h = (Math.imul(h ^ id.charCodeAt(i), 16777619) | 0) >>> 0;
  }
  return h >>> 0;
};

/** A fixture's light; `colors` holds one fixed colour or a palette picked per placement. */
type FixtureLightSpec = Omit<UrbanLightProfile, 'color'> & { readonly colors: readonly string[] };

const ACCENT = { reachM: 0, flicker: 0, shadow: false } as const;

/**
 * Lit catalog fixtures by asset. Lamp heights and reaches match the head geometry authored in
 * `worldVillageProps`/`worldPoiProps`, so each light sits in its lamp, never above the fixture.
 */
const FIXTURE_LIGHT_SPECS: Readonly<Record<string, FixtureLightSpec>> = {
  village_lantern: {
    colors: ['#ffd28a'],
    radius: 15,
    intensity: 52,
    yOffset: 3.1,
    reachM: 0.375,
    fixture: 'street_lamp',
    flicker: 0,
    shadow: true,
  },
  wall_lantern: {
    colors: ['#ffd28a'],
    radius: 11,
    intensity: 38,
    yOffset: 1.875,
    reachM: 0.0625,
    fixture: 'door_lantern',
    flicker: 0,
    shadow: true,
  },
  // Arterials carry a streetlight every 4.8 m, so each keeps a modest output: brighter heads
  // at that density wash facades out and leave the night street brighter than the day one.
  modern_streetlight: {
    colors: STREETLIGHT_COLORS,
    radius: 14,
    intensity: 44,
    yOffset: 4.8,
    reachM: 0.42,
    fixture: 'street_lamp',
    flicker: 0,
    shadow: true,
  },
  modern_bollard: {
    ...ACCENT,
    colors: ['#ffe6be'],
    radius: 7,
    intensity: 18,
    yOffset: 0.95,
    fixture: 'accent',
  },
  neon_sign_vertical: {
    ...ACCENT,
    colors: NEON_COLORS,
    radius: 12,
    intensity: 34,
    yOffset: 3.2,
    fixture: 'neon',
  },
  vending_machine: {
    ...ACCENT,
    colors: NEON_COLORS,
    radius: 9,
    intensity: 26,
    yOffset: 1.4,
    fixture: 'accent',
  },
};

/** Prop kinds that name a fixture asset other than their own. */
const FIXTURE_KIND_ASSET: Readonly<Record<string, string>> = {
  bollard: 'modern_bollard',
  neon_sign_horizontal: 'neon_sign_vertical',
};

const fixtureSpecOf = (key: string): FixtureLightSpec | undefined =>
  Object.hasOwn(FIXTURE_LIGHT_SPECS, key)
    ? FIXTURE_LIGHT_SPECS[key]
    : Object.hasOwn(FIXTURE_KIND_ASSET, key)
      ? FIXTURE_LIGHT_SPECS[FIXTURE_KIND_ASSET[key]!]
      : undefined;

/**
 * Resolves the deterministic night point light of a lit catalog fixture: lanterns and
 * streetlights at their lamp heads, plus colored modern bollards, neon and vending glow.
 */
export const resolveUrbanNightLightProfile = (
  asset: string,
  kind: string,
  pos: readonly [number, number, number],
  id: string,
): UrbanLightProfile | null => {
  const spec = fixtureSpecOf(asset || kind) ?? fixtureSpecOf(kind);
  if (!spec) return null;
  const { colors, ...light } = spec;
  const color =
    colors.length === 1 ? colors[0]! : colors[hashUrbanLightKey(id, pos) % colors.length]!;
  return { ...light, color };
};

interface FixturePose {
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly scale: number;
}

const buildUrbanNightLight = (
  id: string,
  pose: FixturePose,
  urban: UrbanLightProfile,
): WorldNightLight => {
  const [x, y, z] = pose.position;
  const yaw = (pose.facingDeg * Math.PI) / 180;
  const reach = urban.reachM * pose.scale;
  return {
    id,
    sourceKind: 'poi',
    fixture: urban.fixture,
    position: [
      round2(x + Math.sin(yaw) * reach),
      round2(y + urban.yOffset * pose.scale),
      round2(z + Math.cos(yaw) * reach),
    ],
    color: urban.color,
    radius: urban.radius,
    intensity: urban.intensity,
    ...(urban.shadow ? { shadow: true } : {}),
    flicker: urban.flicker,
  };
};

/**
 * The light of a lit settlement prop without a fixture profile: a hearth, or an eave lantern
 * that the light pool ranks with door lanterns, below the street lamps.
 */
const buildPropGlowLight = (id: string, prop: WorldVillageProp): WorldNightLight => {
  const isHearth = prop.kind === 'hearth';
  return {
    id,
    sourceKind: 'poi',
    fixture: isHearth ? 'hearth' : 'door_lantern',
    position: [round2(prop.position[0]), round2(prop.position[1] + 2.2), round2(prop.position[2])],
    color: isHearth ? '#ff9d47' : '#ffd28a',
    radius: isHearth ? 16 : 11,
    intensity: isHearth ? 62 : 38,
    shadow: true,
    ...(isHearth ? { flicker: 0.08 } : {}),
  };
};

const appendSettlementLights = (s: WorldCompiledSettlement, lights: WorldNightLight[]): void => {
  for (const prop of s.village?.props ?? []) {
    if (!prop.emitsLight) continue;
    const id = `light_${s.name}_${prop.id}`;
    const urban = resolveUrbanNightLightProfile(prop.asset, prop.kind, prop.position, prop.id);
    lights.push(urban ? buildUrbanNightLight(id, prop, urban) : buildPropGlowLight(id, prop));
  }
};

const POI_LIGHT_ASSETS: ReadonlySet<string> = new Set([
  'lantern',
  'brazier',
  'siege_brazier',
  'torch',
  'fireplace',
  'watch_beacon',
  'modern_streetlight',
  'modern_bollard',
  'neon_sign_vertical',
  'neon_sign_horizontal',
  'vending_machine',
]);

const appendLandmarkAndPoiLights = (
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
  lights: WorldNightLight[],
): void => {
  for (const poi of pois) {
    const emitsLight = isWorldPropAsset(poi.asset)
      ? propSpecOf(poi.asset).emitsLight
      : POI_LIGHT_ASSETS.has(poi.asset);
    if (!emitsLight) continue;
    const urban = resolveUrbanNightLightProfile(poi.asset, poi.asset, poi.position, poi.name);
    if (urban) {
      lights.push(buildUrbanNightLight(`light_poi_${poi.name}`, poi, urban));
      continue;
    }
    lights.push({
      id: `light_poi_${poi.name}`,
      sourceKind: 'poi',
      fixture: 'accent',
      position: [round2(poi.position[0]), round2(poi.position[1] + 2.2), round2(poi.position[2])],
      color: '#ffd28a',
      radius: 10,
      intensity: 1.1,
    });
  }
  for (const lm of landmarks) {
    if (lm.kind !== 'lighthouse') continue;
    lights.push({
      id: `light_lm_${lm.name}`,
      sourceKind: 'landmark',
      fixture: 'beacon',
      position: [round2(lm.position[0]), round2(lm.peakY), round2(lm.position[2])],
      color: '#ffe09c',
      radius: 42,
      intensity: 2.8,
    });
  }
};

const collectDeclaredNightLights = (
  settlements: readonly WorldCompiledSettlement[],
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
): readonly WorldNightLight[] => {
  const lights: WorldNightLight[] = [];
  for (const s of settlements) appendSettlementLights(s, lights);
  appendLandmarkAndPoiLights(pois, landmarks, lights);
  return lights;
};

const INWARD: Readonly<Record<string, Vec3>> = {
  north: [0, 0, 1],
  south: [0, 0, -1],
  east: [-1, 0, 0],
  west: [1, 0, 0],
};

type StructureGrid = NonNullable<WorldStructureRef['grid']>;
type InteriorRoom = NonNullable<StructureGrid['interiors']>[number];

/** A box in the structure output frame, from its low corner to its high one. */
interface FrameBox {
  readonly from: Vec3;
  readonly to: Vec3;
}

const roomFrameBox = (grid: StructureGrid, room: InteriorRoom): FrameBox => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const [ax, ay, az] = room.input.bounds_from;
  const [bx, by, bz] = room.input.bounds_to;
  return { from: [ax + dx, ay + dy, az + dz], to: [bx + 1 + dx, by + 1 + dy, bz + 1 + dz] };
};

const shellFrameBox = (grid: StructureGrid): FrameBox => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  return { from: [dx, dy, dz], to: [grid.size[0] + dx, grid.size[1] + dy, grid.size[2] + dz] };
};

const placedBox = (placement: WorldCompiledPlacement, { from, to }: FrameBox) => {
  const a = placementWorldPoint(placement, from);
  const b = placementWorldPoint(placement, to);
  return {
    min: [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])] as Vec3,
    max: [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])] as Vec3,
  };
};

const zoneFrameBox = (grid: StructureGrid, zone: StructureGrid['rooms'][number]): FrameBox => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  return {
    from: [zone.from[0] + dx, zone.from[1] + dy, zone.from[2] + dz],
    to: [zone.to[0] + 1 + dx, zone.to[1] + 1 + dy, zone.to[2] + 1 + dz],
  };
};

const frameBoxVolume = ({ from, to }: FrameBox): number =>
  (to[0] - from[0]) * (to[1] - from[1]) * (to[2] - from[2]);

/**
 * The box a viewer must stand in for a fixture's reserved indoor slot. The smallest declared zone
 * holding the fixture decides first: an open zone (a porch) leaves it with no enclosure, so it
 * ranks like any outdoor light, and an enclosed zone bounds it. Only a fixture in no zone falls
 * back to the whole building shell.
 */
const lightEnclosure = (
  grid: StructureGrid,
  placement: WorldCompiledPlacement,
  [x, y, z]: Vec3,
): WorldLightEnclosure | undefined => {
  const inside = ({ from, to }: FrameBox) =>
    x >= from[0] && x <= to[0] && y >= from[1] && y <= to[1] && z >= from[2] && z <= to[2];
  const zone = grid.rooms
    .map((room) => ({ enclosed: room.enclosed, box: zoneFrameBox(grid, room) }))
    .filter(({ box }) => inside(box))
    .sort((a, b) => frameBoxVolume(a.box) - frameBoxVolume(b.box))[0];
  if (zone && !zone.enclosed) return undefined;
  const { min, max } = placedBox(placement, zone?.box ?? shellFrameBox(grid));
  return {
    min: [round2(min[0]), round2(min[1]), round2(min[2])],
    max: [round2(max[0]), round2(max[1]), round2(max[2])],
  };
};

const appendSunShafts = (
  shafts: WorldSunShaft[],
  placement: WorldCompiledPlacement,
  grid: StructureGrid,
): void => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const point = ([x, y, z]: Vec3) => placementWorldPoint(placement, [x + dx, y + dy, z + dz]);
  for (const room of grid.interiors ?? []) {
    const walls = new Map(room.input.openings.map((opening) => [opening.id, opening.wall]));
    const { min, max: roomMax } = placedBox(placement, roomFrameBox(grid, room));
    const roomMin: Vec3 = [min[0], min[1] + 1, min[2]];
    for (const shaft of room.sun_shafts) {
      const wall = walls.get(shaft.opening_id);
      if (!wall) continue;
      const [a, b, c, d] = shaft.corners;
      shafts.push({
        corners: [point(a), point(b), point(c), point(d)],
        inward: placementWorldDirection(placement, INWARD[wall]!),
        roomMin,
        roomMax,
        alpha: shaft.alpha_top,
      });
    }
  }
};

const localStructureLights = (ref: WorldStructureRef): LitBuilding['lights'] => {
  if (!ref.grid) return [];
  const blocks = ref.blockDescriptors ?? ref.grid.states.map(describeBlockState);
  return computeStructureLighting(ref.grid, blocks).lights;
};

const placeStructureLights = (
  prefix: string,
  { placement, grid, lights: descriptors }: LitBuilding,
  out: WorldNightLight[],
  modernUrban: boolean,
): void => {
  for (const light of descriptors) {
    const key = light.kind === 'hearth';
    const enclosure = lightEnclosure(grid, placement, light.position);
    const flicker = modernUrban
      ? 0
      : key
        ? 0.1
        : light.kind === 'torch' || light.kind === 'emissive_prop'
          ? 0.045
          : 0;
    out.push({
      id: `${prefix}/${light.id}`,
      sourceKind: 'building',
      fixture: 'interior',
      position: placementWorldPoint(placement, light.position),
      color: light.color,
      intensity: light.intensity,
      radius: light.radius,
      ...(key ? { shadow: true } : {}),
      ...(flicker ? { flicker } : {}),
      ...(enclosure ? { enclosure } : {}),
    });
  }
};

/** Finds the compiled buildings of a settlement, lighting each distinct structure once. */
const createBuildingIndex = (
  structures: Readonly<Record<string, WorldStructureRef>> | undefined,
): ((s: WorldCompiledSettlement) => readonly LitBuilding[]) => {
  const localLights = new Map<WorldStructureRef, LitBuilding['lights']>();
  return (s) =>
    s.placements.flatMap((placement) => {
      const ref = structures?.[placement.structure];
      if (!ref?.grid) return [];
      const lights = localLights.get(ref) ?? localStructureLights(ref);
      localLights.set(ref, lights);
      return [{ placement, grid: ref.grid, lights }];
    });
};

const collectStructureLighting = (
  settlements: readonly WorldCompiledSettlement[],
  buildingsOf: ReturnType<typeof createBuildingIndex>,
): Pick<WorldLivingState, 'interiorLights' | 'sunShafts'> => {
  const interiorLights: WorldNightLight[] = [];
  const sunShafts: WorldSunShaft[] = [];
  for (const settlement of settlements) {
    const modernUrban = settlement.regime === 'modern_urban';
    for (const building of buildingsOf(settlement)) {
      const prefix = `${settlement.name}/${building.placement.alias}`;
      placeStructureLights(prefix, building, interiorLights, modernUrban);
      appendSunShafts(sunShafts, building.placement, building.grid);
    }
  }
  return {
    ...(interiorLights.length ? { interiorLights } : {}),
    ...(sunShafts.length ? { sunShafts } : {}),
  };
};

const presentClimates = (climates: Uint8Array): ReadonlySet<string> => {
  const seen = new Set<string>();
  for (const idx of new Set(climates)) seen.add(climateAt(idx));
  return seen;
};

/**
 * Emits day/night time stages derived from the authored atmosphere, the weather presets
 * whose climates occur in the compiled world, declared-only night lights, and, given the finished
 * ground to walk on, the life of its settlements.
 */
export const compileLivingWorldState = (
  source: WorldSourceUnit,
  climates: Uint8Array,
  settlements: readonly WorldCompiledSettlement[],
  pois: readonly WorldCompiledPoi[],
  landmarks: readonly WorldCompiledLandmark[],
  caves: readonly WorldCompiledCave[] = [],
  structures?: Readonly<Record<string, WorldStructureRef>>,
  walk?: WorldWalkContext,
): WorldLivingState => {
  const present = presentClimates(climates);
  const buildingsOf = createBuildingIndex(structures);
  const life = walk && compileWorldLife(walk, buildingsOf);
  const subterraneanLights = collectCaveSubterraneanLights(caves);
  const isModernUrban = settlements.some((s) => s.regime === 'modern_urban');
  return {
    defaultStage: WORLD_LIGHT_PRESETS[source.atmosphere.preset].anchorStage,
    timeStages: deriveTimeStages(source.atmosphere, isModernUrban),
    weatherPresets: WEATHER_PRESETS.filter((w) => w.climates.some((c) => present.has(c))),
    nightLights: collectDeclaredNightLights(settlements, pois, landmarks),
    ...collectStructureLighting(settlements, buildingsOf),
    ...(subterraneanLights.length > 0 ? { subterraneanLights } : {}),
    ...(isModernUrban ? { atmosphereProfile: 'modern_urban' as const, maxPointLights: 24 } : {}),
    ...(life ? { life } : {}),
  };
};
