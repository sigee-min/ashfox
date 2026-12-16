import {
  appendLightRgba,
  bakeVoxelBounce,
  createVoxelScratch,
  type VoxelColumn,
  type VoxelFrame,
} from '../../../lighting/voxelBounce';
import { propagateBlockLight } from '../../../lighting/voxelLight';
import { srgbChannelToLinear } from '../../../textures/colorSpace';
import type { StructureBakedBatch, StructureProduct } from '../contract';
import { SUBVOXEL_UNITS_PER_BLOCK } from '../interior/contract';
import { structureFrameOffset } from '../meta/frame';
import { describeBlockState, type BlockDescriptor } from '../tiles/blocks';
import { tileMeanSrgb } from '../tiles/tileSemantics';

type Cell = readonly [number, number, number];

const HALO = 1;
type LightInputs = Pick<StructureProduct, 'id' | 'surfaces' | 'grid' | 'lighting' | 'playableMeta'>;

const makeGrid = (size: Cell) => {
  const [w, h, d] = size;
  const width = w + HALO * 2;
  const height = h + HALO * 2;
  const depth = d + HALO * 2;
  const materials = new Uint32Array(width * height * depth);
  const sky = new Uint8Array(materials.length).fill(255);
  const lightOccluders = new Uint8Array(materials.length);
  const index = (x: number, y: number, z: number): number => (z * width + x) * height + y;
  const columnAt = (x: number, z: number): VoxelColumn | undefined =>
    x >= 0 && x < width && z >= 0 && z < depth
      ? { materials, sky, x, z, width, height, depth, base: index(x, 0, z), y0: 0 }
      : undefined;
  return { materials, sky, lightOccluders, index, columnAt, size: [width, height, depth] as const };
};

const seedCell = (
  seeds: number[],
  cells: ReturnType<typeof makeGrid>,
  x: number,
  y: number,
  z: number,
): void => {
  const [w, h, d] = cells.size;
  if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d) seeds.push(cells.index(x, y, z));
};

const collectSeeds = (
  product: LightInputs,
  cells: ReturnType<typeof makeGrid>,
  origin: Cell,
): number[] => {
  const seeds: number[] = [];
  for (const {
    position: [x, y, z],
  } of product.playableMeta.lights) {
    seedCell(
      seeds,
      cells,
      Math.floor(x - origin[0]) + HALO,
      Math.floor(y - origin[1]) + HALO,
      Math.floor(z - origin[2]) + HALO,
    );
  }
  for (const room of product.grid.interiors ?? []) {
    for (const box of room.ir.boxes) {
      if (!box.lightSource) continue;
      const [x, y, z] = box.from_16.map(
        (lo, axis) => Math.floor((lo + box.to_16[axis]!) / (2 * SUBVOXEL_UNITS_PER_BLOCK)) + HALO,
      );
      seedCell(seeds, cells, x!, y!, z!);
    }
  }
  return seeds;
};

const shellAlbedoTile = (desc: BlockDescriptor, continuousBark: boolean): string =>
  continuousBark && desc.bark ? desc.side : desc.top;

const projectShell = (
  product: LightInputs,
  cells: ReturnType<typeof makeGrid>,
  seeds: number[],
): Float64Array => {
  const { grid, lighting } = product;
  const descs = grid.states.map(describeBlockState);
  const [w, h, d] = grid.size;
  const solidStates = new Set<number>();
  for (let i = 0; i < w * h * d; i += 1) {
    const state = grid.voxels[i]!;
    const x = i % w;
    const z = Math.floor(i / w) % d;
    const y = Math.floor(i / (w * d));
    const cell = cells.index(x + HALO, y + HALO, z + HALO);
    cells.sky[cell] = lighting.sky[i]!;
    if (state <= 0 || grid.customTags[i] !== null) continue;
    const desc = descs[state]!;
    if (desc.emissive || desc.layer === 'emissive') seeds.push(cell);
    if (desc.solidOpaque || desc.doorOpen === false) cells.lightOccluders[cell] = 1;
    if (desc.solidOpaque) {
      cells.materials[cell] = state;
      solidStates.add(state);
    }
  }
  const albedo = new Float64Array((descs.length - 1) * 3);
  const continuousBark = grid.auditProfile === 'tree';
  for (const state of solidStates) {
    const rgb = tileMeanSrgb(shellAlbedoTile(descs[state]!, continuousBark), product);
    if (rgb) albedo.set(rgb.map(srgbChannelToLinear), (state - 1) * 3);
  }
  return albedo;
};

export type StructureBatchLight = (
  batch: Pick<StructureBakedBatch, 'positions' | 'normals'>,
) => readonly number[];

/** Projects the shell, playable lights and interior emissive materials into one voxel field. */
export const prepareStructureLightBake = (product: LightInputs): StructureBatchLight => {
  const origin = structureFrameOffset(product.grid);
  const frame: VoxelFrame = { origin, step: [1, 1, 1], padding: [HALO, HALO, HALO] };
  const cells = makeGrid(product.grid.size);
  const seeds = collectSeeds(product, cells, origin);
  const albedo = projectShell(product, cells, seeds);
  const block =
    seeds.length > 0 ? propagateBlockLight(cells.size, cells.lightOccluders, seeds, 1) : null;
  const sampler = bakeVoxelBounce(
    {
      size: cells.size,
      columnAt: cells.columnAt,
      albedo,
      groundAlbedo: [0.16, 0.12, 0.08],
      skyAt: (column, idx) => column.sky[idx]!,
      blockAt: (x, y, z) => {
        const [w, h, d] = cells.size;
        return block && x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d
          ? block[cells.index(x, y, z)]!
          : 0;
      },
    },
    createVoxelScratch(product.grid.states.length - 1),
  );
  return ({ positions, normals }) => {
    const out: number[] = [];
    for (let i = 0; i < positions.length; i += 3) {
      const normal: Cell = [normals[i]!, normals[i + 1]!, normals[i + 2]!];
      appendLightRgba(sampler.vertexRgba(positions, i, normal, frame), out);
    }
    return out;
  };
};
