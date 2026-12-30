/**
 * What the codes of the local volume stand for: first the ground layers of the shared surfaces,
 * then each distinct kind of placed block, in the order the files are read.
 */
import type { StructureGrid } from '../../../../../compiler/structure/contract';
import { CELL_FLAG } from './types';
import type { CellKinds, Rgb } from './types';

/** How far in metres a lamp and a window pane reach as emitters of the ray bricks. */
export const LAMP_EXTENT_M = 0.22;
const WINDOW_EXTENT_M = 0.65;
const WINDOW_GAIN = 0.45;
const DARK: Rgb = [0, 0, 0];

export interface CellKind {
  readonly flags: number;
  readonly albedo: Rgb;
  readonly emissive: Rgb;
  readonly extent: number;
}

type Descriptor = StructureGrid['states'][number]['descriptor'];

const scaled = ([r, g, b]: Rgb, gain: number): Rgb => [r * gain, g * gain, b * gain];

/** A lamp without its own emission, and every pane, glows as the lamp surface does. */
export const blockKind = (
  descriptor: Descriptor,
  albedo: Rgb,
  lamp: Rgb,
  opaque: boolean,
): CellKind => {
  const { passable, foliage, light, emissive, glazed } = descriptor;
  const lit = light || emissive !== null;
  const flags =
    (opaque || foliage ? CELL_FLAG.opaque : 0) |
    (passable ? 0 : CELL_FLAG.solid) |
    (lit ? CELL_FLAG.light : 0) |
    (foliage ? CELL_FLAG.foliage : 0);
  if (lit) {
    const own = emissive ? scaled(emissive.color, emissive.intensity) : lamp;
    return { flags, albedo, emissive: own, extent: LAMP_EXTENT_M };
  }
  if (!glazed) return { flags, albedo, emissive: DARK, extent: 0 };
  return {
    flags,
    albedo,
    emissive: scaled(lamp, WINDOW_GAIN),
    extent: WINDOW_EXTENT_M,
  };
};

export const createCellTable = (layers: readonly CellKind[]) => {
  const kinds = [...layers];
  const codes = new Map<string, number>();
  return {
    codeOf: (kind: CellKind): number => {
      const key = JSON.stringify(kind);
      const known = codes.get(key);
      if (known !== undefined) return known;
      kinds.push(kind);
      codes.set(key, kinds.length);
      return kinds.length;
    },
    seal: (): CellKinds => ({
      flags: Uint8Array.of(0, ...kinds.map(({ flags }) => flags)),
      albedo: Float32Array.from(kinds.flatMap(({ albedo }) => albedo)),
      emissive: Float32Array.from([DARK, ...kinds.map(({ emissive }) => emissive)].flat()),
      extent: Float32Array.of(0, ...kinds.map(({ extent }) => extent)),
    }),
  };
};
