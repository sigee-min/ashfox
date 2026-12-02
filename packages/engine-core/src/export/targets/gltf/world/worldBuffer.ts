export interface GreedyMeshBuffers {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly colors: number[];
  readonly indices: number[];
}

export const pushQuadFlat = (
  buf: GreedyMeshBuffers,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  x3: number,
  y3: number,
  z3: number,
  nx: number,
  ny: number,
  nz: number,
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  u2: number,
  v2: number,
  u3: number,
  v3: number,
  ao0: number,
  ao1: number,
  ao2: number,
  ao3: number,
  r: number,
  g: number,
  b: number,
  alpha = 1,
): void => {
  const base = buf.positions.length / 3;
  buf.positions.push(x0, y0, z0, x1, y1, z1, x2, y2, z2, x3, y3, z3);
  buf.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
  buf.uvs.push(u0, v0, u1, v1, u2, v2, u3, v3);
  buf.colors.push(
    r * ao0,
    g * ao0,
    b * ao0,
    alpha,
    r * ao1,
    g * ao1,
    b * ao1,
    alpha,
    r * ao2,
    g * ao2,
    b * ao2,
    alpha,
    r * ao3,
    g * ao3,
    b * ao3,
    alpha,
  );
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

export const pushGreedyQuad = (
  buf: GreedyMeshBuffers,
  verts: readonly (readonly [number, number, number])[],
  normal: readonly [number, number, number],
  uvs: readonly (readonly [number, number])[],
  ao: readonly [number, number, number, number],
  rgb: readonly [number, number, number],
  alpha = 1,
): void => {
  const v0 = verts[0]!;
  const v1 = verts[1]!;
  const v2 = verts[2]!;
  const v3 = verts[3]!;
  const uv0 = uvs[0]!;
  const uv1 = uvs[1]!;
  const uv2 = uvs[2]!;
  const uv3 = uvs[3]!;
  pushQuadFlat(
    buf,
    v0[0],
    v0[1],
    v0[2],
    v1[0],
    v1[1],
    v1[2],
    v2[0],
    v2[1],
    v2[2],
    v3[0],
    v3[1],
    v3[2],
    normal[0],
    normal[1],
    normal[2],
    uv0[0],
    uv0[1],
    uv1[0],
    uv1[1],
    uv2[0],
    uv2[1],
    uv3[0],
    uv3[1],
    ao[0],
    ao[1],
    ao[2],
    ao[3],
    rgb[0],
    rgb[1],
    rgb[2],
    alpha,
  );
};

const appendNumbers = (dst: number[], src: readonly number[]): void => {
  for (let i = 0; i < src.length; i += 1) dst.push(src[i]!);
};

/** Merges secondary greedy mesh buffers (such as water) into primary terrain buffers. */
export const mergeGreedyMeshBuffers = (
  primary: GreedyMeshBuffers,
  extra: GreedyMeshBuffers | null,
): GreedyMeshBuffers => {
  if (!extra || extra.indices.length === 0) return primary;
  const positions = primary.positions.slice();
  const normals = primary.normals.slice();
  const uvs = primary.uvs.slice();
  const colors = primary.colors.slice();
  const indices = primary.indices.slice();
  const base = positions.length / 3;
  appendNumbers(positions, extra.positions);
  appendNumbers(normals, extra.normals);
  appendNumbers(uvs, extra.uvs);
  appendNumbers(colors, extra.colors);
  for (let i = 0; i < extra.indices.length; i += 1) indices.push(extra.indices[i]! + base);
  return { positions, normals, uvs, colors, indices };
};
