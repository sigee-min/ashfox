import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import { srgb, toLinear, linearFactor } from '../../../../textures/colorSpace';
import { sourceTable } from './surfaceRegistry';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { distantBuilding } from '../../../../compiler/world/footprint';
import { stackedPlacements } from '../../../../compiler/world/village/towerStack';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import {
  applyUvTransformMaterial,
  computePositionsBounds,
  type GltfBinaryWriter,
  type PositionBounds,
} from '../mesh/binary';
import { compileQuantizedGltfPrimitive } from '../mesh/primitive';
import { scheduledWindowGlow } from './worldWindowLod';

/** Upper bound on far-field tower proxies per world; past it the export fails loudly. */
const MAX_TOWER_PROXIES = 2048;
/** Keeps clamped faces off chunk borders so every proxy triangle tiles into its centre chunk. */
const CHUNK_INSET_M = 0.05;
/** Emissive band texture rows: one lit window row per floor band, spandrel rows unlit. */
const BAND_ROWS = 4;
/** Unscaled far-field window-band glow; night scaling is owned by `scheduledWindowGlow`. */
const PROXY_WINDOW_GLOW: readonly [number, number, number] = [0.55, 0.47, 0.32];

type Part = ReturnType<typeof distantBuilding>;
interface TowerProxy {
  readonly body: Part;
  readonly crown: Part;
  readonly midY: number;
  readonly baseY: number;
  readonly topY: number;
  readonly band: number;
}

interface TowerProxyMesh {
  readonly towers: number;
  readonly colors: LinearVertexColors;
  readonly positions: readonly number[];
  readonly normals: readonly number[];
  readonly uvs: readonly number[];
  readonly indices: readonly number[];
}

type XzBox = Part['bounds'];

/**
 * Confines a proxy to the chunk footprint holding its centre: the runtime drops horizon triangles
 * per loaded chunk and rejects any that cross a chunk border, so a proxy vanishes exactly when the
 * chunk streaming its real tower is inside the LOD rings.
 */
const clampToCentreChunk = (box: XzBox, hf: WorldProduct['heightfield'], [x, , z]: V3): XzBox => {
  const origin = -hf.size * 0.5;
  const cs = hf.chunkSize;
  const cell = (center: number) => origin + Math.floor((center - origin) / cs) * cs;
  const x0 = cell(x);
  const z0 = cell(z);
  return {
    minX: Math.max(box.minX, x0 + CHUNK_INSET_M),
    maxX: Math.min(box.maxX, x0 + cs - CHUNK_INSET_M),
    minZ: Math.max(box.minZ, z0 + CHUNK_INSET_M),
    maxZ: Math.min(box.maxZ, z0 + cs - CHUNK_INSET_M),
  };
};

const collectTowerProxies = (product: WorldProduct): readonly TowerProxy[] => {
  const structures = product.structures ?? {};
  const out: TowerProxy[] = [];
  for (const settlement of product.settlements) {
    const expanded = stackedPlacements(settlement.placements);
    expanded.forEach((p, i) => {
      if (!p.stack) return;
      const { levels } = p.stack;
      const band = levels.length > 1 ? levels[1]!.yOffset - levels[0]!.yOffset : 1;
      const part = (offset: number) => {
        const module = expanded[i + offset]!;
        const proxy = distantBuilding(module, structures[module.structure]);
        return {
          ...proxy,
          bounds: clampToCentreChunk(proxy.bounds, product.heightfield, module.position),
        };
      };
      const crown = part(levels.length);
      out.push({
        body: part(1),
        crown,
        baseY: p.position[1],
        midY: expanded[i + levels.length]!.position[1],
        topY: crown.topY,
        band,
      });
    });
  }
  if (out.length > MAX_TOWER_PROXIES) {
    throw new Error(`world tower proxies ${out.length} exceed ${MAX_TOWER_PROXIES}`);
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
const pushQuad = (dst: Buffers, corners: readonly V3[], n: V3, v0: number, v1: number) => {
  const base = dst.positions.length / 3;
  const uv = [0, v0, 0, v1, 1, v1, 1, v0];
  corners.forEach((c, i) => {
    dst.positions.push(c[0], c[1], c[2]);
    dst.normals.push(n[0], n[1], n[2]);
    dst.uvs.push(uv[i * 2]!, uv[i * 2 + 1]!);
  });
  dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

/** Side faces as `[x, z]` corner picks into `[x0, x1]`/`[z0, z1]` (bottom-left first) and normal. */
const SIDES: readonly (readonly [readonly (readonly [0 | 1, 0 | 1])[], V3])[] = [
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
  { minX: x0, maxX: x1, minZ: z0, maxZ: z1 }: XzBox,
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

/** True when the horizon export carries the merged far-field tower proxy draw. */
export const hasTowerProxies = (product: WorldProduct): boolean =>
  collectTowerProxies(product).length > 0;

export const buildTowerProxyMesh = (product: WorldProduct): TowerProxyMesh | null => {
  const towers = collectTowerProxies(product);
  if (towers.length === 0) return null;
  const dst: Buffers = { positions: [], normals: [], uvs: [], indices: [] };
  const colors = createVertexColorWriter(3);
  for (const t of towers) {
    const band = (y: number) => (y - t.baseY) / t.band;
    const draw = ({ bounds, surface }: Part, y0: number, y1: number) => {
      const start = dst.positions.length;
      pushBox(dst, bounds, y0, y1, band);
      const rgb = surface
        ? sourceTable(product).albedo[sourceTable(product).index(surface)]
        : undefined;
      colors.repeat(
        (dst.positions.length - start) / 3,
        rgb
          ? toLinear(srgb(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255))
          : linearFactor(0.42, 0.5, 0.58),
      );
    };
    draw(t.body, t.baseY, t.midY);
    draw(t.crown, t.midY, t.topY);
  }
  return { towers: towers.length, ...dst, colors: colors.finish() };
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
  readonly prim: GltfPrimitive;
  readonly bounds: PositionBounds;
  readonly imageBufferView: number;
  readonly material: GltfMaterial;
}

/** Writes the merged proxy primitive and its emissive window-band texture into `writer`. */
export const compileTowerProxy = (
  writer: GltfBinaryWriter,
  mesh: TowerProxyMesh,
  textureIndex: number,
  materialIndex: number,
  night: number,
): TowerProxyGltf => {
  const bounds = computePositionsBounds([mesh.positions]);
  const materials: GltfMaterial[] = [
    {
      name: 'world_tower_proxy',
      pbrMetallicRoughness: {
        baseColorFactor: [1, 1, 1, 1],
        metallicFactor: 0,
        roughnessFactor: 0.55,
      },
      emissiveTexture: { index: textureIndex },
      ...scheduledWindowGlow(PROXY_WINDOW_GLOW, night),
    },
  ];
  const prim = compileQuantizedGltfPrimitive(
    writer,
    mesh.positions,
    mesh.normals,
    mesh.uvs,
    mesh.indices,
    bounds,
    (uvTx) => {
      if (uvTx) applyUvTransformMaterial(materials, 0, uvTx);
      return materialIndex;
    },
    mesh.colors,
  );
  return {
    prim,
    bounds,
    imageBufferView: writer.addBufferView(encodeBandPng()),
    material: materials.at(-1)!,
  };
};
