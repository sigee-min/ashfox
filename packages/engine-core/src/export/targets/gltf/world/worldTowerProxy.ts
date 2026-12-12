import type { WorldProduct } from "../../../../compiler/world/contract";
import { placementBounds } from "../../../../compiler/world/footprint";
import {
  stackedPlacements,
  placementRoofY,
} from "../../../../compiler/world/village/towerStack";
import { encodeCanonicalPng } from "../../../../textures/textureRecipe/png";
import { createCanonicalTextureRaster } from "../../../../textures/textureRecipe/raster";
import type { GltfMaterial } from "../contract";
import type { GltfBinaryWriter } from "../mesh/binary";
import { compileGltfPrimitive } from "../mesh/primitive";
import { scheduledWindowGlow } from "./worldWindowLod";

/** Upper bound on far-field tower proxies per world; past it the export fails loudly. */
const MAX_TOWER_PROXIES = 2048;
/** Fraction of the stack height the full-footprint lower box reaches before the setback. */
const SETBACK_AT = 0.72;
/** Horizontal inset of the upper box, as a fraction of each footprint half-extent. */
const SETBACK_INSET = 0.16;
/** Keeps clamped faces off chunk borders so every proxy triangle tiles into its centre chunk. */
const CHUNK_INSET_M = 0.05;
/** Emissive band texture rows: one lit window row per floor band, spandrel rows unlit. */
const BAND_ROWS = 4;
/** Unscaled far-field window-band glow; night scaling is owned by `scheduledWindowGlow`. */
const PROXY_WINDOW_GLOW: readonly [number, number, number] = [0.55, 0.47, 0.32];

interface TowerProxy {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly baseY: number;
  readonly topY: number;
  readonly band: number;
}

export interface TowerProxyMesh {
  readonly towers: number;
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  readonly indices: readonly number[];
}

type XzBox = Pick<TowerProxy, "minX" | "maxX" | "minZ" | "maxZ">;

/**
 * Confines a proxy to the chunk footprint holding its centre: the runtime drops horizon triangles
 * per loaded chunk and rejects any that cross a chunk border, so a proxy vanishes exactly when the
 * chunk streaming its real tower is inside the LOD rings.
 */
const clampToCentreChunk = (
  box: XzBox,
  hf: WorldProduct["heightfield"],
): XzBox => {
  const origin = -hf.size * 0.5;
  const cs = hf.chunkSize;
  const cell = (lo: number, hi: number) =>
    origin + Math.floor(((lo + hi) / 2 - origin) / cs) * cs;
  const x0 = cell(box.minX, box.maxX);
  const z0 = cell(box.minZ, box.maxZ);
  return {
    minX: Math.max(box.minX, x0 + CHUNK_INSET_M),
    maxX: Math.min(box.maxX, x0 + cs - CHUNK_INSET_M),
    minZ: Math.max(box.minZ, z0 + CHUNK_INSET_M),
    maxZ: Math.min(box.maxZ, z0 + cs - CHUNK_INSET_M),
  };
};

/**
 * One proxy per stacked placement, read from the single `stackedPlacements` expansion: the shaft
 * box is the crown module's frame, the top is `placementRoofY` (no second height authority).
 */
const collectTowerProxies = (product: WorldProduct): readonly TowerProxy[] => {
  const structures = product.structures ?? {};
  const out: TowerProxy[] = [];
  for (const settlement of product.settlements) {
    const expanded = stackedPlacements(settlement.placements);
    expanded.forEach((p, i) => {
      if (!p.stack) return;
      const topY = placementRoofY(p, structures);
      const { levels } = p.stack;
      const band =
        levels.length > 1 ? levels[1]!.yOffset - levels[0]!.yOffset : 1;
      const box = clampToCentreChunk(
        placementBounds(expanded[i + levels.length]!),
        product.heightfield,
      );
      out.push({ ...box, baseY: p.position[1], topY, band });
    });
  }
  if (out.length > MAX_TOWER_PROXIES) {
    throw new Error(
      `world tower proxies ${out.length} exceed ${MAX_TOWER_PROXIES}`,
    );
  }
  return out;
};

interface Buffers {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly indices: number[];
}

type V3 = readonly [number, number, number];

/**
 * Corners arrive `[a@y0, a@y1, b@y1, b@y0]` and counter-clockwise seen from outside, so the
 * single-sided material keeps every exterior face; V follows height only (the window bands).
 */
const pushQuad = (
  dst: Buffers,
  corners: readonly V3[],
  n: V3,
  v0: number,
  v1: number,
) => {
  const base = dst.positions.length / 3;
  const uv = [0, v0, 0, v1, 1, v1, 1, v0];
  corners.forEach((c, i) => {
    dst.positions.push(c[0], c[1], c[2]);
    dst.normals.push(n[0], n[1], n[2]);
    dst.uvs.push(uv[i * 2]!, uv[i * 2 + 1]!);
  });
  dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

type BoxBounds = readonly [number, number, number, number];

/** Side faces as `[x, z]` corner picks into `[x0, x1]`/`[z0, z1]` (bottom-left first) and normal. */
const SIDES: readonly (readonly [readonly (readonly [0 | 1, 0 | 1])[], V3])[] =
  [
    [
      [
        [0, 0],
        [1, 0],
      ],
      [0, 0, -1],
    ],
    [
      [
        [1, 1],
        [0, 1],
      ],
      [0, 0, 1],
    ],
    [
      [
        [0, 1],
        [0, 0],
      ],
      [-1, 0, 0],
    ],
    [
      [
        [1, 0],
        [1, 1],
      ],
      [1, 0, 0],
    ],
  ];

const pushBox = (
  dst: Buffers,
  [x0, x1, z0, z1]: BoxBounds,
  y0: number,
  y1: number,
  band: (y: number) => number,
): void => {
  const xs = [x0, x1];
  const zs = [z0, z1];
  for (const [[a, b], normal] of SIDES) {
    const [ax, az, bx, bz] = [xs[a[0]]!, zs[a[1]]!, xs[b[0]]!, zs[b[1]]!];
    const corners: V3[] = [
      [ax, y0, az],
      [ax, y1, az],
      [bx, y1, bz],
      [bx, y0, bz],
    ];
    pushQuad(dst, corners, normal, band(y0), band(y1));
  }
  const top: V3[] = [
    [x0, y1, z0],
    [x0, y1, z1],
    [x1, y1, z1],
    [x1, y1, z0],
  ];
  pushQuad(dst, top, [0, 1, 0], 0, 0);
};

const appendSilhouette = (dst: Buffers, t: TowerProxy): void => {
  const band = (y: number) => (y - t.baseY) / t.band;
  const midY = t.baseY + (t.topY - t.baseY) * SETBACK_AT;
  const ix = (t.maxX - t.minX) * 0.5 * SETBACK_INSET;
  const iz = (t.maxZ - t.minZ) * 0.5 * SETBACK_INSET;
  pushBox(dst, [t.minX, t.maxX, t.minZ, t.maxZ], t.baseY, midY, band);
  pushBox(
    dst,
    [t.minX + ix, t.maxX - ix, t.minZ + iz, t.maxZ - iz],
    midY,
    t.topY,
    band,
  );
};

/**
 * Builds the merged far-field tower silhouettes: one setback proxy per stacked placement, read
 * from the compiled stack (no second height authority). Returns `null` for a world without towers.
 */
/** True when the horizon export carries the merged far-field tower proxy draw. */
export const hasTowerProxies = (product: WorldProduct): boolean =>
  collectTowerProxies(product).length > 0;

export const buildTowerProxyMesh = (
  product: WorldProduct,
): TowerProxyMesh | null => {
  const towers = collectTowerProxies(product);
  if (towers.length === 0) return null;
  const dst: Buffers = { positions: [], normals: [], uvs: [], indices: [] };
  for (const t of towers) appendSilhouette(dst, t);
  return { towers: towers.length, ...dst };
};

const encodeBandPng = (): Uint8Array => {
  const rgba = new Uint8Array(BAND_ROWS * 4);
  for (let row = 0; row < BAND_ROWS; row += 1) {
    const lit = row === 1 || row === 2 ? 255 : 0;
    rgba.set([lit, lit, lit, 255], row * 4);
  }
  return encodeCanonicalPng(createCanonicalTextureRaster(1, BAND_ROWS, rgba));
};

/** glTF pieces of the proxy: one primitive on one material, so the whole far field is 1 draw. */
export interface TowerProxyGltf {
  readonly prim: ReturnType<typeof compileGltfPrimitive>;
  readonly imageBufferView: number;
  readonly material: GltfMaterial;
}

/** Writes the merged proxy primitive and its emissive window-band texture into `writer`. */
export const compileTowerProxy = (
  writer: GltfBinaryWriter,
  mesh: TowerProxyMesh,
  materialIndex: number,
  textureIndex: number,
  night: number,
): TowerProxyGltf => ({
  prim: compileGltfPrimitive(
    writer,
    mesh.positions,
    mesh.normals,
    mesh.uvs,
    undefined,
    materialIndex,
    mesh.indices,
  ),
  imageBufferView: writer.addBufferView(encodeBandPng()),
  material: {
    name: "world_tower_proxy",
    pbrMetallicRoughness: {
      baseColorFactor: [0.42, 0.5, 0.58, 1],
      metallicFactor: 0,
      roughnessFactor: 0.55,
    },
    emissiveTexture: { index: textureIndex },
    ...scheduledWindowGlow(PROXY_WINDOW_GLOW, night),
  },
});
