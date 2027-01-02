import type { StructureBakedBatch } from '../../../../compiler/structure/contract';
import { computePositionsBounds, type PositionBounds } from '../mesh/binary';

// Native visibility ranges measure from the mesh origin. All static parts
// must share the placement origin even when their quantization spans differ.
export function structureBounds(groups: readonly ArrayLike<number>[]): PositionBounds {
  const { center, halfExtent } = computePositionsBounds(groups);
  const span = (i: number) => Math.abs(center[i]!) + halfExtent[i]!;
  return { center: [0, 0, 0], halfExtent: [span(0), span(1), span(2)] };
}

// A double-sided glTF material flips the normal on back faces. Reuse each
// frond vertex with reverse winding so both sides keep the same crown light.
export const structureIndices = (batch: StructureBakedBatch) => {
  if (!batch.frondCount) return batch.indices;
  const indices = [...batch.indices];
  for (let i = 0; i < batch.frondCount * 6; i += 3)
    indices.push(indices[i]!, indices[i + 2]!, indices[i + 1]!);
  return indices;
};
