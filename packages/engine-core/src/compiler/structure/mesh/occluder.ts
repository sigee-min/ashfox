/**
 * Where the shape of a block stops block light. The floods of models and of the ground go by this
 * one rule: what a face covers is shut; glass, leaves and open passages let light through.
 */
import { LIGHT_SOLID, lightFace } from '../../../lighting/voxelLight';
import type { GridState } from '../contract';
import { cacheBlockState } from './atlasTiles';
import type { LocalBoxSpec } from './shapes';
import { shapeBoxSpecs } from './subvoxel';

/** Units of a block side, and how deep behind a face a box still shuts it: a door leaf. */
const SIDE = 16;
const DEPTH = 3;

const covers = (boxes: readonly LocalBoxSpec[], axis: number, high: number): boolean => {
  const near = boxes.filter(({ from, to }) =>
    high ? to[axis]! > SIDE - DEPTH : from[axis]! < DEPTH,
  );
  const [u, v] = [(axis + 1) % 3, (axis + 2) % 3];
  for (let i = 0; i < SIDE * SIDE; i += 1) {
    const [a, b] = [(i % SIDE) + 0.5, Math.floor(i / SIDE) + 0.5];
    const hit = near.some(
      ({ from, to }) => from[u]! <= a && a < to[u]! && from[v]! <= b && b < to[v]!,
    );
    if (!hit) return false;
  }
  return true;
};

/** The `closed` value of a cell that holds `state`, in the frame of its grid. */
export const closedFaces = (state: GridState): number => {
  const { shape, layer, solidOpaque } = state.descriptor;
  if (solidOpaque) return LIGHT_SOLID;
  // A cube that lets through is glass or leaves; bars and ladders are holes. A door or a hatch
  // may have a pane, which only its own box says.
  const leaf = shape === 'door' || shape === 'trapdoor';
  if (shape === 'air' || shape === 'full' || (layer === 'cutout' && !leaf)) return 0;
  const { parsed, facing } = cacheBlockState(state);
  const boxes = shapeBoxSpecs(state.descriptor, parsed, facing).filter(
    (box) => box.layer !== 'cutout',
  );
  let closed = 0;
  for (let face = 0; face < 6; face += 1) {
    if (covers(boxes, face >> 1, face & 1)) closed |= lightFace(face >> 1, face & 1);
  }
  return closed;
};
