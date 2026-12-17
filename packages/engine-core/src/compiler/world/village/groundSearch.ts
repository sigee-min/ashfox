import { MinHeap } from '../../../math/minHeap';
import type { Xz } from './contract';

/** The settlement's integer site lattice in nearest-plaza order, clipped to the terrain square. */
export function* openGroundPoints(
  at: Xz,
  radius: number,
  plaza: Xz,
  terrainSize: number,
): Generator<Xz> {
  const reach = Math.floor(radius);
  const edge = Math.floor(terrainSize / 2);
  const [x, z] = [Math.round(at[0]), Math.round(at[1])];
  const minX = Math.max(-edge, x - reach);
  const maxX = Math.min(edge, x + reach);
  const minZ = Math.max(-edge, z - reach);
  const maxZ = Math.min(edge, z + reach);
  const width = maxX - minX + 1;
  const height = maxZ - minZ + 1;
  if (Math.min(width, height) <= 0) return;

  const startX = Math.max(minX, Math.min(maxX, Math.round(plaza[0])));
  const heap = new MinHeap(2 * height);
  const push = (cx: number, cz: number): void => {
    const index = (cz - minZ) * width + (cx - minX);
    heap.push(index, Math.hypot(cx - plaza[0], cz - plaza[1]));
  };
  const pointAt = (index: number): Xz => [minX + (index % width), minZ + Math.floor(index / width)];
  for (let row = minZ; row <= maxZ; row += 1) push(startX, row);

  // Each row expands outward from its closest point. The heap holds at most two entries per row.
  // Group exact score ties to retain the old row-major order without sorting all the sites.
  const tied: number[] = [];
  let score = -1;
  while (heap.size > 0) {
    const index = heap.popIndex();
    const distance = heap.lastPriority;
    if (distance !== score) {
      for (const equal of tied.sort((a, b) => a - b)) yield pointAt(equal);
      tied.length = 0;
      score = distance;
    }
    tied.push(index);
    const cx = minX + (index % width);
    const cz = minZ + Math.floor(index / width);
    if (cx <= startX && cx > minX) push(cx - 1, cz);
    if (cx >= startX && cx < maxX) push(cx + 1, cz);
  }
  for (const equal of tied.sort((a, b) => a - b)) yield pointAt(equal);
}
