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

/** Whether the boxes together cover the whole square of a block side across `axis`. */
const spans = (boxes: readonly LocalBoxSpec[], axis: number): boolean => {
  const [u, v] = [(axis + 1) % 3, (axis + 2) % 3];
  for (let i = 0; i < SIDE * SIDE; i += 1) {
    const [a, b] = [(i % SIDE) + 0.5, Math.floor(i / SIDE) + 0.5];
    const hit = boxes.some(
      ({ from, to }) => from[u]! <= a && a < to[u]! && from[v]! <= b && b < to[v]!,
    );
    if (!hit) return false;
  }
  return true;
};

const covers = (boxes: readonly LocalBoxSpec[], axis: number, high: number): boolean =>
  spans(
    boxes.filter(({ from, to }) => (high ? to[axis]! > SIDE - DEPTH : from[axis]! < DEPTH)),
    axis,
  );

/** The boxes of a shape that is not a whole cube; air has none either. */
const boxesOf = (state: GridState): readonly LocalBoxSpec[] => {
  const { shape } = state.descriptor;
  if (shape === 'air' || shape === 'full') return [];
  const { parsed, facing } = cacheBlockState(state);
  return shapeBoxSpecs(state.descriptor, parsed, facing);
};

/**
 * The boxes that stop light. Cut-out shapes are holes, as bars and ladders are; a door or a hatch
 * may have a pane, which only its own box says. A cube without boxes that lets through is glass or
 * leaves.
 */
const stopping = (state: GridState, boxes: readonly LocalBoxSpec[]): readonly LocalBoxSpec[] => {
  const { shape, layer } = state.descriptor;
  const leaf = shape === 'door' || shape === 'trapdoor';
  if (layer === 'cutout' && !leaf) return [];
  return boxes.filter((box) => box.layer !== 'cutout');
};

const facesOf = (stops: readonly LocalBoxSpec[]): number => {
  let closed = 0;
  for (let face = 0; face < 6; face += 1) {
    if (covers(stops, face >> 1, face & 1)) closed |= lightFace(face >> 1, face & 1);
  }
  return closed;
};

/** The `closed` value of a cell that holds `state`, in the frame of its grid. */
export const closedFaces = (state: GridState): number =>
  state.descriptor.solidOpaque ? LIGHT_SOLID : facesOf(stopping(state, boxesOf(state)));

/** The lower and then the upper half of a cell: what `state` holds there and what stops light. */
export const closedHalves = (
  state: GridState,
): readonly { readonly holds: boolean; readonly closed: number }[] => {
  const { shape, solidOpaque } = state.descriptor;
  // A cube is alike in both halves.
  if (solidOpaque || shape === 'full' || shape === 'air') {
    const half = { holds: shape !== 'air', closed: closedFaces(state) };
    return [half, half];
  }
  const boxes = boxesOf(state);
  const stops = stopping(state, boxes);
  const faces = facesOf(stops);
  return [0, 1].map((half) => {
    const low = (half * SIDE) / 2;
    const holds = boxes.some(({ from, to }) => from[1] < low + SIDE / 2 && to[1] > low);
    const filled = Array.from({ length: SIDE / 2 }, (_, i) => low + i + 0.5).every((y) =>
      spans(
        stops.filter(({ from, to }) => from[1] <= y && y < to[1]),
        1,
      ),
    );
    // The far end of the other half is no face of this one.
    const own = holds ? faces & ~lightFace(1, 1 - half) : 0;
    return { holds, closed: filled ? LIGHT_SOLID : own };
  });
};
