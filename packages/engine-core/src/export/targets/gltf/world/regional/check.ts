/**
 * The geometry checks of a finished tile (#3720), on the bytes a runtime reads: the ground closes a
 * set of solid spans, so no face is missing and no rim is open, and every walkable column
 * stands on a level face at its height. Await `waitForMeshoptEncoder` first.
 */
import { readSpatial } from '../../../../../../../library/sdk/spec/spatial';
import { MeshoptDecoder } from 'meshoptimizer';
import { sha256ByteDigest } from '../../../../../provenance/digest';
import { parseGlbContainer } from '../../mesh/glb';

interface Glb {
  /** The one node, whose scale says how long one step of a position is. */
  readonly nodes: readonly {
    readonly name: string;
    readonly scale: readonly [number, number, number];
  }[];
  readonly accessors: readonly {
    readonly bufferView: number;
    readonly byteOffset?: number;
    readonly componentType: number;
    readonly count: number;
    readonly type: 'SCALAR' | 'VEC2' | 'VEC3' | 'VEC4';
  }[];
  readonly bufferViews: readonly {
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
  readonly materials?: readonly { readonly extras?: { readonly ashfoxWater?: unknown } }[];
  readonly meshes?: readonly {
    readonly primitives: readonly {
      readonly attributes: Readonly<Record<string, number>>;
      readonly indices: number;
      readonly material: number;
    }[];
  }[];
}

/** Ticks or columns from one end to the other. */
type Span = readonly [number, number];

const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const COMPONENT_SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4 } as const;

const readIntegerComponent = (data: DataView, type: number, offset: number): number => {
  if (type === 5123) return data.getUint16(offset, true);
  if (type === 5122) return data.getInt16(offset, true);
  if (type === 5125) return data.getUint32(offset, true);
  return type === 5121 ? data.getUint8(offset) : data.getInt8(offset);
};

/** Position and normal often share one compressed, interleaved view. */
const unpack = (view: Glb['bufferViews'][number], bin: Uint8Array) => {
  const packed = view.extensions?.EXT_meshopt_compression;
  let bytes: Uint8Array;
  if (packed) {
    bytes = new Uint8Array(packed.count * packed.byteStride);
    const source = bin.subarray(packed.byteOffset ?? 0).subarray(0, packed.byteLength);
    const { count, byteStride, mode, filter } = packed;
    MeshoptDecoder.decodeGltfBuffer(bytes, count, byteStride, source, mode, filter);
  } else bytes = bin.subarray(view.byteOffset ?? 0).subarray(0, view.byteLength);
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

/** The integers of one accessor, as they are stored. */
const integersOf = (gltf: Glb, bin: Uint8Array, views: Map<number, DataView>, at: number) => {
  const accessor = gltf.accessors[at]!;
  const view = gltf.bufferViews[accessor.bufferView]!;
  const packed = view.extensions?.EXT_meshopt_compression;
  let data = views.get(accessor.bufferView);
  if (!data) {
    data = unpack(view, bin);
    views.set(accessor.bufferView, data);
  }
  const type = accessor.componentType;
  const size = COMPONENT_SIZE[type as keyof typeof COMPONENT_SIZE];
  const width = COMPONENTS[accessor.type];
  const stride = packed?.byteStride ?? view.byteStride ?? width * size;
  const baseOffset = accessor.byteOffset ?? 0;
  const values = new Int32Array(accessor.count * width);
  for (let i = 0, dst = 0; i < accessor.count; i += 1) {
    let off = baseOffset + i * stride;
    for (let c = 0; c < width; c += 1, dst += 1, off += size) {
      values[dst] = readIntegerComponent(data, type, off);
    }
  }
  return { values, width };
};

interface Faces {
  /** Per column, the level faces: their tick and whether they look up. */
  readonly level: [number, boolean][][];
  /** Per cell border, the walls that look along the axis and against it. */
  readonly walls: Map<number, [Span[], Span[]]>;
  readonly floor: number;
}

/** A wall cell border: across X or Z, the border 0..side and the row along it. */
const borderOf = (side: number, acrossZ: boolean, border: number, row: number): number =>
  (Number(acrossZ) * (side + 1) + border) * side + row;

interface Stream {
  readonly values: Int32Array;
  readonly width: number;
}

/** One face of two triangles: its corners, the axis it is level on and the way it looks. */
const quadOf = (positions: Stream, normals: Stream, corners: Int32Array) => {
  const pv = positions.values;
  const pw = positions.width;
  const c0 = corners[0]! * pw;
  let lx = pv[c0]!,
    hx = lx;
  let ly = pv[c0 + 1]!,
    hy = ly;
  let lz = pv[c0 + 2]!,
    hz = lz;
  for (let i = 1; i < 6; i += 1) {
    const base = corners[i]! * pw;
    const x = pv[base]!,
      y = pv[base + 1]!,
      z = pv[base + 2]!;
    if (x < lx) lx = x;
    else if (x > hx) hx = x;
    if (y < ly) ly = y;
    else if (y > hy) hy = y;
    if (z < lz) lz = z;
    else if (z > hz) hz = z;
  }
  const axis = lx === hx ? 0 : ly === hy ? 1 : lz === hz ? 2 : -1;
  if (axis < 0) return 'has a slanted face';
  const along = normals.values[corners[0]! * normals.width + axis]! > 0;
  // A face wound against its normal is culled from the side it has to be seen from.
  const u = (axis + 1) % 3;
  const v = (axis + 2) % 3;
  for (let first = 0; first < 6; first += 3) {
    const a = corners[first]! * pw,
      b = corners[first + 1]! * pw,
      c = corners[first + 2]! * pw;
    const turn =
      (pv[b + u]! - pv[a + u]!) * (pv[c + v]! - pv[a + v]!) -
      (pv[b + v]! - pv[a + v]!) * (pv[c + u]! - pv[a + u]!);
    if (!turn || turn > 0 !== along) return 'has a face turned away';
  }
  return { low: [lx, ly, lz], high: [hx, hy, hz], axis, along };
};

/** The faces of the ground primitive, six indices each, in columns and ticks. */
const facesOf = (gltf: Glb, bin: Uint8Array, side: number, cell: number): Faces | string => {
  const ground = gltf.meshes?.[0]?.primitives.find(
    (primitive) => !gltf.materials?.[primitive.material]?.extras?.ashfoxWater,
  );
  if (!ground) return 'has no ground';
  const views = new Map<number, DataView>();
  const positions = integersOf(gltf, bin, views, ground.attributes.POSITION!);
  const normals = integersOf(gltf, bin, views, ground.attributes.NORMAL!);
  const { values: indices } = integersOf(gltf, bin, views, ground.indices);
  const level: [number, boolean][][] = Array.from({ length: side * side }, () => []);
  const walls = new Map<number, [Span[], Span[]]>();
  let floor = Infinity;
  // Positions count from the middle of the tile, heights in half blocks and across in what the
  // scale of the node makes of one step.
  const [across, up] = gltf.nodes[0]!.scale;
  const columnOf = (value: number) => (value * (across / up) + side * cell) / (2 * cell);
  for (let face = 0; face < indices.length; face += 6) {
    const quad = quadOf(positions, normals, indices.subarray(face, face + 6));
    if (typeof quad === 'string') return quad;
    const { low, high, axis, along } = quad;
    const x0 = columnOf(low[0]!),
      x1 = columnOf(high[0]!),
      z0 = columnOf(low[2]!),
      z1 = columnOf(high[2]!);
    if (![x0, x1, z0, z1].every((n) => Number.isInteger(n) && n >= 0 && n <= side))
      return 'has a face off its columns';
    floor = Math.min(floor, low[1]!);
    if (axis === 1) {
      for (let z = z0; z < z1; z += 1) {
        for (let x = x0; x < x1; x += 1) level[z * side + x]?.push([low[1]!, along]);
      }
      continue;
    }
    const [border, from, to] = axis === 0 ? [x0, z0, z1] : [z0, x0, x1];
    for (let row = from; row < to; row += 1) {
      const key = borderOf(side, axis === 2, border, row);
      const wall = walls.get(key) ?? ([[], []] as [Span[], Span[]]);
      walls.set(key, wall);
      wall[Number(!along)].push([low[1]!, high[1]!]);
    }
  }
  return { level, walls, floor };
};

/** Touching and overlapping spans as one, in rising order. */
const joined = (spans: readonly Span[]): readonly Span[] => {
  if (spans.length < 2) return spans;
  const out: Span[] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from <= last[1]) out[out.length - 1] = [last[0], Math.max(last[1], to)];
    else out.push([from, to]);
  }
  return out;
};

/** What of `a` lies outside every span of `b`. */
const outside = (a: readonly Span[], b: readonly Span[]): Span[] =>
  b.reduce<Span[]>(
    (rest, [from, to]) =>
      rest.flatMap(([low, high]) => {
        const parts: Span[] = [
          [low, Math.min(high, from)],
          [Math.max(low, to), high],
        ];
        return parts.filter(([start, end]) => start < end);
      }),
    [...a],
  );

const equal = (a: readonly Span[], b: readonly Span[]): boolean =>
  a.length === b.length && a.every(([from, to], i) => b[i]![0] === from && b[i]![1] === to);

/** Independent resolved terrain and bridge spans carried by the authenticated spatial section. */
function expectedSpans(bytes: Uint8Array, side: number) {
  const columns: Span[][] = Array.from({ length: side * side }, () => []);
  for (const [layer, , x, y, z, u, v, w] of readSpatial(bytes).boxes) {
    if (layer === 'water') continue;
    if (
      (layer !== 'terrain' && layer !== 'bridge') ||
      x < 0 ||
      z < 0 ||
      u <= x ||
      w <= z ||
      u > side * 16 ||
      w > side * 16 ||
      x % 16 ||
      z % 16 ||
      u % 16 ||
      w % 16 ||
      y % 8 ||
      v % 8 ||
      y >= v ||
      y < -32767 * 8 ||
      v > 32767 * 8
    )
      return 'has an invalid spatial span';
    for (let row = z / 16; row < w / 16; row++)
      for (let col = x / 16; col < u / 16; col++) columns[row * side + col]!.push([y / 8, v / 8]);
  }
  for (const spans of columns) {
    spans.sort((a, b) => a[0] - b[0]);
    if (spans.some(([lo], i) => i > 0 && spans[i - 1]![1] > lo))
      return 'has overlapping spatial spans';
  }
  return columns;
}

/** The solid spans of each column between its level faces, or what is wrong with them. */
function levelSpans(faces: [number, boolean][], floor: number): Span[] | string {
  if (faces.length > 1) faces.sort((a, b) => a[0] - b[0] || Number(a[1]) - Number(b[1]));
  const solid: Span[] = [];
  let from: number | null = faces[0]?.[1] ? floor : null;
  for (const [tick, up] of faces) {
    if (up === (from === null)) return 'has level faces that do not take turns';
    if (up && tick <= from!) return 'has a nonpositive solid span';
    if (up) solid.push([from!, tick]);
    from = up ? null : tick;
  }
  if (faces.length > 0 && from !== null) return 'has a column without a top';
  return solid;
}
const solidsOf = ({ level, floor }: Faces, expected?: Span[][]): Span[][] | string => {
  const solids: Span[][] = [];
  for (const faces of level) {
    const target = expected?.[solids.length];
    const solid = levelSpans(faces, floor);
    if (typeof solid === 'string') return solid;
    if (target && !equal(solid, joined(target)))
      return 'has a missing underside or stray solid span';
    solids.push(solid);
  }
  return solids;
};

/** Every wall stands where one of two columns is solid and the other is not, outside being air. */
const openWall = ({ walls }: Faces, solids: Span[][], side: number): string | null => {
  const at = (x: number, z: number): Span[] =>
    x < 0 || z < 0 || x >= side || z >= side ? [] : solids[z * side + x]!;
  const closed = (acrossZ: boolean, border: number, row: number): boolean => {
    const before = acrossZ ? at(row, border - 1) : at(border - 1, row);
    const after = acrossZ ? at(row, border) : at(border, row);
    const wall = walls.get(borderOf(side, acrossZ, border, row));
    if (!wall && equal(before, after)) return true;
    const [along, against] = wall ?? [[], []];
    return (
      equal(joined(outside(before, after)), joined(along)) &&
      equal(joined(outside(after, before)), joined(against))
    );
  };
  for (const acrossZ of [false, true]) {
    for (let at = 0; at < (side + 1) * side; at += 1) {
      const [border, row] = [(at / side) | 0, at % side];
      if (!closed(acrossZ, border, row)) {
        const where = acrossZ ? `${row},${border}` : `${border},${row}`;
        return `has a missing or spare wall at column ${where}`;
      }
    }
  }
  return null;
};

export interface RegionalGroundCheck {
  /** The mesh section of a tile. */
  readonly mesh: Uint8Array;
  readonly spatial?: Uint8Array;
  readonly owner?: { level: number; x: number; z: number; floor: number };
  /** Columns per side of a tile, and blocks per column at its level. */
  readonly side: number;
  readonly cell: number;
  /** The walkable bits and the heights of a finest tile. */
  readonly walk?: {
    readonly nav: Uint8Array;
    readonly height: Uint8Array;
    /** A placement may carry feet over an excavated column. */
    readonly built: (column: number, tick: number) => boolean;
  };
}

/** The tick the walls of the tile stand on, or what is wrong with its ground. */
export const checkRegionalGround = ({
  mesh,
  spatial,
  owner,
  side,
  cell,
  walk,
}: RegionalGroundCheck): { readonly floor: number } | { readonly fault: string } => {
  const parsed = parseGlbContainer<Glb>(mesh);
  if (!parsed) return { fault: 'holds no readable mesh' };
  if (owner && parsed.gltf.nodes[0]?.name !== `tile_${owner.level}_${owner.x}_${owner.z}`)
    return { fault: 'has the wrong tile owner' };
  const expected = spatial && expectedSpans(spatial, side);
  if (typeof expected === 'string') return { fault: expected };
  if (
    owner &&
    expected?.every((spans) => !spans.length) &&
    !walk?.nav.some(Boolean) &&
    !parsed.gltf.meshes?.some((m) =>
      m.primitives.some((p) => !parsed.gltf.materials?.[p.material]?.extras?.ashfoxWater),
    )
  )
    return { floor: owner.floor };
  if (!parsed.binChunk) return { fault: 'holds no readable mesh' };
  const faces = facesOf(parsed.gltf, parsed.binChunk, side, cell);
  if (typeof faces === 'string') return { fault: faces };
  const solids = solidsOf({ ...faces, floor: owner?.floor ?? faces.floor }, expected);
  if (typeof solids === 'string') return { fault: solids };
  const open = openWall(faces, solids, side);
  if (open) return { fault: open };
  if (walk) {
    const { nav, height, built } = walk;
    const view = new DataView(height.buffer, height.byteOffset, height.byteLength);
    for (let at = 0; at < side * side; at += 1) {
      if (!(nav[at >> 3]! & (1 << (at % 8)))) continue;
      const tick = view.getInt16(at * 2, true);
      if (!faces.level[at]!.some(([y, up]) => up && y === tick) && !built(at, tick)) {
        return {
          fault:
            `lets feet stand off the ground at column ${at % side},${(at / side) | 0} ` +
            `node=${parsed.gltf.nodes[0]!.name} tick=${tick} levels=${JSON.stringify(faces.level[at])} ` +
            `mesh=${sha256ByteDigest(mesh)} height=${sha256ByteDigest(height)} nav=${sha256ByteDigest(nav)}`,
        };
      }
    }
  }
  return { floor: owner?.floor ?? faces.floor };
};
