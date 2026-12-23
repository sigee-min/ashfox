import { WORLD_LIGHT_BAKE } from '../../../../packages/library/sdk/spec/worldManifest';
import { createCornerPacking } from './cornerPacking';
export const cornerPacking = createCornerPacking(WORLD_LIGHT_BAKE);

type Vec3 = readonly [number, number, number];

/** One column in a dense y-contiguous grid. The grid includes its owner-specific halo. */
export interface VoxelColumn {
  readonly materials: ArrayLike<number>;
  readonly sky: ArrayLike<number>;
  readonly width: number;
  readonly depth: number;
  readonly height: number;
  readonly x: number;
  readonly z: number;
  readonly y0: number;
  readonly base: number;
}

interface BounceInput {
  /** Sampled extent in cells, including the one-cell mesh halo. */
  readonly size: Vec3;
  readonly columnAt: (x: number, z: number) => VoxelColumn | undefined;
  readonly skyAt: (column: VoxelColumn, index: number) => number;
  readonly blockAt: (x: number, y: number, z: number) => number;
  /** Linear RGB palette. Code 0 is air and code n indexes RGB triple n - 1. */
  readonly albedo: ArrayLike<number>;
  readonly groundAlbedo: Vec3;
}

interface SampleField {
  readonly input: BounceInput;
  readonly scratch: LightScratch;
  readonly width: number;
  readonly depth: number;
  readonly rows: number;
  readonly cells: number;
  readonly ground: Map<ArrayLike<number>, Map<number, number[]>>;
}

export interface VoxelFrame {
  readonly origin: Vec3;
  readonly step: Vec3;
  readonly padding: Vec3;
}

export interface VoxelSampler {
  readonly latticeRgba: (x: number, y: number, z: number, slot: number) => number;
  readonly vertexRgba: (
    vertex: ArrayLike<number>,
    at: number,
    normal: Vec3,
    frame: VoxelFrame,
  ) => number;
  readonly vertexLevel: (
    vertex: ArrayLike<number>,
    at: number,
    normal: Vec3,
    frame: VoxelFrame,
    levelAt: (x: number, y: number, z: number) => number,
  ) => number;
}

const BOUNCE_GAIN = 3;
const NO_ALBEDO: Vec3 = [0, 0, 0];

const BLOCK_SUBDIVISIONS = WORLD_LIGHT_BAKE.blockLightSubdivisions;

/** Value of a `LightScratch.gain` slot not resolved for the current field. */
const UNRESOLVED = -2;

/**
 * Reusable caches for one lattice. Per-cell gains and neighbour albedos are resolved on demand.
 * Each sampled lattice corner is cached for its receiving face orientation.
 */
interface LightScratch {
  gen: number;
  gain: Float64Array;
  codes: Uint8Array | Uint16Array | Uint32Array;
  albedo: Float64Array;
  corner: Int16Array;
  readonly lo: Int32Array;
  readonly hi: Int32Array;
  readonly acc: Float64Array;
}

export const createVoxelScratch = (maxMaterialCode = 255): LightScratch => ({
  gen: 0,
  gain: new Float64Array(0),
  codes:
    maxMaterialCode <= 255
      ? new Uint8Array(0)
      : maxMaterialCode <= 65535
        ? new Uint16Array(0)
        : new Uint32Array(0),
  albedo: new Float64Array(0),
  corner: new Int16Array(0),
  lo: new Int32Array(3),
  hi: new Int32Array(3),
  acc: new Float64Array(4),
});

const resizeCodes = (codes: LightScratch['codes'], size: number): LightScratch['codes'] => {
  if (codes instanceof Uint8Array) return new Uint8Array(size);
  if (codes instanceof Uint16Array) return new Uint16Array(size);
  return new Uint32Array(size);
};

/** Resets `s` for a field of `cells` cells and returns the field's generation. */
const resetScratch = (s: LightScratch, cells: number): number => {
  if (s.gain.length < cells + 1) {
    const size = Math.ceil((cells + 1) * 1.25);
    s.gain = new Float64Array(size);
    s.codes = resizeCodes(s.codes, size * 6);
    s.albedo = new Float64Array(size * 3);
    s.corner = new Int16Array(size * 6);
  }
  s.gain.fill(UNRESOLVED, 0, cells + 1);
  s.corner.fill(-1, 0, cells * 6);
  s.gen += 1;
  return s.gen;
};

/** The six neighbour directions: `+y, -y, +z, -z, +x, -x`. */
const NX = Int8Array.of(0, 0, 0, 0, 1, -1);
const NY = Int8Array.of(1, -1, 0, 0, 0, 0);
const NZ = Int8Array.of(0, 0, 1, -1, 0, 0);

/** Dominant axis of a face normal (`0` x, `1` y, `2` z); trims may carry oblique normals. */
const dominantAxis = (normal: readonly [number, number, number]): number => {
  const ax = Math.abs(normal[0]);
  const ay = Math.abs(normal[1]);
  const az = Math.abs(normal[2]);
  if (ay >= ax && ay >= az) return 1;
  return az >= ax ? 2 : 0;
};

/** Column wrappers can be transient. The owner buffer and base identify a shaft for this bake. */
const groundBelow = (f: SampleField, column: VoxelColumn, air: number): number => {
  const { materials, base, height } = column;
  let columns = f.ground.get(materials);
  if (!columns) {
    columns = new Map();
    f.ground.set(materials, columns);
  }
  let ground = columns.get(base);
  if (!ground) {
    ground = new Array<number>(height);
    columns.set(base, ground);
  }

  // Cache each traversed air cell, including zero for a run reaching the column bottom.
  const cached = ground[air];
  if (cached !== undefined) return cached;
  let y = air;
  while (ground[y] === undefined && y > 0) {
    const below = materials[base + y - 1]!;
    if (below !== 0) {
      ground[y] = below;
      break;
    }
    y -= 1;
  }
  const code = ground[y] ?? 0;
  ground.fill(code, y, air + 1);
  return code;
};

const neighbourCode = (
  f: SampleField,
  column: VoxelColumn,
  idx: number,
  i: number,
  ly: number,
): number => {
  const x = column.x + NX[i]!;
  const y = ly + NY[i]!;
  const z = column.z + NZ[i]!;
  if (x < 0 || x >= column.width || z < 0 || z >= column.depth || y < 0 || y >= column.height)
    return 0;
  const code = column.materials[idx + (NX[i]! + NZ[i]! * column.width) * column.height + NY[i]!]!;
  return code === 0 && i === 1 ? groundBelow(f, column, y) : code;
};

/**
 * Scratch cell slot of chunk cell `(px, ly, pz)`, or the spare slot past the cached cells (never
 * kept) when the cell lies more than one cell outside the volume.
 */
const cellSlot = (f: SampleField, px: number, ly: number, pz: number): number => {
  const x = px + 1;
  const y = ly + 1;
  const z = pz + 1;
  if (x < 0 || x >= f.width || z < 0 || z >= f.depth || y < 0 || y >= f.rows) return f.cells;
  return (z * f.width + x) * f.rows + y;
};

/** Resolves an air cell and its six reflected contributions within the owning grid. */
const resolveCell = (f: SampleField, slot: number, x: number, y: number, z: number): void => {
  const s = f.scratch;
  const column = f.input.columnAt(x, z);
  const ly = column ? y - column.y0 : -1;
  const idx = column ? column.base + ly : -1;
  if (!column || ly < 0 || ly >= column.height || column.materials[idx] !== 0) {
    s.gain[slot] = -1;
    return;
  }
  s.gain[slot] = (BOUNCE_GAIN * (f.input.skyAt(column, idx) / 255)) / 5;
  const { albedo } = f.input;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < 6; i += 1) {
    const code = neighbourCode(f, column, idx, i, ly);
    s.codes[slot * 6 + i] = code;
    if (code === 0) continue;
    const o = (code - 1) * 3;
    r += albedo[o]!;
    g += albedo[o + 1]!;
    b += albedo[o + 2]!;
  }
  const ground = s.codes[slot * 6 + 1] === 0 ? f.input.groundAlbedo : NO_ALBEDO;
  s.albedo[slot * 3] = r + ground[0];
  s.albedo[slot * 3 + 1] = g + ground[1];
  s.albedo[slot * 3 + 2] = b + ground[2];
};

/** The scratch slot of a cell, resolved; its gain is below zero where it holds no air. */
const resolvedSlot = (f: SampleField, px: number, ly: number, pz: number): number => {
  const slot = cellSlot(f, px, ly, pz);
  if (slot === f.cells || f.scratch.gain[slot] === UNRESOLVED) resolveCell(f, slot, px, ly, pz);
  return slot;
};

/**
 * Adds chunk cell `(px, ly, pz)` to `ACC` and returns `1` when its owner holds air there, else
 * `0`: `1` plus the linear 1-bounce sky light the solids around it (all but the receiving surface
 * `skip`) and the ground beneath reflect, scaled by its sky light so a shaded cell never gets more
 * bounce than an open one, and its block light.
 */
const accumulateCell = (
  f: SampleField,
  lut: ArrayLike<number>,
  px: number,
  ly: number,
  pz: number,
  skip: number,
): number => {
  const slot = resolvedSlot(f, px, ly, pz);
  const s = f.scratch;
  const gain = s.gain[slot]!;
  if (gain < 0) return 0;
  let r = s.albedo[slot * 3]!;
  let g = s.albedo[slot * 3 + 1]!;
  let b = s.albedo[slot * 3 + 2]!;
  const behind = s.codes[slot * 6 + skip]!;
  if (behind !== 0) {
    const o = (behind - 1) * 3;
    r -= lut[o]!;
    g -= lut[o + 1]!;
    b -= lut[o + 2]!;
  } else if (skip === 1) {
    r -= f.input.groundAlbedo[0];
    g -= f.input.groundAlbedo[1];
    b -= f.input.groundAlbedo[2];
  }
  const acc = s.acc;
  acc[0] += 1 + gain * r;
  acc[1] += 1 + gain * g;
  acc[2] += 1 + gain * b;
  acc[3] += f.input.blockAt(px, ly, pz);
  return 1;
};

/** Nearest `WORLD_LIGHT_BAKE` tint step index of a linear tint (`>= 1`). */
const quantTint = (v: number): number =>
  Math.min(cornerPacking.tintTop, Math.round((v - 1) / WORLD_LIGHT_BAKE.tintStep));

/** Quantised corner sample of the air cells in the `lo..hi` box seen past receiving slot `skip`. */
const sampleBox = (
  f: SampleField,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  skip: number,
): number => {
  const acc = f.scratch.acc;
  acc.fill(0);
  const lut = f.input.albedo;
  let count = 0;
  for (let pz = z0; pz <= z1; pz += 1) {
    for (let px = x0; px <= x1; px += 1) {
      for (let ly = y0; ly <= y1; ly += 1) count += accumulateCell(f, lut, px, ly, pz, skip);
    }
  }
  if (count === 0) return 0;
  return cornerPacking.encode(
    quantTint(acc[0]! / count),
    quantTint(acc[1]! / count),
    quantTint(acc[2]! / count),
    Math.round((acc[3]! / count) * BLOCK_SUBDIVISIONS),
  );
};

/** Normal axis (`0` x, `1` y, `2` z) of the faces whose receiving slot is `slot`. */
const SLOT_AXIS = Int8Array.of(1, 1, 2, 2, 0, 0);

/** True when `lo..hi` is a lattice-vertex box: one cell along the normal of `skip`, two in-plane. */
const isLatticeBox = (lo: Int32Array, hi: Int32Array, skip: number): boolean => {
  const axis = SLOT_AXIS[skip]!;
  for (let c = 0; c < 3; c += 1) {
    if (hi[c]! - lo[c]! !== (c === axis ? 0 : 1)) return false;
  }
  return true;
};

/**
 * Corner sample of the lattice vertex whose box (`isLatticeBox`) has high corner `(hx, hy, hz)`,
 * seen past receiving slot `skip`: read by direct index from the field's dense corner array,
 * sampled on first use.
 */
const latticeSample = (
  f: SampleField,
  hx: number,
  hy: number,
  hz: number,
  skip: number,
): number => {
  const cell = cellSlot(f, hx, hy, hz);
  const corner = f.scratch.corner;
  const m = cell * 6 + skip;
  const kept = cell < f.cells;
  if (kept && corner[m]! >= 0) return corner[m]!;
  const axis = SLOT_AXIS[skip]!;
  const sample = sampleBox(
    f,
    axis === 0 ? hx : hx - 1,
    axis === 1 ? hy : hy - 1,
    axis === 2 ? hz : hz - 1,
    hx,
    hy,
    hz,
    skip,
  );
  if (kept) corner[m] = sample;
  return sample;
};

/**
 * Corner sample of the air cells in the chunk-frame `lo..hi` box seen past receiving slot `skip`:
 * the vertex's exact quantised `_LIGHT_ST` value in the packed corner layout. A corner with
 * no air cell is neutral and unlit. Lattice vertices are sampled once.
 */
const cornerSample = (f: SampleField, lo: Int32Array, hi: Int32Array, skip: number): number =>
  isLatticeBox(lo, hi, skip)
    ? latticeSample(f, hi[0]!, hi[1]!, hi[2]!, skip)
    : sampleBox(f, lo[0]!, lo[1]!, lo[2]!, hi[0]!, hi[1]!, hi[2]!, skip);

/** Sets the cell box whose air a vertex is lit by, and returns the slot it is seen past. */
const cornerBox = (
  f: SampleField,
  vertex: ArrayLike<number>,
  at: number,
  normal: Vec3,
  frame: VoxelFrame,
): number => {
  const axis = dominantAxis(normal);
  // The receiving surface is the neighbour behind the face.
  const skip = (axis === 1 ? 0 : axis === 2 ? 2 : 4) + Number(normal[axis]! > 0);
  const { lo, hi } = f.scratch;
  for (let c = 0; c < 3; c += 1) {
    const step = frame.step[c]!;
    const w = vertex[at + c]! + normal[c]! * 0.5 * step;
    const spread = c === axis ? 0 : 0.25 * step;
    lo[c] = Math.floor((w - spread - frame.origin[c]!) / step) + frame.padding[c]!;
    hi[c] = Math.floor((w + spread - frame.origin[c]!) / step) + frame.padding[c]!;
  }
  return skip;
};

const vertexRgba = (
  f: SampleField,
  vertex: ArrayLike<number>,
  at: number,
  normal: Vec3,
  frame: VoxelFrame,
): number => {
  const skip = cornerBox(f, vertex, at, normal, frame);
  return cornerPacking.decode(cornerSample(f, f.scratch.lo, f.scratch.hi, skip));
};

/** The block level of another field at a vertex, over the air cells that `vertexRgba` reads. */
const vertexLevel = (
  f: SampleField,
  vertex: ArrayLike<number>,
  at: number,
  normal: Vec3,
  frame: VoxelFrame,
  levelAt: BounceInput['blockAt'],
): number => {
  cornerBox(f, vertex, at, normal, frame);
  const { lo, hi } = f.scratch;
  let sum = 0;
  let count = 0;
  for (let pz = lo[2]!; pz <= hi[2]!; pz += 1) {
    for (let px = lo[0]!; px <= hi[0]!; px += 1) {
      for (let ly = lo[1]!; ly <= hi[1]!; ly += 1) {
        if (f.scratch.gain[resolvedSlot(f, px, ly, pz)]! < 0) continue;
        sum += levelAt(px, ly, pz);
        count += 1;
      }
    }
  }
  return count === 0 ? 0 : Math.round((sum / count) * BLOCK_SUBDIVISIONS);
};

export const appendLightRgba = (rgba: number, out: number[]): void => {
  out.push(rgba & 255, (rgba >>> 8) & 255, (rgba >>> 16) & 255, rgba >>> 24);
};

/** Prepares a sampler over immutable input; its cache belongs to this sampling pass. */
export const bakeVoxelBounce = (
  input: BounceInput,
  scratch = createVoxelScratch(),
): VoxelSampler => {
  const [w, h, d] = input.size;
  const [width, rows, depth] = [w + 2, h + 2, d + 2];
  const cells = width * rows * depth;
  const field: SampleField = { input, scratch, width, rows, depth, cells, ground: new Map() };
  const gen = resetScratch(scratch, cells);
  const assertCurrent = (): void => {
    if (gen !== scratch.gen)
      throw new Error('Light bake: sampled a field after a newer one was baked');
  };
  return {
    latticeRgba: (x, y, z, slot) => {
      assertCurrent();
      return cornerPacking.decode(latticeSample(field, x, y, z, slot));
    },
    vertexRgba: (vertices, at, normal, frame) => {
      assertCurrent();
      return vertexRgba(field, vertices, at, normal, frame);
    },
    vertexLevel: (vertices, at, normal, frame, levelAt) => {
      assertCurrent();
      return vertexLevel(field, vertices, at, normal, frame, levelAt);
    },
  };
};
