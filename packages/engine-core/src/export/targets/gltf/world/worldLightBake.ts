/**
 * Build-time `_LIGHT_BAKE` for world voxel chunks: a linear 1-bounce sky/ground irradiance tint
 * (`rgb`) and a 15-level occlusion-aware emissive block-light flood (`a`). The byte layout and
 * shader decode live in `library/sdk/spec/worldManifest.ts` (`WORLD_LIGHT_BAKE`).
 *
 * Every cell has one owner: the chunk whose core holds it. A chunk's field reads each cell from
 * the prepared volume of its owner among the chunks within the required owner radius (`worldRegionCache`): whether it
 * is air, the owner's propagated, canopy-attenuated sky light and the bounce of the owner's six
 * neighbours. Block light floods once per chunk over a typed-array window of the owners' cells
 * one block-light reach past the halo. Two adjacent chunks therefore read identical inputs for
 * every vertex they share, and no chunk restamps a neighbour.
 *
 * Every value is a corner sample (`cornerSample`) over the air cells touching a vertex on the lit
 * side, kept per lattice vertex and receiving slot in a dense per-field array. Each emitted
 * vertex takes its exact encoded sample; greedy terrain quads merge only exact-affine light fields.
 */
import type { WorldProduct } from '../../../../compiler/world/contract';
import { createLazyValue } from '../../../../lazy';
import { SRGB_BYTE_TO_LINEAR } from '../../../../textures/colorSpace';
import { atlasSlotAlbedoSrgb } from './worldAtlas';
import type { ChunkVoxelVolume } from './worldChunkVolume';
import { WORLD_LIGHT_BAKE } from '../../../../../../../library/sdk/spec/worldManifest';
import { floodBlockLight, type BlockSources } from './worldBlockLight';
import { tileOf, tileSide, type OwnerNeighbourhood } from './worldRegionCache';

const BLOCK_SUBDIVISIONS = WORLD_LIGHT_BAKE.blockLightSubdivisions;
const TINT_TOP = WORLD_LIGHT_BAKE.tintLevels - 1;

const BYTE_TOP = WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions;

/** Bit offset of the block-light byte in a corner sample. */
const SAMPLE_BYTE_SHIFT = 5;

/** Number of distinct corner samples (`10` bits). */
const SAMPLES = 1 << (SAMPLE_BYTE_SHIFT + 5);

const BYTES = new Uint8Array(SAMPLES * 4);
for (let c = 0; c < SAMPLES; c += 1) {
  const steps = WORLD_LIGHT_BAKE.tintLevels;
  const rgb = c & 31;
  const channels = [
    Math.floor(rgb / (steps * steps)),
    Math.floor(rgb / steps) % steps,
    rgb % steps,
    c >>> SAMPLE_BYTE_SHIFT,
  ];
  if (rgb >= steps ** 3 || channels[3]! > BYTE_TOP) continue;
  for (let ch = 0; ch < 4; ch += 1) {
    BYTES[c * 4 + ch] = channels[ch]!;
  }
}

/** Appends the four `_LIGHT_BAKE` bytes of corner sample `c`. */
const pushCorner = (c: number, out: number[]): void => {
  const o = c * 4;
  out.push(BYTES[o]!, BYTES[o + 1]!, BYTES[o + 2]!, BYTES[o + 3]!);
};

/**
 * Bounce a cell's surroundings reflect back per unit of sky light (`skyLight / 255`, the terrain
 * mesher's convention): an open flat cell (~0.68) beside a terracotta wall lifts red one step.
 */
const BOUNCE_GAIN = 3;

/** Linear mean albedo per atlas layer, from the atlas tile cache. */
const layerAlbedo = createLazyValue((): Float32Array => {
  const lut = new Float32Array(256 * 3);
  for (let layer = 0; layer < 256; layer += 1) {
    const rgb = atlasSlotAlbedoSrgb(layer);
    for (let c = 0; c < 3; c += 1) lut[layer * 3 + c] = SRGB_BYTE_TO_LINEAR[rgb[c]!]!;
  }
  return lut;
});

/** Value of a `LightScratch.gain` slot not resolved for the current field. */
const UNRESOLVED = -2;

/**
 * Reusable scratch of the one field a thread is emitting, sized for the largest chunk so far and
 * reset by one linear fill per field: per chunk-frame cell (one cell past the volume on every
 * side, plus a spare slot never kept) the owner's six neighbour codes, the summed linear albedo
 * of those neighbours and its bounce gain
 * (`UNRESOLVED`, or `< 0` for a solid or unowned cell), per lattice vertex and receiving slot the
 * dense corner sample (`-1` until sampled), and the owner `ownerCell` last resolved.
 */
interface LightScratch {
  gen: number;
  gain: Float64Array;
  codes: Uint8Array;
  albedo: Float64Array;
  corner: Int16Array;
  ownerVol: ChunkVoxelVolume | null;
  ownerPx: number;
  ownerLy: number;
  ownerPz: number;
}

/** This thread's light scratch; every field holds it and passes it to whatever samples it. */
const SCRATCH: LightScratch = {
  gen: 0,
  gain: new Float64Array(0),
  codes: new Uint8Array(0),
  albedo: new Float64Array(0),
  corner: new Int16Array(0),
  ownerVol: null,
  ownerPx: 0,
  ownerLy: 0,
  ownerPz: 0,
};

/** Resets `s` for a field of `cells` cells and returns the field's generation. */
const resetScratch = (s: LightScratch, cells: number): number => {
  if (s.gain.length < cells + 1) {
    const size = Math.ceil((cells + 1) * 1.25);
    s.gain = new Float64Array(size);
    s.codes = new Uint8Array(size * 6);
    s.albedo = new Float64Array(size * 3);
    s.corner = new Int16Array(size * 6);
  }
  s.gain.fill(UNRESOLVED, 0, cells + 1);
  s.corner.fill(-1, 0, cells * 6);
  s.gen += 1;
  return s.gen;
};

/**
 * Light field of one emitted chunk. Cells are addressed in the chunk volume's frame
 * (`px = x + 1`, `ly`, `pz = z + 1`), and each is read from its owner in `tiles`.
 */
export interface LightBakeField extends BlockSources {
  /** Block-light level per `vol` cell, `0..LEVELS`; `null` when no seed is in reach. */
  readonly block: Uint8Array | null;
  /** The scratch holding this field's caches, and the field's generation in it. */
  readonly scratch: LightScratch;
  readonly gen: number;
  /** Cells per horizontal axis (`stride + 2`) and per column (`height + 2`), and their product. */
  readonly span: number;
  readonly rows: number;
  readonly cells: number;
}

/** Throws unless `f` is the field most recently baked into its scratch. */
const assertCurrentField = (f: LightBakeField): void => {
  if (f.gen !== f.scratch.gen)
    throw new Error('Light bake: sampled a field after a newer one was baked');
};

const cellIndex = (src: ChunkVoxelVolume, px: number, ly: number, pz: number): number =>
  (pz * src.stride + px) * src.height + ly;

const inSrc = (src: ChunkVoxelVolume, px: number, ly: number, pz: number): boolean =>
  px >= 0 && px < src.stride && pz >= 0 && pz < src.stride && ly >= 0 && ly < src.height;

/**
 * Resolves chunk cell `(px, ly, pz)` to its owner, records it in `f.scratch` and returns its owner
 * cell index, or `-1` when no tile owns it or it lies outside the owner's layers.
 */
const ownerCell = (f: LightBakeField, px: number, ly: number, pz: number): number => {
  const n = f.vol.n;
  const [tx, tz] = [tileOf(px - 1, n, f.radius), tileOf(pz - 1, n, f.radius)];
  if (tx < 0 || tz < 0) return -1;
  const t = tz * tileSide(f.radius) + tx;
  const o = f.tiles[t];
  if (!o) return -1;
  const oly = ly + f.tileDy[t]!;
  if (oly < 0 || oly >= o.height) return -1;
  const s = f.scratch;
  s.ownerVol = o;
  s.ownerPx = px - (tx - f.radius) * n;
  s.ownerLy = oly;
  s.ownerPz = pz - (tz - f.radius) * n;
  return (s.ownerPz * o.stride + s.ownerPx) * o.height + oly;
};

/**
 * Bakes the light field of the chunk from the prepared owner volumes around it
 * (`regionNeighbourhood`); block light floods only when `seeded` (`blockLightReaches`).
 */
export const bakeLightField = (
  owners: OwnerNeighbourhood,
  product: WorldProduct,
  seeded: boolean,
): LightBakeField => {
  const { vol, tiles } = owners;
  const tileDy = new Int32Array(tiles.length);
  tiles.forEach((o, t) => {
    if (!o) return;
    if (o.n !== vol.n || o.stepM !== vol.stepM || o.stepY !== vol.stepY) {
      throw new Error('Light bake: neighbour regions must share the chunk lattice');
    }
    tileDy[t] = Math.round((vol.minY - o.minY) / vol.stepY);
  });
  const [span, rows] = [vol.stride + 2, vol.height + 2];
  const cells = span * span * rows;
  const field = {
    ...owners,
    tileDy,
    block: null as Uint8Array | null,
    scratch: SCRATCH,
    gen: resetScratch(SCRATCH, cells),
    span,
    rows,
    cells,
  };
  if (seeded) field.block = floodBlockLight(field, product);
  return field;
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

/** Neighbour slot behind a face with `normal`: the receiving surface. */
const receivingSlot = (normal: readonly [number, number, number]): number => {
  const axis = dominantAxis(normal);
  const slot = axis === 1 ? 0 : axis === 2 ? 2 : 4;
  return normal[axis]! > 0 ? slot + 1 : slot;
};

/** Cell code of the ground under air cell `idx`: the first solid at or below `idx - 1`. */
const groundBelow = (src: ChunkVoxelVolume, idx: number, ly: number): number => {
  for (let d = 1; d <= ly; d += 1) {
    const code = src.layers[idx - d]!;
    if (code !== 0) return code;
  }
  return 0;
};

/** Volume cell code seen from air cell `idx` in neighbour slot `i`, or `0` outside `src`. */
const neighbourCode = (
  src: ChunkVoxelVolume,
  idx: number,
  i: number,
  px: number,
  ly: number,
  pz: number,
): number => {
  if (!inSrc(src, px + NX[i]!, ly + NY[i]!, pz + NZ[i]!)) return 0;
  const code = src.layers[idx + (NX[i]! + NZ[i]! * src.stride) * src.height + NY[i]!]!;
  return code === 0 && i === 1 ? groundBelow(src, idx, ly) : code;
};

/** Corner accumulator: linear tint `r, g, b` and block light, summed over the corner's cells. */
const ACC = new Float64Array(4);

/**
 * Scratch cell slot of chunk cell `(px, ly, pz)`, or the spare slot past the cached cells (never
 * kept) when the cell lies more than one cell outside the volume.
 */
const cellSlot = (f: LightBakeField, px: number, ly: number, pz: number): number => {
  const [x, y, z] = [px + 1, ly + 1, pz + 1];
  if (x < 0 || x >= f.span || z < 0 || z >= f.span || y < 0 || y >= f.rows) return f.cells;
  return (z * f.span + x) * f.rows + y;
};

/**
 * Resolves scratch slot `slot` for chunk cell `(px, ly, pz)` from its owner: the bounce gain of
 * its propagated, canopy-attenuated `skyLight` (`< 0` unless it is an owned air cell) and the
 * codes of the owner's six neighbours, the ground beneath standing in for open air below.
 */
const resolveCell = (f: LightBakeField, slot: number, px: number, ly: number, pz: number): void => {
  const s = f.scratch;
  const idx = ownerCell(f, px, ly, pz);
  if (idx < 0 || s.ownerVol!.layers[idx] !== 0) {
    s.gain[slot] = -1;
    return;
  }
  const src = s.ownerVol!;
  s.gain[slot] = (BOUNCE_GAIN * (src.skyLight[idx]! / 255)) / 5;
  const lut = layerAlbedo();
  const [px0, ly0, pz0] = [s.ownerPx, s.ownerLy, s.ownerPz];
  let [r, g, b] = [0, 0, 0];
  for (let i = 0; i < 6; i += 1) {
    const code = neighbourCode(src, idx, i, px0, ly0, pz0);
    s.codes[slot * 6 + i] = code;
    if (code === 0) continue;
    const o = (code - 1) * 3;
    r += lut[o]!;
    g += lut[o + 1]!;
    b += lut[o + 2]!;
  }
  s.albedo[slot * 3] = r;
  s.albedo[slot * 3 + 1] = g;
  s.albedo[slot * 3 + 2] = b;
};

/**
 * Adds chunk cell `(px, ly, pz)` to `ACC` and returns `1` when its owner holds air there, else
 * `0`: `1` plus the linear 1-bounce sky light the solids around it (all but the receiving surface
 * `skip`) and the ground beneath reflect, scaled by its sky light so a shaded cell never gets more
 * bounce than an open one, and its block light.
 */
const accumulateCell = (
  f: LightBakeField,
  lut: Float32Array,
  px: number,
  ly: number,
  pz: number,
  skip: number,
): number => {
  const slot = cellSlot(f, px, ly, pz);
  const s = f.scratch;
  if (slot === f.cells || s.gain[slot] === UNRESOLVED) resolveCell(f, slot, px, ly, pz);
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
  }
  ACC[0] += 1 + gain * r;
  ACC[1] += 1 + gain * g;
  ACC[2] += 1 + gain * b;
  if (f.block && inSrc(f.vol, px, ly, pz)) ACC[3] += f.block[cellIndex(f.vol, px, ly, pz)]!;
  return 1;
};

/** Nearest `WORLD_LIGHT_BAKE` tint step index of a linear tint (`>= 1`). */
const quantTint = (v: number): number =>
  Math.min(TINT_TOP, Math.round((v - 1) / WORLD_LIGHT_BAKE.tintStep));

/** Inclusive chunk-frame cell box of the corner being sampled (`x`, `y`, `z`). */
const LO = new Int32Array(3);
const HI = new Int32Array(3);

/** Quantised corner sample of the air cells in the `lo..hi` box seen past receiving slot `skip`. */
const sampleBox = (f: LightBakeField, lo: Int32Array, hi: Int32Array, skip: number): number => {
  ACC.fill(0);
  const lut = layerAlbedo();
  const [x0, x1, y0, y1, z0, z1] = [lo[0]!, hi[0]!, lo[1]!, hi[1]!, lo[2]!, hi[2]!];
  let count = 0;
  for (let pz = z0; pz <= z1; pz += 1) {
    for (let px = x0; px <= x1; px += 1) {
      for (let ly = y0; ly <= y1; ly += 1) count += accumulateCell(f, lut, px, ly, pz, skip);
    }
  }
  if (count === 0) return 0;
  const rgb =
    quantTint(ACC[0]! / count) * 9 + quantTint(ACC[1]! / count) * 3 + quantTint(ACC[2]! / count);
  return rgb | (Math.round((ACC[3]! / count) * BLOCK_SUBDIVISIONS) << SAMPLE_BYTE_SHIFT);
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

/** Lattice-vertex box with high corner `(hx, hy, hz)`, seen past receiving slot `skip`. */
const LATTICE_LO = new Int32Array(3);
const LATTICE_HI = new Int32Array(3);

/**
 * Corner sample of the lattice vertex whose box (`isLatticeBox`) has high corner `(hx, hy, hz)`,
 * seen past receiving slot `skip`: read by direct index from the field's dense corner array,
 * sampled on first use. Callers check the field is current (`assertCurrentField`) once per face.
 */
const latticeSample = (
  f: LightBakeField,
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
  LATTICE_HI[0] = hx;
  LATTICE_HI[1] = hy;
  LATTICE_HI[2] = hz;
  for (let c = 0; c < 3; c += 1) LATTICE_LO[c] = LATTICE_HI[c]! - (c === axis ? 0 : 1);
  const sample = sampleBox(f, LATTICE_LO, LATTICE_HI, skip);
  if (kept) corner[m] = sample;
  return sample;
};

/**
 * Corner sample of the air cells in the chunk-frame `lo..hi` box seen past receiving slot `skip`:
 * the vertex's exact quantised `_LIGHT_BAKE` value in the packed corner layout. A corner with
 * no air cell is neutral and unlit. Lattice vertices are sampled once.
 */
const cornerSample = (f: LightBakeField, lo: Int32Array, hi: Int32Array, skip: number): number =>
  isLatticeBox(lo, hi, skip)
    ? latticeSample(f, hi[0]!, hi[1]!, hi[2]!, skip)
    : sampleBox(f, lo, hi, skip);

const AXIS_UV: readonly (readonly [number, number])[] = [
  [2, 1],
  [0, 2],
  [0, 1],
];

/** Chunk-frame cell coordinate on `axis` of world coordinate `w` (x and z carry the halo). */
const gridCell = (src: ChunkVoxelVolume, axis: number, w: number): number =>
  axis === 1
    ? Math.floor((w - src.minY) / src.stepY)
    : Math.floor((w - (axis === 0 ? src.originX : src.originZ)) / src.stepM) + 1;

/** Packed u8 `[r, g, b, a]` word (`r | g<<8 | b<<16 | a<<24`) of a lattice corner sample. */
export const sampleLatticeLightRgba = (
  f: LightBakeField,
  hx: number,
  hy: number,
  hz: number,
  skip: number,
): number => {
  assertCurrentField(f);
  const o = latticeSample(f, hx, hy, hz, skip) * 4;
  return BYTES[o]! | (BYTES[o + 1]! << 8) | (BYTES[o + 2]! << 16) | (BYTES[o + 3]! << 24);
};

/**
 * Appends the `_LIGHT_BAKE` bytes of a quad's four vertices, whose 12 world coords start at
 * `corners[at]`. Each vertex samples the cells half a step out on the lit side and a quarter step
 * either side of it along the face's in-plane axes.
 */
export const sampleQuadLightBake = (
  f: LightBakeField,
  corners: ArrayLike<number>,
  normal: readonly [number, number, number],
  out: number[],
  at = 0,
): void => {
  assertCurrentField(f);
  const [u, v] = AXIS_UV[dominantAxis(normal)]!;
  const skip = receivingSlot(normal);
  const { vol } = f;
  for (let k = 0; k < 4; k += 1) {
    for (let c = 0; c < 3; c += 1) {
      const step = c === 1 ? vol.stepY : vol.stepM;
      const w = corners[at + k * 3 + c]! + normal[c]! * 0.5 * step;
      const spread = c === u || c === v ? 0.25 * step : 0;
      LO[c] = gridCell(vol, c, w - spread);
      HI[c] = gridCell(vol, c, w + spread);
    }
    pushCorner(cornerSample(f, LO, HI, skip), out);
  }
};
