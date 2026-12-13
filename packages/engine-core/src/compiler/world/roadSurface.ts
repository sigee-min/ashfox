import { ROAD_TILES } from './contractWorldEnv';
import {
  ROAD_MARKINGS,
  ROAD_SURFACES,
  type WorldRoadSurface,
  type RoadSurfaceDeclaration,
} from '../../../../library/sdk/spec/roadSurfaces';
import type { WorldZ3TileRole } from './contract';

export { ROAD_SURFACES };

export const surfaceIndexOf = (surface: WorldRoadSurface): number => ROAD_SURFACES[surface].id;

type Markings = typeof ROAD_MARKINGS;
export const URBAN_ROAD_SURFACE_CODES = Object.fromEntries(
  Object.entries(ROAD_MARKINGS).map(([name, marking]) => [name, marking.id]),
) as { readonly [K in keyof Markings]: Markings[K]['id'] };

type RoadTile = (typeof ROAD_TILES)[keyof typeof ROAD_TILES];
type Surface = Omit<RoadSurfaceDeclaration, 'coreTile' | 'edgeTile' | 'tunnelTile'> & {
  readonly coreTile: RoadTile;
  readonly edgeTile: RoadTile;
  readonly tunnelTile: RoadTile;
};
type Paint = Markings[keyof Markings];
interface CompiledSurface {
  readonly name: string;
  readonly slope: Surface;
  readonly section: (Surface | Paint) & { readonly topRot90?: true };
  readonly mapColor: readonly [number, number, number];
}

/** Reject collisions and truncation before any code reaches the byte grid. */
export const createSurfaceLookup = (
  authored: Readonly<Record<WorldRoadSurface, RoadSurfaceDeclaration>>,
) => {
  const byId: CompiledSurface[] = [];
  const add = (id: number, value: CompiledSurface) => {
    if (!Number.isInteger(id) || id < 0 || id > 255 || byId[id])
      throw new RangeError(`Invalid or duplicate road surface ID ${id}`);
    byId[id] = value;
  };
  for (const [name, data] of Object.entries(authored)) {
    const surface = {
      ...data,
      coreTile: ROAD_TILES[data.coreTile],
      edgeTile: ROAD_TILES[data.edgeTile],
      tunnelTile: ROAD_TILES[data.tunnelTile ?? data.coreTile],
    };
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
export const roadSurfaceAt = createSurfaceLookup(ROAD_SURFACES);
export const resolveRoadSlopeTile = (id: number, mask: number): WorldZ3TileRole => {
  const slope = roadSurfaceAt(id).slope;
  return mask >= slope.coreMin ? slope.coreTile : slope.edgeTile;
};
