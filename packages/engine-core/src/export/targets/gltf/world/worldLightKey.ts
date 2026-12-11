/**
 * Layout of a `_LIGHT_BAKE` corner sample, the exact quantised value of one vertex: the tint as
 * one 3-level step index per channel (`r * 9 + g * 3 + b`, bits `0..4`) and the block-light byte
 * (bits `5..9`). Owns the decode to vertex bytes and the greedy merge key built from four corners.
 */
import { WORLD_LIGHT_BAKE } from '../../../../../../../library/sdk/spec/worldManifest';

const TINT_TOP = WORLD_LIGHT_BAKE.tintLevels - 1;
const BYTE_TOP = WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions;

/** Bit offset of the block-light byte in a corner sample. */
export const SAMPLE_BYTE_SHIFT = 5;

/** Number of distinct corner samples (`10` bits). */
const SAMPLES = 1 << (SAMPLE_BYTE_SHIFT + 5);

/**
 * Lane widths of a packed corner (`a` bits `0..5`, `b` `6..8`, `g` `9..11`, `r` `12..14`): each
 * lane holds twice its channel's top value, so a lane-wise sum of two corners or a biased
 * difference never carries into the next lane.
 */
const LANE_SHIFT = Int8Array.of(12, 9, 6, 0);

/** Per corner sample: its four vertex bytes (`BYTES`) and its channels packed in lanes. */
const BYTES = new Uint8Array(SAMPLES * 4);
const LANES = new Uint16Array(SAMPLES);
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
    LANES[c] |= channels[ch]! << LANE_SHIFT[ch]!;
  }
}

/** Lane-wise bias making every per-channel slope non-negative. */
const LANE_BIAS = (TINT_TOP << 12) | (TINT_TOP << 9) | (TINT_TOP << 6) | BYTE_TOP;

/** Appends the four `_LIGHT_BAKE` bytes of corner sample `c`. */
export const pushCorner = (c: number, out: number[]): void => {
  const o = c * 4;
  out.push(BYTES[o]!, BYTES[o + 1]!, BYTES[o + 2]!, BYTES[o + 3]!);
};

/** Pattern of a face whose corner field is not affine in some channel. */
export const UNMERGEABLE_LIGHT = -1;

/**
 * Merge key of corners `c0..c3` (`-u-v, +u-v, +u+v, -u+v`): the lane-packed `u` and `v` slopes of
 * every channel in one 30-bit integer, or `UNMERGEABLE_LIGHT` when some channel breaks
 * `c0 + c2 = c1 + c3`. Lane sums never carry, so one integer comparison checks all four channels.
 */
export const slopeKey = (c0: number, c1: number, c2: number, c3: number): number => {
  const p0 = LANES[c0]!;
  const p1 = LANES[c1]!;
  const p3 = LANES[c3]!;
  if (p0 + LANES[c2]! !== p1 + p3) return UNMERGEABLE_LIGHT;
  return ((p1 + LANE_BIAS - p0) << 15) | (p3 + LANE_BIAS - p0);
};
