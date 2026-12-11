/**
 * Greedy-merge view of a chunk's `_LIGHT_BAKE` field: each face's merge pattern from the memoised
 * corner samples of its four lattice vertices.
 */
import {
  assertCurrentField,
  latticeSample,
  receivingSlot,
  type LightBakeField,
} from './worldLightBake';
import { slopeKey, UNMERGEABLE_LIGHT } from './worldLightKey';

const SIGN_U = Int8Array.of(-1, 1, 1, -1);
const SIGN_V = Int8Array.of(-1, -1, 1, 1);

/**
 * Lattice corners of the `spec` face: for corner `k` (`-u-v, +u-v, +u+v, -u+v`) the chunk-frame
 * high corner of its box (`3k..3k+2`) relative to the face's chunk-local solid cell, whose air
 * cell lies along the normal (chunk-local x/z sit one cell inside the volume frame), then the
 * receiving slot (`12`).
 */
const faceCorners = (spec: FaceLightSpec): Int8Array => {
  const { normal, uAxis, vAxis } = spec;
  const table = new Int8Array(13);
  for (let k = 0; k < 4; k += 1) {
    for (let c = 0; c < 3; c += 1) {
      const d = SIGN_U[k]! * uAxis[c]! + SIGN_V[k]! * vAxis[c]!;
      table[k * 3 + c] = normal[c]! + (c === 1 ? 0 : 1) + Math.max(0, d);
    }
  }
  table[12] = receivingSlot(normal);
  return table;
};

/** `faceCorners` per face index, built on first use. */
const FACE_CORNERS: (Int8Array | undefined)[] = [];

/**
 * Merge pattern of the chunk face of cell `(cx, ly, cz)` laid out by `corners` (`faceCorners`),
 * from its four exact corner samples (`c0..c3` at `-u-v, +u-v, +u+v, -u+v`). A face whose every
 * channel is affine across its corners packs its per-channel `u`/`v` slopes; any other face is
 * `UNMERGEABLE_LIGHT`. Adjacent faces share their edge's corner samples, so two neighbours with
 * equal slopes lie on one plane per channel, and a merged quad's bilinear interpolation
 * reproduces every covered vertex's exact bytes.
 */
const faceLightPattern = (
  f: LightBakeField,
  cx: number,
  ly: number,
  cz: number,
  t: Int8Array,
): number => {
  const slot = t[12]!;
  return slopeKey(
    latticeSample(f, cx + t[0]!, ly + t[1]!, cz + t[2]!, slot),
    latticeSample(f, cx + t[3]!, ly + t[4]!, cz + t[5]!, slot),
    latticeSample(f, cx + t[6]!, ly + t[7]!, cz + t[8]!, slot),
    latticeSample(f, cx + t[9]!, ly + t[10]!, cz + t[11]!, slot),
  );
};

/** Normal and in-plane axes of a face. */
interface FaceLightSpec {
  readonly normal: readonly [number, number, number];
  readonly uAxis: readonly [number, number, number];
  readonly vAxis: readonly [number, number, number];
}

/**
 * `_LIGHT_BAKE` merge state of one slice: `detail` holds each face's corner pattern
 * (`faceLightPattern`) beside its merge key, and faces merge only when both match.
 */
export interface SliceLight {
  readonly field: LightBakeField;
  readonly detail: Int32Array;
}

export const sliceLight = (field: LightBakeField | null, cells: number): SliceLight | null => {
  if (!field) return null;
  assertCurrentField(field);
  return { field, detail: new Int32Array(cells) };
};

/** Records the corner pattern of face `faceIdx` (`spec`) of `(cx, ly, cz)` at mask slot `slot`. */
export const noteFaceLight = (
  light: SliceLight | null,
  slot: number,
  cx: number,
  ly: number,
  cz: number,
  faceIdx: number,
  spec: FaceLightSpec,
): void => {
  if (!light) return;
  const corners = (FACE_CORNERS[faceIdx] ??= faceCorners(spec));
  const pattern = faceLightPattern(light.field, cx, ly, cz, corners);
  // A face whose corner field is not affine gets a detail no other slot shares, so it stays alone.
  light.detail[slot] = pattern === UNMERGEABLE_LIGHT ? ~slot : pattern;
};
