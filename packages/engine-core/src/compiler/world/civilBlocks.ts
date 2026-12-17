import { gateAssembly } from '../../../../library/sdk/language/world';
import { fbm2d, hash2d } from '../../math/noise';
import { SourceFailureError } from '../../project/source/failure';
import type { RecordEntry, RecordRegistry } from '../../project/stdlib/records';
import type { CardinalFacing } from '../../project/structure/contract';
import { WORLD_HEIGHT_LIMIT, WORLD_MAX_FOUNDATION_BLOCKS } from '../../project/world/limits';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledFortification,
  WorldCompiledPlacement,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldKitStamp,
  WorldProduct,
  WorldStructureRef,
  WorldZ3BlockColumn,
  WorldZ3CivilBlocks,
  WorldZ3TileRole,
  WorldZ3VoxelBlock,
  WorldZ3VoxelStep,
} from './contract';
import { placementWorldDirection, placementWorldPoint } from './footprint';
import {
  cellsFor,
  columnLevel,
  type KitLookup,
  kitStampAt,
  type PlacementTerrain,
} from './footprint';
import type { PlacementGeometry, PlacementPart, StampKits } from './contract';

interface FortPlacementResolver {
  reserveStructure(
    placement: WorldCompiledPlacement,
    ref: WorldStructureRef | undefined,
    padElevation?: number,
    supports?: Iterable<{ readonly x: number; readonly z: number; readonly height: number }>,
  ): string | null;
  failure(id: string, at: readonly [number, number, number], reason: string): string;
}
import { collectRoadSlopeBlocks } from './roads';
import {
  columnCoordinate,
  gridWorldCoord,
  sampleGridBilinear,
  sampleVoxelColumnElevation,
  worldLod0ColumnGrid,
} from './terrain';
import type { BlockStampPlan } from './flora';
import type { WorldTreeVariant } from './flora';
import { distToSegment2d, snapCardinalDeg } from './village/contract';
import { missingDoorSteps } from './village/contract';
import { buildLotColliders } from './village/clearance';
import { isUnbuiltGround } from './footprint';
import { placeTreeOffset } from './flora';

type Kit = RecordEntry<'stamp_kit'>['value'];

type Slot = Kit['slots'][number];

type Pieces = StampKits[string];

const rules: Record<Slot['name'], readonly Slot['repeat'][]> = {
  deck: ['cell'],
  end: ['column', 'edge_column'],
  pier: ['column', 'edge_column'],
  cap: ['support'],
  rail: ['edge'],
  light: ['edge_support'],
  haunch: ['arc'],
  gate: ['once'],
  tower: ['once'],
};

const invalid = (file: string, message: string): never => {
  throw new SourceFailureError([{ file, code: 'world.stamp', message }]);
};

const piecesFor = ({ file, value: { style, slots } }: RecordEntry<'stamp_kit'>) => {
  const pieces: Pieces = {};
  for (const { name, asset, design, repeat } of slots) {
    if (pieces[name] || !rules[name].includes(repeat) || (style === 'fort') !== (repeat === 'once'))
      invalid(file, 'Invalid or duplicate ' + style + ' slot ' + name);
    pieces[name] = { ref: design ? asset + '.' + design : asset, repeat };
  }
  if (style === 'fort') {
    if (!pieces.gate || !pieces.tower) invalid(file, 'Missing fort slot');
  } else if (
    !pieces.deck ||
    !pieces.end ||
    !!pieces.cap !== !!pieces.pier ||
    (pieces.light && !pieces.rail)
  ) {
    invalid(file, 'Incomplete bridge slots for ' + style);
  }
  return pieces;
};

export const resolveStampKits = (records: RecordRegistry): StampKits => {
  const kits: Partial<StampKits> = {};
  const entries = records.all('stamp_kit');
  for (const row of entries) {
    const style = row.value.style;
    if (Object.hasOwn(kits, style)) invalid(row.file, 'Duplicate stamp kit ' + style);
    Object.assign(kits, { [style]: piecesFor(row) });
  }
  if (!Object.hasOwn(kits, 'fort')) invalid(entries[0]?.file ?? '', 'Missing fort kit');
  return kits as StampKits;
};

export const stampAliases = (kits: StampKits) =>
  new Set(
    Object.values(kits).flatMap((slots) =>
      Object.values(slots).map((slot) => slot.ref.split('.')[0]!),
    ),
  );
const shapes = new WeakMap<WorldTreeVariant, Map<string, PlacementGeometry>>();

// The resolver and the GLB stamper use identical one-metre cells for natural block props.
export const stampCell = (plan: BlockStampPlan, i: number): PlacementPart => {
  const { cells } = plan.variant;
  const [x, z] = placeTreeOffset(plan, cells[i]!, cells[i + 2]!);
  return { center: [x, cells[i + 1]! + plan.yEmbed, z], footprint: [1, 1], height: 1 };
};

/** Preserve holes under branches and between stems. Negative root rows are below grade. */
const stampParts = (plan: BlockStampPlan): PlacementPart[] => {
  const { cells } = plan.variant;
  const parts: PlacementPart[] = [];
  const last = new Map<string, number>();
  for (let i = 0; i < cells.length; i += 4) {
    const voxel = stampCell(plan, i);
    const [x, y, z] = voxel.center;
    if (y < 0) continue;

    const key = x + ',' + z;
    const index = last.get(key) ?? -1;
    const part = parts[index];
    if (part && part.center[1] + part.height === y)
      parts[index] = { ...part, height: part.height + 1 };
    else {
      last.set(key, parts.length);
      parts.push(voxel);
    }
  }
  return parts;
};

const clipLimbSegmentAboveGround = (
  ax: number,
  ay: number,
  az: number,
  ar: number,
  bx: number,
  by: number,
  bz: number,
  br: number,
): readonly [number, number, number, number, number, number, number, number] | null => {
  if (ay < 0 && by < 0) return null;
  if (ay >= 0 && by >= 0) return [ax, ay, az, ar, bx, by, bz, br];
  const t = -ay / (by - ay);
  const cx = ax + (bx - ax) * t;
  const cz = az + (bz - az) * t;
  const cr = ar + (br - ar) * t;
  return ay < 0 ? [cx, 0, cz, cr, bx, by, bz, br] : [ax, ay, az, ar, cx, 0, cz, cr];
};

const limbSegmentPart = (
  plan: BlockStampPlan,
  isTrunk: boolean,
  scale: number,
  s0: { readonly pos: readonly [number, number, number]; readonly radius: number },
  s1: { readonly pos: readonly [number, number, number]; readonly radius: number },
): PlacementPart | null => {
  const [ax, az] = placeTreeOffset(plan, s0.pos[0], s0.pos[2]);
  const [bx, bz] = placeTreeOffset(plan, s1.pos[0], s1.pos[2]);
  const clipped = clipLimbSegmentAboveGround(
    ax,
    s0.pos[1] * scale + plan.yEmbed,
    az,
    s0.radius * scale,
    bx,
    s1.pos[1] * scale + plan.yEmbed,
    bz,
    s1.radius * scale,
  );
  if (!clipped) return null;
  const [x0, y0, z0, r0, x1, y1, z1, r1] = clipped;
  const r = Math.max(r0, r1);
  const [minY, maxY] = [Math.min(y0, y1), Math.max(y0, y1)];
  const rawSpanX = Math.max(r * 2, Math.abs(x1 - x0) + r * 2);
  const rawSpanZ = Math.max(r * 2, Math.abs(z1 - z0) + r * 2);
  const isGroundTrunk = isTrunk && minY <= 0.05;
  return {
    center: [isGroundTrunk ? 0 : (x0 + x1) * 0.5, minY, isGroundTrunk ? 0 : (z0 + z1) * 0.5],
    footprint: [
      isGroundTrunk ? Math.min(0.9, rawSpanX) : rawSpanX,
      isGroundTrunk ? Math.min(0.9, rawSpanZ) : rawSpanZ,
    ],
    height: Math.max(r * 2, maxY - minY),
  };
};

const pushLimbParts = (
  plan: BlockStampPlan,
  limb: NonNullable<WorldTreeVariant['hierarchy']>['limbs'][number],
  scale: number,
  out: PlacementPart[],
): void => {
  const isTrunk = limb.kind === 'trunk';
  for (let i = 0; i + 1 < limb.samples.length; i += 1) {
    const part = limbSegmentPart(plan, isTrunk, scale, limb.samples[i]!, limb.samples[i + 1]!);
    if (part) out.push(part);
  }
};

const lobePart = (
  plan: BlockStampPlan,
  lobe: NonNullable<WorldTreeVariant['hierarchy']>['lobes'][number],
  scale: number,
): PlacementPart | null => {
  const [wx, wz] = placeTreeOffset(plan, lobe.center[0], lobe.center[2]);
  const cy = lobe.center[1] * scale + plan.yEmbed;
  const rx = Math.max(0.45, lobe.extent[0] - 0.45) * scale;
  const ry = Math.max(0.45, lobe.extent[1] - 0.35) * scale;
  const rz = Math.max(0.45, lobe.extent[2] - 0.45) * scale;
  const y0 = Math.max(0, cy - ry);
  const y1 = cy + ry;
  if (y1 <= y0 + 0.1) return null;
  const span = Math.max(rx, rz) * 2;
  return { center: [wx, y0, wz], footprint: [span, span], height: y1 - y0 };
};

/** Derives continuous placement parts from a tapered `TreeHierarchy` (limbs + crown lobes). */
const hierarchyParts = (plan: BlockStampPlan): PlacementPart[] => {
  const hierarchy = plan.variant.hierarchy!;
  const scale = plan.scale ?? 1;
  const trunkParts: PlacementPart[] = [];
  const otherParts: PlacementPart[] = [];
  for (const limb of hierarchy.limbs) {
    if (limb.kind === 'twig') continue;
    if (limb.kind === 'root' && (limb.samples.at(-1)?.pos[1] ?? 0) < -0.1) continue;
    pushLimbParts(plan, limb, scale, limb.kind === 'trunk' ? trunkParts : otherParts);
  }
  for (const lobe of hierarchy.lobes) {
    const part = lobePart(plan, lobe, scale);
    if (part) otherParts.push(part);
  }
  return [...trunkParts, ...otherParts];
};

export const stampGeometry = (plan: BlockStampPlan): PlacementGeometry => {
  const byTransform = shapes.get(plan.variant) ?? new Map<string, PlacementGeometry>();
  const key =
    plan.yawRad !== undefined
      ? `${Math.round(plan.yawRad * 1000)}:${Math.round((plan.scale ?? 1) * 1000)}:${plan.mirrorX ? 1 : 0}:${plan.yEmbed}`
      : `${plan.rotSteps}:${plan.mirrorX ? 1 : 0}:${plan.yEmbed}`;
  const cached = byTransform.get(key);
  if (cached) return cached;
  const scale = plan.scale ?? 1;
  const shape: PlacementGeometry = {
    footprint: [1, 1],
    pivot: [0, 0, 0],
    height: plan.variant.heightM * scale + plan.yEmbed,
    parts: plan.variant.hierarchy ? hierarchyParts(plan) : stampParts(plan),
  };
  byTransform.set(key, shape);
  shapes.set(plan.variant, byTransform);
  return shape;
};
type FortPart =
  WorldCompiledFortification['towers'][number] | WorldCompiledFortification['gatehouses'][number];

function* nearby(step: number, radius: number) {
  yield [0, 0] as const;
  for (let r = 1; r <= Math.ceil(radius / step); r++) {
    for (let i = -r; i <= r; i++) {
      yield [i * step, -r * step] as const;
      yield [i * step, r * step] as const;
      if (Math.abs(i) < r) {
        yield [-r * step, i * step] as const;
        yield [r * step, i * step] as const;
      }
    }
  }
}

/** Claim gates before their flanking towers. Publish only accepted centres to navigation and collision. */
export const fortKit = (part: FortPart, kit: KitLookup, slots: StampKits['fort']) =>
  'facingDeg' in part
    ? { ref: kit(slots.gate!.ref), facingDeg: snapCardinalDeg(part.facingDeg) }
    : { ref: kit(slots.tower!.ref), facingDeg: 0 as const };

export function* kitColumns(grid: PlacementTerrain, stamp: WorldKitStamp) {
  const { step } = worldLod0ColumnGrid(grid);
  const coord = (i: number) => columnCoordinate(grid, i, step);
  for (const cell of cellsFor(grid, stamp)) {
    const x = coord(cell.x),
      z = coord(cell.z);
    yield { x: Math.floor(x), z: Math.floor(z), height: columnLevel(grid, x, z) };
  }
}

export const kitLevel = (grid: PlacementTerrain, stamp: WorldKitStamp) => {
  let top = -Infinity;
  for (const c of kitColumns(grid, stamp)) top = Math.max(top, c.height);
  return top;
};

const fitFort = (
  owner: string,
  fort: WorldCompiledFortification,
  grid: PlacementTerrain,
  kit: KitLookup,
  resolver: FortPlacementResolver,
  slots: StampKits['fort'],
) => {
  const stamps: WorldKitStamp[] = [];
  const { step } = worldLod0ColumnGrid(grid);
  const fit = <T extends FortPart>(part: T) => {
    const gate = 'facingDeg' in part;
    const { ref, facingDeg } = fortKit(part, kit, slots);
    const alias = part.id;
    let reason: string | null = null;
    for (const [dx, dz] of nearby(step, Math.max(...ref.size))) {
      const frame = kitStampAt(grid, ref, part.pos[0] + dx, 0, part.pos[1] + dz, facingDeg);
      const [x, , z] = frame.position;
      if (Math.max(Math.abs(x), Math.abs(z)) + Math.max(...frame.footprint) / 2 > grid.size / 2)
        continue;
      const baseY = kitLevel(grid, frame);
      const stamp = { ...frame, position: [x, baseY, z] as const };
      reason = resolver.reserveStructure(
        { ...stamp, alias, settlement: owner, padElevation: baseY, maxClearanceDelta: 0 },
        ref,
        undefined,
        kitColumns(grid, stamp),
      );
      if (reason) continue;
      stamps.push(stamp);
      return {
        ...part,
        pos: [x, z] as const,
        baseY,
        topY: baseY + ref.size[1],
        ...(gate ? { facingDeg } : { radius: Math.max(...frame.footprint) / 2 }),
      };
    }
    throw new Error(
      reason ??
        resolver.failure(alias, [part.pos[0], part.baseY, part.pos[1]], 'no room for fort kit'),
    );
  };
  const gatehouses = fort.gatehouses.map(fit);
  const towers = fort.towers.map(fit);
  // Route each opening through its resolved portal, keeping the curtain endpoints fixed.
  const perimeter = [...fort.perimeter];
  fort.gatehouses.forEach(({ pos }, i) => {
    const distances = perimeter.map((a, j) =>
      distToSegment2d(pos, a, perimeter[(j + 1) % perimeter.length]!),
    );
    const edge = distances.indexOf(Math.min(...distances));
    perimeter.splice(edge + 1, 0, gatehouses[i]!.pos);
  });
  return { ...fort, perimeter, gatehouses, towers, kit: stamps };
};

export const attachFortKits = (
  settlements: readonly WorldCompiledSettlement[],
  kit: KitLookup,
  grid: PlacementTerrain,
  resolver: FortPlacementResolver,
  slots: StampKits['fort'],
): readonly WorldCompiledSettlement[] =>
  settlements.map((s) => {
    const fort = s.village?.fortification;
    if (!s.village || !fort) return s;
    const fortification = fitFort(s.name, fort, grid, kit, resolver, slots);
    const colliders = buildLotColliders(s.village.retainingWalls ?? [], fortification);
    return { ...s, village: { ...s.village, fortification, colliders } };
  });
interface CivilBlocksInput {
  readonly rejectFoundation: (actual: string, expected: string) => never;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly structures: NonNullable<WorldProduct['structures']>;
  readonly bridges: readonly WorldCompiledBridge[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly caves?: readonly WorldCompiledCave[];
  readonly heights: Float32Array;
  readonly baseHeights: Float32Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly roadBindings: import('./contract').RoadBindings;
  readonly biomes?: Uint8Array;
  readonly biomeProfiles?: import('./contract').BiomeProfiles;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly seaLevel: number;
  readonly cavePortalMask?: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly chunkSize: number;
}

const FACING_DEG = { north: 0, east: 90, south: 180, west: 270 } as const;

const cardinalFacingFromVec = (dx: number, dz: number): CardinalFacing => {
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'east' : 'west';
  return dz >= 0 ? 'south' : 'north';
};

const pushColBlocks = (
  blocks: WorldZ3VoxelBlock[],
  x: number,
  z: number,
  minY: number,
  maxY: number,
  tile: WorldZ3TileRole,
  kind: WorldZ3VoxelBlock['kind'],
  ownerId: string,
): void => {
  for (let y = minY; y <= maxY; y += 1) {
    blocks.push({ x, y, z, shape: 'full', tile, facing: 0, kind, ownerId });
  }
};

type TopTile = (x: number, z: number) => WorldZ3TileRole;

const biomeAt = (input: CivilBlocksInput, idx: number) =>
  input.biomes && input.biomeProfiles ? input.biomeProfiles[input.biomes[idx]!] : undefined;

const dampTileAt = (input: CivilBlocksInput, x: number, z: number): WorldZ3TileRole => {
  if (!input.biomes || !input.biomeProfiles) return input.roadBindings.damp;
  const half = input.size * 0.5;
  const maxG = input.gridSize - 1;
  const cellSize = input.size / maxG;
  const gx = Math.max(0, Math.min(maxG, Math.round((x + 0.5 + half) / cellSize)));
  const gz = Math.max(0, Math.min(maxG, Math.round((z + 0.5 + half) / cellSize)));
  return biomeAt(input, gz * input.gridSize + gx)?.damp ?? input.roadBindings.damp;
};

/** Paving left open round a medieval house: mossy where its walls keep it damp, worn further out. */
const wornApron = (
  placement: WorldCompiledPlacement,
  structureRef: WorldStructureRef | undefined,
  input: CivilBlocksInput,
): TopTile => {
  const { masonry, weathered, path, cobble } = input.roadBindings;
  const isOpen = (x: number, z: number): boolean =>
    isUnbuiltGround({ placement, ...(structureRef ? { structureRef } : {}) }, [x + 0.5, z + 0.5]);
  return (x, z) => {
    if (!isOpen(x, z)) return masonry;
    const patch = fbm2d(x * 0.27, z * 0.27, 6211, 2);
    const grain = hash2d(x, z, 6217, 'decimeter');
    const damp = !isOpen(x + 1, z) || !isOpen(x - 1, z) || !isOpen(x, z + 1) || !isOpen(x, z - 1);
    if (damp && patch > 0) return grain < 0.2 ? dampTileAt(input, x, z) : weathered;
    if (patch < -0.2) return path;
    return grain < 0.15 ? masonry : cobble;
  };
};

const MAX_FOUNDATION_RUN = 2 * WORLD_HEIGHT_LIMIT + 1;

const planBoxFoundation = (
  ownerId: string,
  pos: readonly [number, number, number],
  facingDeg: number,
  footprint: readonly [number, number],
  padY: number,
  input: CivilBlocksInput,
  foundations: WorldZ3BlockColumn[],
  remaining: number,
): number => {
  const rot90 = ((Math.round(facingDeg / 90) % 2) + 2) % 2 === 1;
  const rw = rot90 ? footprint[1] : footprint[0];
  const rd = rot90 ? footprint[0] : footprint[1];
  const minX = Math.floor(pos[0] - rw * 0.5);
  const maxX = Math.ceil(pos[0] + rw * 0.5) - 1;
  const minZ = Math.floor(pos[2] - rd * 0.5);
  const maxZ = Math.ceil(pos[2] + rd * 0.5) - 1;
  const topY = Math.round(padY) - 1;
  for (let iz = minZ; iz <= maxZ; iz += 1) {
    for (let ix = minX; ix <= maxX; ix += 1) {
      const rawY = Math.round(
        sampleGridBilinear(input.baseHeights, input.gridSize, input.size, ix + 0.5, iz + 0.5),
      );
      const curY = sampleVoxelColumnElevation(
        input.heights,
        input.gridSize,
        input.size,
        input.chunkSize,
        ix,
        iz,
      );
      const minY = Math.min(topY, rawY, curY);
      const count = topY - minY + 1;
      if (
        !Number.isSafeInteger(minY) ||
        !Number.isSafeInteger(topY) ||
        count > MAX_FOUNDATION_RUN ||
        count > remaining
      ) {
        return input.rejectFoundation(
          `${ownerId} [${minY}, ${topY}]`,
          `safe foundation runs up to ${MAX_FOUNDATION_RUN} blocks and ${WORLD_MAX_FOUNDATION_BLOCKS} total blocks`,
        );
      }
      remaining -= count;
      foundations.push({ x: ix, z: iz, minY, maxY: topY, kind: 'foundation', ownerId });
    }
  }
  return remaining;
};

const planFortFoundations = (
  s: WorldCompiledSettlement,
  input: CivilBlocksInput,
  foundations: WorldZ3BlockColumn[],
  pads: { start: number; end: number; top: TopTile }[],
  remaining: number,
  plainTop: TopTile,
) => {
  for (const [i, stamp] of (s.village?.fortification?.kit ?? []).entries()) {
    const start = foundations.length;
    const terrain = { ...input, cellSize: input.size / (input.gridSize - 1) };
    const ownerId = s.name + '/fort/' + i;
    const maxY = stamp.position[1] - 1;
    for (const { x, z, height: minY } of kitColumns(terrain, stamp)) {
      if (minY > maxY) continue;
      const count = maxY - minY + 1;
      if (!Number.isSafeInteger(count) || count > MAX_FOUNDATION_RUN || count > remaining)
        input.rejectFoundation(ownerId, 'safe fort foundation');
      remaining -= count;
      foundations.push({ x, z, minY, maxY, kind: 'foundation', ownerId });
    }
    pads.push({ start, end: foundations.length, top: plainTop });
  }
  return remaining;
};

const collectFoundations = (
  input: CivilBlocksInput,
  foundations: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const masonry = input.roadBindings.masonry;
  const plainTop: TopTile = () => masonry;
  let remaining = WORLD_MAX_FOUNDATION_BLOCKS;
  const pads: { start: number; end: number; top: TopTile }[] = [];
  for (const s of input.settlements) {
    remaining = planFortFoundations(s, input, foundations, pads, remaining, plainTop);
    const isWorn = s.village?.theme?.road.wear;
    for (const p of s.placements) {
      const start = foundations.length;
      remaining = planBoxFoundation(
        `${s.name}.${p.alias}`,
        p.position,
        p.facingDeg,
        p.footprint,
        p.padElevation,
        input,
        foundations,
        remaining,
      );
      const top = isWorn ? wornApron(p, input.structures[p.structure], input) : plainTop;
      pads.push({ start, end: foundations.length, top });
    }
  }
  for (const { start, end, top } of pads) {
    for (let i = start; i < end; i++) {
      const { x, z, minY, maxY, ownerId } = foundations[i]!;
      pushColBlocks(blocks, x, z, minY, maxY - 1, masonry, 'foundation', ownerId!);
      pushColBlocks(blocks, x, z, maxY, maxY, top(x, z), 'foundation', ownerId!);
    }
  }
};

const rasterizeSegmentCells = (
  ax: number,
  az: number,
  bx: number,
  bz: number,
): readonly (readonly [number, number])[] => {
  const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az)));
  const seen = new Set<string>();
  const cells: [number, number][] = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const ix = Math.round(ax + (bx - ax) * t);
    const iz = Math.round(az + (bz - az) * t);
    const key = `${ix},${iz}`;
    if (!seen.has(key)) {
      seen.add(key);
      cells.push([ix, iz]);
    }
  }
  return cells;
};

const collectTerraceWallsAndQuays = (
  s: WorldCompiledSettlement,
  bindings: CivilBlocksInput['roadBindings'],
  terraceWalls: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  for (const w of s.village?.retainingWalls ?? []) {
    const minY = Math.floor(w.bottomY);
    const maxY = Math.max(minY, Math.ceil(w.topY) - 1);
    const tile: WorldZ3TileRole = w.style === 'quay' ? bindings.arch : bindings.masonry;
    for (const [ix, iz] of rasterizeSegmentCells(w.start[0], w.start[1], w.end[0], w.end[1])) {
      terraceWalls.push({ x: ix, z: iz, minY, maxY, kind: 'terrace_wall', ownerId: w.id });
      pushColBlocks(blocks, ix, iz, minY, maxY, tile, 'retaining_wall', w.id);
    }
  }
  for (const q of s.village?.quays ?? []) {
    const minY = Math.floor(q.bottomY);
    const maxY = Math.max(minY, Math.round(q.topY) - 1);
    for (const [ix, iz] of rasterizeSegmentCells(q.start[0], q.start[1], q.end[0], q.end[1])) {
      pushColBlocks(blocks, ix, iz, minY, maxY, bindings.masonry, 'quay', q.id);
    }
  }
};

type ColumnLevel = (x: number, z: number) => number;

/** One candidate tread per paved column with exactly one step up in the climbing direction. */
const staircaseTreads = (
  st: NonNullable<NonNullable<WorldCompiledSettlement['village']>['staircases']>[number],
  colY: ColumnLevel,
): readonly WorldZ3VoxelStep[] => {
  const [dx, dz] = [st.end[0] - st.start[0], st.end[2] - st.start[2]];
  const up = st.end[1] >= st.start[1];
  const [fx, fz] = [Math.sign(up ? dx : -dx), Math.sign(up ? dz : -dz)];
  const [cx, cz] = up ? [st.start[0], st.start[2]] : [st.end[0], st.end[2]];
  const facing = cardinalFacingFromVec(fx, fz);
  const halfW = Math.floor(Math.max(1, Math.round(st.width)) * 0.5);
  return Array.from({ length: halfW * 2 + 1 }, (_, i) => {
    const [x, z] = [cx + Math.abs(fz) * (i - halfW), cz + Math.abs(fx) * (i - halfW)];
    return {
      x,
      y: colY(x, z),
      z,
      facing,
      ownerId: st.id,
      rise: colY(x + fx, z + fz) - colY(x, z),
    };
  })
    .filter((t) => t.rise === 1)
    .map(({ rise: _rise, ...tread }) => tread);
};

const AROUND = [-1, 0, 1].flatMap((x) => [-1, 0, 1].map((z) => [x, z] as const));

/** A tread over lower ground needs a tread there too, or its raised edge is too tall to climb. */
const isTreadReachable = (
  t: WorldZ3VoxelStep,
  laid: ReadonlyMap<string, WorldZ3VoxelStep>,
  colY: ColumnLevel,
): boolean =>
  AROUND.every(([x, z]) => colY(t.x + x, t.z + z) >= t.y || laid.has(`${t.x + x},${t.z + z}`));

const pushTread = (
  t: WorldZ3VoxelStep,
  tile: WorldZ3TileRole,
  baseTile: WorldZ3TileRole,
  stairs: WorldZ3VoxelStep[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const cell = {
    x: t.x,
    z: t.z,
    kind: 'staircase',
    ...(t.ownerId ? { ownerId: t.ownerId } : {}),
  } as const;
  stairs.push(t);
  blocks.push(
    { ...cell, y: t.y, shape: 'stair', tile, facing: FACING_DEG[t.facing] },
    { ...cell, y: t.y - 1, shape: 'full', tile: baseTile, facing: 0 },
  );
};

const collectStaircases = (
  s: WorldCompiledSettlement,
  input: CivilBlocksInput,
  stairs: WorldZ3VoxelStep[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const colY: ColumnLevel = (x, z) =>
    sampleVoxelColumnElevation(input.heights, input.gridSize, input.size, input.chunkSize, x, z);
  const laid = new Map<string, WorldZ3VoxelStep>();
  const treads = (s.village?.staircases ?? []).flatMap((st) => staircaseTreads(st, colY));
  for (const t of [...treads].sort((a, b) => a.y - b.y)) {
    const key = `${t.x},${t.z}`;
    if (laid.has(key) || !isTreadReachable(t, laid, colY)) continue;
    laid.set(key, t);
    pushTread(t, input.roadBindings.cobble, input.roadBindings.masonry, stairs, blocks);
  }
};

/** A stone step under every street door whose sill stands a block above its pad. */
const collectDoorSteps = (
  s: WorldCompiledSettlement,
  input: CivilBlocksInput,
  stairs: WorldZ3VoxelStep[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  for (const p of s.placements) {
    const ref = input.structures[p.structure];
    if (!ref) continue;
    const [inX, , inZ] = placementWorldDirection(p, [0, 0, -1]);
    const facing = cardinalFacingFromVec(Math.round(inX), Math.round(inZ));
    for (const [lx, lz] of missingDoorSteps(ref)) {
      const [wx, wy, wz] = placementWorldPoint(p, [lx, 0, lz]);
      const [x, y, z] = [Math.floor(wx), Math.round(wy), Math.floor(wz)];
      const ownerId = `${s.name}.${p.alias}`;
      pushTread(
        { x, y, z, facing, ownerId },
        input.roadBindings.arch,
        input.roadBindings.masonry,
        stairs,
        blocks,
      );
    }
  }
};

const collectFortWalls = (
  s: WorldCompiledSettlement,
  masonry: WorldZ3TileRole,
  blocks: WorldZ3VoxelBlock[],
): void => {
  const v = s.village;
  if (!v) return;
  for (const w of v.fortification?.wallSegments ?? []) {
    const minY = Math.floor(w.baseY);
    const maxY = Math.max(minY, Math.ceil(w.topY) - 1);
    for (const [ix, iz] of rasterizeSegmentCells(w.start[0], w.start[1], w.end[0], w.end[1])) {
      pushColBlocks(blocks, ix, iz, minY, maxY, masonry, gateAssembly, w.id);
    }
  }
};

const emitShoulderNeighbors = (
  idx: number,
  rY: number,
  input: CivilBlocksInput,
  seen: Set<number>,
  roadShoulders: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  const n = input.gridSize;
  for (const nIdx of [idx - 1, idx + 1, idx - n, idx + n]) {
    if (seen.has(nIdx) || input.roadMask[nIdx]! >= 0.25 || input.riverMask[nIdx]! > 0.25) continue;
    const nY = Math.round(input.heights[nIdx]!);
    const isEmbankment = rY - nY >= 2;
    const isSteepCut = nY - rY > 4;
    if (!isEmbankment && !isSteepCut) continue;
    seen.add(nIdx);
    const ix = Math.round(gridWorldCoord(nIdx % n, n, input.size));
    const iz = Math.round(gridWorldCoord(Math.floor(nIdx / n), n, input.size));
    const [minY, maxY] = isSteepCut ? [rY, nY - 1] : [nY, rY - 1];
    roadShoulders.push({ x: ix, z: iz, minY, maxY, kind: 'retaining_shoulder' });
    pushColBlocks(
      blocks,
      ix,
      iz,
      minY,
      maxY,
      isSteepCut
        ? input.roadBindings.masonry
        : (biomeAt(input, nIdx)?.embankment ?? input.roadBindings.embankment),
      isSteepCut ? 'retaining_wall' : 'road_shoulder',
      'road',
    );
  }
};

const collectRoadShoulders = (
  input: CivilBlocksInput,
  roadShoulders: WorldZ3BlockColumn[],
  blocks: WorldZ3VoxelBlock[],
): void => {
  if (input.roads.length === 0) return;
  const n = input.gridSize;
  const seen = new Set<number>();
  for (let gz = 1; gz < n - 1; gz += 1) {
    for (let gx = 1; gx < n - 1; gx += 1) {
      const idx = gz * n + gx;
      if (input.roadMask[idx]! < 0.92 || input.riverMask[idx]! > 0.25) continue;
      emitShoulderNeighbors(
        idx,
        Math.round(input.heights[idx]!),
        input,
        seen,
        roadShoulders,
        blocks,
      );
    }
  }
};

const collectOccupiedCols = (blocks: readonly WorldZ3VoxelBlock[]): ReadonlySet<string> => {
  const occupiedCols = new Set<string>();
  let prevX = Number.NaN;
  let prevZ = Number.NaN;
  for (const b of blocks) {
    if (b.x === prevX && b.z === prevZ) continue;
    prevX = b.x;
    prevZ = b.z;
    occupiedCols.add(`${b.x},${b.z}`);
  }
  return occupiedCols;
};

/** Synthesizes all Z³ civil architecture into canonical integer voxel blocks and column records. */
export const compileWorldCivilBlocks = (
  input: CivilBlocksInput,
): { readonly civilBlocks: readonly WorldZ3VoxelBlock[]; readonly z3Civil: WorldZ3CivilBlocks } => {
  const foundations: WorldZ3BlockColumn[] = [];
  const terraceWalls: WorldZ3BlockColumn[] = [];
  const stairs: WorldZ3VoxelStep[] = [];
  const roadShoulders: WorldZ3BlockColumn[] = [];
  const civilBlocks: WorldZ3VoxelBlock[] = [];
  collectFoundations(input, foundations, civilBlocks);
  for (const s of input.settlements) {
    collectTerraceWallsAndQuays(s, input.roadBindings, terraceWalls, civilBlocks);
    collectStaircases(s, input, stairs, civilBlocks);
    collectDoorSteps(s, input, stairs, civilBlocks);
    collectFortWalls(s, input.roadBindings.masonry, civilBlocks);
  }
  collectRoadShoulders(input, roadShoulders, civilBlocks);
  collectRoadSlopeBlocks(
    input,
    () => collectOccupiedCols(civilBlocks),
    stairs,
    roadShoulders,
    civilBlocks,
  );
  return {
    civilBlocks,
    z3Civil: { foundations, terraceWalls, stairs, roadShoulders },
  };
};
