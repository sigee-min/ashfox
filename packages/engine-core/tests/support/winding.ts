import assert from 'node:assert/strict';
import type { GreedyMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import { MeshoptDecoder } from 'meshoptimizer';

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

interface GlbAccessor {
  readonly bufferView?: number;
  readonly byteOffset?: number;
  readonly componentType: number;
  readonly normalized?: boolean;
  readonly count: number;
  readonly type: string;
}
interface GlbNode {
  readonly name?: string;
  readonly mesh?: number;
  readonly children?: readonly number[];
  readonly translation?: readonly number[];
  readonly scale?: readonly number[];
  readonly rotation?: readonly number[];
  readonly matrix?: readonly number[];
}
interface GlbJson {
  readonly nodes?: readonly GlbNode[];
  readonly accessors?: readonly GlbAccessor[];
  readonly bufferViews?: readonly {
    readonly byteOffset?: number;
    readonly byteLength: number;
    readonly byteStride?: number;
    readonly extensions?: {
      readonly EXT_meshopt_compression?: {
        readonly byteOffset?: number;
        readonly byteLength: number;
        readonly byteStride: number;
        readonly count: number;
        readonly mode: string;
        readonly filter?: string;
      };
    };
  }[];
  readonly meshes?: readonly {
    readonly name?: string;
    readonly primitives: readonly {
      readonly attributes: Record<string, number>;
      readonly indices?: number;
      readonly mode?: number;
    }[];
  }[];
}

const COMPONENT: Record<
  number,
  { size: number; read: (v: DataView, o: number) => number; norm: number }
> = {
  5120: { size: 1, read: (v, o) => v.getInt8(o), norm: 127 },
  5121: { size: 1, read: (v, o) => v.getUint8(o), norm: 255 },
  5122: { size: 2, read: (v, o) => v.getInt16(o, true), norm: 32767 },
  5123: { size: 2, read: (v, o) => v.getUint16(o, true), norm: 65535 },
  5125: { size: 4, read: (v, o) => v.getUint32(o, true), norm: 1 },
  5126: { size: 4, read: (v, o) => v.getFloat32(o, true), norm: 1 },
};
const WIDTH: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

/** Await before checking GLBs whose buffer views use EXT_meshopt_compression. */
export const windingDecoderReady: Promise<void> = MeshoptDecoder.ready;

const viewBytes = (json: GlbJson, bin: DataView, viewIndex: number): DataView => {
  const view = json.bufferViews![viewIndex]!;
  const meshopt = view.extensions?.EXT_meshopt_compression;
  if (!meshopt) return bin;
  const source = new Uint8Array(
    bin.buffer,
    bin.byteOffset + (meshopt.byteOffset ?? 0),
    meshopt.byteLength,
  );
  const target = new Uint8Array(meshopt.count * meshopt.byteStride);
  MeshoptDecoder.decodeGltfBuffer(
    target,
    meshopt.count,
    meshopt.byteStride,
    source,
    meshopt.mode,
    meshopt.filter,
  );
  return new DataView(target.buffer);
};

const readAccessor = (json: GlbJson, bin: DataView, index: number): number[] => {
  const acc = json.accessors![index]!;
  const view = json.bufferViews![acc.bufferView!]!;
  const meshopt = view.extensions?.EXT_meshopt_compression;
  const data = viewBytes(json, bin, acc.bufferView!);
  const comp = COMPONENT[acc.componentType]!;
  const width = WIDTH[acc.type]!;
  const stride = meshopt?.byteStride ?? view.byteStride ?? comp.size * width;
  const base = (meshopt ? 0 : (view.byteOffset ?? 0)) + (acc.byteOffset ?? 0);
  const out: number[] = [];
  for (let i = 0; i < acc.count; i += 1) {
    for (let k = 0; k < width; k += 1) {
      const raw = comp.read(data, base + i * stride + k * comp.size);
      out.push(acc.normalized ? Math.max(raw / comp.norm, -1) : raw);
    }
  }
  return out;
};

const parseGlb = (glb: Uint8Array): { json: GlbJson; bin: DataView } => {
  const dv = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
  const jsonLen = dv.getUint32(12, true);
  const json = JSON.parse(
    Buffer.from(glb.buffer, glb.byteOffset + 20, jsonLen).toString('utf8'),
  ) as GlbJson;
  const binStart = 20 + jsonLen;
  const binLen = binStart + 8 <= glb.byteLength ? dv.getUint32(binStart, true) : 0;
  return {
    json,
    bin: new DataView(glb.buffer, glb.byteOffset + binStart + 8, binLen),
  };
};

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
  pos: number[],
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

const readSingleMeshWorldPositions = (json: GlbJson, bin: DataView, meshIdx: number): number[] =>
  json.meshes![meshIdx]!.primitives.flatMap((prim) => {
    const positions = readAccessor(json, bin, prim.attributes.POSITION!);
    applyNodeChainToPositions(json.nodes ?? [], meshIdx, positions);
    return positions;
  });

/** Decodes every primitive POSITION of the matching mesh in world coordinates (supports quantization + meshopt). */
export const readMeshWorldPositions = (glb: Uint8Array, nameSuffix = ''): number[] => {
  const { json, bin } = parseGlb(glb);
  const meshIdx = (json.meshes ?? []).findIndex((m) =>
    nameSuffix === '' ? true : Boolean(m.name?.endsWith(nameSuffix)),
  );
  if (meshIdx < 0) return [];
  return readSingleMeshWorldPositions(json, bin, meshIdx);
};

/** Decodes every primitive POSITION of every mesh in a GLB in world coordinates. */
export const readGlbWorldPositions = (glb: Uint8Array): number[] => {
  const { json, bin } = parseGlb(glb);
  return (json.meshes ?? []).flatMap((_, meshIdx) =>
    readSingleMeshWorldPositions(json, bin, meshIdx),
  );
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

/** Converts greedy water buffers directly into decoded `GlbWaterVertex` entries. */
export const waterBufToVertices = (buf: GreedyMeshBuffers): GlbWaterVertex[] => {
  const out: GlbWaterVertex[] = [];
  for (let i = 0; i < buf.positions.length / 3; i += 1) {
    const { depth, marine } = unpackWaterDepth(buf.depth?.[i] ?? 0);
    out.push({
      x: buf.positions[i * 3]!,
      y: buf.positions[i * 3 + 1]!,
      z: buf.positions[i * 3 + 2]!,
      depth,
      marine,
      fx: buf.uv1?.[i * 2] ?? 0,
      fz: buf.uv1?.[i * 2 + 1] ?? 0,
      cascX: buf.cascade?.[i * 3] ?? 0,
      cascY: buf.cascade?.[i * 3 + 1] ?? 0,
    });
  }
  return out;
};

/** Decodes every LOD0 water vertex (world position + wave attributes) from a chunk GLB. */
export const readGlbWaterVertices = (
  glb: Uint8Array,
  nodeSuffix = '_LOD0_water',
  triangles?: number[],
): GlbWaterVertex[] => {
  const { json, bin } = parseGlb(glb);
  const wIdx = (json.nodes ?? []).findIndex((n) => n.name?.endsWith(nodeSuffix));
  if (wIdx < 0) return [];
  const meshIdx = json.nodes![wIdx]!.mesh;
  if (meshIdx === undefined) return [];
  const out: GlbWaterVertex[] = [];
  for (const prim of json.meshes![meshIdx]!.primitives) {
    const pos = readAccessor(json, bin, prim.attributes.POSITION!);
    applyNodeChainToPositions(json.nodes ?? [], meshIdx, pos);
    const position = json.accessors![prim.attributes.POSITION!]!;
    assert.equal(position.componentType, 5122);
    assert.equal(position.normalized, true);
    assert.equal(json.accessors![prim.attributes.TEXCOORD_1!]!.componentType, 5126);
    const uv1 = readAccessor(json, bin, prim.attributes.TEXCOORD_1!);
    const motion = readAccessor(json, bin, prim.attributes._WATER_MOTION!);
    if (triangles)
      for (const i of readAccessor(json, bin, prim.indices!)) triangles.push(i + out.length);
    const dep = readAccessor(json, bin, prim.attributes._WATER_DEPTH!);
    const cas = readAccessor(json, bin, prim.attributes._WATER_CASCADE!);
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
  const { json, bin } = parseGlb(glb);
  const meshScales = collectMeshWorldScales(json.nodes);
  let checked = 0;
  (json.meshes ?? []).forEach((mesh, m) => {
    const scale = meshScales.get(m);
    mesh.primitives.forEach((prim, p) => {
      if ((prim.mode ?? 4) !== 4 || prim.attributes.NORMAL === undefined) return;
      const positions = readAccessor(json, bin, prim.attributes.POSITION!);
      if (scale) {
        for (let i = 0; i < positions.length; i += 3) {
          positions[i] = positions[i]! * scale[0];
          positions[i + 1] = positions[i + 1]! * scale[1];
          positions[i + 2] = positions[i + 2]! * scale[2];
        }
      }
      const normals = readAccessor(json, bin, prim.attributes.NORMAL);
      const indices =
        prim.indices === undefined
          ? Array.from({ length: positions.length / 3 }, (_, i) => i)
          : readAccessor(json, bin, prim.indices);
      assertWindingMatchesNormals(
        { positions, normals, indices },
        `${label} mesh ${mesh.name ?? m} primitive ${p}`,
      );
      checked += 1;
    });
  });
  return checked;
};
