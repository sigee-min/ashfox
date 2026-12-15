import type { RoadBindings } from './biomeProfiles';
import {
  ROAD_MARKINGS,
  ROAD_SURFACES,
  type WorldRoadSurface,
} from '../../../../library/sdk/spec/roadSurfaces';
import type { SettlementTheme, WorldCompiledLane, WorldZ3TileRole } from './contract';
import { type Markings, createSurfaceLookup } from './surfaceLookup';

export { ROAD_SURFACES };

export const surfaceIndexOf = (surface: WorldRoadSurface): number => ROAD_SURFACES[surface].id;
export const URBAN_ROAD_SURFACE_CODES = Object.fromEntries(
  Object.entries(ROAD_MARKINGS).map(([name, marking]) => [name, marking.id]),
) as { readonly [K in keyof Markings]: Markings[K]['id'] };
export const roadSurfaceAt: ReturnType<typeof createSurfaceLookup> =
  createSurfaceLookup(ROAD_SURFACES);
export const resolveRoadSlopeTile = (
  bindings: RoadBindings,
  id: number,
  mask: number,
): WorldZ3TileRole => {
  const slope = roadSurfaceAt(id).slope;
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
