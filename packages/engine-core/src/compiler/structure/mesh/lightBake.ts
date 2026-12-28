import { skyValue } from './lighting';
import { cellIndices, readCell } from '../bricks';
import {
  FACE_BASIS,
  faceAo4,
  type FaceShadeInfo,
  sampleSkyVisibility,
  writeVertexShade,
} from './lighting';
import {
  bakeVoxelBounce,
  createVoxelScratch,
  type VoxelColumn,
  type VoxelFrame,
} from '../../../lighting/voxelBounce';
import { propagateBlockLight, blockReach } from '../../../lighting/voxelLight';
import { emissionEmitsPointLight, hexToLinearRgb } from '../../../project/program/syntax/emission';
import { aoQuadFlip } from '../../../math/voxelAo';
import { type CubeFaceDirection } from '../../../model/scene';
import { srgbChannelToLinear } from '../../../textures/colorSpace';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type StructureBakedBatch,
  type StructureGrid,
  type StructureLightingField,
  type StructureProduct,
} from '../contract';
import { structureFrameOffset } from '../spatial';
import { describeBlockState, type BlockDescriptor } from '../tiles';
import { tileMeanSrgb } from './atlasTiles';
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

const shellAlbedoTile = (desc: BlockDescriptor, continuousBark: boolean): string =>
  continuousBark && desc.bark ? desc.side : desc.top;

const prepareShell = (product: LightInputs) => {
  const { grid } = product;
  const [w, , d] = grid.size;
  const descs = grid.states.map(describeBlockState);
  const closed = grid.states.map(closedFaces);
  const solidStates = new Set<number>();
  const origin = structureFrameOffset(grid);
  const seeds: Cell[] = [];
  for (const {
    position: [x, y, z],
    color,
    intensity,
    radius,
  } of product.playableMeta.lights) {
    if (emissionEmitsPointLight({ intensity, color: hexToLinearRgb(color), radius }))
      seeds.push([Math.floor(x - origin[0]), Math.floor(y - origin[1]), Math.floor(z - origin[2])]);
  }
  for (const room of grid.interiors ?? [])
    for (const box of room.ir.boxes) {
      if (box.lightSource)
        seeds.push(
          axes.map((a) =>
            Math.floor((box.from_16[a] + box.to_16[a]) / (2 * SUBVOXEL_UNITS_PER_BLOCK)),
          ) as [number, number, number],
        );
    }
  for (const i of cellIndices(grid.voxels, 1)) {
    if (grid.customTags.has(i)) continue;
    const state = readCell(grid.voxels, i),
      desc = descs[state]!;
    if (desc.solidOpaque) solidStates.add(state);
    if (
      emissionEmitsPointLight(desc.emissive) ||
      (desc.layer === 'emissive' && desc.emissive === null)
    )
      seeds.push([i % w, Math.floor(i / (w * d)), Math.floor(i / w) % d]);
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
  return {
    albedo,
    origin,
    seeds,
    closed,
    descs,
    product,
    scratch: createVoxelScratch(grid.states.length - 1),
  };
};

export type StructureBatchLight = (
  batch: Pick<StructureBakedBatch, 'positions' | 'normals'>,
) => readonly number[];

type Shell = ReturnType<typeof prepareShell>;
const axes = [0, 1, 2] as const;
function fillLightWindow(
  shell: Shell,
  [x0, y0, z0]: Cell,
  [width, height, depth]: Cell,
  materials: Uint32Array,
  walls: Uint8Array,
  sky: Uint8Array,
) {
  const {
    product: { grid, lighting },
    descs,
    closed,
  } = shell;
  const [w, h, d] = grid.size;
  for (let z = Math.max(0, z0); z < Math.min(d, z0 + depth); z++)
    for (let x = Math.max(0, x0); x < Math.min(w, x0 + width); x++) {
      const base = ((z - z0) * width + x - x0) * height;
      for (let y = Math.max(0, y0); y < Math.min(h, y0 + height); y++) {
        const i = (y * d + z) * w + x,
          j = base + y - y0;
        sky[j] = skyValue(lighting.sky, i);
        const v = readCell(grid.voxels, i);
        if (v <= 0 || grid.customTags.has(i)) continue;
        walls[j] = closed[v]!;
        if (descs[v]!.solidOpaque) materials[j] = v;
      }
      for (let y = y0 - 1; y >= 0 && !materials[base]; y--) {
        const i = (y * d + z) * w + x,
          v = readCell(grid.voxels, i);
        if (v > 0 && !grid.customTags.has(i) && descs[v]!.solidOpaque) materials[base] = v;
      }
    }
}
function lightWindow(shell: Shell, at: Cell) {
  const {
    product: { grid },
    origin,
    seeds,
    albedo,
    scratch,
  } = shell;

  // Two cells cover vertex interpolation and reflected neighbours. The third
  // carries the material below a shaft that continues past this window.
  const reach = blockReach(1) + 3;
  const nearby = seeds.filter((p) =>
    axes.every((a) => p[a] >= at[a] - reach && p[a] < at[a] + 16 + reach),
  );
  const pad = nearby.length ? reach : 3;
  const low = axes.map((a) => Math.max(-HALO, at[a] - pad));
  const size = axes.map((a) => Math.min(grid.size[a] + HALO, at[a] + 16 + pad) - low[a]!) as [
    number,
    number,
    number,
  ];
  const [width, height, depth] = size;
  const materials = new Uint32Array(width * height * depth);
  const walls = new Uint8Array(materials.length),
    sky = new Uint8Array(materials.length).fill(255);
  const index = (x: number, y: number, z: number) => (z * width + x) * height + y;
  const columnAt = (x: number, z: number): VoxelColumn | undefined =>
    x >= 0 && x < width && z >= 0 && z < depth
      ? { materials, sky, x, z, width, height, depth, base: index(x, 0, z), y0: 0 }
      : undefined;
  const [x0, y0, z0] = low as [number, number, number];
  fillLightWindow(shell, [x0, y0, z0], size, materials, walls, sky);
  const starts = nearby
    .filter((p) => axes.every((a) => p[a] >= low[a]! && p[a] < low[a]! + size[a]))
    .map(([x, y, z]) => index(x - x0, y - y0, z - z0));
  const block = starts.length ? propagateBlockLight(size, walls, starts, 1) : null;
  const sampler = bakeVoxelBounce(
    {
      size,
      columnAt,
      albedo,
      groundAlbedo: [0.16, 0.12, 0.08],
      skyAt: (col, i) => col.sky[i]!,
      blockAt: (x, y, z) =>
        block && x >= 0 && x < width && y >= 0 && y < height && z >= 0 && z < depth
          ? block[index(x, y, z)]!
          : 0,
    },
    scratch,
  );
  const frame: VoxelFrame = { origin, step: [1, 1, 1], padding: [-x0, -y0, -z0] };
  return { sampler, frame };
}

export const prepareStructureLightBake = (product: LightInputs): StructureBatchLight => {
  const shell = prepareShell(product);
  const { size } = product.grid;
  let last: string | undefined, window: ReturnType<typeof lightWindow>;
  return ({ positions, normals }) => {
    const groups = new Map<string, { at: Cell; indices: number[] }>();
    for (let i = 0; i < positions.length; i += 3) {
      const at = axes.map(
        (a) =>
          Math.min(size[a] - 1, Math.max(0, Math.floor(positions[i + a]! - shell.origin[a]))) & ~15,
      ) as [number, number, number];
      const key = at.join();
      let group = groups.get(key);
      if (!group) groups.set(key, (group = { at, indices: [] }));
      group.indices.push(i);
    }
    const out = new Array<number>((positions.length / 3) * 4);
    for (const [key, { at, indices }] of groups) {
      if (last !== key) {
        window = lightWindow(shell, at);
        last = key;
      }
      for (const i of indices) {
        const normal: Cell = [normals[i]!, normals[i + 1]!, normals[i + 2]!];
        const rgba = window.sampler.vertexRgba(positions, i, normal, window.frame);
        const j = (i / 3) * 4;
        out[j] = rgba & 255;
        out[j + 1] = (rgba >>> 8) & 255;
        out[j + 2] = (rgba >>> 16) & 255;
        out[j + 3] = rgba >>> 24;
      }
    }
    return out;
  };
};
