import assert from 'node:assert/strict';
import { parseGlb, readAccessor, type GlbNode } from './glb';

/** Unpacks scalar float encoded by `packWaterDepth` using the same 2-ALU formula as water shaders. */
export const unpackWaterDepth = (
  rawD: number,
): { readonly depth: number; readonly marine: number } => {
  const clamped = Math.max(rawD, 0);
  const marine = clamped > 0 ? clamped - Math.floor(clamped) : 0;
  return { depth: (clamped - marine) * 0.015625, marine };
};

/**
 * Generic glTF self-check: every triangle's winding (counter-clockwise front face) must agree with
 * its vertex NORMALs. Double-sided materials flip the shading normal on back faces, so a mismatch
 * shades each side with the other side's normal; culling consumers render it inside out.
 */

interface WindingStreams {
  readonly positions: ArrayLike<number>;
  readonly normals: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
}

/** Returns the triangle indices whose geometric normal opposes their summed vertex normals. */
export const findWindingConflicts = ({ positions, normals, indices }: WindingStreams): number[] => {
  const bad: number[] = [];
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const [a, b, c] = [indices[t]! * 3, indices[t + 1]! * 3, indices[t + 2]! * 3];
    const e1 = [0, 1, 2].map((k) => positions[b + k]! - positions[a + k]!);
    const e2 = [0, 1, 2].map((k) => positions[c + k]! - positions[a + k]!);
    const g = [
      e1[1]! * e2[2]! - e1[2]! * e2[1]!,
      e1[2]! * e2[0]! - e1[0]! * e2[2]!,
      e1[0]! * e2[1]! - e1[1]! * e2[0]!,
    ];
    const gLen = Math.hypot(g[0]!, g[1]!, g[2]!);
    if (gLen < 1e-9) continue;
    let dot = 0;
    for (let k = 0; k < 3; k += 1)
      dot += g[k]! * (normals[a + k]! + normals[b + k]! + normals[c + k]!);
    if (dot / gLen < -1e-6) bad.push(t / 3);
  }
  return bad;
};

/** Asserts raw emitter streams (positions/normals/indices) wind with their normals. */
export const assertWindingMatchesNormals = (streams: WindingStreams, label: string): void => {
  const bad = findWindingConflicts(streams);
  assert.equal(
    bad.length,
    0,
    `${label}: ${bad.length} triangle(s) wound against NORMAL (first: ${bad.slice(0, 5).join(', ')})`,
  );
};

const parentChain = (nodes: readonly GlbNode[], start: number): number[] => {
  const parents = new Map<number, number>();
  nodes.forEach((n, i) => {
    for (const c of n.children ?? []) parents.set(c, i);
  });
  const chain: number[] = [];
  for (let cur: number | undefined = start; cur !== undefined; cur = parents.get(cur))
    chain.push(cur);
  return chain;
};

const collectMeshWorldScales = (
  nodes: readonly GlbNode[] = [],
): Map<number, [number, number, number]> => {
  const scales = new Map<number, [number, number, number]>();
  nodes.forEach((n, i) => {
    if (n.mesh === undefined || scales.has(n.mesh)) return;
    let [sx, sy, sz] = [1, 1, 1];
    for (const idx of parentChain(nodes, i).reverse()) {
      const node = nodes[idx]!;
      if (node.rotation || node.matrix) return;
      if (node.scale) {
        sx *= node.scale[0]!;
        sy *= node.scale[1]!;
        sz *= node.scale[2]!;
      }
    }
    scales.set(n.mesh, [sx, sy, sz]);
  });
  return scales;
};

const rotateByQuat = (
  x: number,
  y: number,
  z: number,
  q: readonly number[],
): readonly [number, number, number] => {
  const [qx, qy, qz, qw] = [q[0] ?? 0, q[1] ?? 0, q[2] ?? 0, q[3] ?? 1];
  const tx = qy * z - qz * y + qw * x;
  const ty = qz * x - qx * z + qw * y;
  const tz = qx * y - qy * x + qw * z;
  return [x + 2 * (qy * tz - qz * ty), y + 2 * (qz * tx - qx * tz), z + 2 * (qx * ty - qy * tx)];
};

const applyNodeChainToPositions = (
  nodes: readonly GlbNode[],
  meshIdx: number,
  pos: Float64Array | number[],
): void => {
  const start = nodes.findIndex((n) => n.mesh === meshIdx);
  if (start < 0) return;
  const chain = parentChain(nodes, start);
  for (let i = 0; i < pos.length; i += 3) {
    let [x, y, z] = [pos[i]!, pos[i + 1]!, pos[i + 2]!];
    for (const ni of chain) {
      const n = nodes[ni]!;
      if (n.scale) {
        x *= n.scale[0] ?? 1;
        y *= n.scale[1] ?? 1;
        z *= n.scale[2] ?? 1;
      }
      if (n.rotation) [x, y, z] = rotateByQuat(x, y, z, n.rotation);
      if (n.translation) {
        x += n.translation[0] ?? 0;
        y += n.translation[1] ?? 0;
        z += n.translation[2] ?? 0;
      }
    }
    [pos[i], pos[i + 1], pos[i + 2]] = [x, y, z];
  }
};

interface GlbWaterVertex {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly depth: number;
  readonly marine: number;
  readonly fx: number;
  readonly fz: number;
  readonly cascX: number;
  readonly cascY: number;
  /** Swell length (m), swell amplitude (m), steepness and ripple slope. */
  readonly motion: readonly [number, number, number, number];
}

/** Decodes every LOD0 water vertex (world position + wave attributes) from a chunk GLB. */
export const readGlbWaterVertices = (
  glb: Uint8Array,
  nodeSuffix = '_LOD0_water',
  triangles?: number[],
): GlbWaterVertex[] => {
  const { doc, bin } = parseGlb(glb);
  const wIdx = (doc.nodes ?? []).findIndex((n) => n.name?.endsWith(nodeSuffix));
  if (wIdx < 0) return [];
  const meshIdx = doc.nodes[wIdx]!.mesh;
  if (meshIdx === undefined) return [];
  const out: GlbWaterVertex[] = [];
  for (const prim of doc.meshes[meshIdx]!.primitives) {
    const pos = readAccessor(doc, bin, prim.attributes.POSITION!);
    applyNodeChainToPositions(doc.nodes ?? [], meshIdx, pos);
    const position = doc.accessors[prim.attributes.POSITION!]!;
    assert.equal(position.componentType, 5122);
    assert.equal(position.normalized, true);
    assert.equal(doc.accessors[prim.attributes.TEXCOORD_1!]!.componentType, 5126);
    const uv1 = readAccessor(doc, bin, prim.attributes.TEXCOORD_1!);
    const motion = readAccessor(doc, bin, prim.attributes._WATER_MOTION!);
    if (triangles)
      for (const i of readAccessor(doc, bin, prim.indices!)) triangles.push(i + out.length);
    const dep = readAccessor(doc, bin, prim.attributes._WATER_DEPTH!);
    const cas = readAccessor(doc, bin, prim.attributes._WATER_CASCADE!);
    for (let i = 0; i < dep.length; i += 1) {
      const { depth, marine } = unpackWaterDepth(dep[i]!);
      out.push({
        motion: [motion[i * 4]!, motion[i * 4 + 1]!, motion[i * 4 + 2]!, motion[i * 4 + 3]!],
        x: pos[i * 3]!,
        y: pos[i * 3 + 1]!,
        z: pos[i * 3 + 2]!,
        depth,
        marine,
        fx: uv1[i * 2]!,
        fz: uv1[i * 2 + 1]!,
        cascX: cas[i * 3]!,
        cascY: cas[i * 3 + 1]!,
      });
    }
  }
  return out;
};

const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

/** Evaluates river chop and the three deep water swells as worldWater.vert.glsl displaces them. */
export const evalWaterGerstner = (
  v: GlbWaterVertex,
  timeSec = 0.73,
): readonly [number, number, number] => {
  const [length, amplitude, steepness, ripple] = v.motion;
  const casc = Math.min(1, Math.max(0, v.cascY * 20, v.cascX * 2));
  const damp = smoothstep(0.05, 0.95, Math.max(v.depth, 0)) * (1 - casc);
  const flowLen = Math.hypot(v.fx, v.fz);
  const riverW = (1 - v.marine) * smoothstep(0.02, 0.35, flowLen) * damp;
  let [dx, dy, dz] = [0, 0, 0];
  for (const [nx, nz, shorter, st, amp] of [
    [0.860129, 0.510077, 1, 0.22, 0.48],
    [0.419058, -0.907959, 13.5 / 7.2, 0.18, 0.32],
    [-0.769039, 0.639201, 13.5 / 3.9, 0.14, 0.2],
  ] as const) {
    const k = ((2 * Math.PI) / length) * shorter;
    const ph = k * (nx * v.x + nz * v.z) - Math.sqrt(9.81 * k) * timeSec;
    const lateral = ((st / k) * steepness * damp * v.marine) / 0.54;
    dx += nx * lateral * Math.cos(ph);
    dy += amp * amplitude * damp * v.marine * Math.sin(ph);
    dz += nz * lateral * Math.cos(ph);
  }
  if (riverW > 0 && flowLen > 0.001) {
    const [fx, fz] = [v.fx / flowLen, v.fz / flowLen];
    for (const [along, across, share] of [
      [2.4, 1.1, 0.62],
      [4.3, -1.7, 0.38],
    ] as const) {
      const ax = fx * along - fz * across;
      const az = fz * along + fx * across;
      const travel = Math.sqrt(9.81 * Math.hypot(ax, az)) * timeSec;
      dy += Math.sin(ax * v.x + az * v.z - travel) * share * (0.011 / 0.065) * ripple * riverW;
    }
  }
  return [v.x + dx, v.y + dy, v.z + dz];
};

export const WATER_MOTION_REFERENCE: GlbWaterVertex = {
  x: -17,
  y: 0.88,
  z: 35,
  depth: 0.5,
  marine: 0.42,
  fx: -0.28,
  fz: 0.6,
  cascX: 0.08,
  cascY: 0,
  motion: [9, 0.23, 0.86, 0.07],
};

/**
 * Asserts every indexed triangle-list primitive with NORMAL in a GLB winds with its normals.
 * Returns the number of primitives checked so callers can prove the check saw geometry.
 */
export const assertGlbWindingMatchesNormals = (glb: Uint8Array, label: string): number => {
  const { doc, bin } = parseGlb(glb);
  const meshScales = collectMeshWorldScales(doc.nodes);
  let checked = 0;
  (doc.meshes ?? []).forEach((mesh, m) => {
    const scale = meshScales.get(m);
    mesh.primitives.forEach((prim, p) => {
      if ((prim.mode ?? 4) !== 4 || prim.attributes.NORMAL === undefined) return;
      const positions = readAccessor(doc, bin, prim.attributes.POSITION!);
      if (scale) {
        for (let i = 0; i < positions.length; i += 3) {
          positions[i] = positions[i]! * scale[0];
          positions[i + 1] = positions[i + 1]! * scale[1];
          positions[i + 2] = positions[i + 2]! * scale[2];
        }
      }
      const normals = readAccessor(doc, bin, prim.attributes.NORMAL);
      const indices =
        prim.indices === undefined
          ? Array.from({ length: positions.length / 3 }, (_, i) => i)
          : readAccessor(doc, bin, prim.indices);
      assertWindingMatchesNormals(
        { positions, normals, indices },
        `${label} mesh ${mesh.name ?? m} primitive ${p}`,
      );
      checked += 1;
    });
  });
  return checked;
};
