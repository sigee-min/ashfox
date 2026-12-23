import {
  FACE_BASIS,
  faceAo4,
  type FaceShadeInfo,
  sampleSkyVisibility,
  writeVertexShade,
} from './lighting';
import {
  appendLightRgba,
  bakeVoxelBounce,
  createVoxelScratch,
  type VoxelColumn,
  type VoxelFrame,
} from '../../../lighting/voxelBounce';
import {
  appendLampPairs,
  propagateBlockLight,
  propagateGroupLight,
  type GroupLight,
} from '../../../lighting/voxelLight';
import { aoQuadFlip } from '../../../math/voxelAo';
import { type CubeFaceDirection } from '../../../model/scene';
import { srgbChannelToLinear } from '../../../textures/colorSpace';
import {
  type StructureBakedBatch,
  type StructureGrid,
  type StructureLightingField,
  type StructureProduct,
} from '../contract';
import { structureFrameOffset } from '../spatial';
import { describeBlockState, type BlockDescriptor } from '../tiles';
import { tileMeanSrgb } from './atlasTiles';
import { lampSources, type LampSources } from './lampGroups';
import { closedFaces } from './occluder';

export interface MutableFaceShadeInfo {
  aoCode: number;
  flip: boolean;
  skyByte: number;
  colors: number[];
}

export const SHARED_FACE_SHADE: MutableFaceShadeInfo = {
  aoCode: 0,
  flip: false,
  skyByte: 255,
  colors: [],
};

const EMISSIVE_FACE_SHADE: FaceShadeInfo = Object.freeze({
  aoCode: 0,
  flip: false,
  skyByte: 255,
  colors: Object.freeze([1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]),
});

const writeShadeOut = (
  aoCode: number,
  flip: boolean,
  skyByte: number,
  colors: number[],
  outShade?: MutableFaceShadeInfo,
): FaceShadeInfo => {
  if (!outShade) return { aoCode, flip, skyByte, colors };
  outShade.aoCode = aoCode;
  outShade.flip = flip;
  outShade.skyByte = skyByte;
  outShade.colors = colors;
  return outShade;
};

export const computeFaceShade = (
  grid: StructureGrid,
  descs: readonly BlockDescriptor[],
  lighting: StructureLightingField,
  x: number,
  y: number,
  z: number,
  dir: CubeFaceDirection,
  isEmissive: boolean,
  maxY: number,
  useSampleCell = true,
  outColors?: number[],
  outShade?: MutableFaceShadeInfo,
): FaceShadeInfo => {
  if (isEmissive) {
    if (!outColors) return EMISSIVE_FACE_SHADE;
    outColors.fill(1, 0, 12);
    return writeShadeOut(0, false, 255, outColors, outShade);
  }
  const basis = FACE_BASIS[dir];
  const sx = x + basis.normal[0];
  const sy = y + basis.normal[1];
  const sz = z + basis.normal[2];
  const packedAo = faceAo4(grid, descs, sx, sy, sz, basis.uAxis, basis.vAxis, maxY);
  const ao0 = (packedAo >> 12) & 3;
  const ao1 = (packedAo >> 8) & 3;
  const ao2 = (packedAo >> 4) & 3;
  const ao3 = packedAo & 3;
  const sky = useSampleCell
    ? sampleSkyVisibility(lighting, sx, sy, sz)
    : sampleSkyVisibility(lighting, x, y, z);
  const colors = outColors ?? new Array<number>(12);
  writeVertexShade(colors, 0, sky, sky, sky, ao0);
  writeVertexShade(colors, 3, sky, sky, sky, ao1);
  writeVertexShade(colors, 6, sky, sky, sky, ao2);
  writeVertexShade(colors, 9, sky, sky, sky, ao3);
  return writeShadeOut(
    (ao0 << 6) | (ao1 << 4) | (ao2 << 2) | ao3,
    aoQuadFlip(ao0, ao1, ao2, ao3),
    Math.round(sky * 255),
    colors,
    outShade,
  );
};

type Cell = readonly [number, number, number];

const HALO = 1;

type LightInputs = Pick<
  StructureProduct,
  'id' | 'surfaces' | 'grid' | 'lighting' | 'playableMeta' | 'blockSettings'
>;

const makeGrid = (size: Cell) => {
  const [w, h, d] = size;
  const width = w + HALO * 2;
  const height = h + HALO * 2;
  const depth = d + HALO * 2;
  const materials = new Uint32Array(width * height * depth);
  const sky = new Uint8Array(materials.length).fill(255);
  const closed = new Uint8Array(materials.length);
  const index = (x: number, y: number, z: number): number => (z * width + x) * height + y;
  const columnAt = (x: number, z: number): VoxelColumn | undefined =>
    x >= 0 && x < width && z >= 0 && z < depth
      ? { materials, sky, x, z, width, height, depth, base: index(x, 0, z), y0: 0 }
      : undefined;
  return { materials, sky, closed, index, columnAt, size: [width, height, depth] as const };
};

/** The outdoor seeds and those of each lamp group, as cells of the lit grid. */
const seedsOf = (
  { ids, sources }: LampSources,
  cells: ReturnType<typeof makeGrid>,
): { readonly outdoor: number[]; readonly indoor: readonly number[][] } => {
  const [w, h, d] = cells.size;
  const outdoor: number[] = [];
  const indoor = ids.map((): number[] => []);
  for (const { cell, group } of sources) {
    const [x, y, z] = [cell[0] + HALO, cell[1] + HALO, cell[2] + HALO];
    if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) continue;
    (group === undefined ? outdoor : indoor[group]!).push(cells.index(x, y, z));
  }
  return { outdoor, indoor };
};

const shellAlbedoTile = (desc: BlockDescriptor, continuousBark: boolean): string =>
  continuousBark && desc.bark ? desc.side : desc.top;

const projectShell = (product: LightInputs, cells: ReturnType<typeof makeGrid>): Float64Array => {
  const { grid, lighting } = product;
  const descs = grid.states.map(describeBlockState);
  const [w, h, d] = grid.size;
  const solidStates = new Set<number>();
  const closed = grid.states.map(closedFaces);
  for (let i = 0; i < w * h * d; i += 1) {
    const state = grid.voxels[i]!;
    const x = i % w;
    const z = Math.floor(i / w) % d;
    const y = Math.floor(i / (w * d));
    const cell = cells.index(x + HALO, y + HALO, z + HALO);
    cells.sky[cell] = lighting.sky[i]!;
    if (state <= 0 || grid.customTags[i] !== null) continue;
    const desc = descs[state]!;
    cells.closed[cell] = closed[state]!;
    if (desc.solidOpaque) {
      cells.materials[cell] = state;
      solidStates.add(state);
    }
  }
  const albedo = new Float64Array((descs.length - 1) * 3);
  const continuousBark = grid.auditProfile === 'tree';
  for (const state of solidStates) {
    const rgb = tileMeanSrgb(
      shellAlbedoTile(descs[state]!, continuousBark),
      product,
      product.blockSettings,
    );
    if (rgb) albedo.set(rgb.map(srgbChannelToLinear), (state - 1) * 3);
  }
  return albedo;
};

/** `st` has the four `_LIGHT_ST` bytes of a vertex, `lamps` its slot and level pairs. */
export type StructureBatchLight = ((batch: Pick<StructureBakedBatch, 'positions' | 'normals'>) => {
  readonly st: readonly number[];
  readonly lamps?: readonly number[];
}) & {
  /** Lamp group ids in slot order. */
  readonly groups: readonly string[];
};

/** Lit cells of the groups that can reach a vertex, by the cell the vertex stands in. */
const near = ({ box }: GroupLight, x: number, y: number, z: number): boolean =>
  x >= box.x0 - 1 &&
  x <= box.x1 &&
  y >= box.y0 - 1 &&
  y <= box.y1 &&
  z >= box.z0 - 1 &&
  z <= box.z1;

/**
 * Projects the shell and the lamps into one voxel field: outdoor light in `st`, and the light of
 * each room beside it.
 */
export const prepareStructureLightBake = (product: LightInputs): StructureBatchLight => {
  const origin = structureFrameOffset(product.grid);
  const frame: VoxelFrame = { origin, step: [1, 1, 1], padding: [HALO, HALO, HALO] };
  const cells = makeGrid(product.grid.size);
  const albedo = projectShell(product, cells);
  const lamps = lampSources(product.grid, product.playableMeta.lights);
  const { outdoor, indoor } = seedsOf(lamps, cells);
  const block =
    outdoor.length > 0 ? propagateBlockLight(cells.size, cells.closed, outdoor, 1) : null;
  const rooms = indoor.map((seeds) => propagateGroupLight(cells.size, cells.closed, seeds, 1));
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
  const bake = ({ positions, normals }: Pick<StructureBakedBatch, 'positions' | 'normals'>) => {
    const st: number[] = [];
    const pairs: number[] = [];
    for (let i = 0; i < positions.length; i += 3) {
      const normal: Cell = [normals[i]!, normals[i + 1]!, normals[i + 2]!];
      appendLightRgba(sampler.vertexRgba(positions, i, normal, frame), st);
      if (rooms.length === 0) continue;
      const [x, y, z] = [0, 1, 2].map((a) => Math.floor(positions[i + a]! - origin[a]!) + HALO);
      const lit: number[] = [];
      for (let slot = 0; slot < rooms.length; slot += 1) {
        const room = rooms[slot]!;
        if (!near(room, x!, y!, z!)) continue;
        const level = sampler.vertexLevel(positions, i, normal, frame, room.levelAt);
        if (level > 0) lit.push(slot, level);
      }
      appendLampPairs(
        lit,
        pairs,
        () => `structure "${product.id}" at (${positions.slice(i, i + 3).join(', ')})`,
      );
    }
    return rooms.length === 0 ? { st } : { st, lamps: pairs };
  };
  return Object.assign(bake, { groups: lamps.ids });
};
