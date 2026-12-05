/**
 * Independent oracles for baked geometry: world faces read back from the
 * emitted glTF (node TRS times mesh accessors) and rebuilt from emitted
 * Bedrock/GeckoLib geometry JSON with Minecraft's own conventions. Neither
 * path calls the engine's transform helpers.
 */

import { MeshoptDecoder } from 'meshoptimizer';

type V3 = [number, number, number];
type M4 = number[];

export interface WorldFace {
  /** Sorted corner keys, outward normal, texel rect and texel axis directions. */
  readonly key: string;
}

const round = (value: number): string => {
  const r = Math.round(value * 1000) / 1000;
  return (Object.is(r, -0) ? 0 : r).toFixed(3);
};
const vkey = (v: readonly number[]): string => v.map(round).join(',');
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scaleV = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (a: V3): V3 => scaleV(a, 1 / Math.hypot(...a));

const mul = (a: M4, b: M4): M4 => {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c += 1)
    for (let r = 0; r < 4; r += 1)
      for (let k = 0; k < 4; k += 1) out[c * 4 + r]! += a[k * 4 + r]! * b[c * 4 + k]!;
  return out;
};
const point = (m: M4, p: V3): V3 => [
  m[0]! * p[0] + m[4]! * p[1] + m[8]! * p[2] + m[12]!,
  m[1]! * p[0] + m[5]! * p[1] + m[9]! * p[2] + m[13]!,
  m[2]! * p[0] + m[6]! * p[1] + m[10]! * p[2] + m[14]!,
];
const dir = (m: M4, d: V3): V3 => sub(point(m, d), point(m, [0, 0, 0]));
const translate = (t: V3): M4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1];
const scaleM = (s: V3): M4 => [s[0], 0, 0, 0, 0, s[1], 0, 0, 0, 0, s[2], 0, 0, 0, 0, 1];
const quatM = ([x, y, z, w]: readonly number[]): M4 => [
  1 - 2 * (y! * y! + z! * z!),
  2 * (x! * y! + z! * w!),
  2 * (x! * z! - y! * w!),
  0,
  2 * (x! * y! - z! * w!),
  1 - 2 * (x! * x! + z! * z!),
  2 * (y! * z! + x! * w!),
  0,
  2 * (x! * z! + y! * w!),
  2 * (y! * z! - x! * w!),
  1 - 2 * (x! * x! + y! * y!),
  0,
  0,
  0,
  0,
  1,
];
const axisM = (axis: 0 | 1 | 2, degrees: number): M4 => {
  const [c, s] = [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180)];
  if (axis === 0) return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
  if (axis === 1) return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
};

const faceKey = (
  corners: readonly V3[],
  normal: V3,
  rect: readonly number[],
  uDir: V3,
  vDir: V3,
): string =>
  [
    corners.map(vkey).sort().join('|'),
    vkey(unit(normal)),
    // Texel rects compare to the half texel: glTF insets atlas samples.
    rect.map((value) => round(Math.round(value * 2) / 2)).join(','),
    vkey(unit(uDir)),
    vkey(unit(vDir)),
  ].join(' ; ');

interface GltfJson {
  scenes: Array<{ nodes: number[] }>;
  nodes: Array<{
    children?: number[];
    mesh?: number;
    translation?: V3;
    rotation?: number[];
    scale?: V3;
  }>;
  meshes: Array<{
    primitives: Array<{
      attributes: Record<string, number>;
      indices: number;
      material?: number;
    }>;
  }>;
  materials?: Array<{
    pbrMetallicRoughness?: {
      baseColorTexture?: {
        extensions?: {
          KHR_texture_transform?: { offset?: [number, number]; scale?: [number, number] };
        };
      };
    };
  }>;
  accessors: Array<{
    bufferView: number;
    byteOffset?: number;
    componentType: number;
    normalized?: boolean;
    count: number;
    type: string;
  }>;
  bufferViews: Array<{
    byteOffset?: number;
    byteLength?: number;
    byteStride?: number;
    extensions?: {
      EXT_meshopt_compression?: {
        byteOffset?: number;
        byteLength: number;
        byteStride: number;
        count: number;
        mode: string;
        filter?: string;
      };
    };
  }>;
}

const decodeScalar = (data: DataView, at: number, type: number, normalized: boolean): number => {
  switch (type) {
    case 5126:
      return data.getFloat32(at, true);
    case 5125:
      return data.getUint32(at, true);
    case 5123: {
      const v = data.getUint16(at, true);
      return normalized ? v / 65535 : v;
    }
    case 5122: {
      const v = data.getInt16(at, true);
      return normalized ? Math.max(-1, v / 32767) : v;
    }
    case 5121: {
      const v = data.getUint8(at);
      return normalized ? v / 255 : v;
    }
    case 5120: {
      const v = data.getInt8(at);
      return normalized ? Math.max(-1, v / 127) : v;
    }
    default:
      return data.getUint16(at, true);
  }
};

const readAccessor = (
  json: GltfJson,
  bin: Uint8Array,
  index: number,
  bvCache = new Map<number, { data: DataView; stride?: number }>(),
): number[][] => {
  const acc = json.accessors[index]!;
  const width = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 }[acc.type]!;
  const size =
    acc.componentType === 5126 || acc.componentType === 5125
      ? 4
      : acc.componentType === 5120 || acc.componentType === 5121
        ? 1
        : 2;
  let resolved = bvCache.get(acc.bufferView);
  if (!resolved) {
    const view = json.bufferViews[acc.bufferView]!;
    const ext = view.extensions?.EXT_meshopt_compression;
    if (ext) {
      const src = bin.subarray(ext.byteOffset ?? 0, (ext.byteOffset ?? 0) + ext.byteLength);
      const dst = new Uint8Array(ext.count * ext.byteStride);
      MeshoptDecoder.decodeGltfBuffer(dst, ext.count, ext.byteStride, src, ext.mode, ext.filter);
      resolved = {
        data: new DataView(dst.buffer, dst.byteOffset, dst.byteLength),
        stride: ext.byteStride,
      };
    } else {
      resolved = {
        data: new DataView(bin.buffer, bin.byteOffset + (view.byteOffset ?? 0)),
        stride: view.byteStride,
      };
    }
    bvCache.set(acc.bufferView, resolved);
  }
  const stride = resolved.stride ?? width * size;
  const base = acc.byteOffset ?? 0;
  const out: number[][] = [];
  for (let i = 0; i < acc.count; i += 1) {
    const row: number[] = [];
    for (let k = 0; k < width; k += 1) {
      row.push(
        decodeScalar(
          resolved.data,
          base + i * stride + k * size,
          acc.componentType,
          acc.normalized === true,
        ),
      );
    }
    out.push(row);
  }
  return out;
};

interface WorldPrimitive {
  /** Positions in canonical pixels. */
  readonly positions: V3[];
  /** Accessor normals through the inverse transpose, unit length. */
  readonly normals: V3[];
  readonly uvs: number[][];
  readonly indices: number[];
  /** -1 when the node frame is left-handed: glTF then flips front faces. */
  readonly handed: number;
}

/** Every mesh primitive of an unquantized glTF, with node TRS composed down the hierarchy. */
const gltfWorldPrimitives = (json: GltfJson, bin: Uint8Array, unitsPerPixel: number) => {
  const out: WorldPrimitive[] = [];
  const visit = (index: number, parent: M4): void => {
    const node = json.nodes[index]!;
    const local = mul(
      mul(translate(node.translation ?? [0, 0, 0]), quatM(node.rotation ?? [0, 0, 0, 1])),
      scaleM(node.scale ?? [1, 1, 1]),
    );
    const world = mul(parent, local);
    const [c0, c1, c2] = [dir(world, [1, 0, 0]), dir(world, [0, 1, 0]), dir(world, [0, 0, 1])];
    const det = cross(c0, c1).reduce((sum, value, k) => sum + value * c2[k]!, 0);
    const [n0, n1, n2] = [cross(c1, c2), cross(c2, c0), cross(c0, c1)].map((v) =>
      scaleV(v, 1 / det),
    );
    for (const prim of node.mesh === undefined ? [] : json.meshes[node.mesh]!.primitives) {
      const posAcc = json.accessors[prim.attributes['POSITION']!]!;
      const ns = node.scale ?? [1, 1, 1];
      const qComp: V3 =
        posAcc.componentType === 5122 && posAcc.normalized
          ? [Math.abs(ns[0]), Math.abs(ns[1]), Math.abs(ns[2])]
          : [1, 1, 1];
      const uvTx =
        prim.material !== undefined
          ? json.materials?.[prim.material]?.pbrMetallicRoughness?.baseColorTexture?.extensions
              ?.KHR_texture_transform
          : undefined;
      const uvs = readAccessor(json, bin, prim.attributes['TEXCOORD_0']!).map(([u, v]) =>
        uvTx
          ? [
              u! * (uvTx.scale?.[0] ?? 1) + (uvTx.offset?.[0] ?? 0),
              v! * (uvTx.scale?.[1] ?? 1) + (uvTx.offset?.[1] ?? 0),
            ]
          : [u!, v!],
      );
      out.push({
        positions: readAccessor(json, bin, prim.attributes['POSITION']!).map((p) =>
          scaleV(point(world, p as V3), 1 / unitsPerPixel),
        ),
        normals: readAccessor(json, bin, prim.attributes['NORMAL']!).map(([x, y, z]) => {
          const [sx, sy, sz] = [x! * qComp[0], y! * qComp[1], z! * qComp[2]];
          return unit([0, 1, 2].map((k) => sx * n0![k]! + sy * n1![k]! + sz * n2![k]!) as V3);
        }),
        uvs,
        indices: readAccessor(json, bin, prim.indices).map(([i]) => i!),
        handed: Math.sign(det),
      });
    }
    for (const child of node.children ?? []) visit(child, world);
  };
  for (const root of json.scenes[0]!.nodes) visit(root, scaleM([1, 1, 1]));
  return out;
};

/** World vertices (canonical pixels, world normals) of an unquantized glTF. */
export const gltfWorldVertices = (json: GltfJson, bin: Uint8Array, unitsPerPixel: number) =>
  gltfWorldPrimitives(json, bin, unitsPerPixel).flatMap((prim) =>
    prim.positions.map((position, i) => ({ position, normal: prim.normals[i]! })),
  );

/**
 * World faces of an unquantized glTF: corners, winding normal, texel rect
 * and texel axis directions, in canonical pixels.
 */
export const gltfWorldFaces = (
  json: GltfJson,
  bin: Uint8Array,
  texture: readonly [number, number],
  unitsPerPixel: number,
): string[] => {
  const faces: string[] = [];
  for (const prim of gltfWorldPrimitives(json, bin, unitsPerPixel)) {
    const pos = prim.positions;
    const uv = prim.uvs.map(([u, v]) => [u! * texture[0], v! * texture[1]]);
    const idx = prim.indices;
    // Cube faces are emitted as consecutive quads of two triangles.
    for (let t = 0; t < idx.length; t += 6) {
      const quad = [...new Set(idx.slice(t, t + 6))];
      const [a, b, c] = idx.slice(t, t + 3) as [number, number, number];
      const e1 = sub(pos[b]!, pos[a]!);
      const e2 = sub(pos[c]!, pos[a]!);
      const [du1, dv1] = [uv[b]![0]! - uv[a]![0]!, uv[b]![1]! - uv[a]![1]!];
      const [du2, dv2] = [uv[c]![0]! - uv[a]![0]!, uv[c]![1]! - uv[a]![1]!];
      const det = du1 * dv2 - du2 * dv1;
      const uDir = scaleV(sub(scaleV(e1, dv2), scaleV(e2, dv1)), 1 / det);
      const vDir = scaleV(sub(scaleV(e2, du1), scaleV(e1, du2)), 1 / det);
      const us = quad.map((i) => uv[i]![0]!);
      const vs = quad.map((i) => uv[i]![1]!);
      faces.push(
        faceKey(
          quad.map((i) => pos[i]!),
          scaleV(cross(e1, e2), prim.handed),
          [Math.min(...us), Math.min(...vs), Math.max(...us), Math.max(...vs)],
          uDir,
          vDir,
        ),
      );
    }
  }
  return faces.sort();
};

interface McCube {
  origin: V3;
  size: V3;
  pivot?: V3;
  rotation?: V3;
  uv: [number, number] | Record<string, { uv: [number, number]; uv_size: [number, number] }>;
  mirror?: boolean;
}
interface McBone {
  name: string;
  parent?: string;
  pivot?: V3;
  rotation?: V3;
  mirror?: boolean;
  cubes?: McCube[];
}

/** Minecraft's rotation about a pivot: Z, then Y, then X applied last-to-first. */
const mcRotation = (pivot: V3 | undefined, rotation: V3 | undefined): M4 => {
  const p = pivot ?? [0, 0, 0];
  const [x, y, z] = rotation ?? [0, 0, 0];
  const r = mul(mul(axisM(2, z), axisM(1, y)), axisM(0, x));
  return mul(mul(translate(p), r), translate(scaleV(p, -1)));
};

type FaceName = 'north' | 'south' | 'east' | 'west' | 'up' | 'down';
/**
 * Minecraft face frames in geometry space (the X mirror of canonical space):
 * outward normal, then texel U and V directions. Seen from outside a face, V
 * runs down; U runs to the viewer's left in this mirrored space, which is
 * the viewer's right once mapped back to canonical space.
 */
const FACE_FRAMES: Record<FaceName, readonly [V3, V3, V3]> = {
  north: [
    [0, 0, -1],
    [1, 0, 0],
    [0, -1, 0],
  ],
  south: [
    [0, 0, 1],
    [-1, 0, 0],
    [0, -1, 0],
  ],
  east: [
    [1, 0, 0],
    [0, 0, 1],
    [0, -1, 0],
  ],
  west: [
    [-1, 0, 0],
    [0, 0, -1],
    [0, -1, 0],
  ],
  up: [
    [0, 1, 0],
    [-1, 0, 0],
    [0, 0, 1],
  ],
  down: [
    [0, -1, 0],
    [-1, 0, 0],
    [0, 0, -1],
  ],
};

/** Standard Minecraft box-UV layout for an (w, h, d) box at a texel offset. */
const boxUvRects = (offset: [number, number], size: V3, mirror: boolean) => {
  const [w, h, d] = size;
  const [u, v] = offset;
  const rects: Record<FaceName, [number, number, number, number]> = {
    up: [u + d, v, w, d],
    down: [u + d + w, v, w, d],
    east: [u, v + d, d, h],
    north: [u + d, v + d, w, h],
    west: [u + d + w, v + d, d, h],
    south: [u + 2 * d + w, v + d, w, h],
  };
  if (!mirror) return rects;
  // A mirrored box swaps the east/west columns and runs every face's U backwards.
  const out = { ...rects, east: rects.west, west: rects.east };
  for (const key of Object.keys(out) as FaceName[]) {
    const [ru, rv, rw, rh] = out[key];
    out[key] = [ru + rw, rv, -rw, rh];
  }
  return out;
};

/**
 * World faces rebuilt from Minecraft geometry JSON (absolute pivots, parent
 * bone chain, geometry X = -canonical X), reported in canonical pixels.
 */
export const minecraftWorldFaces = (bones: readonly McBone[]): string[] => {
  const byName = new Map(bones.map((bone) => [bone.name, bone]));
  const worldOf = (bone: McBone): M4 => {
    const own = mcRotation(bone.pivot, bone.rotation);
    return bone.parent ? mul(worldOf(byName.get(bone.parent)!), own) : own;
  };
  const toCanonical = scaleM([-1, 1, 1]);
  const faces: string[] = [];
  for (const bone of bones) {
    for (const cube of bone.cubes ?? []) {
      const world = mul(mul(toCanonical, worldOf(bone)), mcRotation(cube.pivot, cube.rotation));
      const lo = cube.origin;
      const hi: V3 = [lo[0] + cube.size[0], lo[1] + cube.size[1], lo[2] + cube.size[2]];
      const rects = Array.isArray(cube.uv)
        ? boxUvRects(cube.uv, cube.size, cube.mirror ?? bone.mirror ?? false)
        : null;
      for (const name of Object.keys(FACE_FRAMES) as FaceName[]) {
        const [n, uD, vD] = FACE_FRAMES[name];
        const corners: V3[] = [];
        for (let m = 0; m < 8; m += 1) {
          const c: V3 = [m & 1 ? hi[0] : lo[0], m & 2 ? hi[1] : lo[1], m & 4 ? hi[2] : lo[2]];
          const axis = n.findIndex((value) => value !== 0);
          if (c[axis] === (n[axis]! > 0 ? hi[axis] : lo[axis])) corners.push(c);
        }
        const entry = rects
          ? null
          : (cube.uv as Record<string, { uv: number[]; uv_size: number[] }>)[name];
        if (!rects && !entry) continue;
        const [ru, rv, rw, rh] = rects ? rects[name] : [...entry!.uv, ...entry!.uv_size];
        const flipU = rw! < 0 ? -1 : 1;
        const flipV = rh! < 0 ? -1 : 1;
        faces.push(
          faceKey(
            corners.map((c) => point(world, c)),
            dir(world, n),
            [
              Math.min(ru!, ru! + rw!),
              Math.min(rv!, rv! + rh!),
              Math.max(ru!, ru! + rw!),
              Math.max(rv!, rv! + rh!),
            ],
            dir(world, scaleV(uD, flipU)),
            dir(world, scaleV(vD, flipV)),
          ),
        );
      }
    }
  }
  return faces.sort();
};
