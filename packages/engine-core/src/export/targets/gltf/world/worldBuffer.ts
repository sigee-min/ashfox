/** Appends the `_LIGHT_ST` bytes of a quad's four vertices (`corners`: 12 world coords). */
export type LightBakeSampler = (
  corners: ArrayLike<number>,
  normal: readonly [number, number, number],
  out: number[],
) => void;

/** Terrain geometry: albedo comes from the atlas slot alone, so there is no vertex colour. */
export interface TerrainMeshBuffers {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1?: number[];
  readonly skyAccess?: number[];
  /** Above-ground rain exposure per vertex (`1` open sky, `0` under a roof); `_SKY_EDGE.y`. */
  readonly skyExposure?: number[];
  /** `_LIGHT_ST` bytes (4 per vertex), filled by `lightSampler` once a light field is baked. */
  readonly lightBake?: number[];
  /** `_FACE_EDGE` bytes (2 per vertex, 4×3-bit edge kinds in UV space). */
  readonly faceEdge?: number[];
  /** `_LIGHT_ST.zw` bytes (2 per vertex, merged quad extent in blocks along U and V). */
  readonly faceSt?: number[];
  lightSampler?: LightBakeSampler;
  readonly indices: number[];
}

/** Untextured surfaces (water, canopy) that still carry a COLOR_0 stream unless `skipColors` is set. */
export interface GreedyMeshBuffers extends TerrainMeshBuffers {
  readonly colors: number[];
  readonly skipColors?: boolean;
  readonly depth?: number[];
  readonly cascade?: number[];
}

/** Packs water depth (m) and estuarine theme `marine ∈ [0, 1]` into one scalar float (`0` = dry base). */
export const packWaterDepth = (depth: number, marine: number): number =>
  depth <= 0 ? 0 : Math.round(Math.min(depth, 127) * 64) + Math.min(0.999, Math.max(0.001, marine));

export const createTerrainMeshBuffers = (): TerrainMeshBuffers => ({
  positions: [],
  normals: [],
  uvs: [],
  uv1: [],
  skyAccess: [],
  skyExposure: [],
  lightBake: [],
  faceEdge: [],
  faceSt: [],
  indices: [],
});

/** Appends one terrain quad: 4 corners (12 coords), one flat normal, 4 UV0 pairs, optional UV1 AO and diagonal flip. */
const pushDefaultedQuadAttr = (
  dst: number[] | undefined,
  src: ArrayLike<number> | undefined,
  defaults: readonly number[],
): void => {
  if (!dst) return;
  if (src) {
    for (let i = 0; i < defaults.length; i += 1) dst.push(src[i]!);
    return;
  }
  dst.push(...defaults);
};

const pushRepeatedPair = (
  dst: number[] | undefined,
  pair: readonly [number, number] | undefined,
  d0: number,
  d1: number,
): void => {
  if (!dst) return;
  const a = pair ? pair[0] : d0;
  const b = pair ? pair[1] : d1;
  dst.push(a, b, a, b, a, b, a, b);
};

export const pushTerrainQuad = (
  buf: TerrainMeshBuffers,
  corners: ArrayLike<number>,
  normal: readonly [number, number, number],
  uvs: ArrayLike<number>,
  uv1?: ArrayLike<number>,
  flipDiag = false,
  skyAccess?: ArrayLike<number>,
  skyExposure = 1,
  faceEdge?: readonly [number, number],
  faceSt?: readonly [number, number],
): void => {
  const base = buf.positions.length / 3;
  for (let i = 0; i < 12; i += 1) buf.positions.push(corners[i]!);
  for (let v = 0; v < 4; v += 1) buf.normals.push(normal[0], normal[1], normal[2]);
  for (let i = 0; i < 8; i += 1) buf.uvs.push(uvs[i]!);
  pushDefaultedQuadAttr(buf.uv1, uv1, [1, 0.5, 1, 0.5, 1, 0.5, 1, 0.5]);
  pushDefaultedQuadAttr(buf.skyAccess, skyAccess, [1, 1, 1, 1]);
  buf.skyExposure?.push(skyExposure, skyExposure, skyExposure, skyExposure);
  if (buf.lightBake && buf.lightSampler) buf.lightSampler(corners, normal, buf.lightBake);
  pushRepeatedPair(buf.faceEdge, faceEdge, 0, 0);
  pushRepeatedPair(buf.faceSt, faceSt, 0, 0);
  if (flipDiag) {
    buf.indices.push(base + 1, base + 2, base + 3, base + 1, base + 3, base);
  } else {
    buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
};

export const pushQuadFlat = (
  buf: GreedyMeshBuffers,
  corners: ArrayLike<number>,
  normal: readonly [number, number, number],
  uvs: ArrayLike<number>,
  rgba: readonly [number, number, number, number] = [1, 1, 1, 1],
): void => {
  const base = buf.positions.length / 3;
  for (let i = 0; i < 12; i += 1) buf.positions.push(corners[i]!);
  for (let v = 0; v < 4; v += 1) buf.normals.push(normal[0], normal[1], normal[2]);
  for (let i = 0; i < 8; i += 1) buf.uvs.push(uvs[i]!);
  if (!buf.skipColors) {
    for (let v = 0; v < 4; v += 1) buf.colors.push(rgba[0], rgba[1], rgba[2], rgba[3]);
  }
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

/** Appends four scalar water depth values (in metres) matching quad corner order. */
export const pushQuadDepth = (
  buf: GreedyMeshBuffers,
  d0: number,
  d1: number,
  d2: number,
  d3: number,
): void => {
  buf.depth?.push(d0, d1, d2, d3);
};

/** Appends four VEC3 `(crestMask, fallMask, impactMask)` tuples matching quad corner order. */
export const pushQuadCascade = (
  buf: GreedyMeshBuffers,
  c0: readonly [number, number, number],
  c1: readonly [number, number, number],
  c2: readonly [number, number, number],
  c3: readonly [number, number, number],
): void => {
  buf.cascade?.push(...c0, ...c1, ...c2, ...c3);
};

/** Appends one cascade manifold quad with flow UV1, 0.55m depth, and top/bottom cascade masks. */
export const pushCascadeWaterQuad = (
  buf: GreedyMeshBuffers,
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  p3: readonly [number, number, number],
  n: readonly [number, number, number],
  uvs: readonly [number, number, number, number, number, number, number, number],
  flow: readonly [number, number],
  c0: readonly [number, number, number],
  c1: readonly [number, number, number],
): void => {
  pushQuadFlat(buf, [...p0, ...p1, ...p2, ...p3], n, uvs);
  buf.uv1?.push(flow[0], flow[1], flow[0], flow[1], flow[0], flow[1], flow[0], flow[1]);
  const d = packWaterDepth(0.55, 0);
  pushQuadDepth(buf, d, d, d, d);
  pushQuadCascade(buf, c0, c0, c1, c1);
};
