import assert from 'node:assert/strict';
import { MeshoptDecoder } from 'meshoptimizer';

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
  return { json, bin: new DataView(glb.buffer, glb.byteOffset + binStart + 8, binLen) };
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

/** Decodes a mesh primitive's POSITION attribute in world coordinates (supports quantization + meshopt). */
export const readMeshWorldPositions = (glb: Uint8Array, nameSuffix = ''): number[] => {
  const { json, bin } = parseGlb(glb);
  const meshIdx = (json.meshes ?? []).findIndex((m) =>
    nameSuffix === '' ? true : Boolean(m.name?.endsWith(nameSuffix)),
  );
  if (meshIdx < 0) return [];
  const prim = json.meshes![meshIdx]!.primitives[0]!;
  const positions = readAccessor(json, bin, prim.attributes.POSITION!);
  applyNodeChainToPositions(json.nodes ?? [], meshIdx, positions);
  return positions;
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
