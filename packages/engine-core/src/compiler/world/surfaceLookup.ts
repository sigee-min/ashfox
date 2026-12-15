import {
  ROAD_MARKINGS,
  type WorldRoadSurface,
  type RoadSurfaceDeclaration,
} from '../../../../library/sdk/spec/roadSurfaces';

export type Markings = typeof ROAD_MARKINGS;

type Surface = Required<RoadSurfaceDeclaration>;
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
      tunnelTile: data.tunnelTile ?? data.coreTile,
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
