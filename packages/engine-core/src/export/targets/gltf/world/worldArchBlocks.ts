import {
  cacheBlockState,
  type CachedBlockState,
} from '../../../../compiler/structure/mesh/faceTexture';
import {
  describeBlockState,
  type BlockDescriptor,
} from '../../../../compiler/structure/tiles/blocks';
import type {
  WorldCompiledPlacement,
  WorldProduct,
  WorldStructureRef,
} from '../../../../compiler/world/contract';
import {
  stampFortTowerOrGate,
  stampHorizonVolumeSkylines,
  stampSynthBuilding,
  toCardinalDeg,
  type CardinalDeg,
} from './worldArchSynth';
import { resolveAnyTileLayer } from './worldAtlas';
import {
  addSubVoxelLocal,
  addSubVoxelWorld,
  clearVoxelLocal,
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

const rotateGridXz = (
  gx: number,
  gz: number,
  w: number,
  d: number,
  steps: number,
): readonly [number, number] => {
  if (steps === 1) return [gz, w - 1 - gx];
  if (steps === 2) return [w - 1 - gx, d - 1 - gz];
  if (steps === 3) return [d - 1 - gz, gx];
  return [gx, gz];
};

const resolveDescriptorLayer = (desc: BlockDescriptor): number => {
  if (desc.shape === 'door') return resolveAnyTileLayer('arch_door_oak');
  if (desc.shape === 'trapdoor') return resolveAnyTileLayer('arch_shutter_wood');
  if (desc.shape === 'pane') {
    return resolveAnyTileLayer(desc.glazed ? 'arch_window_glow' : 'arch_iron_bars');
  }
  if (desc.shape === 'lantern' || desc.light) return resolveAnyTileLayer('arch_window_glow');
  return resolveAnyTileLayer(desc.side || desc.front || desc.top || 'stone_bricks');
};

interface CachedStateLayer {
  readonly desc: BlockDescriptor;
  readonly parsed: CachedBlockState;
  readonly layer: number;
  readonly half: 'bottom' | 'top';
  readonly facing: CardinalDeg;
}

const buildStructureStateCache = (ref: WorldStructureRef): CachedStateLayer[] => {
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
): void => {
  if (v <= 0) {
    clearVoxelLocal(vol, cx, ly, cz);
    return;
  }
  const st = cache[v];
  if (!st || st.desc.furniture || st.desc.shape === 'air') {
    clearVoxelLocal(vol, cx, ly, cz);
    return;
  }
  if (st.desc.shape === 'full' || !SUB_SHAPE_SET.has(st.desc.shape)) {
    setVoxelLocal(vol, cx, ly, cz, st.layer);
    return;
  }
  addSubVoxelLocal(vol, {
    x: cx,
    y: ly,
    z: cz,
    kind: st.desc.shape as SubVoxelKind,
    layer: st.layer,
    facing: rotateCardinalDeg(st.facing, steps),
    half: st.half,
    connMask: 0,
  });
};

const stampStructureLayer = (
  vol: ChunkVoxelVolume,
  grid: NonNullable<WorldStructureRef['grid']>,
  cache: readonly CachedStateLayer[],
  baseX: number,
  baseZ: number,
  gy: number,
  ly: number,
  steps: number,
): void => {
  const [w, _h, d] = grid.size;
  for (let gz = 0; gz < d; gz += 1) {
    for (let gx = 0; gx < w; gx += 1) {
      const [rx, rz] = rotateGridXz(gx, gz, w, d, steps);
      const cx = baseX + rx - vol.originX;
      const cz = baseZ + rz - vol.originZ;
      if (cx < -1 || cx > vol.n || cz < -1 || cz > vol.n) continue;
      stampStructureCell(vol, grid.voxels[(gy * d + gz) * w + gx]!, cache, cx, ly, cz, steps);
    }
  }
};

const stampStructurePlacement = (
  vol: ChunkVoxelVolume,
  p: WorldCompiledPlacement,
  ref: WorldStructureRef,
): void => {
  const grid = ref.grid;
  if (!grid) return;
  const [w, h, d] = grid.size;
  const steps = toCardinalDeg(p.facingDeg) / 90;
  const rw = (steps & 1) === 1 ? d : w;
  const rd = (steps & 1) === 1 ? w : d;
  const baseX = Math.floor(p.position[0] - rw * 0.5);
  const baseZ = Math.floor(p.position[2] - rd * 0.5);
  const baseY = Math.round(p.position[1]) + (grid.originY ?? 0);
  const spanM = vol.n * vol.stepM;
  if (
    baseX + rw <= vol.originX - 1 ||
    baseX >= vol.originX + spanM + 1 ||
    baseZ + rd <= vol.originZ - 1 ||
    baseZ >= vol.originZ + spanM + 1
  ) {
    return;
  }
  const cache = buildStructureStateCache(ref);
  for (let gy = 0; gy < h; gy += 1) {
    const ly = baseY + gy - vol.minY;
    if (ly >= 0 && ly < vol.height)
      stampStructureLayer(vol, grid, cache, baseX, baseZ, gy, ly, steps);
  }
};

const stampCivilBlocks = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  const spanM = vol.n * vol.stepM;
  const loX = vol.originX - 1;
  const hiX = vol.originX + spanM;
  const loZ = vol.originZ - 1;
  const hiZ = vol.originZ + spanM;
  for (const b of product.civilBlocks ?? []) {
    if (b.x < loX || b.x > hiX || b.z < loZ || b.z > hiZ) continue;
    const layer = resolveAnyTileLayer(b.tile);
    if (b.shape === 'full') setVoxelWorld(vol, b.x, b.y, b.z, layer);
    else addSubVoxelWorld(vol, b.x, b.y, b.z, b.shape, layer, b.facing, 'bottom');
  }
};

const stampSettlementArch = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  s: WorldProduct['settlements'][number],
): void => {
  const f = s.village?.fortification;
  for (const t of f?.towers ?? []) {
    stampFortTowerOrGate(
      vol,
      Math.round(t.pos[0]),
      Math.round(t.pos[1]),
      t.baseY,
      t.topY,
      Math.max(2, Math.round(t.radius)),
      false,
      0,
    );
  }
  for (const g of f?.gatehouses ?? []) {
    stampFortTowerOrGate(
      vol,
      Math.round(g.pos[0]),
      Math.round(g.pos[1]),
      g.baseY,
      g.topY,
      Math.max(3, Math.round(g.portalWidth * 0.5)),
      true,
      g.facingDeg,
    );
  }
  for (const sb of s.village?.synthBuildings ?? []) stampSynthBuilding(vol, sb);
  for (const p of s.placements) {
    const ref = product.structures?.[p.structure];
    if (ref) stampStructurePlacement(vol, p, ref);
  }
};

/** Stamps all `civilBlocks`, fortifications, `synthBuildings`, and placed `StructureGrid` shells into `vol`. */
export const stampWorldArchBlocks = (vol: ChunkVoxelVolume, product: WorldProduct): void => {
  stampCivilBlocks(vol, product);
  for (const s of product.settlements) stampSettlementArch(vol, product, s);
};
