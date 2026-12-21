import { gateAssembly } from '../../../../../../library/sdk/language/world';
import { hangingEmissions } from '../../../../../../library/sdk/language/interior';
import { exteriorTile } from '../../../../compiler/world/silhouette';
import { structureFrameOffset } from '../../../../compiler/structure/spatial';
import { doorBoxes } from '../../../../compiler/structure/mesh/subvoxel';
import { panel, post, type LocalBoxSpec } from '../../../../compiler/structure/mesh/shapes';
import {
  cacheBlockState,
  type CachedBlockState,
} from '../../../../compiler/structure/mesh/atlasTiles';
import {
  describeBlockState,
  isInteriorVoxelDescriptor,
  type BlockDescriptor,
} from '../../../../compiler/structure/tiles';
import type {
  WorldProduct,
  WorldStructureRef,
  WorldZ3VoxelBlock,
} from '../../../../compiler/world/contract';
import type { WorldKitStamp } from '../../../../compiler/world/contractCivil';
import {
  placementBounds,
  placementWorldPoint,
  type PlacementBox,
} from '../../../../compiler/world/footprint';
import { WorldSpatialBins, type WorldXzBounds } from '../../../../compiler/world/spatialBins';
import { stackedPlacements } from '../../../../compiler/world/village/towerStack';
import { sourceTable } from './surfaceRegistry';
import {
  addSubVoxelLocal,
  addSubVoxelWorld,
  clearVoxelLocal,
  getLayerLocal,
  getLayerWorld,
  setVoxelLocal,
  setVoxelWorld,
  type ChunkVoxelVolume,
  type SubVoxelKind,
} from './worldChunkVolume';
import { radiusBounds } from '../../../../compiler/world/spatialBins';
import { architectureRegion, chunkRegion } from './worldRegion';
interface Glazing {
  frameLayer: number;
  paneGrid?: readonly [number, number];
  glass?: number;
}
import { resolveStructureTrimProfile } from '../../../../compiler/structure/trim/gableTruss';
import { resolveWindowFrameLayer } from './worldWindows';
import { buildPlacementWindowToneGrid, type WorldWindowTone } from './worldWindowLod';

const SUB_SHAPE_SET = new Set<string>([
  'slab',
  'stair',
  'wall',
  'fence',
  'pane',
  'door',
  'trapdoor',
  'boxes',
  'sheet',
  'post',
  'panel',
]);

const localToDeclaredBoxes = (specs: readonly LocalBoxSpec[]): BlockDescriptor['boxes'] =>
  specs.map((b) => ({
    from: b.from,
    to: b.to,
    layer: b.layer ?? 'opaque',
    trim: false,
    surface: b.tileOverride,
    role: b.role,
    skip_mask: b.skipMask ?? 0,
  }));

const POST_BOXES = localToDeclaredBoxes(post);
const PANEL_BOXES = localToDeclaredBoxes(panel);

type CardinalDeg = 0 | 90 | 180 | 270;

const FACING_TO_DEG: Readonly<Record<string, CardinalDeg>> = {
  north: 0,
  east: 90,
  south: 180,
  west: 270,
};

const rotateCardinalDeg = (deg: CardinalDeg, rotSteps: number): CardinalDeg => {
  const step = (((deg / 90 - rotSteps) % 4) + 4) % 4;
  return step === 1 ? 90 : step === 2 ? 180 : step === 3 ? 270 : 0;
};

interface CachedStateLayer {
  readonly desc: BlockDescriptor;
  readonly parsed: CachedBlockState;
  readonly tile: string | null;
  readonly half: 'bottom' | 'top';
  readonly facing: CardinalDeg;
  readonly boxes: BlockDescriptor['boxes'] | undefined;
}

const STRUCTURE_STATE_CACHE = new WeakMap<WorldStructureRef, readonly CachedStateLayer[]>();

const structureBoxes = (
  desc: BlockDescriptor,
  props: Readonly<Record<string, string>>,
  trimTile: string,
): BlockDescriptor['boxes'] | undefined => {
  if (desc.shape === 'door' && desc.doorParts) {
    return localToDeclaredBoxes(doorBoxes(desc, props, 'north', trimTile));
  }
  if (desc.shape === 'boxes') return desc.boxes;
  if (desc.shape === 'post') return POST_BOXES;
  if (desc.shape === 'panel') return PANEL_BOXES;
  return undefined;
};

const getStructureStateCache = (ref: WorldStructureRef): readonly CachedStateLayer[] => {
  const hit = STRUCTURE_STATE_CACHE.get(ref);
  if (hit) return hit;
  const grid = ref.grid!;
  const descs = ref.blockDescriptors;
  const trimTile = resolveStructureTrimProfile(grid).slots.opening.jambTile;
  const out: CachedStateLayer[] = new Array(grid.states.length);
  for (let i = 0; i < grid.states.length; i += 1) {
    const desc = descs?.[i] ?? describeBlockState(grid.states[i]!);
    const parsed = cacheBlockState(grid.states[i]!);
    const props = parsed.parsed.properties;
    const half = desc.hanging || props.half === 'top' || props.type === 'top' ? 'top' : 'bottom';
    out[i] = {
      desc,
      parsed,
      tile: exteriorTile(desc),
      half,
      facing: FACING_TO_DEG[parsed.facing] ?? 0,
      boxes: structureBoxes(desc, props, trimTile),
    };
  }
  STRUCTURE_STATE_CACHE.set(ref, out);
  return out;
};

const structureKind = (d: BlockDescriptor, glaze: boolean): SubVoxelKind => {
  if (glaze) return 'pane';
  if (d.light && d.shape === 'boxes' && d.keys.includes('hanging')) return hangingEmissions.lantern;
  if (d.shape === 'post' || d.shape === 'panel' || d.shape === 'door') return 'boxes';
  if (d.shape === 'sheet') return d.clinging ? 'vine' : 'carpet';
  return d.shape as SubVoxelKind;
};
const makeStructureSubVoxel = (
  cx: number,
  ly: number,
  cz: number,
  st: CachedStateLayer,
  layer: number,
  glaze: boolean,
  steps: number,
  glazing?: Glazing,
  windowTone?: WorldWindowTone,
) => {
  const boxes = glaze ? undefined : st.boxes;
  return {
    x: cx,
    y: ly,
    z: cz,
    kind: structureKind(st.desc, glaze),
    ...(boxes ? { boxes } : {}),
    layer,
    facing: rotateCardinalDeg(st.facing, steps),
    half: st.half,
    connMask: 0,
    ...(glaze && glazing ? { frameLayer: glazing.frameLayer, paneGrid: glazing.paneGrid } : {}),
    ...(glaze && windowTone !== undefined ? { windowTone } : {}),
  };
};

const structureLayer = (
  vol: ChunkVoxelVolume,
  source: number,
  pane: boolean,
  glazing: Glazing | undefined,
  promote: boolean,
) => {
  const material = pane ? (glazing?.glass ?? source) : source;
  return promote ? (vol.surface.traits[material]!.paneLod ?? material) : material;
};

const stampStructureCell = (
  vol: ChunkVoxelVolume,
  v: number,
  cache: readonly CachedStateLayer[],
  cx: number,
  ly: number,
  cz: number,
  steps: number,
  promoteSubToFull: boolean,
  glazing?: Glazing,
  windowTone?: WorldWindowTone,
): void => {
  const coarse = vol.stepM > 1 || vol.stepY > 1;
  const st = v > 0 ? cache[v] : undefined;
  if (!st || st.tile === null) {
    if (!coarse) clearVoxelLocal(vol, cx, ly, cz);
    return;
  }
  const sourceLayer = vol.surface.index(st.tile);
  const glaze = vol.surface.traits[sourceLayer]!.paneLod !== undefined;
  const isFull = !glaze && !SUB_SHAPE_SET.has(st.desc.shape);
  const structureAlreadyStamped =
    coarse && vol.surfaceFlags[getLayerLocal(vol, cx, ly, cz)]?.architecture;
  if (structureAlreadyStamped && !isFull && !glaze) return;
  const layer = structureLayer(vol, sourceLayer, glaze, glazing, promoteSubToFull);
  if (isFull || promoteSubToFull) {
    setVoxelLocal(vol, cx, ly, cz, layer, true, st.desc.light);
    return;
  }
  addSubVoxelLocal(
    vol,
    makeStructureSubVoxel(cx, ly, cz, st, layer, glaze, steps, glazing, windowTone),
  );
};

const stampStructureLayer = (
  vol: ChunkVoxelVolume,
  grid: NonNullable<WorldStructureRef['grid']>,
  cache: readonly CachedStateLayer[],
  p: PlacementBox,
  offset: ReturnType<typeof structureFrameOffset>,
  gy: number,
  ly: number,
  steps: number,
  promoteSubToFull: boolean,
  glazing?: Glazing,
  toneMap?: ReadonlyMap<number, WorldWindowTone>,
): void => {
  const [w, _h, d] = grid.size;
  for (let gz = 0; gz < d; gz += 1) {
    for (let gx = 0; gx < w; gx += 1) {
      const [wx, , wz] = placementWorldPoint(p, [offset[0] + gx + 0.5, 0, offset[2] + gz + 0.5]);
      const cx = Math.floor((wx - vol.originX) / vol.stepM);
      const cz = Math.floor((wz - vol.originZ) / vol.stepM);
      if (cx < -1 || cx > vol.n || cz < -1 || cz > vol.n) continue;
      const idx = (gy * d + gz) * w + gx;
      stampStructureCell(
        vol,
        grid.voxels[idx]!,
        cache,
        cx,
        ly,
        cz,
        steps,
        promoteSubToFull,
        glazing,
        toneMap?.get(idx),
      );
    }
  }
};

const stampStructurePlacement = (
  vol: ChunkVoxelVolume,
  p: PlacementBox,
  ref: WorldStructureRef,
  promoteSubToFull: boolean,
  glazing?: Glazing,
  toneMap?: ReadonlyMap<number, WorldWindowTone>,
): void => {
  const grid = ref.grid;
  if (!grid) return;
  const [, h] = grid.size;
  const steps = p.facingDeg / 90;
  const offset = structureFrameOffset(grid);
  const baseY = p.position[1] + offset[1];
  const bounds = placementBounds(p);
  const region = stampBounds(vol);
  if (
    bounds.maxX <= region.minX ||
    bounds.minX >= region.maxX ||
    bounds.maxZ <= region.minZ ||
    bounds.minZ >= region.maxZ
  )
    return;
  const cache = getStructureStateCache(ref);
  for (let gy = 0; gy < h; gy += 1) {
    const ly = Math.floor((baseY + gy - vol.minY) / vol.stepY);
    if (ly >= 0 && ly < vol.height)
      stampStructureLayer(
        vol,
        grid,
        cache,
        p,
        offset,
        gy,
        ly,
        steps,
        promoteSubToFull,
        glazing,
        toneMap,
      );
  }
};

const stampCivilBlocks = (
  product: WorldProduct,
  vol: ChunkVoxelVolume,
  blocks: readonly WorldZ3VoxelBlock[],
  promoteSubToFull: boolean,
): void => {
  const spanM = vol.n * vol.stepM;
  const pad = vol.stepM;
  const loX = vol.originX - pad;
  const hiX = vol.originX + spanM + pad;
  const loZ = vol.originZ - pad;
  const hiZ = vol.originZ + spanM + pad;
  for (const b of blocks) {
    if (b.x < loX || b.x > hiX || b.z < loZ || b.z > hiZ) continue;
    const layer = sourceTable(product).index(b.tile);
    if (b.shape === 'full' || promoteSubToFull) {
      if (b.shape !== 'full' && vol.surfaceFlags[getLayerWorld(vol, b.x, b.y, b.z)]?.architecture)
        continue;
      setVoxelWorld(
        vol,
        b.x,
        b.y,
        b.z,
        layer,
        true,
        b.shape === hangingEmissions.lantern || vol.surface.traits[layer]!.emitsLight,
      );
    } else if (
      vol.stepM === 1 ||
      !vol.surfaceFlags[getLayerWorld(vol, b.x, b.y, b.z)]?.architecture
    ) {
      addSubVoxelWorld(vol, b.x, b.y, b.z, b.shape, layer, b.facing, b.half ?? 'bottom');
    }
  }
};

const stampBounds = (vol: ChunkVoxelVolume, pad = vol.stepM): WorldXzBounds =>
  chunkRegion(vol.originX, vol.originZ, vol.n * vol.stepM, pad);

type ArchStamp = (vol: ChunkVoxelVolume, promoteSubToFull: boolean) => void;

interface HorizonStructureEntry {
  readonly placement: PlacementBox;
  readonly ref: WorldStructureRef;
}

interface ArchIndex {
  readonly civil: WorldSpatialBins<WorldZ3VoxelBlock>;
  readonly architecture: WorldSpatialBins<ArchStamp>;
  readonly horizonStructures: WorldSpatialBins<HorizonStructureEntry>;
  readonly horizonGates: WorldSpatialBins<WorldZ3VoxelBlock>;
  /** Footprints of civil blocks and structure stamps that seed baked block light. */
  readonly emitters: WorldSpatialBins<WorldXzBounds>;
}

/** True when a stamped state seeds block light: its descriptor emits and it is stamped at all. */
const stateEmitsLight = (st: CachedStateLayer): boolean =>
  st.desc.light && !isInteriorVoxelDescriptor(st.desc);

const STRUCTURE_EMITS = new WeakMap<WorldStructureRef, boolean>();

const structureEmitsLight = (ref: WorldStructureRef): boolean => {
  let hit = STRUCTURE_EMITS.get(ref);
  if (hit === undefined) {
    const cache = getStructureStateCache(ref);
    hit = ref.grid!.voxels.some(
      (v) => v > 0 && cache[v] !== undefined && stateEmitsLight(cache[v]),
    );
    STRUCTURE_EMITS.set(ref, hit);
  }
  return hit;
};

/** Indexes one structure stamp's footprint; it also joins `emitters` when it seeds light. */
const indexStructureStamp = (
  index: ArchIndex,
  ref: WorldStructureRef,
  bounds: WorldXzBounds,
  stamp: ArchStamp,
): void => {
  index.architecture.add(bounds, stamp);
  if (structureEmitsLight(ref)) index.emitters.add(bounds, bounds);
};

const ARCH_INDEX = new WeakMap<WorldProduct, ArchIndex>();

/** Indexes one fort or bridge kit stamp: its horizon voxel source and its `StructureGrid` stamp. */
const indexKitStamp = (index: ArchIndex, product: WorldProduct, stamp: WorldKitStamp): void => {
  const ref = product.structures?.[stamp.structure];
  if (!ref?.grid) return;
  const bounds = placementBounds(stamp);
  index.horizonStructures.add(bounds, { placement: stamp, ref });
  indexStructureStamp(index, ref, bounds, (vol, promote) => {
    stampStructurePlacement(vol, stamp, ref, promote);
  });
};

const indexSettlement = (
  index: ArchIndex,
  product: WorldProduct,
  settlement: WorldProduct['settlements'][number],
): void => {
  for (const stamp of settlement.village?.fortification?.kit ?? []) {
    indexKitStamp(index, product, stamp);
  }
  const { windowStyle } = settlement;
  const surface = sourceTable(product);
  const baseGlazing: Glazing | undefined = windowStyle
    ? {
        frameLayer: resolveWindowFrameLayer(surface, windowStyle),
        paneGrid: windowStyle.grid,
        ...(windowStyle.glass !== 'source' ? { glass: surface.index(windowStyle.glass) } : {}),
      }
    : undefined;
  // Stacked towers (host and modules) read in the horizon as the tower proxy draw only.
  for (const p of settlement.placements) {
    if (p.stack) continue;
    const ref = product.structures?.[p.structure];
    if (ref?.grid) index.horizonStructures.add(placementBounds(p), { placement: p, ref });
  }
  for (const p of stackedPlacements(settlement.placements)) {
    const ref = product.structures?.[p.structure];
    const bounds = placementBounds(p);
    if (ref?.grid) {
      const glazing: Glazing = baseGlazing ?? {
        frameLayer: surface.index(resolveStructureTrimProfile(ref.grid).mullionTile),
      };
      const toneMap = buildPlacementWindowToneGrid(p, ref.grid, windowStyle);
      indexStructureStamp(index, ref, bounds, (vol, promote) =>
        stampStructurePlacement(vol, p, ref, promote, glazing, toneMap),
      );
    }
  }
};

const getArchIndex = (product: WorldProduct): ArchIndex => {
  const hit = ARCH_INDEX.get(product);
  if (hit) return hit;
  const span = product.heightfield.chunkSize;
  const index: ArchIndex = {
    civil: new WorldSpatialBins(span),
    architecture: new WorldSpatialBins(span),
    horizonStructures: new WorldSpatialBins(span),
    horizonGates: new WorldSpatialBins(span),
    emitters: new WorldSpatialBins(span),
  };
  for (const b of product.civilBlocks ?? []) {
    const bounds = radiusBounds(b.x, b.z, 0);
    index.civil.add(bounds, b);
    if (b.kind === gateAssembly) index.horizonGates.add(bounds, b);
    if (
      b.shape === hangingEmissions.lantern ||
      sourceTable(product).traits[sourceTable(product).index(b.tile)]!.emitsLight
    ) {
      const cell = { minX: b.x, maxX: b.x + 1, minZ: b.z, maxZ: b.z + 1 };
      index.emitters.add(cell, cell);
    }
  }
  for (const s of product.settlements) indexSettlement(index, product, s);
  for (const b of product.bridges) {
    for (const stamp of b.kit ?? []) indexKitStamp(index, product, stamp);
  }
  ARCH_INDEX.set(product, index);
  return index;
};

interface HorizonCellAccum {
  total: number;
  topLayer: number;
  topWeight: number;
  layers?: Map<number, number>;
}

const HORIZON_NEIGHBORS: readonly (readonly [number, number, number])[] = [
  [0, -1, 0],
  [0, 1, 0],
  [-1, 0, 0],
  [1, 0, 0],
  [0, 0, -1],
  [0, 0, 1],
];

const addHorizonCellSample = (
  bins: Map<number, HorizonCellAccum>,
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
  layer: number,
  weight: number,
): void => {
  const spanM = vol.n * vol.stepM;
  if (
    wx < vol.originX ||
    wx >= vol.originX + spanM ||
    wz < vol.originZ ||
    wz >= vol.originZ + spanM
  )
    return;
  const cx = Math.floor((wx - vol.originX) / vol.stepM);
  const cz = Math.floor((wz - vol.originZ) / vol.stepM);
  const ly = Math.floor((wy - vol.minY) / vol.stepY);
  if (cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n || ly < 0 || ly >= vol.height) return;
  const key = (cz * vol.n + cx) * vol.height + ly;
  const cur = bins.get(key);
  if (!cur) {
    bins.set(key, { total: weight, topLayer: layer, topWeight: weight });
    return;
  }
  cur.total += weight;
  if (!cur.layers) {
    if (cur.topLayer === layer) {
      cur.topWeight += weight;
      return;
    }
    cur.layers = new Map([[cur.topLayer, cur.topWeight]]);
  }
  const next = (cur.layers.get(layer) ?? 0) + weight;
  cur.layers.set(layer, next);
  if (next > cur.topWeight) {
    cur.topWeight = next;
    cur.topLayer = layer;
  }
};

const binHorizonStructure = (
  bins: Map<number, HorizonCellAccum>,
  vol: ChunkVoxelVolume,
  entry: HorizonStructureEntry,
): void => {
  const grid = entry.ref.grid;
  if (!grid) return;
  const [w, h, d] = grid.size;
  const offset = structureFrameOffset(grid);
  const baseY = entry.placement.position[1] + offset[1];
  const cache = getStructureStateCache(entry.ref);
  for (let gy = 0; gy < h; gy += 1) {
    const wy = baseY + gy + 0.5;
    for (let gz = 0; gz < d; gz += 1) {
      for (let gx = 0; gx < w; gx += 1) {
        const v = grid.voxels[(gy * d + gz) * w + gx]!;
        const st = v > 0 ? cache[v] : undefined;
        if (!st || st.tile === null || isInteriorVoxelDescriptor(st.desc)) continue;
        const [wx, , wz] = placementWorldPoint(entry.placement, [
          offset[0] + gx + 0.5,
          0,
          offset[2] + gz + 0.5,
        ]);
        const weight = SUB_SHAPE_SET.has(st.desc.shape) ? 0.5 : 1;
        addHorizonCellSample(bins, vol, wx, wy, wz, vol.surface.index(st.tile), weight);
      }
    }
  }
};

const isHorizonCellSupported = (
  vol: ChunkVoxelVolume,
  cx: number,
  ly: number,
  cz: number,
): boolean => {
  if (ly === 0 || vol.minY + ly * vol.stepY <= vol.colTops[(cz + 1) * vol.stride + (cx + 1)]!) {
    return true;
  }
  for (const [dx, dy, dz] of HORIZON_NEIGHBORS) {
    if (getLayerLocal(vol, cx + dx, ly + dy, cz + dz) >= 0) return true;
  }
  return false;
};

const stampSupportedHorizonCells = (
  vol: ChunkVoxelVolume,
  bins: ReadonlyMap<number, HorizonCellAccum>,
  minFill: number,
): void => {
  const candidates = new Map<number, number>();
  for (const [key, accum] of bins) {
    if (accum.total >= minFill) candidates.set(key, accum.topLayer);
  }
  if (candidates.size === 0) return;
  const queue: number[] = [];
  const reached = new Set<number>();
  for (const key of candidates.keys()) {
    const ly = key % vol.height;
    const xz = (key - ly) / vol.height;
    const cx = xz % vol.n;
    const cz = (xz - cx) / vol.n;
    if (isHorizonCellSupported(vol, cx, ly, cz)) {
      reached.add(key);
      queue.push(key);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const key = queue[head]!;
    const ly = key % vol.height;
    const xz = (key - ly) / vol.height;
    const cx = xz % vol.n;
    const cz = (xz - cx) / vol.n;
    setVoxelLocal(vol, cx, ly, cz, candidates.get(key)!);
    for (const [dx, dy, dz] of HORIZON_NEIGHBORS) {
      const [nx, ny, nz] = [cx + dx, ly + dy, cz + dz];
      if (nx < 0 || nx >= vol.n || nz < 0 || nz >= vol.n || ny < 0 || ny >= vol.height) continue;
      const nKey = (nz * vol.n + nx) * vol.height + ny;
      if (!reached.has(nKey) && candidates.has(nKey)) {
        reached.add(nKey);
        queue.push(nKey);
      }
    }
  }
};

/** Projects occupied, grounded architecture voxels into the horizon's coarse core cells. */
export const stampHorizonVolumeSkylines = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  const index = getArchIndex(product);
  const region = stampBounds(vol, 0);
  const bins = new Map<number, HorizonCellAccum>();
  const surface = sourceTable(product);
  for (const b of index.horizonGates.query(region)) {
    addHorizonCellSample(bins, vol, b.x + 0.5, b.y + 0.5, b.z + 0.5, surface.index(b.tile), 1);
  }
  const seen = new Set<HorizonStructureEntry>();
  for (const entry of index.horizonStructures.query(region)) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    binHorizonStructure(bins, vol, entry);
  }
  // Require at least 3/4 of one coarse wall face so hollow buildings survive while spillover air drops.
  const minFill = Math.max(1, vol.stepM * vol.stepY * 0.75);
  stampSupportedHorizonCells(vol, bins, minFill);
};

/** Stamps indexed civil blocks, fortifications, and structure shells in their original order. */
export const stampWorldArchBlocks = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  promoteSubToFull = false,
): void => {
  const index = getArchIndex(product);
  stampCivilBlocks(product, vol, index.civil.query(stampBounds(vol)), promoteSubToFull);
  const region = architectureRegion(vol.originX, vol.originZ, vol.n * vol.stepM, vol.stepM);
  for (const stamp of index.architecture.query(region)) {
    stamp(vol, promoteSubToFull);
  }
};

/** True when a civil block or structure stamp that seeds baked block light may overlap `bounds`. */
export const hasLightEmittersIn = (product: WorldProduct, bounds: WorldXzBounds): boolean =>
  getArchIndex(product).emitters.findFirst(
    bounds,
    (b) =>
      b.minX <= bounds.maxX &&
      b.maxX >= bounds.minX &&
      b.minZ <= bounds.maxZ &&
      b.maxZ >= bounds.minZ,
  ) !== undefined;
