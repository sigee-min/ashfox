import type { RoadBindings } from './biomeProfiles';
import {
  ROAD_MARKINGS,
  ROAD_SURFACES,
  type RoadSurfaceDeclaration,
  type WorldRoadSurface,
} from '../../../../library/sdk/spec/roadSurfaces';
import type { SettlementTheme, WorldCompiledLane, WorldZ3TileRole } from './contract';

export { ROAD_SURFACES };

type Markings = typeof ROAD_MARKINGS;
type Surface = Required<RoadSurfaceDeclaration>;
type Paint = Markings[keyof Markings];

interface CompiledSurface {
  readonly name: string;
  readonly slope: Surface;
  readonly section: (Surface | Paint) & { readonly topRot90?: true };
  readonly mapColor: readonly [number, number, number];
}

const createSurfaceLookup = (
  authored: Readonly<Record<WorldRoadSurface, RoadSurfaceDeclaration>>,
) => {
  const byId: CompiledSurface[] = [];
  const add = (id: number, value: CompiledSurface) => {
    if (!Number.isInteger(id) || id < 0 || id > 255 || byId[id])
      throw new RangeError(`Invalid or duplicate road surface ID ${id}`);
    byId[id] = value;
  };
  for (const [name, data] of Object.entries(authored)) {
    const surface = { ...data, tunnelTile: data.tunnelTile ?? data.coreTile };
    add(surface.id, { name, slope: surface, section: surface, mapColor: surface.mapColor });
  }
  for (const [name, section] of Object.entries(ROAD_MARKINGS)) {
    const slope = byId[authored[section.base].id]!.slope;
    add(section.id, {
      name,
      section,
      slope,
      mapColor: 'mapColor' in section ? section.mapColor : slope.mapColor,
    });
  }
  return (id: number) => {
    const value = byId[id];
    if (!value) throw new RangeError(`Unknown road surface ID ${id}`);
    return value;
  };
};

export const surfaceIndexOf = (surface: WorldRoadSurface): number => ROAD_SURFACES[surface].id;
export const URBAN_ROAD_SURFACE_CODES = Object.fromEntries(
  Object.entries(ROAD_MARKINGS).map(([name, marking]) => [name, marking.id]),
) as { readonly [K in keyof Markings]: Markings[K]['id'] };
export const roadSurfaceAt = createSurfaceLookup(ROAD_SURFACES);
/** Single canonical road surface tile selector shared by road slopes, civil sync, and columns. */
export const resolveRoadColumnTile = (
  bindings: RoadBindings,
  mask: number,
  code: number,
  strip?: { readonly code: number; readonly tile: string },
): WorldZ3TileRole | null => {
  const slope = roadSurfaceAt(code).slope;
  if (mask < slope.edgeMin) return null;
  if (strip && strip.code === code) return strip.tile as WorldZ3TileRole;
  return bindings[mask >= slope.coreMin ? slope.coreTile : slope.edgeTile];
};

export const streetSection = (
  theme: SettlementTheme,
  lane: Pick<WorldCompiledLane, 'rank' | 'width'>,
) => {
  const wide =
    theme.avenue_min === undefined ? lane.rank === 'avenue' : lane.width >= theme.avenue_min;
  return wide ? theme.avenue : theme.road;
};
