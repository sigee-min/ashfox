import type * as THREE from 'three';
import type { SpatialHit } from '../../../../spec/spatial';

/** Closest opposing capsule contact in stable feature order. */
export function capsuleContact(
  hits: readonly SpatialHit[],
  direction: THREE.Vector3,
  travel: number,
  normal: THREE.Vector3,
  capsule: boolean,
) {
  // Coplanar parts of a posed door can differ by ulps across native solvers.
  // Use the spatial contract's ordinal feature order at a simultaneous contact.
  let best: SpatialHit | undefined;
  let end = Infinity;
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i]!;
    if (hit.distance > end) break;
    if (capsule && normal.fromArray(hit.normal).dot(direction) >= -1e-9 / Math.max(1, travel))
      continue;
    if (!best) end = hit.distance + 1e-12;
    if (!best || hit.id < best.id) best = hit;
  }
  return best;
}
