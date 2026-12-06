import { round2 } from '@ashfox/internal-contracts';
import { bridgeDeckHeightAt } from '../../../../compiler/world/bridgeDeck';
import type { WorldProduct, WorldScatterInstance } from '../../../../compiler/world/contract';
import type { OverhangColliderBox } from './worldOverhangs';
import { classifyPropAsset } from './worldPropShapes';

type ColliderPropInstance = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
>;

type WorldBoxColliderKind = 'structure' | 'overhang' | 'boulder' | 'bridge' | 'trunk';

export interface WorldBoxCollider {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly kind: WorldBoxColliderKind;
}

const Q_GRID = 0.5;
const MAX_CHUNK_BOX_COLLIDERS = 256;

const snapFloor = (v: number): number => Math.floor(v / Q_GRID) * Q_GRID;
const snapCeil = (v: number): number => Math.ceil(v / Q_GRID) * Q_GRID;

const canMergeAabb = (a: WorldBoxCollider, b: WorldBoxCollider): boolean => {
  if (a.kind !== b.kind) return false;
  const eps = 1e-4;
  const eqY = Math.abs(a.min[1] - b.min[1]) <= eps && Math.abs(a.max[1] - b.max[1]) <= eps;
  const eqZ = Math.abs(a.min[2] - b.min[2]) <= eps && Math.abs(a.max[2] - b.max[2]) <= eps;
  if (eqY && eqZ && Math.abs(a.max[0] - b.min[0]) <= eps) return true;
  const eqX = Math.abs(a.min[0] - b.min[0]) <= eps && Math.abs(a.max[0] - b.max[0]) <= eps;
  if (eqX && eqY && Math.abs(a.max[2] - b.min[2]) <= eps) return true;
  if (eqX && eqZ && Math.abs(a.max[1] - b.min[1]) <= eps) return true;
  return false;
};

const mergePair = (a: WorldBoxCollider, b: WorldBoxCollider): WorldBoxCollider => ({
  kind: a.kind,
  min: [Math.min(a.min[0], b.min[0]), Math.min(a.min[1], b.min[1]), Math.min(a.min[2], b.min[2])],
  max: [Math.max(a.max[0], b.max[0]), Math.max(a.max[1], b.max[1]), Math.max(a.max[2], b.max[2])],
});

/** Greedily merges touching coplanar axis-aligned box colliders of the same kind. */
const greedyMergeBoxColliders = (
  boxes: readonly WorldBoxCollider[],
): readonly WorldBoxCollider[] => {
  if (boxes.length <= 1) return boxes;
  const sorted = [...boxes].sort(
    (a, b) =>
      a.kind.localeCompare(b.kind) ||
      a.min[1] - b.min[1] ||
      a.min[2] - b.min[2] ||
      a.min[0] - b.min[0],
  );
  const out: WorldBoxCollider[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    let cur = sorted[i]!;
    let merged = true;
    while (merged) {
      merged = false;
      for (let j = 0; j < out.length; j += 1) {
        const prev = out[j]!;
        if (canMergeAabb(prev, cur) || canMergeAabb(cur, prev)) {
          cur = mergePair(prev, cur);
          out.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
    out.push(cur);
  }
  return out;
};

const collectStructureBoxes = (
  product: WorldProduct,
  x0: number,
  z0: number,
  spanM: number,
  out: WorldBoxCollider[],
): void => {
  for (const s of product.settlements) {
    for (const p of s.placements) {
      const [px, py, pz] = p.position;
      if (px < x0 - 8 || px > x0 + spanM + 8 || pz < z0 - 8 || pz > z0 + spanM + 8) continue;
      const rad = ((p.facingDeg ?? 0) * Math.PI) / 180;
      const c = Math.abs(Math.cos(rad));
      const sn = Math.abs(Math.sin(rad));
      const hx = (p.footprint[0] * c + p.footprint[1] * sn) * 0.5;
      const hz = (p.footprint[0] * sn + p.footprint[1] * c) * 0.5;
      out.push({
        kind: 'structure',
        min: [snapFloor(px - hx), snapFloor(py), snapFloor(pz - hz)],
        max: [snapCeil(px + hx), snapCeil(py + 5), snapCeil(pz + hz)],
      });
    }
  }
};

const collectBridgeBoxes = (
  product: WorldProduct,
  x0: number,
  z0: number,
  spanM: number,
  out: WorldBoxCollider[],
): void => {
  for (const b of product.bridges) {
    const [bx, , bz] = b.position;
    const reach = b.span * 0.5 + b.width * 0.5 + 4;
    if (bx < x0 - reach || bx > x0 + spanM + reach || bz < z0 - reach || bz > z0 + spanM + reach) {
      continue;
    }
    const [dx, dz] = b.direction;
    const c = Math.abs(dx);
    const s = Math.abs(dz);
    const segs = Math.max(2, Math.ceil(b.span / 3));
    const segLen = b.span / segs;
    const hw = b.width * 0.5;
    const thick = b.style === 'timber' ? 0.45 : b.style === 'ford' ? 0.35 : 0.65;
    for (let i = 0; i < segs; i += 1) {
      const t0 = i / segs;
      const t1 = (i + 1) / segs;
      const tm = (t0 + t1) * 0.5;
      const cx = bx + dx * ((tm - 0.5) * b.span);
      const cz = bz + dz * ((tm - 0.5) * b.span);
      if (cx < x0 - 4 || cx > x0 + spanM + 4 || cz < z0 - 4 || cz > z0 + spanM + 4) continue;
      const y0 = bridgeDeckHeightAt(
        b,
        bx + dx * ((t0 - 0.5) * b.span),
        bz + dz * ((t0 - 0.5) * b.span),
      );
      const y1 = bridgeDeckHeightAt(
        b,
        bx + dx * ((t1 - 0.5) * b.span),
        bz + dz * ((t1 - 0.5) * b.span),
      );
      const top = round2(Math.max(y0, y1));
      const bot = round2(Math.min(y0, y1) - thick);
      const ex = segLen * 0.5 * c + hw * s;
      const ez = segLen * 0.5 * s + hw * c;
      out.push({
        kind: 'bridge',
        min: [round2(cx - ex), bot, round2(cz - ez)],
        max: [round2(cx + ex), top, round2(cz + ez)],
      });
    }
  }
};

const collectPropTrunkBoxes = (
  props: readonly ColliderPropInstance[],
  out: WorldBoxCollider[],
): void => {
  for (const prop of props) {
    const sp = classifyPropAsset(prop.asset).species;
    if (sp === 'broadleaf' || sp === 'conifer' || sp === 'palm') {
      const r = 0.45 * prop.scale;
      const h = (sp === 'conifer' ? 4.5 : 3.5) * prop.scale;
      out.push({
        kind: 'trunk',
        min: [
          snapFloor(prop.position[0] - r),
          snapFloor(prop.position[1]),
          snapFloor(prop.position[2] - r),
        ],
        max: [
          snapCeil(prop.position[0] + r),
          snapCeil(prop.position[1] + h),
          snapCeil(prop.position[2] + r),
        ],
      });
    } else if (sp === 'rock') {
      const r = 0.8 * prop.scale;
      out.push({
        kind: 'boulder',
        min: [
          snapFloor(prop.position[0] - r),
          snapFloor(prop.position[1]),
          snapFloor(prop.position[2] - r),
        ],
        max: [
          snapCeil(prop.position[0] + r),
          snapCeil(prop.position[1] + 1.4 * prop.scale),
          snapCeil(prop.position[2] + r),
        ],
      });
    }
  }
};

/** Collects and 3D-greedy-merges chunk physics box colliders within bounded budgets. */
export const buildChunkBoxColliders = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  props: readonly ColliderPropInstance[],
  overhangs: readonly OverhangColliderBox[],
): readonly WorldBoxCollider[] => {
  const spanM = product.heightfield.chunkSize;
  const raw: WorldBoxCollider[] = overhangs.map((o) => ({
    kind: o.kind,
    min: [snapFloor(o.min[0]), snapFloor(o.min[1]), snapFloor(o.min[2])],
    max: [snapCeil(o.max[0]), snapCeil(o.max[1]), snapCeil(o.max[2])],
  }));
  collectStructureBoxes(product, originX, originZ, spanM, raw);
  collectBridgeBoxes(product, originX, originZ, spanM, raw);
  collectPropTrunkBoxes(props, raw);
  const merged = greedyMergeBoxColliders(raw);
  return merged.length > MAX_CHUNK_BOX_COLLIDERS
    ? merged.slice(0, MAX_CHUNK_BOX_COLLIDERS)
    : merged;
};
