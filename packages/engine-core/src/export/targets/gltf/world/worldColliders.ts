import { round2 } from '@ashfox/internal-contracts';
import { colliderCenter } from '../../../../compiler/world/subterranean';
import { colliderAxis } from '../../../../compiler/world/footprint';
import { bridgeDeckHeightAt } from '../../../../compiler/world/roadCore';
import { sampleGridBilinear } from '../../../../compiler/world/terrain';
import {
  collectStaticBlockColliders,
  collectStaticInteriorColliders,
} from '../../../../compiler/structure/meta/colliders';
import {
  type FixtureCatalog,
  type WorldBoxCollider,
  type WorldProduct,
  type WorldStructureRef,
} from '../../../../compiler/world/contract';
import { groundGeometry } from '../../../../compiler/world/placement';
import {
  placementPartBox,
  placementBounds,
  placementWorldPoint,
} from '../../../../compiler/world/footprint';
import { fixtureSpecOf } from '../../../../compiler/world/village/fixtures';
import { WorldSpatialBins, type WorldXzBounds } from '../../../../compiler/world/footprint';
import { stackedPlacements } from '../../../../compiler/world/village/contract';
import { placeTreeOffset } from '../../../../compiler/world/flora';
import { planBlockStamp } from '../../../../compiler/world/placement';
import { type BlockStampPlan } from '../../../../compiler/world/flora';
import { describeBlockState } from '../../../../compiler/structure/tiles/blocks';
import { resolveWorldTreeHierarchy } from './worldTreeResolve';
import { packWorldBoxes } from './worldBoxPacking';
import { collectMergedCaveAndBasementIntervals, type SolidInterval } from './worldSubCuts';
import { subterraneanIndex } from './worldSubIndex';

export interface OverhangColliderBox {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly kind: 'overhang' | 'boulder';
}

type ColliderPropInstance = import('./worldScatterBatch').PlacedWorldProp;

const Q_GRID = 0.5;

const snapFloor = (v: number): number => Math.floor(v / Q_GRID) * Q_GRID;
const snapCeil = (v: number): number => Math.ceil(v / Q_GRID) * Q_GRID;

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
  const byRef = new Map<WorldStructureRef, ReturnType<typeof collectStaticInteriorColliders>>();
  for (const settlement of product.settlements) {
    for (const p of stackedPlacements(settlement.placements)) {
      const ref = product.structures?.[p.structure];
      // A reference without evaluated geometry has no physical shell in the chunk.
      if (!ref?.grid) continue;
      const boxes = byRef.get(ref) ?? [
        ...collectStaticBlockColliders(
          ref.grid,
          ref.blockDescriptors ?? ref.grid.states.map(describeBlockState),
        ),
        ...collectStaticInteriorColliders(ref.grid),
      ];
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
    const thick = b.profile.thickness;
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

const pushSolidProp = (
  prop: ColliderPropInstance,
  fixtures: FixtureCatalog,
  out: WorldBoxCollider[],
) => {
  const spec = fixtureSpecOf(fixtures, prop.asset);
  if (!spec?.solidM && !spec?.structure) return;
  const geometry = groundGeometry(fixtures, prop.asset, prop.scale);
  const pose = { position: prop.position, facingDeg: (prop.rotationY * 180) / Math.PI };
  const parts = geometry.parts ?? [
    { center: geometry.pivot, footprint: geometry.footprint, height: geometry.height },
  ];
  for (const part of parts) {
    const box = placementPartBox(pose, part);
    const { minX, minZ, maxX, maxZ } = placementBounds(box);
    const y = box.position[1];
    out.push({ kind: 'structure', min: [minX, y, minZ], max: [maxX, y + part.height, maxZ] });
  }
};

/** One box per grounded variant column: tree trunks, or a boulder's solid footprint. */
const pushStampColumns = (
  plan: BlockStampPlan,
  kind: 'trunk' | 'boulder',
  bx: number,
  by: number,
  bz: number,
  out: WorldBoxCollider[],
): void => {
  const { trunk } = plan.variant;
  const y0 = by + plan.yEmbed;
  for (let i = 0; i < trunk.length; i += 3) {
    const [dx, dz] = placeTreeOffset(plan, trunk[i]!, trunk[i + 1]!);
    const { minX, minZ, maxX, maxZ } = placementBounds({
      position: [bx + dx, y0, bz + dz],
      footprint: [1, 1],
      facingDeg: 0,
    });
    out.push({
      kind,
      min: [minX, y0, minZ],
      max: [maxX, y0 + trunk[i + 2]! + 1, maxZ],
    });
  }
};

const pushHierarchyTrunkBoxes = (
  product: WorldProduct,
  entry: NonNullable<ReturnType<typeof planBlockStamp>>,
  out: WorldBoxCollider[],
): void => {
  const worldHierarchy = resolveWorldTreeHierarchy(product, entry);
  if (!worldHierarchy) return;
  for (const limb of worldHierarchy.limbs) {
    if (limb.kind !== 'trunk') continue;
    let [minX, minY, minZ] = [Infinity, Infinity, Infinity];
    let [maxX, maxY, maxZ] = [-Infinity, -Infinity, -Infinity];
    for (const s of limb.samples) {
      minX = Math.min(minX, s.pos[0] - s.radius);
      maxX = Math.max(maxX, s.pos[0] + s.radius);
      minY = Math.min(minY, s.pos[1]);
      maxY = Math.max(maxY, s.pos[1]);
      minZ = Math.min(minZ, s.pos[2] - s.radius);
      maxZ = Math.max(maxZ, s.pos[2] + s.radius);
    }
    if (Number.isFinite(minX) && maxY > Math.max(entry.groundY, minY)) {
      out.push({
        kind: 'trunk',
        min: [round2(minX), round2(Math.max(entry.groundY, minY)), round2(minZ)],
        max: [round2(maxX), round2(maxY), round2(maxZ)],
      });
    }
  }
};

const collectPropBoxes = (
  product: WorldProduct,
  props: readonly ColliderPropInstance[],
  out: WorldBoxCollider[],
): void => {
  for (const prop of props) {
    if (fixtureSpecOf(product.fixtures, prop.asset)) {
      pushSolidProp(prop, product.fixtures, out);
      continue;
    }
    const entry = planBlockStamp(
      product,
      prop.asset,
      prop.position,
      prop.rotationY,
      product.heightfield,
      prop.treeDesign,
    );
    if (!entry) continue;
    const { x: bx, z: bz, groundY, stamp } = entry;
    if (entry.tree?.variant.hierarchy) pushHierarchyTrunkBoxes(product, entry, out);
    else if ('speciesId' in stamp) pushStampColumns(stamp, 'trunk', bx, groundY, bz, out);
    else if (stamp.species === 'rock') pushStampColumns(stamp, 'boulder', bx, groundY, bz, out);
  }
};

interface CaveColumn {
  readonly x: number;
  readonly z: number;
  readonly surface: number;
  readonly cuts: readonly SolidInterval[];
  walls?: Set<string>;
}

const sampleCaveColumn = (product: WorldProduct, x: number, z: number): CaveColumn => {
  const hf = product.heightfield;
  const wx = colliderCenter(x),
    wz = colliderCenter(z);
  return {
    x,
    z,
    surface: sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz),
    cuts: collectMergedCaveAndBasementIntervals(product, wx, wz, 1),
  };
};

// Each directed edge has a monotone cursor. Merged cuts are ordered and disjoint,
// so only the first interval ending above the current floor can overlap.
const wallSweep = (column: CaveColumn) => {
  const { x, z, surface, cuts } = column;
  let cursor = 0;
  return (floorY: number, ceilingY: number, out: WorldBoxCollider[]) => {
    if (surface <= floorY + 0.5) return;
    while (cursor < cuts.length && cuts[cursor]![1] <= floorY + 0.4) cursor++;
    if (cursor < cuts.length && cuts[cursor]![0] < ceilingY - 0.4) return;
    const bottom = snapFloor(floorY);
    const top = snapCeil(Math.min(ceilingY, surface));
    if (top <= bottom) return;
    const key = bottom + ',' + top;
    const walls = (column.walls ??= new Set<string>());
    if (walls.has(key)) return;
    walls.add(key);
    out.push({ kind: 'cave_wall', min: [x, bottom, z], max: [x + 1, top, z + 1] });
  };
};

const appendCaveCellColliders = (
  previous: readonly CaveColumn[],
  row: readonly CaveColumn[],
  next: readonly CaveColumn[],
  i: number,
  out: WorldBoxCollider[],
): void => {
  const { x: gx, z: gz, surface: surfY, cuts } = row[i]!;
  if (!cuts.length) return;
  const walls = [row[i + 1]!, row[i - 1]!, next[i]!, previous[i]!].map(wallSweep);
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
    for (const appendWall of walls) appendWall(floorY, ceilingY, out);
  }
};

const collectCaveColliderBoxes = (
  product: WorldProduct,
  x0: number,
  z0: number,
  spanM: number,
  out: WorldBoxCollider[],
): void => {
  if (product.caves.length === 0) return;
  const index = subterraneanIndex(product);
  for (const p of index.portalsIn({
    minX: x0 - 4,
    maxX: x0 + spanM + 4,
    minZ: z0 - 4,
    maxZ: z0 + spanM + 4,
  })) {
    const [px, py, pz] = p.position;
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
  const x = colliderAxis(x0, spanM);
  const z = colliderAxis(z0, spanM);
  const {
    minX: gx0,
    maxX: gx1,
    minZ: gz0,
    maxZ: gz1,
  } = index.colliderBounds({
    minX: x.origin,
    maxX: x.origin + (x.count - 1) * x.step,
    minZ: z.origin,
    maxZ: z.origin + (z.count - 1) * z.step,
  });
  if (gx1 < gx0 || gz1 < gz0) return;
  // Retain just three rows including a one-cell halo across chunk boundaries.
  const sampleRow = (gz: number) =>
    Array.from({ length: gx1 - gx0 + 3 }, (_, i) => sampleCaveColumn(product, gx0 + i - 1, gz));
  let previous = sampleRow(gz0 - 1);
  let row = sampleRow(gz0);
  for (let gz = gz0; gz <= gz1; gz++) {
    const next = sampleRow(gz + 1);
    for (let i = 1; i < row.length - 1; i++) appendCaveCellColliders(previous, row, next, i, out);
    previous = row;
    row = next;
  }
};

/** Collects and 3D-greedy-merges the solid collision input for this chunk. */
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
  collectCaveColliderBoxes(product, originX, originZ, spanM, raw);
  collectPropBoxes(product, props, raw);
  return packWorldBoxes(raw);
};
