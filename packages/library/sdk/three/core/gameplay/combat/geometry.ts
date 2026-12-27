import * as THREE from 'three';
import type { CombatSphere, CombatShot } from '../../../../spec/gameplay/combat';
import type { EntityFrame } from '../../../../spec/gameplay/entities';
import type { SpatialPoint } from '../../../../spec/spatial';

const combatVector = (v: SpatialPoint) => new THREE.Vector3(...v);
function combatRotation(f: EntityFrame) {
  const [x, y, z] = f.basis;
  return new THREE.Quaternion()
    .setFromRotationMatrix(
      new THREE.Matrix4().makeBasis(combatVector(x), combatVector(y), combatVector(z)),
    )
    .normalize();
}

/** Maximum departure from a chord is bounded by max |p''| dt² / 8. */
export function combatArc(s: CombatSphere) {
  const a = combatRotation(s.previous),
    b = combatRotation(s.current);
  const p = combatVector(s.previous.pos),
    q = combatVector(s.current.pos),
    offset = combatVector(s.offset);
  return {
    radius: s.radius,
    curvature: offset.length() * a.angleTo(b) ** 2,
    at: (t: number) =>
      offset.clone().applyQuaternion(a.clone().slerp(b, t)).add(p.clone().lerp(q, t)),
  };
}
export function combatFlight(s: CombatShot, age: number, period: number) {
  const origin = combatVector(s.origin);
  if (s.kind === 'ray')
    return {
      radius: s.radius,
      curvature: 0,
      at: (t: number) => origin.clone().addScaledVector(combatVector(s.displacement), t),
    };
  const v = combatVector(s.velocity),
    g = combatVector(s.gravity);
  return {
    radius: s.radius,
    curvature: g.length() * period ** 2,
    at: (t: number) => {
      const dt = age + period * t;
      return origin
        .clone()
        .addScaledVector(v, dt)
        .addScaledVector(g, (dt * dt) / 2);
    },
  };
}

/** Solve in the moving target's frame, using perpendicular distance to avoid
 * subtracting squared ranges for very fast shots. */
export function combatEntry(
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  d: THREE.Vector3,
  r: number,
) {
  const delta = a.clone().sub(c),
    velocity = b.clone().sub(d).sub(delta);
  let u = 0;
  if (delta.lengthSq() > r * r) {
    const speed = velocity.length();
    if (!speed) return;
    velocity.divideScalar(speed);
    const along = -delta.dot(velocity);
    if (along < 0) return;
    const miss = delta.clone().addScaledVector(velocity, along).length();
    if (miss > r) return;
    u = Math.max(0, (along - Math.sqrt((r - miss) * (r + miss))) / speed);
    if (u > 1) return;
  }
  const center = c.clone().lerp(d, u);
  const normal = a.clone().lerp(b, u).sub(center);
  if (!normal.lengthSq()) normal.copy(velocity).negate();
  if (!normal.lengthSq()) normal.set(1, 0, 0);
  return { u, center, normal: normal.normalize() };
}
