import { compareText } from '@ashfox/internal-contracts';
import { createLazyValue } from '../../../lazy';
import type { TextureAsset } from '../../../model/texture';
import { publishReadonly } from '../../../readonlyBuffer';
import { DEFAULT_ASHFOX_SETTINGS } from '../../../settings';
import { srgbFromHex, toLinear } from '../../../textures/colorSpace';
import { surfaceOf, type SurfaceCatalog } from '../../surface/surfaceLookup';
import {
  emitCrownClusterMesh,
  type CrownSpeciesMaterialInfo,
  type CrownVertexOcclusion,
} from '../../tree/crownClusterMesh';
import { extractStructureCrownLobes } from '../../tree/crownLobes';
import type { StructureBakedBatch, StructureGrid, StructureLightingField } from '../contract';
import { createStructureTextureSheet } from './atlasSheet';
import { cachedStructureTile } from './tile';

const CROWN_TILE_PX = DEFAULT_ASHFOX_SETTINGS.blocks.tilePx;

const crownGridDims = (count: number): { readonly cols: number; readonly rows: number } => {
  let maxCols = 1;
  while (maxCols < Math.max(1, count)) maxCols *= 2;
  let best = { cols: 1, rows: maxCols };
  for (let cols = 1; cols <= maxCols; cols *= 2) {
    let rows = 1;
    while (rows < Math.ceil(count / cols)) rows *= 2;
    const area = cols * rows;
    const bestArea = best.cols * best.rows;
    if (
      area < bestArea ||
      (area === bestArea &&
        Math.abs(Math.log2(cols / rows)) < Math.abs(Math.log2(best.cols / best.rows)))
    ) {
      best = { cols, rows };
    }
  }
  return best;
};

const createSolidWhiteTile = (): ReturnType<typeof cachedStructureTile> => {
  const n = CROWN_TILE_PX;
  const count = n * n;
  const rgba = new Uint8Array(count * 4);
  const alphaMask = new Uint8Array(count);
  const ao = new Float32Array(count).fill(1);
  const roughness = new Float32Array(count).fill(0.88);
  const metallic = new Float32Array(count);
  const height = new Float32Array(count).fill(0.005);
  const normals = new Float32Array(count * 3);
  const pad = 8;
  for (let y = 0; y < n; y += 1) {
    for (let x = 0; x < n; x += 1) {
      const i = y * n + x;
      normals[i * 3 + 2] = 1;
      if (x >= pad && x < n - pad && y >= pad && y < n - pad) {
        rgba[i * 4] = 255;
        rgba[i * 4 + 1] = 255;
        rgba[i * 4 + 2] = 255;
        rgba[i * 4 + 3] = 255;
        alphaMask[i] = 255;
      }
    }
  }
  return {
    size: n,
    reliefDepthM: 0.01,
    rgba: publishReadonly(rgba),
    alphaMask: publishReadonly(alphaMask),
    ao: publishReadonly(ao),
    roughness: publishReadonly(roughness),
    metallic: publishReadonly(metallic),
    height: publishReadonly(height),
    normals: publishReadonly(normals),
  };
};

const getSolidWhiteTile = createLazyValue(createSolidWhiteTile);

const packCrownAtlas = (
  catalog: SurfaceCatalog,
  tileIds: readonly string[],
): {
  readonly texture: TextureAsset;
  readonly rects: ReadonlyMap<string, readonly [number, number, number, number]>;
} => {
  const sorted = [...new Set(tileIds)].sort(compareText);
  // Reserve the bottom-right cell for a solid white opaque tile so LOD2 can combine trunk and
  // crown cluster cards in a single draw call without any cube fallback.
  const { cols, rows } = crownGridDims(sorted.length + 1);
  const width = cols * CROWN_TILE_PX;
  const height = rows * CROWN_TILE_PX;
  const maxRelief = Math.max(
    0.01,
    ...sorted.map((id) => surfaceOf(catalog, id).recipe.value.relief),
  );
  const sheet = createStructureTextureSheet(width, height, 0, maxRelief);
  const rects = new Map<string, readonly [number, number, number, number]>();
  const insetU = 0.5 / width;
  const insetV = 0.5 / height;
  for (let i = 0; i < sorted.length; i += 1) {
    const id = sorted[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    sheet.blit(
      cachedStructureTile(catalog, id, CROWN_TILE_PX),
      col * CROWN_TILE_PX,
      row * CROWN_TILE_PX,
      0,
    );
    rects.set(id, [
      col / cols + insetU,
      row / rows + insetV,
      (col + 1) / cols - insetU,
      (row + 1) / rows - insetV,
    ]);
  }
  sheet.blit(getSolidWhiteTile(), (cols - 1) * CROWN_TILE_PX, (rows - 1) * CROWN_TILE_PX, 0);
  const encoded = sheet.encode('struct_crown_cutout', 'cutout', false);
  const { raster: _omitted, ...withoutRaster } = encoded;
  const texture: TextureAsset = { ...withoutRaster, sampling: 'linear', renderSides: 'double' };
  return { texture, rects };
};

const SPECIES_ASPECT: Readonly<Record<string, number>> = {
  willow_leaves: 0.72,
  moss_vine_leaves: 0.75,
  conifer_leaves: 1.18,
  spruce_leaves: 1.18,
  spruce_snow_leaves: 1.18,
  acacia_leaves: 1.25,
  palm_leaves: 1.2,
};

const meanLinearForSurface = (
  catalog: SurfaceCatalog,
  tileId: string,
): readonly [number, number, number] => {
  const ramp = surfaceOf(catalog, tileId).recipe.value.ramp;
  const hex = ramp[Math.floor(ramp.length / 2)]!;
  return toLinear(srgbFromHex(hex));
};

const limbContactDark = (
  hierarchy: NonNullable<StructureGrid['treeHierarchy']>,
  px: number,
  py: number,
  pz: number,
): number => {
  for (const limb of hierarchy.limbs) {
    for (const s of limb.samples) {
      const d2 = (px - s.pos[0]) ** 2 + (py - s.pos[1]) ** 2 + (pz - s.pos[2]) ** 2;
      if (d2 <= (s.radius + 0.65) ** 2) return 0.82;
    }
  }
  return 1;
};

const sampleGridOcclusion = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  maxY: number,
  px: number,
  py: number,
  pz: number,
): CrownVertexOcclusion => {
  const [w, h, d] = grid.size;
  const oy = grid.originY ?? 0;
  const gx = Math.floor(px + w * 0.5);
  const gy = Math.floor(py - oy);
  const gz = Math.floor(pz + d * 0.5);
  if (gx < 0 || gx >= w || gy < 0 || gy >= Math.min(h, maxY) || gz < 0 || gz >= d) {
    return { sky: 1, contactDark: 1, blocked: false };
  }
  const idx = (gy * d + gz) * w + gx;
  const sky = lighting.sky[idx]! / 255;
  let contactDark = 1;
  const dirs = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ] as const;
  for (const [dx, dy, dz] of dirs) {
    const [nx, ny, nz] = [gx + dx, gy + dy, gz + dz];
    if (nx < 0 || nx >= w || ny < 0 || ny >= h || nz < 0 || nz >= d) continue;
    const nv = grid.voxels[(ny * d + nz) * w + nx]!;
    if (nv <= 0) continue;
    const nd = grid.states[nv]!.descriptor;
    if (nd.bark || nd.solidOpaque) {
      contactDark = 0.8;
      break;
    }
  }
  if (contactDark === 1 && grid.treeHierarchy) {
    contactDark = limbContactDark(grid.treeHierarchy, px, py, pz);
  }
  return { sky, contactDark, blocked: false };
};

const buildSpeciesInfoMap = (
  catalog: SurfaceCatalog,
  blockToTile: ReadonlyMap<string, string>,
  rects: ReadonlyMap<string, readonly [number, number, number, number]>,
): ReadonlyMap<string, CrownSpeciesMaterialInfo> => {
  const speciesInfo = new Map<string, CrownSpeciesMaterialInfo>();
  for (const [block, tileId] of blockToTile) {
    const rect = rects.get(tileId);
    if (!rect) continue;
    speciesInfo.set(block, {
      rect,
      meanLinearRgb: meanLinearForSurface(catalog, tileId),
      aspect: SPECIES_ASPECT[block],
    });
  }
  return speciesInfo;
};

const resolveFoliageBlockTiles = (
  grid: StructureGrid,
  lobes: readonly { readonly species: string }[],
): { readonly blockToTile: ReadonlyMap<string, string>; readonly tileIds: readonly string[] } => {
  const blockToTile = new Map<string, string>();
  for (const state of grid.states) {
    if (state.descriptor.foliage && !blockToTile.has(state.block)) {
      blockToTile.set(state.block, state.descriptor.side);
    }
  }
  const tileIds: string[] = [];
  for (const lobe of lobes) {
    const tileId = blockToTile.get(lobe.species);
    if (tileId) tileIds.push(tileId);
  }
  return { blockToTile, tileIds };
};

/**
 * Emits crown-lobe leaf cluster cards for a standalone structure using the shared `CrownLobe`
 * representation and `emitCrownClusterMesh` emitter across LOD0, LOD1, and LOD2.
 */
export const emitStructureCrownBatch = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lighting: StructureLightingField,
  lod: 0 | 1 | 2,
  maxY: number = grid.size[1],
): {
  readonly batch: StructureBakedBatch | null;
  readonly textures: Readonly<Record<string, TextureAsset>>;
} => {
  if (lod === 2 && !grid.treeHierarchy && grid.auditProfile !== 'tree') {
    return { batch: null, textures: {} };
  }
  const rawLobes = extractStructureCrownLobes(grid);
  if (rawLobes.length === 0) return { batch: null, textures: {} };
  const clipMaxY = maxY + (grid.originY ?? 0);
  const lobes = rawLobes.filter((l) => l.center[1] - l.extent[1] < clipMaxY);
  if (lobes.length === 0) return { batch: null, textures: {} };

  const { blockToTile, tileIds } = resolveFoliageBlockTiles(grid, lobes);
  if (tileIds.length === 0) return { batch: null, textures: {} };

  // Share one canonical power-of-two 128px-grid leaf cluster atlas across LOD0, LOD1, and LOD2.
  const packed = packCrownAtlas(catalog, tileIds);
  const speciesInfo = buildSpeciesInfoMap(catalog, blockToTile, packed.rects);

  const mesh = emitCrownClusterMesh(lobes, {
    lod,
    colorChannels: 3,
    resolveSpecies: (sp) => speciesInfo.get(sp) ?? null,
    sampleOcclusion: (x, y, z) => sampleGridOcclusion(grid, lighting, maxY, x, y, z),
  });
  if (!mesh) return { batch: null, textures: {} };
  return {
    batch: {
      layer: 'cutout',
      isFoliage: true,
      textureId: packed.texture.id,
      pomBounds: [],
      positions: mesh.positions,
      normals: mesh.normals,
      uvs: mesh.uvs,
      uv1: mesh.uv1,
      colors: Array.from(mesh.colors.values),
      indices: mesh.indices,
    },
    textures: { [packed.texture.id]: packed.texture },
  };
};
