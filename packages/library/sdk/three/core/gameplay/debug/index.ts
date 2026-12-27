import * as THREE from 'three';
import type { GameplayInspection, GameplaySample } from '../../../../spec/gameplay/debug';
import type { SpatialPoint } from '../../../../spec/spatial';
import { combatArc } from '../combat/geometry';
import { matchesBlockRevision } from '../edits';

const debugTint = {
  solids: 0x56ddef,
  contacts: 0xffca55,
  sweeps: 0xffffff,
  sockets: 0xdf78ff,
  seats: 0x96ff61,
  entries: 0x57ffad,
  attacks: 0xff4433,
  hurt: 0xff96bb,
  links: 0x5894ff,
  steering: 0x16ffce,
  dirty: 0xff811f,
};
const debugPoint = (p: SpatialPoint) => new THREE.Vector3(...p);
type DebugLine = (a: THREE.Vector3, b: THREE.Vector3) => void;

function debugClip(a: THREE.Vector3, b: THREE.Vector3, observer: THREE.Vector3, distance: number) {
  const d = b.clone().sub(a),
    length = d.length();
  if (!length) return;
  d.divideScalar(length);
  const delta = observer.clone().sub(a),
    along = delta.dot(d);
  const span = Math.sqrt(distance ** 2 - delta.cross(d).lengthSq());
  const lo = Math.max(0, along - span),
    hi = Math.min(length, along + span);
  if (!(lo < hi)) return;
  return { d, lo, hi };
}
function debugBox(line: DebugLine, at: (sign: THREE.Vector3) => THREE.Vector3) {
  const points = Array.from({ length: 8 }, (_, i) =>
    at(new THREE.Vector3(i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1)),
  );
  for (const [i, p] of points.entries())
    for (const axis of [1, 2, 4]) if (i & axis) line(points[i ^ axis]!, p);
}
function debugBall(line: DebugLine, center: THREE.Vector3, r: number) {
  for (let i = 0; i < 3; i++) {
    const at = (j: number) =>
      center
        .clone()
        .setComponent(i, center.getComponent(i) + r * Math.cos((j * Math.PI) / 8))
        .setComponent(
          (i + 1) % 3,
          center.getComponent((i + 1) % 3) + r * Math.sin((j * Math.PI) / 8),
        );
    for (let j = 0; j < 16; j++) line(at(j), at(j + 1));
  }
}
function debugSweep(query: Extract<GameplaySample, { layer: 'sweeps' }>['query'], line: DebugLine) {
  const { origin, path, probe } = query;
  const a = debugPoint(origin),
    b = a.clone();
  if (path.kind !== 'overlap')
    b.addScaledVector(
      path.kind === 'ground' ? new THREE.Vector3(0, -1, 0) : debugPoint(path.direction),
      path.travel,
    );
  line(a, b);
  for (const p of [a, b]) {
    if (probe.kind === 'box') debugBox(line, (x) => x.multiply(debugPoint(probe.half)).add(p));
    if (probe.kind === 'capsule')
      for (const sign of [-1, 1])
        debugBall(line, p.clone().addScaledVector(debugPoint(probe.axis), sign), probe.radius);
  }
}
function debugShape(s: GameplaySample, v: GameplayInspection, line: DebugLine) {
  switch (s.layer) {
    case 'contacts': {
      const a = debugPoint(s.hit.point);
      line(a, a.clone().addScaledVector(debugPoint(s.hit.normal), 0.5));
      break;
    }
    case 'solids':
      if ('from' in s) line(debugPoint(s.from), debugPoint(s.to));
      else {
        const axes = new THREE.Matrix3().fromArray(s.frame.basis.flat());
        debugBox(line, (p) =>
          new THREE.Vector3(
            p.x > 0 ? s.max[0] : s.min[0],
            p.y > 0 ? s.max[1] : s.min[1],
            p.z > 0 ? s.max[2] : s.min[2],
          )
            .applyMatrix3(axes)
            .add(debugPoint(s.frame.pos)),
        );
      }
      break;
    case 'links':
      line(debugPoint(s.from), debugPoint(s.to));
      break;
    case 'steering':
      line(debugPoint(s.from), debugPoint(s.from).add(debugPoint(s.velocity)));
      break;
    case 'sockets': {
      const a = debugPoint(s.frame.pos);
      for (const axis of s.frame.basis) line(a, a.clone().addScaledVector(debugPoint(axis), 0.25));
      break;
    }
    case 'entries':
    case 'seats': {
      const axes = new THREE.Matrix3().fromArray(s.frame.basis.flat());
      debugBox(line, (p) =>
        p
          .setY(p.y + 1)
          .multiply(debugPoint(s.capacity))
          .multiplyScalar(0.5)
          .applyMatrix3(axes)
          .add(debugPoint(s.frame.pos)),
      );
      break;
    }
    case 'attacks':
    case 'hurt': {
      const arc = combatArc(s.sphere);
      for (let i = 0; i < 8; i++) line(arc.at(i / 8), arc.at((i + 1) / 8));
      for (const t of [0, 1]) debugBall(line, arc.at(t), arc.radius);
      break;
    }
    case 'sweeps':
      debugSweep(s.query, line);
      break;
    case 'dirty': {
      const edit = s.receipt.command.changes[s.index];
      if (edit && matchesBlockRevision(s.receipt.revision, v.revision))
        debugBox(line, (p) =>
          p
            .addScalar(1)
            .multiplyScalar(0.5)
            .add(debugPoint(edit.cell))
            .multiplyScalar(s.blockMeters),
        );
    }
  }
}

/** One client batch. Return a lazy iterable so an empty layer set does no work. */
export class GameplayDebug {
  private batch?: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  constructor(private readonly scene: THREE.Object3D) {}
  dispose() {
    this.batch?.removeFromParent();
    this.batch?.geometry.dispose();
    this.batch?.material.dispose();
    this.batch = undefined;
  }
  update(view: GameplayInspection | undefined, read: () => Iterable<GameplaySample>) {
    const stats = {
      visits: 0,
      segments: 0,
      draws: 0,
      bytes: 0,
      truncated: false,
    };
    if (
      !view?.layers.size ||
      !Number.isSafeInteger(view.visits) ||
      view.visits <= 0 ||
      !Number.isSafeInteger(view.segments) ||
      view.segments <= 0 ||
      !Number.isFinite(view.distance) ||
      view.distance <= 0
    ) {
      this.dispose();
      return stats;
    }
    const positions: number[] = [],
      colors: number[] = [];
    const observer = debugPoint(view.observer),
      origin = debugPoint(view.origin);
    const source = read()[Symbol.iterator]();
    try {
      while (stats.visits < view.visits && stats.segments < view.segments) {
        const row = source.next();
        if (row.done) break;
        stats.visits++;
        const s = row.value;
        if (!view.layers.has(s.layer) || (view.selection && !view.selection.has(s.id))) continue;
        const color = new THREE.Color(debugTint[s.layer]);
        debugShape(s, view, (a, b) => {
          if (stats.segments >= view.segments) return;
          const interval = debugClip(a, b, observer, view.distance);
          if (!interval) return;
          const { lo, hi, d } = interval;
          for (const t of [lo, hi]) {
            positions.push(...a.clone().addScaledVector(d, t).sub(origin).toArray());
            colors.push(color.r, color.g, color.b);
          }
          stats.segments++;
        });
      }
    } finally {
      source.return?.();
    }
    stats.truncated = stats.visits === view.visits || stats.segments === view.segments;
    if (!stats.segments) {
      this.dispose();
      return stats;
    }
    const count = positions.length / 3;
    if (this.batch?.geometry.getAttribute('position').count !== count) {
      this.dispose();
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      this.batch = new THREE.LineSegments(
        geometry,
        new THREE.LineBasicMaterial({
          vertexColors: true,
          toneMapped: false,
          depthWrite: false,
        }),
      );
      this.batch.frustumCulled = false;
      this.scene.add(this.batch);
    } else {
      for (const [name, data] of [
        ['position', positions],
        ['color', colors],
      ] as const) {
        const attribute = this.batch.geometry.getAttribute(name);
        attribute.array.set(data);
        attribute.needsUpdate = true;
      }
    }
    stats.bytes = (positions.length + colors.length) * 4;
    stats.draws = 1;
    return stats;
  }
}
