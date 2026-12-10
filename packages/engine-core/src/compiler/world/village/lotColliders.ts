import type {
  WorldCompiledFortification,
  WorldCompiledRetainingWall,
  WorldInfrastructureCollider,
} from '../contractCivil';
import type { Xz } from './contract';

const segCollider = (
  id: string,
  kind: WorldInfrastructureCollider['kind'],
  a: Xz,
  b: Xz,
  botY: number,
  topY: number,
  thickness: number,
): WorldInfrastructureCollider => {
  const dx = b[0] - a[0];
  const dz = b[1] - a[1];
  const len = Math.max(0.5, Math.hypot(dx, dz));
  const yawDeg = ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;
  const halfH = Math.max(0.5, (topY - botY) * 0.5);
  return {
    id,
    kind,
    center: [(a[0] + b[0]) * 0.5, botY + halfH, (a[1] + b[1]) * 0.5],
    halfExtents: [thickness * 0.5, halfH, len * 0.5],
    yawDeg,
  };
};

const appendFortColliders = (
  fort: WorldCompiledFortification,
  out: WorldInfrastructureCollider[],
): void => {
  for (const ws of fort.wallSegments) {
    out.push(
      segCollider(`col_${ws.id}`, 'wall', ws.start, ws.end, ws.baseY, ws.topY, ws.thickness),
    );
  }
  for (const t of fort.towers) {
    const halfH = Math.max(1, (t.topY - t.baseY) * 0.5);
    out.push({
      id: `col_${t.id}`,
      kind: 'tower',
      center: [t.pos[0], t.baseY + halfH, t.pos[1]],
      halfExtents: [t.radius, halfH, t.radius],
      yawDeg: 0,
    });
  }
  for (const g of fort.gatehouses) {
    out.push({
      id: `col_${g.id}_lintel`,
      kind: 'gate_lintel',
      center: [g.pos[0], g.baseY + 8.0, g.pos[1]],
      halfExtents: [g.portalWidth * 0.5 + 1.0, 2.5, 2.2],
      yawDeg: g.facingDeg,
    });
  }
};

/** Box colliders for settlement retaining walls, curtain walls, towers and gate lintels. */
export const buildLotColliders = (
  walls: readonly WorldCompiledRetainingWall[],
  fort: WorldCompiledFortification | undefined,
): readonly WorldInfrastructureCollider[] => {
  const out: WorldInfrastructureCollider[] = [];
  for (const w of walls) {
    out.push(
      segCollider(`col_${w.id}`, 'retaining_wall', w.start, w.end, w.bottomY, w.topY, w.thickness),
    );
  }
  if (fort) appendFortColliders(fort, out);
  return out;
};
