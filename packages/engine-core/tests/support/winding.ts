import assert from 'node:assert/strict';
import { glbDecoderReady, parseGlb, readAccessor, type GlbDoc, type GlbNode } from './glb';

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

/** Await before checking GLBs whose buffer views use EXT_meshopt_compression. */
export const windingDecoderReady: Promise<void> = glbDecoderReady;

const collectMeshWorldScales = (
  nodes: readonly GlbNode[] = [],
): Map<number, [number, number, number]> => {
  const parents = new Map<number, number>();
  nodes.forEach((n, i) => {
    for (const c of n.children ?? []) parents.set(c, i);
  });
  const scales = new Map<number, [number, number, number]>();
  nodes.forEach((n, i) => {
    if (n.mesh === undefined || scales.has(n.mesh)) return;
    const chain: number[] = [];
    for (let cur: number | undefined = i; cur !== undefined; cur = parents.get(cur))
      chain.push(cur);
    let sx = 1;
    let sy = 1;
    let sz = 1;
    for (let k = chain.length - 1; k >= 0; k -= 1) {
      const node = nodes[chain[k]!]!;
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
  const parents = new Map<number, number>();
  nodes.forEach((n, i) => {
    for (const c of n.children ?? []) parents.set(c, i);
  });
  const start = nodes.findIndex((n) => n.mesh === meshIdx);
  if (start < 0) return;
  const chain: number[] = [];
  for (let cur: number | undefined = start; cur !== undefined; cur = parents.get(cur))
    chain.push(cur);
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

const readSingleMeshWorldPositions = (doc: GlbDoc, bin: DataView, meshIdx: number): number[] =>
  doc.meshes[meshIdx]!.primitives.flatMap((prim) => {
    const positions = Array.from(readAccessor(doc, bin, prim.attributes.POSITION!));
    applyNodeChainToPositions(doc.nodes ?? [], meshIdx, positions);
    return positions;
  });

/** Decodes every primitive POSITION of the matching mesh in world coordinates (supports quantization + meshopt). */
export const readMeshWorldPositions = (glb: Uint8Array, nameSuffix = ''): number[] => {
  const { doc, bin } = parseGlb(glb);
  const meshIdx = (doc.meshes ?? []).findIndex((m) =>
    nameSuffix === '' ? true : Boolean(m.name?.endsWith(nameSuffix)),
  );
  if (meshIdx < 0) return [];
  return readSingleMeshWorldPositions(doc, bin, meshIdx);
};

export interface GlbWaterVertex {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly depth: number;
  readonly marine: number;
  readonly fx: number;
  readonly fz: number;
  readonly cascX: number;
  readonly cascY: number;
  readonly motion?: readonly [number, number, number];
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
        motion: [motion[i * 3]!, motion[i * 3 + 1]!, motion[i * 3 + 2]!],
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

/** Evaluates river-chop + precomputed 3-wave Gerstner displacement matching worldWater.vert.glsl. */
export const evalWaterGerstner = (
  v: GlbWaterVertex,
  timeSec = 0.73,
  waveHeight = v.motion?.[0] ?? 1.5,
): readonly [number, number, number] => {
  timeSec *= v.motion?.[2] ?? 1;
  const chop = Math.min(3, Math.max(0.15, (v.motion?.[1] ?? 0.35) / 0.35));
  const casc = Math.min(1, Math.max(0, v.cascY * 20, v.cascX * 2));
  const waveScale = smoothstep(0.05, 0.95, Math.max(v.depth, 0)) * (1 - casc) * waveHeight;
  const flowLen = Math.hypot(v.fx, v.fz);
  const oceanW = v.marine * waveScale;
  const riverW = (1 - v.marine) * smoothstep(0.02, 0.35, flowLen) * waveScale;
  let [dx, dy, dz] = [0, 0, 0];
  if (oceanW > 0) {
    const base = 0.032 * oceanW;
    for (const [nx, nz, k, c, st, amp, sp] of [
      [0.860129, 0.510077, 0.46542113, 4.591044, 0.22, base * 0.48, 1.0],
      [0.419058, -0.907959, 0.87266463, 3.3528245, 0.18, base * 0.32, 1.15],
      [-0.769039, 0.639201, 1.61107316, 2.467612, 0.14, base * 0.2, 1.32],
    ] as const) {
      const ph = k * (nx * v.x + nz * v.z - c * timeSec * sp);
      const lateral =
        (st / k) *
        smoothstep(0.05, 0.95, v.depth) *
        (1 - casc) *
        Math.min(1, waveHeight * chop) *
        v.marine;
      dx += nx * lateral * Math.cos(ph);
      dy += amp * Math.sin(ph);
      dz += nz * lateral * Math.cos(ph);
    }
  }
  if (riverW > 0 && flowLen > 0.001) {
    const [dxF, dzF] = [v.fx / flowLen, v.fz / flowLen];
    const along = v.x * dxF + v.z * dzF;
    const across = v.x * -dzF + v.z * dxF;
    const ph0 = along * 2.4 - timeSec * 3.8 + across * 1.1;
    const ph1 = along * 4.3 - timeSec * 5.2 - across * 1.7;
    dy += (Math.sin(ph0) * 0.62 + Math.sin(ph1) * 0.38) * 0.011 * riverW * chop;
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
  motion: [1.4, 0.23, 0.86],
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
