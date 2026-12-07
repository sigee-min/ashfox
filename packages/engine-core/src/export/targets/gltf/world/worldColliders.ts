import { round2 } from '@ashfox/internal-contracts';
import { bridgeDeckHeightAt } from '../../../../compiler/world/bridgeDeck';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { buildPlayableStructureMeta } from '../../../../compiler/structure/meta/playableMeta';
import {
  MAX_CHUNK_BOX_COLLIDERS,
  type WorldBoxCollider,
  type WorldProduct,
  type WorldScatterInstance,
  type WorldStructureRef,
} from '../../../../compiler/world/contract';
import { placementWorldPoint } from '../../../../compiler/world/footprint';
import { WorldSpatialBins, type WorldXzBounds } from '../../../../compiler/world/spatialBins';
import { classifyPropAsset } from './worldPropShapes';
import { collectMergedCaveAndBasementIntervals } from './worldSubCuts';

export interface OverhangColliderBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly kind: 'overhang' | 'boulder';
}

type ColliderPropInstance = Pick<
  WorldScatterInstance,
  'asset' | 'position' | 'rotationY' | 'scale'
>;

const Q_GRID = 0.5;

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

const STRUCTURE_BOXES = new WeakMap<WorldProduct, WorldSpatialBins<WorldBoxCollider>>();

const boxBounds = (box: WorldBoxCollider): WorldXzBounds => ({
  minX: box.min[0],
  maxX: box.max[0],
  minZ: box.min[2],
  maxZ: box.max[2],
});

const indexStructureBoxes = (product: WorldProduct): WorldSpatialBins<WorldBoxCollider> => {
  const hit = STRUCTURE_BOXES.get(product);
  if (hit) return hit;
  const index = new WorldSpatialBins<WorldBoxCollider>(product.heightfield.chunkSize);
  const byRef = new Map<
    WorldStructureRef,
    ReturnType<typeof buildPlayableStructureMeta>['colliders']
  >();
  for (const settlement of product.settlements) {
    for (const p of settlement.placements) {
      const ref = product.structures?.[p.structure];
      // A reference without evaluated geometry has no physical shell in the chunk.
      if (!ref?.grid) continue;
      const boxes =
        byRef.get(ref) ?? buildPlayableStructureMeta(ref.grid, [], ref.blockDescriptors).colliders;
      byRef.set(ref, boxes);
      for (const { from, to } of boxes) {
        const a = placementWorldPoint(p, from);
        const b = placementWorldPoint(p, to);
        const box: WorldBoxCollider = {
          kind: 'structure',
          min: [Math.min(a[0], b[0]), a[1], Math.min(a[2], b[2])],
          max: [Math.max(a[0], b[0]), b[1], Math.max(a[2], b[2])],
        };
        index.add(boxBounds(box), box);
      }
    }
  }
  STRUCTURE_BOXES.set(product, index);
  return index;
};

const collectStructureBoxes = (
  product: WorldProduct,
  x0: number,
  z0: number,
  spanM: number,
  out: WorldBoxCollider[],
): void => {
  const region = { minX: x0, maxX: x0 + spanM, minZ: z0, maxZ: z0 + spanM };
  for (const box of indexStructureBoxes(product).query(region)) {
    if (
      box.max[0] <= region.minX ||
      box.min[0] >= region.maxX ||
      box.max[2] <= region.minZ ||
      box.min[2] >= region.maxZ
    )
      continue;
    out.push({
      kind: box.kind,
      min: [Math.max(box.min[0], region.minX), box.min[1], Math.max(box.min[2], region.minZ)],
      max: [Math.min(box.max[0], region.maxX), box.max[1], Math.min(box.max[2], region.maxZ)],
    });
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
    const [bx, by, bz] = [
      Math.floor(prop.position[0]),
      Math.round(prop.position[1]),
      Math.floor(prop.position[2]),
    ];
    if (sp === 'broadleaf' || sp === 'conifer' || sp === 'palm') {
      const h = sp === 'conifer' ? 8 : 5;
      out.push({
        kind: 'trunk',
        min: [bx, by, bz],
        max: [bx + 1, by + h, bz + 1],
      });
    } else if (sp === 'rock') {
      out.push({
        kind: 'boulder',
        min: [bx - 1, by, bz - 1],
        max: [bx + 2, by + 2, bz + 2],
      });
    }
  }
};

const CARDINAL_DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const appendCaveBoundaryWalls = (
  product: WorldProduct,
  gx: number,
  gz: number,
  floorY: number,
  ceilingY: number,
  wallSeen: Set<string>,
  out: WorldBoxCollider[],
): void => {
  const hf = product.heightfield;
  for (const [dx, dz] of CARDINAL_DIRS) {
    const [nx, nz] = [gx + dx, gz + dz];
    const [nwx, nwz] = [nx + 0.5, nz + 0.5];
    const nSurfY = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, nwx, nwz);
    if (nSurfY <= floorY + 0.5) continue;
    const nCuts = collectMergedCaveAndBasementIntervals(product, nwx, nwz, 1);
    if (nCuts.some((c) => c[0] < ceilingY - 0.4 && c[1] > floorY + 0.4)) continue;
    const fMinY = snapFloor(floorY);
    const cMaxY = snapCeil(Math.min(ceilingY, nSurfY));
    if (cMaxY <= fMinY) continue;
    const key = `${nx},${nz},${fMinY},${cMaxY}`;
    if (wallSeen.has(key)) continue;
    wallSeen.add(key);
    out.push({
      kind: 'cave_wall',
      min: [nx, fMinY, nz],
      max: [nx + 1, cMaxY, nz + 1],
    });
  }
};

const appendCaveCellColliders = (
  product: WorldProduct,
  gx: number,
  gz: number,
  wallSeen: Set<string>,
  out: WorldBoxCollider[],
): void => {
  const [wx, wz] = [gx + 0.5, gz + 0.5];
  const cuts = collectMergedCaveAndBasementIntervals(product, wx, wz, 1);
  if (cuts.length === 0) return;
  const hf = product.heightfield;
  const surfY = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz);
  for (const [floorY, ceilingY] of cuts) {
    if (ceilingY - floorY < 1.5 || floorY >= surfY - 0.5) continue;
    const fTop = snapFloor(floorY);
    out.push({
      kind: 'cave_floor',
      min: [gx, snapFloor(floorY - 0.5), gz],
      max: [gx + 1, fTop, gz + 1],
    });
    if (ceilingY < surfY - 0.5) {
      out.push({
        kind: 'cave_ceiling',
        min: [gx, snapCeil(ceilingY), gz],
        max: [gx + 1, snapCeil(ceilingY + 1.0), gz + 1],
      });
    }
    appendCaveBoundaryWalls(product, gx, gz, floorY, ceilingY, wallSeen, out);
  }
};

const computeCaveChunkBounds = (
  product: WorldProduct,
  x0: number,
  z0: number,
  spanM: number,
): readonly [number, number, number, number] | null => {
  let [minX, maxX, minZ, maxZ] = [Infinity, -Infinity, Infinity, -Infinity];
  for (const cave of product.caves) {
    for (const s of cave.segments) {
      minX = Math.min(minX, s.center[0] - s.radius - 2);
      maxX = Math.max(maxX, s.center[0] + s.radius + 2);
      minZ = Math.min(minZ, s.center[2] - s.radius - 2);
      maxZ = Math.max(maxZ, s.center[2] + s.radius + 2);
    }
    for (const ch of cave.chambers) {
      minX = Math.min(minX, ch.center[0] - ch.rx - 2);
      maxX = Math.max(maxX, ch.center[0] + ch.rx + 2);
      minZ = Math.min(minZ, ch.center[2] - ch.rz - 2);
      maxZ = Math.max(maxZ, ch.center[2] + ch.rz + 2);
    }
  }
  const gx0 = Math.max(Math.floor(x0), Math.floor(minX));
  const gx1 = Math.min(Math.floor(x0 + spanM) - 1, Math.ceil(maxX));
  const gz0 = Math.max(Math.floor(z0), Math.floor(minZ));
  const gz1 = Math.min(Math.floor(z0 + spanM) - 1, Math.ceil(maxZ));
  return gx0 <= gx1 && gz0 <= gz1 ? [gx0, gx1, gz0, gz1] : null;
};

const collectCaveColliderBoxes = (
  product: WorldProduct,
  x0: number,
  z0: number,
  spanM: number,
  out: WorldBoxCollider[],
): void => {
  if (product.caves.length === 0) return;
  for (const cave of product.caves) {
    for (const p of cave.portals) {
      const [px, py, pz] = p.position;
      if (px < x0 - 4 || px > x0 + spanM + 4 || pz < z0 - 4 || pz > z0 + spanM + 4) continue;
      out.push({
        kind: 'portal_arch',
        min: [
          snapFloor(px - p.radius - 0.8),
          snapFloor(py + p.height - 0.2),
          snapFloor(pz - p.radius - 0.8),
        ],
        max: [
          snapCeil(px + p.radius + 0.8),
          snapCeil(py + p.height + 1.0),
          snapCeil(pz + p.radius + 0.8),
        ],
      });
    }
  }
  const bounds = computeCaveChunkBounds(product, x0, z0, spanM);
  if (!bounds) return;
  const [gx0, gx1, gz0, gz1] = bounds;
  const wallSeen = new Set<string>();
  for (let gz = gz0; gz <= gz1; gz += 1) {
    for (let gx = gx0; gx <= gx1; gx += 1) appendCaveCellColliders(product, gx, gz, wallSeen, out);
  }
};

export interface ChunkColliderBatch {
  readonly boxes: readonly WorldBoxCollider[];
  readonly count: number;
}

/** Collects and 3D-greedy-merges chunk physics box colliders within bounded budgets. */
export const buildChunkBoxColliders = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  props: readonly ColliderPropInstance[],
  overhangs: readonly OverhangColliderBox[],
): ChunkColliderBatch => {
  const spanM = product.heightfield.chunkSize;
  const raw: WorldBoxCollider[] = overhangs.map((o) => ({
    kind: o.kind,
    min: [snapFloor(o.min[0]), snapFloor(o.min[1]), snapFloor(o.min[2])],
    max: [snapCeil(o.max[0]), snapCeil(o.max[1]), snapCeil(o.max[2])],
  }));
  collectStructureBoxes(product, originX, originZ, spanM, raw);
  collectBridgeBoxes(product, originX, originZ, spanM, raw);
  collectCaveColliderBoxes(product, originX, originZ, spanM, raw);
  collectPropTrunkBoxes(props, raw);
  const merged = greedyMergeBoxColliders(raw);
  return {
    count: merged.length,
    boxes: merged.slice(0, MAX_CHUNK_BOX_COLLIDERS),
  };
};
