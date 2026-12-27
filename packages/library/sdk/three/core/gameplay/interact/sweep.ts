import * as THREE from "three";
import type {
  InteractionBody,
  InteractionLeaf,
} from "../../../../spec/gameplay/interact";
import type { AshfoxRegionalSpatial } from "../../regionalTypes";

/** Keep the committed collider stationary. In its frame the moving capsule follows
 * the inverse motion. Bound linear chord error by max |p''| / 8 per interval,
 * plus the rotation of each cap relative to the interval's midpoint axis. */
export function interactionBlocked(
  world: Pick<AshfoxRegionalSpatial, "query">,
  leaf: InteractionLeaf,
  delta: number,
  body: InteractionBody,
) {
  const axis = new THREE.Vector3(...leaf.axis),
    pivot = new THREE.Vector3(...leaf.pivot);
  const from = new THREE.Vector3(...body.from),
    to = new THREE.Vector3(...body.to),
    cap = new THREE.Vector3(...body.axis);
  const turn = leaf.motion === "hinge" ? (-delta * Math.PI) / 180 : 0;
  const count = Math.max(1, Math.ceil(Math.abs(turn) * 12));
  if (!Number.isSafeInteger(count) || count > 96 || !(body.radius > 0))
    return true;
  const angle = Math.abs(turn) / count;
  const extent = Math.max(from.distanceTo(pivot), to.distanceTo(pivot));
  const margin =
    angle *
    ((angle * extent + (2 * from.distanceTo(to)) / count) / 8 +
      cap.clone().cross(axis).length() / 2);
  let start = from;
  for (let i = 1; i <= count; i++) {
    const t = i / count;
    const end = from.clone().lerp(to, t);
    if (turn)
      end
        .sub(pivot)
        .applyAxisAngle(axis, turn * t)
        .add(pivot);
    else end.addScaledVector(axis, -delta * t);
    const chord = end.clone().sub(start),
      travel = chord.length();
    const answer = world.query({
      origin: start.toArray(),
      layers: ["door"],
      limit: 16,
      probe: {
        kind: "capsule",
        axis: cap
          .clone()
          .applyAxisAngle(axis, (turn * (i - 0.5)) / count)
          .toArray(),
        radius: body.radius + margin,
      },
      path: travel
        ? { kind: "cast", direction: chord.normalize().toArray(), travel }
        : { kind: "overlap" },
    });
    if (
      answer.status !== "miss" &&
      (answer.status !== "hit" ||
        answer.hits.some(
          (h) => h.entity === leaf.placement && h.frame === leaf.id,
        ))
    )
      return true;
    start = end;
  }
  return false;
}
