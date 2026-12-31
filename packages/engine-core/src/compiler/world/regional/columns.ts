/**
 * The ground of every column and the small plants on it. A column takes the role of the terrain
 * under it (submerged bed, dry shore, steep rock, else top) and one layer of that role's surface,
 * by the selector that paves; a constructed surface takes it over. Under the skin, `soil` reaches
 * down `soilDepthTicks` and `rock` below. Both are cut per tile from the plan, and the plan holds
 * nothing per cell.
 */
import { blockSalt, worldBlockHash } from '../../../math/blockHash';
import { nearestSection } from '../../../math/terrainMask';
import type { SourceSpan } from '../../../project/source/contract';
import type { WorldDecoration, WorldIntent } from '../../../project/world/intent';
import { freeVoxel } from '../support';
import { candidates, contributors, weightsAt } from '../regions/fields';
import type { RegionGround } from '../regions';
import { contentOf, sectionOf, squareOf, surfaceOf } from './lookup';
import { measureObject } from './measure';
import { volumeNoise } from './volume';
import type { WorldTerrain } from './terrain';
import { mixLayer, patchValue } from './surfaceMix';
import {
  GROUND_ROLES,
  RegionalFailure,
  type DecorationGroup,
  type GroundRole,
  type GroundFamily,
  type SurfaceCover,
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

// The same ordered list serves every sample of a tile, including coarse passes.
// Charge the complete candidate rectangle before allocating any of its buckets.
function indexCover(
  terrain: WorldTerrain,
  rules: NonNullable<WorldIntent['covers']>,
  resolve: (rule: (typeof rules)[number]) => GroundFamily,
) {
  const {
    bounds,
    offsetX: x,
    offsetZ: z,
    work,
    tileBlocks: side,
    spec: { blockMeters: bm },
  } = terrain;
  const rows = new Map<number, Map<number, SurfaceCover[]>>();
  for (const [i, rule] of rules.entries()) {
    const { ring, exclude, elevation, water_depth, fade } = rule;
    const box = ring?.bounds ?? {
      minX: -Infinity,
      minZ: -Infinity,
      maxX: Infinity,
      maxZ: Infinity,
    };
    const left = Math.floor(Math.max(bounds.minX, box.minX / bm - x) / side);
    const right = Math.floor(Math.min(bounds.maxX, box.maxX / bm - x) / side);
    const back = Math.floor(Math.max(bounds.minZ, box.minZ / bm - z) / side);
    const front = Math.floor(Math.min(bounds.maxZ, box.maxZ / bm - z) / side);
    const tiles = Math.max(0, right - left + 1) * Math.max(0, front - back + 1);
    if (!tiles) continue;
    const points = (ring?.points.length ?? 0) + (exclude?.points.length ?? 0);
    try {
      work.charge(
        tiles * (1 + side * side) + points,
        0,
        tiles * 192 + points * 128 + 256,
        side * side,
      );
    } catch (error) {
      if (error instanceof RegionalFailure)
        throw new RegionalFailure({ ...error.detail, span: rule.span });
      throw error;
    }
    const entry = {
      ring,
      exclude,
      elevation,
      water_depth,
      fade,
      family: resolve(rule),
      patch: rule.patch ?? 4,
      salt: blockSalt('cover', terrain.seed) ^ i,
    };
    for (let tz = back; tz <= front; tz++) {
      const row = rows.get(tz) ?? new Map<number, SurfaceCover[]>();
      rows.set(tz, row);
      for (let tx = left; tx <= right; tx++) {
        const list = row.get(tx) ?? [];
        list.push(entry);
        row.set(tx, list);
      }
    }
  }
  return { rows, x, z };
}

function groundFamilies(
  input: RegionalInput,
  domainId: string,
  indexOf: (surface: PlanSurface) => number,
) {
  const { intent, packs } = input;
  const families = new Map<string, GroundFamily>();
  const unique = new Map<string, GroundFamily>();
  function resolve(block: Pick<WorldIntent['terrains'][number], 'preset' | 'span'>, cover = false) {
    const { ground } = contentOf(packs, block.preset, 'terrain', block.span);
    const roles = (['top', 'shore', 'rock', 'bed', 'soil'] as const).map((role) => {
      const surface = surfaceOf(packs, ground[role], block.span);
      if (cover) return [role, indexOf({ ...surface, decoration: undefined })] as const;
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
    return unique.get(key)!;
  }
  for (const block of intent.terrains) families.set(block.symbol, resolve(block));
  const shoreBlocks = Math.max(...[...unique.values()].map((f) => f.shoreBlocks));
  return {
    domain: families.get(domainId)!,
    families,
    shoreBlocks,
    resolve,
  };
}

/** The surfaces of a world, its ground roles first, then those of its paths, plazas and walks. */
export const planGround = (
  input: RegionalInput,
  terrain: WorldTerrain,
): { readonly surfaces: readonly PlanSurface[]; readonly ground: PlanGround } => {
  const { intent, packs } = input;

  const surfaces = new Map<string, PlanSurface>();
  const indexOf = (surface: PlanSurface): number => {
    if (!surfaces.has(surface.id)) surfaces.set(surface.id, surface);
    return [...surfaces.keys()].indexOf(surface.id);
  };
  const { resolve, ...ground } = groundFamilies(input, terrain.spec.id, indexOf);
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
  // Append cover-only surfaces last so paths and foundations retain their existing indices.
  const cover = intent.covers && indexCover(terrain, intent.covers, (rule) => resolve(rule, true));
  if (intent.covers && surfaces.size > 256)
    throw new RegionalFailure({
      code: 'world.invalid-terrain',
      span: intent.covers.at(-1)!.span,
      message: 'Ground exceeds 256 distinct surfaces.',
    });
  return {
    surfaces: [...surfaces.values()],
    ground: cover ? { ...ground, cover } : ground,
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

// Signed distance, in millimetres, to the nearest included or excluded outline.
function marginOf(rule: SurfaceCover, x: number, z: number) {
  if (!rule.ring) return Infinity;
  const edge = nearestSection(rule.ring, x, z).distance;
  return (
    1000 * (rule.exclude ? Math.min(edge, -nearestSection(rule.exclude, x, z).distance) : edge)
  );
}

function covering(
  plan: RegionalPlan,
  x: number,
  z: number,
  high: number,
  water: RegionalTile['media'][number],
) {
  const index = plan.ground.cover;
  if (!index || high <= plan.field.floor) return;
  const { blockMeters: bm } = plan.terrain;
  const side = plan.summary.tileBlocks;
  const rules = index.rows.get(Math.floor(z / side))?.get(Math.floor(x / side));
  if (!rules) return;
  const wet = water?.find((run) => run.low === high);
  const depth = wet ? wet.surface - high : 0;
  const u = x + index.x,
    v = z + index.z;
  const mm = Math.round(1000 * bm);
  const submerged = depth > 0;
  const value = submerged
    ? (depth * mm) / 2
    : (high * mm) / 2 - Math.round(plan.terrain.seaLevelMeters * 1000);
  for (const rule of rules) {
    if (Boolean(rule.water_depth) !== submerged) continue;
    const band = rule.water_depth ?? rule.elevation;
    if (band && (value < band[0] || value >= band[1])) continue;
    const margin = marginOf(rule, (u + 0.5) * bm, (v + 0.5) * bm);
    if (margin <= 0) continue;
    const edge = band ? Math.min(margin, value - band[0], band[1] - value) : margin;
    if (
      !rule.fade ||
      edge >= rule.fade ||
      patchValue(rule.salt, rule.patch, u, v) < edge / rule.fade
    )
      return rule;
  }
}

// Only the visible role follows the cover. The original outcrop continues
// through its soil band and the original vegetation still owns its cells.
function skinOf(
  terrain: RegionGround,
  at: number,
  base: boolean,
  family: GroundFamily,
  exposed: boolean,
  cover?: SurfaceCover,
) {
  const skin = terrain.skin ?? terrain;
  const shore = base && skin.waterDistance[at]! <= family.shoreBlocks;
  const roleOf = ({ rockSlope }: GroundFamily, wet: boolean): GroundRole => {
    if (wet) return 'bed';
    if (shore) return 'shore';
    return !base || exposed || (rockSlope !== undefined && skin.slope[at]! / 2 >= rockSlope)
      ? 'rock'
      : 'top';
  };
  const original = roleOf(family, base && !!terrain.waterKind[at]);
  const role = cover ? roleOf(cover.family, !!cover.water_depth) : original;
  const surface = (cover?.family ?? family).surfaceOf[role];
  return { original, role, surface };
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
  built = false,
  planting?: Uint8Array,
  cover?: SurfaceCover,
): GroundChoice {
  const base = high === terrain.heights[at];
  const { family, exposed } = samples.length
    ? familyAt(plan, x, z, high - 0.5, samples)
    : { family: plan.ground.domain, exposed: false };
  const { surfaceOf } = family;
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
  const { original, role, surface } = skinOf(terrain, at, base, family, exposed, cover);
  if (planting) planting[at] = surfaceOf[original];
  const rockFace = original === 'rock' && !built;
  const layer = role === 'rock' ? bedLayer(plan, surface, x, high, z) : pick(surface);
  const rockTop = high - 2 - soilDepth;
  const rock =
    original === 'rock' || low < rockTop ? bedLayer(plan, rockId, x, rockTop, z) : pick(rockId);
  return {
    beds: rockBeds(plan, band, x, z, rockTop, low, rockId, rock),
    soilId: rockFace ? surfaceOf.rock : soilId,
    rockId,
    soilDepth,
    role: GROUND_ROLES.indexOf(role),
    surface,
    layer,
    soil: rockFace ? (cover ? bedLayer(plan, surfaceOf.rock, x, high, z) : layer) : pick(soilId),
    rock,
  };
}

// A bridge deck stands above the column and leaves its ground untouched.
function construction(content: TileContent | undefined, minX: number, minZ: number, side: number) {
  const built = new Map<number, TileContent['ground'][number]>();
  for (const cell of content?.ground ?? [])
    if (cell.surface !== 'bridge') built.set((cell.z - minZ) * side + cell.x - minX, cell);
  return built;
}

export const tileColumns = (
  plan: RegionalPlan,
  terrain: RegionGround,
  content: TileContent | undefined,
  solids: RegionalTile['solids'],
  media: RegionalTile['media'],
): TileColumns => {
  const { minX, minZ, tileBlocks, stride = 1 } = terrain;
  const reach = (tileBlocks - 1) * stride;
  const sources = candidates(plan.terrain, minX, minZ, undefined, minX + reach, minZ + reach);
  const empty: ReturnType<typeof contributors> = [];
  const strata = new Map<number, Map<number, GroundChoice>>();
  const size = tileBlocks * tileBlocks;
  const planting = plan.ground.cover ? new Uint8Array(size) : undefined;
  const columns = {
    ...(planting && { planting }),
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
  const built = construction(content, minX, minZ, tileBlocks);
  for (let at = 0; at < size; at += 1) {
    const x = minX + (at % tileBlocks) * stride;
    const z = minZ + Math.floor(at / tileBlocks) * stride;
    const samples = sources.length
      ? contributors(candidates(plan.terrain, x, z), x, z, plan.seed)
      : empty;
    const top = terrain.heights[at]!;
    const runs = solids[at];
    const low = Math.max(runs?.at(-1)?.low ?? plan.field.floor, top - terrain.slope[at]! * stride);
    const constructed = built.has(at);
    const choice = choose(
      plan,
      terrain,
      at,
      x,
      z,
      top,
      low,
      samples,
      constructed,
      planting,
      constructed ? undefined : covering(plan, x, z, top, media[at]),
    );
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
  for (const [at, cell] of built) {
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
    const { decoration } = plan.surfaces[(columns.planting ?? columns.surface)[at]!]!;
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
