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
  WorldCompiledPlacement,
  WorldProduct,
  WorldStructureRef,
  WorldZ3VoxelBlock,
} from '../../../../compiler/world/contract';
import { placementBounds, placementWorldPoint } from '../../../../compiler/world/footprint';
import { WorldSpatialBins, type WorldXzBounds } from '../../../../compiler/world/spatialBins';
import {
  stampFortTowerOrGate,
  stampHorizonVolumeSkylines,
  type CardinalDeg,
} from './worldArchFort';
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

export { stampHorizonVolumeSkylines };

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

const resolveDescriptorLayer = (desc: BlockDescriptor): number => {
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

const stampStructureCell = (
  vol: ChunkVoxelVolume,
  v: number,
  cache: readonly CachedStateLayer[],
  cx: number,
  ly: number,
  cz: number,
  steps: number,
  promoteSubToFull: boolean,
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
    setVoxelLocal(vol, cx, ly, cz, layer);
    return;
  }
  addSubVoxelLocal(vol, {
    x: cx,
    y: ly,
    z: cz,
    kind: glaze ? 'pane' : (st.desc.shape as SubVoxelKind),
    layer,
    facing: rotateCardinalDeg(st.facing, steps),
    half: st.half,
    connMask: 0,
  });
};

const stampStructureLayer = (
  vol: ChunkVoxelVolume,
  grid: NonNullable<WorldStructureRef['grid']>,
  cache: readonly CachedStateLayer[],
  p: WorldCompiledPlacement,
  offset: ReturnType<typeof structureFrameOffset>,
  gy: number,
  ly: number,
  steps: number,
  promoteSubToFull: boolean,
): void => {
  const [w, _h, d] = grid.size;
  for (let gz = 0; gz < d; gz += 1) {
    for (let gx = 0; gx < w; gx += 1) {
      const [wx, , wz] = placementWorldPoint(p, [offset[0] + gx + 0.5, 0, offset[2] + gz + 0.5]);
      const cx = Math.floor((wx - 0.5 - vol.originX) / vol.stepM);
      const cz = Math.floor((wz - 0.5 - vol.originZ) / vol.stepM);
      if (cx < -1 || cx > vol.n || cz < -1 || cz > vol.n) continue;
      stampStructureCell(
        vol,
        grid.voxels[(gy * d + gz) * w + gx]!,
        cache,
        cx,
        ly,
        cz,
        steps,
        promoteSubToFull,
      );
    }
  }
};

const stampStructurePlacement = (
  vol: ChunkVoxelVolume,
  p: WorldCompiledPlacement,
  ref: WorldStructureRef,
  promoteSubToFull: boolean,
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
      stampStructureLayer(vol, grid, cache, p, offset, gy, ly, steps, promoteSubToFull);
  }
};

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
      setVoxelWorld(vol, b.x, b.y, b.z, layer);
    } else if (vol.stepM === 1 || !isArchitectureAtlasLayer(getLayerWorld(vol, b.x, b.y, b.z))) {
      addSubVoxelWorld(vol, b.x, b.y, b.z, b.shape, layer, b.facing, b.half ?? 'bottom');
    }
  }
};

const stampBounds = (vol: ChunkVoxelVolume, pad = vol.stepM): WorldXzBounds => ({
  minX: vol.originX - pad,
  maxX: vol.originX + vol.n * vol.stepM + pad,
  minZ: vol.originZ - pad,
  maxZ: vol.originZ + vol.n * vol.stepM + pad,
});

type ArchStamp = (vol: ChunkVoxelVolume, promoteSubToFull: boolean) => void;

interface ArchIndex {
  readonly civil: WorldSpatialBins<WorldZ3VoxelBlock>;
  readonly architecture: WorldSpatialBins<ArchStamp>;
}

const ARCH_INDEX = new WeakMap<WorldProduct, ArchIndex>();

const indexFort = (
  bins: WorldSpatialBins<ArchStamp>,
  [x, z]: readonly [number, number],
  half: number,
  baseY: number,
  topY: number,
  facingDeg?: number,
): void => {
  const cx = Math.round(x);
  const cz = Math.round(z);
  bins.add({ minX: cx - half, maxX: cx + half, minZ: cz - half, maxZ: cz + half }, (vol) =>
    stampFortTowerOrGate(vol, cx, cz, baseY, topY, half, facingDeg !== undefined, facingDeg ?? 0),
  );
};

const getArchIndex = (product: WorldProduct): ArchIndex => {
  const hit = ARCH_INDEX.get(product);
  if (hit) return hit;
  const span = product.heightfield.chunkSize;
  const civil = new WorldSpatialBins<WorldZ3VoxelBlock>(span);
  const architecture = new WorldSpatialBins<ArchStamp>(span);
  for (const b of product.civilBlocks ?? []) {
    civil.add({ minX: b.x, maxX: b.x, minZ: b.z, maxZ: b.z }, b);
  }
  for (const s of product.settlements) {
    const fort = s.village?.fortification;
    for (const t of fort?.towers ?? []) {
      indexFort(architecture, t.pos, Math.max(2, Math.round(t.radius)), t.baseY, t.topY);
    }
    for (const g of fort?.gatehouses ?? []) {
      indexFort(
        architecture,
        g.pos,
        Math.max(3, Math.round(g.portalWidth / 2)),
        g.baseY,
        g.topY,
        g.facingDeg,
      );
    }
    for (const p of s.placements) {
      const ref = product.structures?.[p.structure];
      if (ref?.grid) {
        architecture.add(placementBounds(p), (vol, promote) =>
          stampStructurePlacement(vol, p, ref, promote),
        );
      }
    }
  }
  const index = { civil, architecture };
  ARCH_INDEX.set(product, index);
  return index;
};

/** Stamps indexed civil blocks, fortifications, and structure shells in their original order. */
export const stampWorldArchBlocks = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  promoteSubToFull = false,
): void => {
  const index = getArchIndex(product);
  stampCivilBlocks(vol, index.civil.query(stampBounds(vol)), promoteSubToFull);
  for (const stamp of index.architecture.query(stampBounds(vol, vol.stepM + 1))) {
    stamp(vol, promoteSubToFull);
  }
};
