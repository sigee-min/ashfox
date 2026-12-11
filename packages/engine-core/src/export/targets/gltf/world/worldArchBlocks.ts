import { structureFrameOffset } from '../../../../compiler/structure/meta/frame';
import {
  cacheBlockState,
  type CachedBlockState,
} from '../../../../compiler/structure/mesh/faceTexture';
import {
  describeBlockState,
  isInteriorVoxelDescriptor,
  type BlockDescriptor,
} from '../../../../compiler/structure/tiles/blocks';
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
import {
  isArchitectureAtlasLayer,
  resolveAnyTileLayer,
  WORLD_GLASS_LAYER,
  WORLD_WINDOW_GLOW_LAYER,
} from './worldAtlas';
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
import { architectureRegion, chunkRegion, squareBounds } from './worldRegion';
import { resolveWindowFrameLayerForRegime } from './worldWindows';
import { buildPlacementWindowToneGrid, type WorldWindowTone } from './worldWindowLod';

const SUB_SHAPE_SET = new Set<string>([
  'slab',
  'stair',
  'wall',
  'fence',
  'pane',
  'door',
  'trapdoor',
  'lantern',
  'carpet',
  'vine',
]);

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

/** Atlas layer a structure block descriptor stamps with (architecture and natural props). */
export const resolveDescriptorLayer = (desc: BlockDescriptor): number => {
  if (desc.shape === 'door') return resolveAnyTileLayer(desc.front || 'arch_door_oak');
  if (desc.shape === 'trapdoor') {
    return resolveAnyTileLayer(desc.top || desc.front || 'arch_shutter_wood');
  }
  if (desc.shape === 'pane') {
    return resolveAnyTileLayer(desc.glazed ? 'arch_glass' : 'arch_iron_bars');
  }
  if (desc.shape === 'lantern' || desc.light) return resolveAnyTileLayer(desc.side || 'lantern');
  return resolveAnyTileLayer(desc.side || desc.front || desc.top || 'stone_bricks');
};

interface CachedStateLayer {
  readonly desc: BlockDescriptor;
  readonly parsed: CachedBlockState;
  readonly layer: number;
  readonly half: 'bottom' | 'top';
  readonly facing: CardinalDeg;
}

const STRUCTURE_STATE_CACHE = new WeakMap<WorldStructureRef, readonly CachedStateLayer[]>();

const getStructureStateCache = (ref: WorldStructureRef): readonly CachedStateLayer[] => {
  const hit = STRUCTURE_STATE_CACHE.get(ref);
  if (hit) return hit;
  const grid = ref.grid!;
  const descs = ref.blockDescriptors;
  const out: CachedStateLayer[] = new Array(grid.states.length);
  for (let i = 0; i < grid.states.length; i += 1) {
    const desc = descs?.[i] ?? describeBlockState(grid.states[i]!);
    const parsed = cacheBlockState(grid.states[i]!);
    const props = parsed.parsed.properties;
    const half = props.half === 'top' || props.type === 'top' ? 'top' : 'bottom';
    out[i] = {
      desc,
      parsed,
      layer: resolveDescriptorLayer(desc),
      half,
      facing: FACING_TO_DEG[parsed.facing] ?? 0,
    };
  }
  STRUCTURE_STATE_CACHE.set(ref, out);
  return out;
};

const makeStructureSubVoxel = (
  cx: number,
  ly: number,
  cz: number,
  st: CachedStateLayer,
  layer: number,
  glaze: boolean,
  steps: number,
  frameLayer?: number,
  windowTone?: WorldWindowTone,
) => ({
  x: cx,
  y: ly,
  z: cz,
  kind: glaze ? ('pane' as const) : (st.desc.shape as SubVoxelKind),
  layer,
  facing: rotateCardinalDeg(st.facing, steps),
  half: st.half,
  connMask: 0,
  ...(glaze && frameLayer !== undefined ? { frameLayer } : {}),
  ...(glaze && windowTone !== undefined ? { windowTone } : {}),
});

const stampStructureCell = (
  vol: ChunkVoxelVolume,
  v: number,
  cache: readonly CachedStateLayer[],
  cx: number,
  ly: number,
  cz: number,
  steps: number,
  promoteSubToFull: boolean,
  frameLayer?: number,
  windowTone?: WorldWindowTone,
): void => {
  const coarse = vol.stepM > 1 || vol.stepY > 1;
  const st = v > 0 ? cache[v] : undefined;
  if (!st || isInteriorVoxelDescriptor(st.desc) || st.desc.shape === 'air') {
    if (!coarse) clearVoxelLocal(vol, cx, ly, cz);
    return;
  }
  const glaze = st.layer === WORLD_GLASS_LAYER;
  const isFull = !glaze && !SUB_SHAPE_SET.has(st.desc.shape);
  const structureAlreadyStamped =
    coarse && isArchitectureAtlasLayer(getLayerLocal(vol, cx, ly, cz));
  if (structureAlreadyStamped && !isFull && !glaze) return;
  const layer = glaze && promoteSubToFull ? WORLD_WINDOW_GLOW_LAYER : st.layer;
  if (isFull || promoteSubToFull) {
    setVoxelLocal(vol, cx, ly, cz, layer, true, st.desc.light);
    return;
  }
  addSubVoxelLocal(
    vol,
    makeStructureSubVoxel(cx, ly, cz, st, layer, glaze, steps, frameLayer, windowTone),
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
  frameLayer?: number,
  toneMap?: ReadonlyMap<number, WorldWindowTone>,
): void => {
  const [w, _h, d] = grid.size;
  for (let gz = 0; gz < d; gz += 1) {
    for (let gx = 0; gx < w; gx += 1) {
      const [wx, , wz] = placementWorldPoint(p, [offset[0] + gx + 0.5, 0, offset[2] + gz + 0.5]);
      const cx = Math.floor((wx - 0.5 - vol.originX) / vol.stepM);
      const cz = Math.floor((wz - 0.5 - vol.originZ) / vol.stepM);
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
        frameLayer,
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
  frameLayer?: number,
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
        frameLayer,
        toneMap,
      );
  }
};

/** The only light-bearing civil block is the lantern (by shape or by tile). */
const civilBlockEmitsLight = (b: WorldZ3VoxelBlock): boolean =>
  b.shape === 'lantern' || b.tile === 'lantern';

const stampCivilBlocks = (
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
    const layer = resolveAnyTileLayer(b.tile);
    if (b.shape === 'full' || promoteSubToFull) {
      if (b.shape !== 'full' && isArchitectureAtlasLayer(getLayerWorld(vol, b.x, b.y, b.z)))
        continue;
      setVoxelWorld(vol, b.x, b.y, b.z, layer, true, civilBlockEmitsLight(b));
    } else if (vol.stepM === 1 || !isArchitectureAtlasLayer(getLayerWorld(vol, b.x, b.y, b.z))) {
      addSubVoxelWorld(vol, b.x, b.y, b.z, b.shape, layer, b.facing, b.half ?? 'bottom');
    }
  }
};

const stampBounds = (vol: ChunkVoxelVolume, pad = vol.stepM): WorldXzBounds =>
  chunkRegion(vol.originX, vol.originZ, vol.n * vol.stepM, pad);

type ArchStamp = (vol: ChunkVoxelVolume, promoteSubToFull: boolean) => void;

interface SkylineBox {
  readonly bounds: WorldXzBounds;
  readonly topY: number;
}

interface ArchIndex {
  readonly civil: WorldSpatialBins<WorldZ3VoxelBlock>;
  readonly architecture: WorldSpatialBins<ArchStamp>;
  readonly skylines: WorldSpatialBins<SkylineBox>;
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

/** Deepest a grounded kit foundation reaches down through air or water (blocks). */
const KIT_GROUND_REACH = 24;

/** Extends a grounded kit stamp's base blocks straight down until they meet solid voxels. */
const groundKitStamp = (vol: ChunkVoxelVolume, stamp: WorldKitStamp, baseY: number): void => {
  const b = placementBounds(stamp);
  for (let x = Math.floor(b.minX); x < Math.ceil(b.maxX); x += 1) {
    for (let z = Math.floor(b.minZ); z < Math.ceil(b.maxZ); z += 1) {
      const layer = getLayerWorld(vol, x, baseY, z);
      if (layer < 0) continue;
      for (let d = 1; d <= KIT_GROUND_REACH && getLayerWorld(vol, x, baseY - d, z) < 0; d += 1) {
        setVoxelWorld(vol, x, baseY - d, z, layer, true);
      }
    }
  }
};

/** Indexes one fort or bridge kit stamp: its skyline box and its `StructureGrid` stamp. */
const indexKitStamp = (index: ArchIndex, product: WorldProduct, stamp: WorldKitStamp): void => {
  const ref = product.structures?.[stamp.structure];
  if (!ref?.grid) return;
  const bounds = placementBounds(stamp);
  const baseY = stamp.position[1] + (ref.grid.originY ?? 0);
  index.skylines.add(bounds, { bounds, topY: baseY + ref.grid.size[1] });
  indexStructureStamp(index, ref, bounds, (vol, promote) => {
    stampStructurePlacement(vol, stamp, ref, promote);
    if (stamp.grounded) groundKitStamp(vol, stamp, baseY);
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
  const frameLayer = resolveWindowFrameLayerForRegime(
    settlement.regime,
    settlement.village?.palette,
  );
  const modernUrban = settlement.regime === 'modern_urban';
  // Stacked towers (host and modules) read in the horizon as the tower proxy draw only.
  for (const p of settlement.placements) {
    if (p.stack) continue;
    const bounds = placementBounds(p);
    const topY = p.position[1] + (product.structures?.[p.structure]?.size[1] ?? 10);
    index.skylines.add(bounds, { bounds, topY });
  }
  for (const p of stackedPlacements(settlement.placements)) {
    const ref = product.structures?.[p.structure];
    const bounds = placementBounds(p);
    if (ref?.grid) {
      const toneMap = buildPlacementWindowToneGrid(p, ref.grid, modernUrban);
      indexStructureStamp(index, ref, bounds, (vol, promote) =>
        stampStructurePlacement(vol, p, ref, promote, frameLayer, toneMap),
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
    skylines: new WorldSpatialBins(span),
    emitters: new WorldSpatialBins(span),
  };
  for (const b of product.civilBlocks ?? []) {
    const bounds = squareBounds(b.x, b.z, 0);
    index.civil.add(bounds, b);
    if (civilBlockEmitsLight(b)) {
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

const paintVolumeTopBox = (
  vol: ChunkVoxelVolume,
  bounds: WorldXzBounds,
  topY: number,
  layer: number,
): void => {
  const x0 = Math.max(0, Math.floor((bounds.minX - vol.originX) / vol.stepM));
  const x1 = Math.min(vol.n - 1, Math.floor((bounds.maxX - vol.originX) / vol.stepM));
  const z0 = Math.max(0, Math.floor((bounds.minZ - vol.originZ) / vol.stepM));
  const z1 = Math.min(vol.n - 1, Math.floor((bounds.maxZ - vol.originZ) / vol.stepM));
  const yHi = Math.min(vol.height - 1, Math.ceil((topY - vol.minY) / vol.stepY) - 1);
  if (x1 < x0 || z1 < z0 || yHi < 0) return;
  for (let czIdx = z0; czIdx <= z1; czIdx += 1) {
    for (let cxIdx = x0; cxIdx <= x1; cxIdx += 1) {
      const baseTop = Math.max(
        0,
        Math.floor((vol.colTops[(czIdx + 1) * vol.stride + (cxIdx + 1)]! - vol.minY) / vol.stepY) -
          1,
      );
      for (let ly = baseTop; ly <= yHi; ly += 1) setVoxelLocal(vol, cxIdx, ly, czIdx, layer);
    }
  }
};

/** Projects the indexed architecture into the horizon's coarse voxel columns. */
export const stampHorizonVolumeSkylines = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  const index = getArchIndex(product);
  for (const b of index.civil.query(stampBounds(vol, vol.stepM * 0.5 + 0.5))) {
    if (b.kind !== 'gatehouse') continue;
    paintVolumeTopBox(
      vol,
      squareBounds(b.x + 0.5, b.z + 0.5, vol.stepM * 0.5),
      b.y + 1,
      resolveAnyTileLayer(b.tile),
    );
  }
  const stoneLayer = resolveAnyTileLayer('arch_stone_brick');
  for (const { bounds, topY } of index.skylines.query(stampBounds(vol, 0))) {
    paintVolumeTopBox(vol, bounds, topY, stoneLayer);
  }
};

/** Stamps indexed civil blocks, fortifications, and structure shells in their original order. */
export const stampWorldArchBlocks = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  promoteSubToFull = false,
): void => {
  const index = getArchIndex(product);
  stampCivilBlocks(vol, index.civil.query(stampBounds(vol)), promoteSubToFull);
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
