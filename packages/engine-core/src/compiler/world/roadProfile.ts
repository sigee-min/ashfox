import type { RecordEntry, RecordRegistry } from '../../project/stdlib/records';
import type {
  WorldRoadProfileRef,
  WorldRoadSpec,
  WorldRoadSurface,
} from '../../project/world/contract';
import { WORLD_ROAD_MAX_WIDTH } from '../../project/world/limits';
import { failWorld } from '../../project/world/parseSpec';
import { SourceFailureError, sourceLocation } from '../../project/source/failure';
import { surfaceTile, type RoadBindings } from './biomeProfiles';
import type {
  WorldRoadEdge,
  WorldRoadEdgeKind,
  WorldRoadLane,
  WorldRoadLaneUse,
  WorldRoadProfile,
} from './contract';
import { ROAD_SURFACES, roadSurfaceAt, URBAN_ROAD_SURFACE_CODES } from './roadSurface';

export type RoadLaneUse = WorldRoadLaneUse;
export type RoadEdgeKind = WorldRoadEdgeKind;
export type ResolvedRoadLane = WorldRoadLane;
export type ResolvedRoadEdge = WorldRoadEdge;
export type ResolvedRoadProfile = WorldRoadProfile;

export interface RoadTileOverride {
  code: number;
  tile: string;
  verge?: 'curb' | 'drain' | 'none';
}

export interface RoadCurbProfile {
  readonly height: number;
  readonly cells: Record<number, number>;
}

/**
 * Deterministic existing geometric road class selected by core lane `use` when a `road_profile`
 * core tile does not match any built-in `ROAD_SURFACES` core binding. Actual material tiles are
 * always preserved separately through per-cell `roadTiles` overrides.
 */
const CUSTOM_ROAD_CLASS_BY_USE: Readonly<Record<RoadLaneUse, WorldRoadSurface>> = {
  drive: 'asphalt',
  cycle: 'asphalt',
  rail: 'concrete',
  walk: 'stone',
  median: 'concrete',
  verge: 'dirt',
};

const WIDTH_MATCH_EPS = 1e-4;

const findBuiltInSurface = (
  bindings: RoadBindings,
  coreSurface: string,
): WorldRoadSurface | undefined => {
  for (const [name, decl] of Object.entries(ROAD_SURFACES)) {
    if (bindings[decl.coreTile] === coreSurface) return name as WorldRoadSurface;
  }
  return undefined;
};

/** Single canonical `road_profile` resolver shared by settlement streets and direct world roads. */
export const resolveRoadProfile = (
  records: RecordRegistry,
  bindings: RoadBindings,
  { file, id, value }: RecordEntry<'road_profile'>,
): ResolvedRoadProfile => {
  const tile = (surfaceId: string) => surfaceTile(records, file, surfaceId);
  const width = value.lanes.reduce((sum, lane) => sum + lane.width, 0);
  let left = -width / 2;
  const lanes: ResolvedRoadLane[] = value.lanes.map((lane) => {
    const offset = left + lane.width / 2;
    left += lane.width;
    return { ...lane, offset, surface: tile(lane.surface) };
  });
  const core = lanes.find((lane) => lane.use === 'drive') ?? lanes[0]!;
  const matched = findBuiltInSurface(bindings, core.surface);
  const surfaceClass = matched ?? CUSTOM_ROAD_CLASS_BY_USE[core.use];
  const edge: ResolvedRoadEdge = value.edge.surface
    ? { ...value.edge, surface: tile(value.edge.surface) }
    : value.edge;
  return {
    ref: id,
    surfaceClass,
    customCore: matched === undefined,
    code: ROAD_SURFACES[surfaceClass].id,
    width,
    wear: value.wear,
    lanes,
    edge,
  };
};

const lookupRoadProfileEntry = (
  records: RecordRegistry,
  owner: string,
  surfaceRef: WorldRoadProfileRef,
): RecordEntry<'road_profile'> => {
  try {
    return records.get('road_profile', { file: owner, id: surfaceRef.ref });
  } catch (err) {
    if (err instanceof SourceFailureError) {
      throw new SourceFailureError(
        err.diagnostics.map((d) =>
          d.location ? d : { ...d, file: owner, location: sourceLocation(owner, surfaceRef.span) },
        ),
      );
    }
    throw err;
  }
};

/** Resolves a direct world road's qualified `road_profile` reference and enforces width parity. */
export const resolveDirectRoadProfile = (
  records: RecordRegistry,
  bindings: RoadBindings,
  spec: WorldRoadSpec,
  owner: string,
): {
  readonly road: WorldRoadSpec & { readonly surface: WorldRoadSurface };
  readonly profile: ResolvedRoadProfile;
} => {
  if (typeof spec.surface === 'string') {
    throw new Error(`Expected qualified road_profile reference for road ${spec.name}`);
  }
  const surfaceRef = spec.surface;
  const entry = lookupRoadProfileEntry(records, owner, surfaceRef);
  const profile = resolveRoadProfile(records, bindings, entry);
  if (profile.width <= 0 || profile.width > WORLD_ROAD_MAX_WIDTH) {
    failWorld(
      owner,
      surfaceRef.span,
      `road profile ${surfaceRef.ref} width in (0, ${WORLD_ROAD_MAX_WIDTH}]`,
      String(profile.width),
    );
  }
  if (spec.widthSpan && Math.abs(spec.width - profile.width) > WIDTH_MATCH_EPS) {
    failWorld(
      owner,
      spec.widthSpan,
      `road ${spec.name} width matching ${surfaceRef.ref} (${profile.width}m)`,
      `${spec.width}m`,
    );
  }
  return {
    road: {
      ...spec,
      width: profile.width,
      surface: profile.surfaceClass,
    },
    profile,
  };
};

/** Fails immediately before rasterization if an unresolved profile reference reaches grading. */
export const assertResolvedRoadSurface = (
  item: Pick<WorldRoadSpec, 'name' | 'surface' | 'span'>,
  file = '',
): WorldRoadSurface => {
  if (typeof item.surface === 'string') return item.surface;
  throw new SourceFailureError([
    {
      code: 'world.road.unresolved',
      file,
      location: sourceLocation(file, item.surface.span),
      message: `Unresolved road_profile reference ${item.surface.ref} on road ${item.name}`,
    },
  ]);
};

/** Selects the ordered lane strip at signed `lateral` offset across an `actualWidth` road. */
export const selectRoadLane = <L extends { readonly offset: number; readonly width: number }>(
  section: { readonly lanes: readonly L[]; readonly width: number },
  lateral: number,
  actualWidth: number,
): L => {
  const pos = (lateral * section.width) / actualWidth;
  return section.lanes.find((s) => pos < s.offset + s.width / 2) ?? section.lanes.at(-1)!;
};

/** Shared curb/gutter/shoulder edge classifier for settlement streets and direct roads. */
export const resolveRoadEdgeCell = (
  edge: Pick<ResolvedRoadEdge, 'kind' | 'surface'> | undefined,
  along: number,
  totalLen: number,
): {
  readonly code: number;
  readonly verge: 'curb' | 'drain' | 'none';
  readonly tile: string;
} | null => {
  const kind = edge?.kind ?? 'curb';
  if (kind === 'none') return null;
  const codes = URBAN_ROAD_SURFACE_CODES;
  const drain =
    kind === 'gutter' ||
    (kind === 'curb' && along >= 3 && along <= totalLen - 3 && Math.floor(along) % 12 === 6);
  const verge = drain ? 'drain' : kind === 'curb' ? 'curb' : 'none';
  const code = drain
    ? codes.stormDrainGrate
    : verge === 'none'
      ? codes.sidewalkPaver
      : codes.curbStone;
  const core = roadSurfaceAt(code).section.coreTile;
  const surface = drain && kind === 'curb' ? undefined : edge?.surface;
  return { code, verge, tile: surface ?? core };
};

/** Writes per-cell `roadTiles` and `curbProfile` overrides, clearing stale values when absent. */
export const writeRoadCellOverrides = (
  roadTiles: Record<number, RoadTileOverride> | undefined,
  curbProfile: RoadCurbProfile | undefined,
  idx: number,
  surface: number,
  tileOverride?: RoadTileOverride,
  curbHeightM?: number,
): void => {
  if (roadTiles) {
    if (tileOverride) roadTiles[idx] = tileOverride;
    else if (roadTiles[idx]) delete roadTiles[idx];
  }
  if (!curbProfile) return;
  if (
    curbHeightM !== undefined &&
    curbHeightM !== curbProfile.height &&
    (surface === URBAN_ROAD_SURFACE_CODES.curbStone ||
      surface === URBAN_ROAD_SURFACE_CODES.sidewalkPaver)
  ) {
    curbProfile.cells[idx] = curbHeightM;
  } else if (curbProfile.cells[idx] !== undefined) {
    delete curbProfile.cells[idx];
  }
};
