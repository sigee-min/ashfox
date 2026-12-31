/**
 * The ground of every column and the small plants on it. A column takes the role of the terrain
 * under it (submerged bed, dry shore, steep rock, else top) and one layer of that role's surface,
 * by the selector that paves; a constructed surface takes it over. Under the skin, `soil` reaches
 * down `soilDepthTicks` and `rock` below. Both are cut per tile from the plan, and the plan holds
 * nothing per cell.
 */
import { blockSalt, worldBlockHash } from '../../../math/blockHash';
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldDecoration } from '../../../project/world/intent';
import { freeVoxel } from '../support';
import { candidates, contributors, weightsAt } from '../regions/fields';
import type { RegionGround } from '../regions';
import { contentOf, sectionOf, squareOf, surfaceOf } from './lookup';
import { measureObject } from './measure';
import { volumeNoise } from './volume';
import { mixLayer } from './surfaceMix';
import {
  GROUND_ROLES,
  RegionalFailure,
  type DecorationGroup,
  type GroundRole,
  type GroundFamily,
  type GroundChoice,
  type PlanGround,
  type PlanSurface,
  type RegionalInput,
  type RegionalPlan,
  type RegionalTile,
  type TileColumns,
  type TileContent,
} from './types';

const BUILT = GROUND_ROLES.indexOf('built');

/** A decoration is a small thing on its cell: one that is wider or has a crown is refused. */
const checkSmall = (input: RegionalInput, decoration: WorldDecoration, span: SourceSpan) => {
  if (!decoration.source) return;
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

function groundFamilies(
  input: RegionalInput,
  domainId: string,
  indexOf: (surface: PlanSurface) => number,
): PlanGround {
  const { intent, packs } = input;
  const families = new Map<string, GroundFamily>();
  const unique = new Map<string, GroundFamily>();
  for (const block of intent.terrains) {
    const { ground } = contentOf(packs, block.preset, 'terrain', block.span);
    const roles = (['top', 'shore', 'rock', 'bed', 'soil'] as const).map((role) => {
      const surface = surfaceOf(packs, ground[role], block.span);
      if (surface.decoration) checkSmall(input, surface.decoration, block.span);
      return [role, indexOf(surface)] as const;
    });
    const thresholds = block.preset.thresholds ?? {};
    const family = {
      surfaceOf: Object.fromEntries(roles) as GroundFamily['surfaceOf'],
      soilDepthTicks: thresholds.soil_depth ?? 0,
      shoreBlocks: thresholds.shore_width ?? 0,
      rockSlope: thresholds.rock_slope,
    };
    const key = JSON.stringify(family);
    if (!unique.has(key)) unique.set(key, family);
    families.set(block.symbol, unique.get(key)!);
  }
  return {
    domain: families.get(domainId)!,
    families,
    shoreBlocks: Math.max(...[...unique.values()].map((f) => f.shoreBlocks)),
  };
}

/** The surfaces of a world, its ground roles first, then those of its paths, plazas and walks. */
export const planGround = (
  input: RegionalInput,
  domainId: string,
): { readonly surfaces: readonly PlanSurface[]; readonly ground: PlanGround } => {
  const { intent, packs } = input;

  const surfaces = new Map<string, PlanSurface>();
  const indexOf = (surface: PlanSurface): number => {
    if (!surfaces.has(surface.id)) surfaces.set(surface.id, surface);
    return [...surfaces.keys()].indexOf(surface.id);
  };
  const ground = groundFamilies(input, domainId, indexOf);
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
  return {
    surfaces: [...surfaces.values()],
    ground,
  };
};

// Group identical families before drawing a patch. Splitting one source into
// equal contributors cannot create a new material boundary.
function familyAt(
  plan: RegionalPlan,
  x: number,
  z: number,
  y: number,
  samples: ReturnType<typeof contributors>,
) {
  const { domain, families } = plan.ground;
  const mix = weightsAt(samples, y);
  const weights = new Map([[domain, mix.domain]]);
  let exposure = 0;
  for (const { source, weight, exposed } of mix.active) {
    if (exposed) exposure += weight;
    const family = families.get(source.preset.id)!;
    weights.set(family, (weights.get(family) ?? 0) + weight);
  }
  // Bounded, continuous competition preserves dominant cover even on a steep
  // face. A trace of the domain cannot win a whole cell at a phase wrap.
  let family = domain,
    best = 0;
  for (const [candidate, weight] of weights) {
    const patch = volumeNoise(x, y - 0.5, z, {
      period: 9,
      salt: plan.seed ^ candidate.surfaceOf.top,
    });
    const score = weight * (1 + 0.55 * patch);
    if (score > best) {
      best = score;
      family = candidate;
    }
  }
  return { family, exposed: exposure > 0.5 };
}

// Project the same world-space beds onto the skin, lip and buried spans.
// Elevation and dip are independent of the local cap and shelf heights.
function bedLayer(plan: RegionalPlan, id: number, x: number, y: number, z: number) {
  const mix = plan.surfaces[id]!;
  if (mix.layers.length === 1) return 0;
  const dip = volumeNoise(x, y, z, { period: 18, salt: plan.seed });
  return mixLayer(plan.seed, mix, (x - z) / 8, y / 2 + (x + z) / 24 + dip, 0);
}

// Trace only the rock a slope can expose. Project the authored surface patch
// along dipping strata and keep just the changes, never one record per tick.
function rockBeds(
  plan: RegionalPlan,
  band: ((y: number) => GroundFamily) | undefined,
  x: number,
  z: number,
  high: number,
  low: number,
  rockId: number,
  rock: number,
) {
  if (high - low <= 2) return;
  if (!band && plan.surfaces[rockId]!.layers.length === 1) return;
  const beds = [];
  for (let y = high - 2; y > low; y -= 2) {
    const id = band?.(y - 0.5).surfaceOf.rock ?? rockId;
    const layer = bedLayer(plan, id, x, y, z);
    if (rockId === id && rock === layer) continue;
    rockId = id;
    rock = layer;
    beds.push({ high: y, rockId, rock });
  }
  return beds.length ? beds : undefined;
}

function choose(
  plan: RegionalPlan,
  terrain: RegionGround,
  at: number,
  x: number,
  z: number,
  high: number,
  low: number,
  samples: ReturnType<typeof contributors>,
): GroundChoice {
  const base = high === terrain.heights[at];
  const { family, exposed } = samples.length
    ? familyAt(plan, x, z, high - 0.5, samples)
    : { family: plan.ground.domain, exposed: false };
  const { surfaceOf, shoreBlocks, rockSlope } = family;
  // Only the sky-facing skin grows topsoil. A buried cut exposes its own bed.
  const soilDepth = base && !exposed ? family.soilDepthTicks : 0;
  // The whole column inherits its surface family. Only authored vertical
  // intervals can change membership beneath the skin.
  const band = samples.some(({ source }) => source.altitude || source.depth)
    ? (y: number) => familyAt(plan, x, z, y, samples).family
    : undefined;
  const soilId = base ? (band?.(high - 2.5) ?? family).surfaceOf.soil : surfaceOf.rock;
  const rockId = (band?.(high - 2.5 - soilDepth) ?? family).surfaceOf.rock;
  const pick = (surface: number) => {
    const mix = plan.surfaces[surface]!;
    return mix.layers.length > 1 ? mixLayer(plan.seed, mix, x, z, 0) : 0;
  };
  const skin = terrain.skin ?? terrain;
  const cliff = rockSlope !== undefined && skin.slope[at]! / 2 >= rockSlope;
  let role: GroundRole = !base || cliff || exposed ? 'rock' : 'top';
  if (base && skin.waterDistance[at]! <= shoreBlocks) role = 'shore';
  if (base && terrain.waterKind[at]) role = 'bed';
  const rockTop = high - 2 - soilDepth;
  const rock =
    role === 'rock' || low < rockTop ? bedLayer(plan, rockId, x, rockTop, z) : pick(rockId);
  return {
    beds: rockBeds(plan, band, x, z, rockTop, low, rockId, rock),
    soilId,
    rockId,
    soilDepth,
    role: GROUND_ROLES.indexOf(role),
    surface: surfaceOf[role],
    layer: role === 'rock' ? bedLayer(plan, surfaceOf.rock, x, high, z) : pick(surfaceOf[role]),
    soil: pick(soilId),
    rock,
  };
}

export const tileColumns = (
  plan: RegionalPlan,
  terrain: RegionGround,
  content: TileContent | undefined,
  solids: RegionalTile['solids'],
): TileColumns => {
  const { minX, minZ, tileBlocks, stride = 1 } = terrain;
  const reach = (tileBlocks - 1) * stride;
  const sources = candidates(plan.terrain, minX, minZ, undefined, minX + reach, minZ + reach);
  const empty: ReturnType<typeof contributors> = [];
  const strata = new Map<number, Map<number, GroundChoice>>();
  const size = tileBlocks * tileBlocks;
  const columns = {
    soilId: new Uint8Array(size),
    rockId: new Uint8Array(size),
    soilDepth: new Uint16Array(size),
    strata,
    role: new Uint8Array(size),
    surface: new Uint8Array(size),
    layer: new Uint8Array(size),
    soil: new Uint8Array(size),
    rock: new Uint8Array(size),
  };
  for (let at = 0; at < size; at += 1) {
    const x = minX + (at % tileBlocks) * stride;
    const z = minZ + Math.floor(at / tileBlocks) * stride;
    const samples = sources.length
      ? contributors(candidates(plan.terrain, x, z), x, z, plan.seed)
      : empty;
    const top = terrain.heights[at]!;
    const runs = solids[at];
    const low = Math.max(runs?.at(-1)?.low ?? plan.field.floor, top - terrain.slope[at]! * stride);
    const choice = choose(plan, terrain, at, x, z, top, low, samples);
    if (choice.beds) strata.set(at, new Map([[top, choice]]));
    for (const key of [
      'surface',
      'layer',
      'role',
      'soil',
      'rock',
      'soilId',
      'rockId',
      'soilDepth',
    ] as const)
      columns[key][at] = choice[key];
    for (const { low, high } of runs ?? []) {
      if (high === terrain.heights[at]) continue;
      if (!strata.has(at)) strata.set(at, new Map());
      strata.get(at)!.set(high, choose(plan, terrain, at, x, z, high, low, samples));
    }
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
  heights: RegionalTile['heights'],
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
    const start = Math.max(0, box.minX - minX);
    const end = Math.min(tileBlocks, box.maxX - minX + 1);
    for (let z = Math.max(minZ, box.minZ); z <= Math.min(box.maxZ, minZ + tileBlocks - 1); z++) {
      const row = (z - minZ) * tileBlocks;
      if (start < end) taken.fill(1, row + start, row + end);
    }
  }
  const salt = blockSalt('decoration', plan.seed);
  const groups = new Map<WorldDecoration, { cells: number[]; turns: number[] }>();
  for (let at = 0; at < taken.length; at += 1) {
    const { decoration } = plan.surfaces[columns.surface[at]!]!;
    const y = heights[at]!;
    if (
      y === plan.field.floor ||
      terrain.skin?.cut[at] ||
      taken[at] ||
      !decoration ||
      (decoration.block && !freeVoxel(y, content?.cuts.get(at)))
    )
      continue;
    const x = minX + (at % tileBlocks);
    const z = minZ + Math.floor(at / tileBlocks);
    const hash = worldBlockHash(x, 0, z, salt);
    if (hash / 0x100000000 >= decoration.density) continue;
    let group = groups.get(decoration);
    if (!group) groups.set(decoration, (group = { cells: [], turns: [] }));
    group.cells.push(at);
    if (decoration.source) group.turns.push(hash & 3);
  }
  return [...groups].map(([decoration, { cells, turns }]) => ({
    ...decoration,
    cells: Uint32Array.from(cells),
    turns: Uint8Array.from(turns),
  }));
};
