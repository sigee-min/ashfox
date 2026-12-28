/**
 * The ground of every column and the small plants on it. A column takes the role of the terrain
 * under it (submerged bed, dry shore, steep rock, else top) and one layer of that role's surface,
 * by the selector that paves; a constructed surface takes it over. Under the skin, `soil` reaches
 * down `soilDepthTicks` and `rock` below. Both are cut per tile from the plan, and the plan holds
 * nothing per cell.
 */
import { worldBlockHash } from '../../../math/blockHash';
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldDecoration } from '../../../project/world/intent';
import type { RegionGround } from '../regions';
import { contentOf, sectionOf, squareOf, surfaceOf } from './lookup';
import { measureObject } from './measure';
import { blockSalt } from './populate';
import { mixLayer } from './surfaceMix';
import {
  GROUND_ROLES,
  RegionalFailure,
  type DecorationGroup,
  type GroundRole,
  type PlanGround,
  type PlanSurface,
  type RegionalInput,
  type RegionalPlan,
  type TileColumns,
  type TileContent,
} from './types';

const BUILT = GROUND_ROLES.indexOf('built');

/** A decoration is a small thing on its cell: one that is wider or has a crown is refused. */
const checkSmall = (input: RegionalInput, decoration: WorldDecoration, span: SourceSpan) => {
  const source = input.objectOf(decoration.source);
  const { sizeX, sizeZ, crown } = measureObject(source, input.intent.block / 1000);
  if (sizeX === 1 && sizeZ === 1 && crown === 0) return;
  const size = `${sizeX} by ${sizeZ} cells${crown ? ' with a crown' : ''}`;
  const message = `Decoration "${decoration.use.name}" takes ${size}; it must fit into one cell.`;
  throw new RegionalFailure({ code: 'world.decoration-too-large', message, span });
};

/** The surfaces that face the plinths and cuts of the lots. */
const foundationsOf = ({ intent, packs }: RegionalInput): PlanSurface[] =>
  intent.places.flatMap(({ use, span }) =>
    use.flatMap((ref) => {
      const { foundation } = contentOf(packs, ref, 'structure', span);
      return foundation ? [surfaceOf(packs, foundation, span)] : [];
    }),
  );

/** The surfaces of a world, its ground roles first, then those of its paths, plazas and walks. */
export const planGround = (
  input: RegionalInput,
): { readonly surfaces: readonly PlanSurface[]; readonly ground: PlanGround } => {
  const { intent, packs } = input;
  const block = intent.terrains[0]!;
  const { ground } = contentOf(packs, block.preset, 'terrain', block.span);
  const surfaces = new Map<string, PlanSurface>();
  const indexOf = (surface: PlanSurface): number => {
    if (!surfaces.has(surface.id)) surfaces.set(surface.id, surface);
    return [...surfaces.keys()].indexOf(surface.id);
  };
  const roles = (['top', 'shore', 'rock', 'bed', 'soil'] as const).map((role) => {
    const surface = surfaceOf(packs, ground[role], block.span);
    if (surface.decoration) checkSmall(input, surface.decoration, block.span);
    return [role, indexOf(surface)] as const;
  });
  const walks = intent.zones.map((zone) => ({ surface: zone.walk_surface, span: zone.span }));
  for (const { surface: ref, span } of [...intent.paths, ...walks]) {
    if (ref) indexOf(surfaceOf(packs, { path: ref.packPath, name: ref.name }, span));
  }
  const squares = intent.plazas.map(({ style, span }) =>
    squareOf(packs, { path: style.packPath, name: style.name }, span),
  );
  for (const path of intent.paths) {
    const { surfaces: section, end, junction } = sectionOf(packs, path);
    for (const surface of Object.values(section)) if (surface) indexOf(surface);
    squares.push(end, ...(junction ? [junction] : []));
  }
  for (const { field, rings } of squares) {
    indexOf(field);
    for (const ring of rings) indexOf(ring.surface);
  }
  for (const surface of foundationsOf(input)) indexOf(surface);
  const thresholds = block.preset.thresholds ?? {};
  return {
    surfaces: [...surfaces.values()],
    ground: {
      surfaceOf: Object.fromEntries(roles) as PlanGround['surfaceOf'],
      soilDepthTicks: thresholds.soil_depth ?? 0,
      shoreBlocks: thresholds.shore_width ?? 0,
      rockSlope: thresholds.rock_slope,
    },
  };
};

export const tileColumns = (
  plan: RegionalPlan,
  terrain: RegionGround,
  content: TileContent | undefined,
): TileColumns => {
  const { minX, minZ, tileBlocks, waterKind, waterDistance, slope, stride = 1 } = terrain;
  const { surfaceOf, shoreBlocks, rockSlope } = plan.ground;
  const size = tileBlocks * tileBlocks;
  const columns = {
    role: new Uint8Array(size),
    surface: new Uint8Array(size),
    layer: new Uint8Array(size),
    soil: new Uint8Array(size),
    rock: new Uint8Array(size),
  };
  for (let at = 0; at < size; at += 1) {
    const x = minX + (at % tileBlocks) * stride;
    const z = minZ + Math.floor(at / tileBlocks) * stride;
    const pick = (surface: number) => {
      const mix = plan.surfaces[surface]!;
      return mix.layers.length > 1 ? mixLayer(plan.seed, mix, x, z, 0) : 0;
    };
    // A slope is in ticks of half a block per block.
    const steep = rockSlope !== undefined && slope[at]! / 2 >= rockSlope;
    let role: GroundRole = steep ? 'rock' : 'top';
    if (waterDistance[at]! <= shoreBlocks) role = 'shore';
    if (waterKind[at]) role = 'bed';
    columns.role[at] = GROUND_ROLES.indexOf(role);
    columns.surface[at] = surfaceOf[role];
    columns.layer[at] = pick(surfaceOf[role]);
    columns.soil[at] = pick(surfaceOf.soil);
    columns.rock[at] = pick(surfaceOf.rock);
  }
  // A bridge deck stands over its column; every other constructed surface is the column's skin.
  for (const cell of content?.ground ?? []) {
    if (cell.surface === 'bridge') continue;
    const at = (cell.z - minZ) * tileBlocks + (cell.x - minX);
    columns.role[at] = BUILT;
    if (cell.paving === undefined) continue;
    columns.surface[at] = plan.surfaces.findIndex((surface) => surface.id === cell.paving);
    columns.layer[at] = cell.material!;
  }
  return columns;
};

/**
 * The decoration of the free columns: dry, unpaved, no bearing column of a house. Each has its
 * own number from the seed and its signed world cell; below the density it carries one.
 */
export const tileDecorations = (
  plan: RegionalPlan,
  terrain: RegionGround,
  columns: TileColumns,
  content: TileContent | undefined,
): DecorationGroup[] => {
  const { minX, minZ, tileBlocks, waterKind } = terrain;
  const taken = Uint8Array.from(waterKind);
  for (const box of [
    ...[
      ...(content?.ground ?? []),
      ...(content?.contacts ?? []).filter((cell) => cell.bearing),
    ].map(({ x, z }) => ({ minX: x, minZ: z, maxX: x, maxZ: z })),
    ...(content?.objects ?? []).map((object) => object.footprint),
  ]) {
    for (let z = box.minZ; z <= box.maxZ; z += 1) {
      for (let x = box.minX; x <= box.maxX; x += 1) {
        if (x >= minX && x < minX + tileBlocks && z >= minZ && z < minZ + tileBlocks)
          taken[(z - minZ) * tileBlocks + x - minX] = 1;
      }
    }
  }
  const salt = blockSalt('decoration', plan.seed);
  const groups = new Map<WorldDecoration, { cells: number[]; turns: number[] }>();
  for (let at = 0; at < taken.length; at += 1) {
    const decoration = plan.surfaces[columns.surface[at]!]!.decoration;
    if (terrain.heights[at] === plan.field.floor || taken[at] || !decoration) continue;
    const x = minX + (at % tileBlocks);
    const z = minZ + Math.floor(at / tileBlocks);
    const hash = worldBlockHash(x, 0, z, salt);
    if (hash / 0x100000000 >= decoration.density) continue;
    let group = groups.get(decoration);
    if (!group) groups.set(decoration, (group = { cells: [], turns: [] }));
    group.cells.push(at);
    group.turns.push(hash & 3);
  }
  return [...groups].map(([{ use, source }, { cells, turns }]) => ({
    use,
    source,
    cells: Uint32Array.from(cells),
    turns: Uint8Array.from(turns),
  }));
};
