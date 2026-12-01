import {
  WORLD_BIOME_IDS,
  type WorldBiomeId,
  type WorldCompiledBridge,
  type WorldCompiledCave,
  type WorldProduct,
} from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { GltfBinaryWriter } from '../mesh/binary';
import type { GltfDocument } from '../contract';
import { buildGlb } from '../mesh/glb';
import { compileGltfPrimitive } from '../mesh/primitive';
import { atlasTileUvRect, type TerrainAtlasTile } from './worldAtlas';
import { pushGreedyQuad, type GreedyMeshBuffers, type VoxelColumnSample } from './worldWater';

const BIOME_TILES: Readonly<Record<WorldBiomeId, TerrainAtlasTile>> = {
  ocean_floor: 'riverbed_pebble',
  beach_sand: 'beach_sand',
  temperate_grass: 'grass_top',
  temperate_forest: 'moss',
  alpine_rock: 'alpine_rock',
  snow_peak: 'snow_top',
  tundra: 'tundra_lichen',
  desert_sand: 'terracotta',
  savanna: 'tundra_lichen',
  tropical_rainforest: 'grass_top',
  volcanic_basalt: 'volcanic_ash',
  riverbed: 'riverbed_pebble',
};

const BIOME_TINTS: Readonly<Record<WorldBiomeId, readonly [number, number, number]>> = {
  ocean_floor: [0.85, 0.9, 0.94],
  beach_sand: [1, 0.98, 0.94],
  temperate_grass: [0.96, 1, 0.94],
  temperate_forest: [0.88, 0.96, 0.88],
  alpine_rock: [0.98, 0.98, 1],
  snow_peak: [1, 1, 1],
  tundra: [0.95, 0.97, 0.93],
  desert_sand: [1, 0.96, 0.9],
  savanna: [1, 0.98, 0.88],
  tropical_rainforest: [0.86, 0.98, 0.84],
  volcanic_basalt: [0.92, 0.9, 0.94],
  riverbed: [0.9, 0.95, 0.98],
};

/** Applies baked 8-dir HBAO sky visibility (cool valley shadow vs warm ridge sun tint). */
export const applySkylightTint = (
  base: readonly [number, number, number],
  skyVis: number,
  moistTint: number,
): readonly [number, number, number] => {
  const valleyW = Math.max(0, 1 - Math.min(1, Math.max(0, (skyVis - 0.35) / 0.5)));
  const ridgeW = Math.max(0, Math.min(1, (skyVis - 0.72) / 0.28));
  const skyLight = 0.68 + skyVis * 0.36;
  const r = base[0] * moistTint * skyLight * (1 - valleyW * 0.14 + ridgeW * 0.05);
  const g = base[1] * moistTint * skyLight * (1 - valleyW * 0.07 + ridgeW * 0.02);
  const b = base[2] * skyLight * (1 + valleyW * 0.06 - ridgeW * 0.03);
  return [Math.min(1, r), Math.min(1, g), Math.min(1, b)];
};

const ROAD_SURFACE_STYLE: readonly (readonly [
  TerrainAtlasTile,
  readonly [number, number, number],
])[] = [
  ['cobble_road', [0.98, 0.96, 0.94]], // cobble
  ['grass_lip', [0.84, 0.64, 0.44]], // dirt
  ['alpine_rock', [0.96, 0.97, 0.99]], // stone
  ['riverbed_pebble', [0.94, 0.92, 0.88]], // gravel
  ['beach_sand', [1, 0.94, 0.72]], // sand
];

/** Samples a quantized 1m voxel terrain column with baked 8-dir HBAO skylight tinting. */
export const sampleVoxelColumn = (
  product: WorldProduct,
  wx: number,
  wz: number,
): VoxelColumnSample => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wx + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((wz + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  const h = Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz));
  const road = hf.roadMask[idx]!;
  const biome = WORLD_BIOME_IDS[hf.biomes[idx]!] ?? 'temperate_grass';
  const roadStyle = ROAD_SURFACE_STYLE[hf.roadSurface[idx]!] ?? ROAD_SURFACE_STYLE[0]!;
  const tile: TerrainAtlasTile = road > 0.45 ? roadStyle[0] : BIOME_TILES[biome];
  const moistTint = 0.92 + hf.moisture[idx]! * 0.1;
  const baseTint = road > 0.45 ? roadStyle[1] : BIOME_TINTS[biome];
  const rgb = applySkylightTint(baseTint, hf.skylight[idx]!, moistTint);
  const waterRaw = hf.waterLevel[idx]!;
  const waterTop = waterRaw > h + 0.05 ? waterRaw : -1e6;
  const qCol = (v: number): number => Math.round(v * 16);
  return {
    h,
    rgb,
    tile,
    key: `${h}:${tile}:${qCol(rgb[0])}:${qCol(rgb[1])}:${qCol(rgb[2])}`,
    waterTop,
    portal: hf.cavePortalMask[idx] === 1,
  };
};

/** Emits voxel bridge geometry ONLY when explicitly declared in `.ashfox`. */
export const emitExplicitBridgeGeometry = (
  bridge: WorldCompiledBridge,
  buf: GreedyMeshBuffers,
): void => {
  const [u0, v0, u1, v1] = atlasTileUvRect(
    bridge.style === 'timber' ? 'bridge_timber' : 'bridge_arch',
  );
  const [cx, cy, cz] = bridge.position;
  const [dx, dz] = bridge.direction;
  const [px, pz] = [-dz * bridge.width * 0.5, dx * bridge.width * 0.5];
  const [hx, hz] = [dx * bridge.span * 0.5, dz * bridge.span * 0.5];
  const deckRise = bridge.style === 'arch' ? 0.9 : 0.3;
  pushGreedyQuad(
    buf,
    [
      [cx - hx - px, cy + deckRise, cz - hz - pz],
      [cx - hx + px, cy + deckRise, cz - hz + pz],
      [cx + hx + px, cy + deckRise, cz + hz + pz],
      [cx + hx - px, cy + deckRise, cz + hz - pz],
    ],
    [0, 1, 0],
    [
      [u0, v0],
      [u0, v1],
      [u1, v1],
      [u1, v0],
    ],
    [1, 1, 1, 1],
    [1, 1, 1],
  );
};

const caveSegmentPerp = (
  segments: WorldCompiledCave['segments'],
  idx: number,
): readonly [number, number] => {
  const cur = segments[idx]!;
  const prev = !cur.breakBefore && idx > 0 ? segments[idx - 1]! : cur;
  const nextCand = idx + 1 < segments.length ? segments[idx + 1]! : undefined;
  const next = nextCand && !nextCand.breakBefore ? nextCand : cur;
  const dx = next.center[0] - prev.center[0];
  const dz = next.center[2] - prev.center[2];
  const len = Math.hypot(dx, dz) || 1;
  return [(-dz / len) * cur.radius, (dx / len) * cur.radius];
};

const emitCaveWallQuads = (
  a: WorldCompiledCave['segments'][number],
  b: WorldCompiledCave['segments'][number],
  pA: readonly [number, number],
  pB: readonly [number, number],
  uv: readonly (readonly [number, number])[],
  buf: GreedyMeshBuffers,
  isTerminal: boolean,
): void => {
  const [dx, dz] = [b.center[0] - a.center[0], b.center[2] - a.center[2]];
  const len = Math.hypot(dx, dz) || 1;
  const [fx, fz] = [dx / len, dz / len];
  const [nx, nz] = [-fz, fx];
  const ao: readonly [number, number, number, number] = [0.65, 0.72, 0.72, 0.65];
  const rgb: readonly [number, number, number] = [0.82, 0.84, 0.9];
  pushGreedyQuad(
    buf,
    [
      [a.center[0] + pA[0], a.floorY, a.center[2] + pA[1]],
      [a.center[0] + pA[0], a.ceilingY, a.center[2] + pA[1]],
      [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
      [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
    ],
    [-nx, 0, -nz],
    uv,
    ao,
    rgb,
  );
  pushGreedyQuad(
    buf,
    [
      [a.center[0] - pA[0], a.floorY, a.center[2] - pA[1]],
      [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
      [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
      [a.center[0] - pA[0], a.ceilingY, a.center[2] - pA[1]],
    ],
    [nx, 0, nz],
    uv,
    ao,
    rgb,
  );
  if (isTerminal) {
    pushGreedyQuad(
      buf,
      [
        [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
        [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
        [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
        [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
      ],
      [-fx, 0, -fz],
      uv,
      ao,
      rgb,
    );
  }
};

/** Emits interior floor, ceiling, inward sidewalls, and terminal cap for carved caves. */
export const emitCaveInteriorQuads = (
  cave: WorldCompiledCave,
  buf: GreedyMeshBuffers,
  originX = -Infinity,
  originZ = -Infinity,
  spanM = Infinity,
): void => {
  const [u0, v0, u1, v1] = atlasTileUvRect('cave_stone');
  const uv: readonly (readonly [number, number])[] = [
    [u0, v0],
    [u0, v1],
    [u1, v1],
    [u1, v0],
  ];
  for (let i = 1; i < cave.segments.length; i += 1) {
    const a = cave.segments[i - 1]!;
    const b = cave.segments[i]!;
    if (b.breakBefore) continue;
    const [mx, mz] = [(a.center[0] + b.center[0]) * 0.5, (a.center[2] + b.center[2]) * 0.5];
    if (mx < originX || mx >= originX + spanM || mz < originZ || mz >= originZ + spanM) continue;
    const pA = caveSegmentPerp(cave.segments, i - 1);
    const pB = caveSegmentPerp(cave.segments, i);
    pushGreedyQuad(
      buf,
      [
        [a.center[0] - pA[0], a.floorY, a.center[2] - pA[1]],
        [a.center[0] + pA[0], a.floorY, a.center[2] + pA[1]],
        [b.center[0] + pB[0], b.floorY, b.center[2] + pB[1]],
        [b.center[0] - pB[0], b.floorY, b.center[2] - pB[1]],
      ],
      [0, 1, 0],
      uv,
      [0.75, 0.75, 0.75, 0.75],
      [0.9, 0.9, 0.95],
    );
    pushGreedyQuad(
      buf,
      [
        [a.center[0] + pA[0], a.ceilingY, a.center[2] + pA[1]],
        [a.center[0] - pA[0], a.ceilingY, a.center[2] - pA[1]],
        [b.center[0] - pB[0], b.ceilingY, b.center[2] - pB[1]],
        [b.center[0] + pB[0], b.ceilingY, b.center[2] + pB[1]],
      ],
      [0, -1, 0],
      uv,
      [0.65, 0.65, 0.65, 0.65],
      [0.85, 0.85, 0.9],
    );
    const runEnd = i === cave.segments.length - 1 || Boolean(cave.segments[i + 1]?.breakBefore);
    emitCaveWallQuads(a, b, pA, pB, uv, buf, runEnd);
  }
};

const emitRiserQuadBand = (
  buf: GreedyMeshBuffers,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  tile: TerrainAtlasTile,
  rgb: readonly [number, number, number],
): void => {
  const [u0, v0, u1, v1] = atlasTileUvRect(tile);
  const s1 = startCoord + spanLen;
  const verts: readonly (readonly [number, number, number])[] =
    axis === 'x'
      ? sign > 0
        ? [
            [fixedCoord, yBot, s1],
            [fixedCoord, yBot, startCoord],
            [fixedCoord, yTop, startCoord],
            [fixedCoord, yTop, s1],
          ]
        : [
            [fixedCoord, yBot, startCoord],
            [fixedCoord, yBot, s1],
            [fixedCoord, yTop, s1],
            [fixedCoord, yTop, startCoord],
          ]
      : sign > 0
        ? [
            [startCoord, yBot, fixedCoord],
            [s1, yBot, fixedCoord],
            [s1, yTop, fixedCoord],
            [startCoord, yTop, fixedCoord],
          ]
        : [
            [s1, yBot, fixedCoord],
            [startCoord, yBot, fixedCoord],
            [startCoord, yTop, fixedCoord],
            [s1, yTop, fixedCoord],
          ];
  pushGreedyQuad(
    buf,
    verts,
    axis === 'x' ? [sign, 0, 0] : [0, 0, sign],
    [
      [u0, v1],
      [u1, v1],
      [u1, v0],
      [u0, v0],
    ],
    [0.72, 0.72, 0.96, 0.96],
    rgb,
  );
};

/** Emits a greedy terrain riser span partitioned into lip and cliff strata bands. */
export const emitRiserSpan = (
  buf: GreedyMeshBuffers,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  topTile: TerrainAtlasTile,
): void => {
  const hasLip =
    yTop - yBot >= 1 && (topTile === 'grass_top' || topTile === 'moss' || topTile === 'snow_top');
  const lowerTop = hasLip ? yTop - 1 : yTop;
  if (hasLip) {
    const lipTile: TerrainAtlasTile = topTile === 'snow_top' ? 'snow_lip' : 'grass_lip';
    emitRiserQuadBand(
      buf,
      axis,
      sign,
      fixedCoord,
      startCoord,
      spanLen,
      lowerTop,
      yTop,
      lipTile,
      [1, 1, 1],
    );
  }
  if (lowerTop > yBot) {
    const strataBand = (Math.floor(lowerTop / 4) & 1) === 0 ? 0.98 : 0.88;
    const cliffTile: TerrainAtlasTile =
      lowerTop - yBot >= 2
        ? 'dark_basalt'
        : topTile === 'terracotta'
          ? 'terracotta'
          : 'alpine_rock';
    emitRiserQuadBand(buf, axis, sign, fixedCoord, startCoord, spanLen, yBot, lowerTop, cliffTile, [
      strataBand,
      strataBand,
      strataBand,
    ]);
  }
};

const appendDeclaredClouds = (
  buf: GreedyMeshBuffers,
  size: number,
  seed: number,
  altitude: number,
  coverage: number,
): void => {
  const half = size * 0.5;
  const step = 16;
  const n = Math.max(2, Math.floor(size / step));
  for (let z = 0; z < n; z += 1) {
    for (let x = 0; x < n; x += 1) {
      const hash = Math.abs(Math.sin(x * 12.9898 + z * 78.233 + seed + 71) * 43758.5453) % 1;
      if (hash >= coverage) continue;
      const [x0, x1] = [-half + x * step, -half + (x + 1) * step];
      const [z0, z1] = [-half + z * step, -half + (z + 1) * step];
      pushGreedyQuad(
        buf,
        [
          [x0, altitude, z0],
          [x0, altitude, z1],
          [x1, altitude, z1],
          [x1, altitude, z0],
        ],
        [0, 1, 0],
        [
          [0, 0],
          [0, 1],
          [1, 1],
          [1, 0],
        ],
        [1, 1, 1, 1],
        [1, 0.98, 0.96],
      );
    }
  }
};

/** Emits optional 1-draw-call voxel cloud canopy & valley-mist sheet ONLY when declared. */
export const buildDeclaredCanopyMesh = (product: WorldProduct): GreedyMeshBuffers | null => {
  const { clouds, valleyMist } = product.source.atmosphere;
  if (!clouds && !valleyMist) return null;
  const buf: GreedyMeshBuffers = {
    positions: [],
    normals: [],
    uvs: [],
    colors: [],
    indices: [],
  };
  const half = product.heightfield.size * 0.5;
  if (valleyMist && valleyMist.density > 0) {
    const y = valleyMist.altitude;
    const mistAlpha = Math.max(0, Math.min(1, valleyMist.density));
    const tint = 0.86 + mistAlpha * 0.14;
    pushGreedyQuad(
      buf,
      [
        [-half, y, -half],
        [-half, y, half],
        [half, y, half],
        [half, y, -half],
      ],
      [0, 1, 0],
      [
        [0, 0],
        [0, 1],
        [1, 1],
        [1, 0],
      ],
      [1, 1, 1, 1],
      [0.9 * tint, 0.94 * tint, 1],
      mistAlpha,
    );
  }
  if (clouds) {
    appendDeclaredClouds(
      buf,
      product.heightfield.size,
      product.source.terrain.seed,
      clouds.altitude,
      clouds.coverage,
    );
  }
  return buf.indices.length > 0 ? buf : null;
};

/** Builds optional 1-draw-call `world_canopy.glb` when `clouds` or `valley_mist` is declared. */
export const buildDeclaredCanopyGlb = (product: WorldProduct): Uint8Array | undefined => {
  const canopy = buildDeclaredCanopyMesh(product);
  if (!canopy) return undefined;
  const writer = new GltfBinaryWriter(false);
  const prim = compileGltfPrimitive(
    writer,
    canopy.positions,
    canopy.normals,
    undefined,
    undefined,
    0,
    canopy.indices,
    canopy.colors,
  );
  const bin = writer.toUint8Array();
  const doc: GltfDocument = {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    scene: 0,
    scenes: [{ name: `${product.id}_canopy`, nodes: [0] }],
    nodes: [{ name: `${product.id}_canopy`, mesh: 0 }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: writer.state.bufferViews,
    accessors: writer.state.accessors,
    meshes: [{ name: `${product.id}_canopy`, primitives: [prim] }],
    materials: [
      {
        name: 'world_canopy',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 0.42],
          metallicFactor: 0,
          roughnessFactor: 0.9,
        },
        alphaMode: 'BLEND',
        doubleSided: true,
      },
    ],
  };
  return buildGlb(doc, bin);
};
