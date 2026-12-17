import { structureFrameOffset } from '../structure/meta/frame';
import { attachBridgeKits } from './bridges';
import { fortKit, kitColumns, kitLevel, stampGeometry } from './civilBlocks';
import type {
  WorldCompiledPlacement,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldKitStamp,
  WorldProduct,
  WorldScatterInstance,
  WorldStructureRef,
  WorldVillageProp,
  WorldZ3VoxelBlock,
} from './contract';
import {
  type NaturalStampPlan,
  planNaturalStamp,
  planTreeStamp,
  type TreeStampPlan,
} from './flora';
import { columnAddress, columnCoordinate, type ColumnGrid, worldLod0ColumnGrid } from './terrain';
import type { FixtureCatalog } from './contract';
import { fixtureSpecOf } from './village/fixtures';
import { buildingAt, groundLayer, kitLookup } from './footprint';
import { stackedPlacements, structureTop } from './village/contract';
import {
  Cell,
  Occupant,
  PlacementBox,
  PlacementGeometry,
  PlacementTerrain,
  Point,
  StampCatalog,
  SupportColumn,
  WorldSpatialBins,
  Xz,
  cellsFor,
  civilInterval,
  columnLevel,
  epsilon,
  measureFixture,
  placementBounds,
  placementCenter,
  placementError,
  placementLocalOffset,
  placementPartBox,
  placementWorldDirection,
  placementWorldPoint,
  placementsOverlap,
  scaleGeometry,
} from './footprint';

const civilBox = (x: number, y: number, z: number): PlacementBox => ({
  position: [x + 0.5, y, z + 0.5],
  facingDeg: 0,
  footprint: [1, 1],
});

interface Support {
  readonly box: PlacementBox;
  readonly top: number;
  readonly alias: string;
}

interface Building {
  readonly placement: WorldCompiledPlacement;
  readonly structureRef: WorldStructureRef;
}

const edge = 1e-7;

const wallContact = (entry: Building, [x, y, z]: Point, [dx, , dz]: Point): boolean => {
  const grid = entry.structureRef.grid;
  const [u, v] = placementLocalOffset(entry.placement, x, z);
  const [w, d] = entry.placement.footprint;
  const [ox, , oz] = grid ? structureFrameOffset(grid) : ([-w / 2, 0, -d / 2] as const);
  const atFace = (a: number) => Math.abs(a - Math.round(a)) < edge;
  if (!atFace(u - ox) && !atFace(v - oz)) return false;
  return (
    buildingAt(entry, x + dx * edge, y, z + dz * edge) === 'solid' &&
    buildingAt(entry, x - dx * edge, y, z - dz * edge) === 'open'
  );
};

interface Interval {
  readonly bottom: number;
  readonly top: number;
  readonly rise?: number;
}

/** Project a square column onto the span axis and clip it to the endpoints. */
const sliceInterval = (
  box: PlacementBox,
  interval: Interval,
  x: number,
  z: number,
  step: number,
) => {
  const { bottom, top, rise } = interval;
  if (!rise) return interval;
  const [mid] = placementLocalOffset(box, x, z);
  const [dx, , dz] = placementWorldDirection(box, [1, 0, 0]);
  const reach = ((Math.abs(dx) + Math.abs(dz)) * step) / 2;
  const delta = (u: number) => rise * Math.max(-0.5, Math.min(0.5, u / box.footprint[0]));
  const a = delta(mid - reach),
    b = delta(mid + reach);
  return {
    bottom: bottom + Math.abs(rise) / 2 + Math.min(a, b),
    top: top - Math.abs(rise) / 2 + Math.max(a, b),
  };
};

const overlapsHeight = ({ placement, structureRef }: Building, bottom: number, top: number) => {
  const base = placement.position[1];
  return top > base && bottom < base + structureRef.size[1];
};

const columnIntersects = (
  entry: Building,
  box: PlacementBox,
  x: number,
  z: number,
  interval: Interval,
) => {
  const at = placementWorldPoint(entry.placement, [x, 0, z]);
  if (!placementsOverlap(box, { position: at, footprint: [1, 1], facingDeg: 0 })) return false;
  const { bottom, top } = sliceInterval(box, interval, at[0], at[2], 1);
  if (!entry.structureRef.grid) return overlapsHeight(entry, bottom, top);
  for (let y = Math.floor(bottom); y < top - edge; y++) {
    if (buildingAt(entry, at[0], y + 0.5, at[2]) !== 'open') return true;
  }
  return false;
};

const intersects = (entry: Building, box: PlacementBox, bottom: number, top: number, rise = 0) => {
  const { placement, structureRef } = entry;
  if (!placementsOverlap(placement, box)) return false;
  const grid = structureRef.grid;
  if (!grid && !rise) return overlapsHeight(entry, bottom, top);
  const [w, , d] = (grid ?? structureRef).size;
  const [ox, , oz] = grid ? structureFrameOffset(grid) : ([-w / 2, 0, -d / 2] as const);
  const interval = { bottom, top, rise };
  const [lx, lz] = placementLocalOffset(placement, box.position[0], box.position[2]);
  const local = placementBounds({
    ...box,
    position: [lx, 0, lz],
    facingDeg: box.facingDeg - placement.facingDeg,
  });
  for (let z = Math.max(0, Math.floor(local.minZ - oz)); z < Math.min(d, local.maxZ - oz); z++) {
    for (let x = Math.max(0, Math.floor(local.minX - ox)); x < Math.min(w, local.maxX - ox); x++) {
      if (columnIntersects(entry, box, x + ox + 0.5, z + oz + 0.5, interval)) return true;
    }
  }
  return false;
};

const structuresOverlap = (a: Building, b: Building): boolean => {
  if (!placementsOverlap(a.placement, b.placement)) return false;
  const base = (e: Building) => e.placement.position[1] + (e.structureRef.grid?.originY ?? 0);
  const top = (e: Building) => base(e) + (e.structureRef.grid ?? e.structureRef).size[1];
  if (base(a) >= top(b) || base(b) >= top(a)) return false;
  const grid = a.structureRef.grid;
  if (!grid) return intersects(b, a.placement, base(a), top(a));
  return measureFixture(grid).parts!.some((part) => {
    const position = placementWorldPoint(a.placement, part.center);
    return intersects(
      b,
      { position, facingDeg: a.placement.facingDeg, footprint: part.footprint },
      position[1],
      position[1] + part.height,
    );
  });
};

/** Static structures keep their sparse voxel grids. Only the intersecting patch is inspected. */
class PlacementSolids {
  private readonly buildings = new WorldSpatialBins<Building>(16);
  private readonly supports = new WorldSpatialBins<Support>(16);

  add(
    placement: WorldCompiledPlacement,
    structureRef: WorldStructureRef,
    columns: Iterable<SupportColumn> = [],
  ) {
    const entry = { placement, structureRef };
    const bounds = placementBounds(placement);
    const conflict = this.buildings.findFirst(bounds, (b) => structuresOverlap(entry, b));
    if (conflict) return conflict.placement.alias;
    // A raised kit can clear a lower neighbour while its mandatory masonry cuts through it.
    // Check both placement orders before publishing any part of this candidate.
    const prior = this.supports.findFirst(bounds, ({ box, top }) =>
      intersects(entry, box, box.position[1], top),
    );
    if (prior) return prior.alias;
    const pending: Support[] = [];
    const top = placement.position[1];
    for (const { x, z, height } of columns) {
      if (height >= top) continue;
      const box = civilBox(x, height, z);
      const obstacle = this.conflict(box, height, top);
      if (obstacle) return obstacle;
      pending.push({ box, top, alias: placement.alias });
    }
    for (const support of pending) this.supports.add(placementBounds(support.box), support);
    this.buildings.add(bounds, entry);
    return null;
  }
  supportsLevel(placement: WorldCompiledPlacement, ref: WorldStructureRef) {
    const grid = ref.grid;
    if (!grid) return true;
    const shape = measureFixture(grid);
    if (shape.pivot[1] !== 0) return false;
    return shape.parts!.every((part) => {
      if (part.center[1] !== 0) return true;
      const [x, y, z] = placementWorldPoint(placement, part.center);
      return this.buildings.queryRadius(x, z, 1).some((b) => {
        if (!b.structureRef.grid)
          return (
            b.placement.position[1] + b.structureRef.size[1] === y &&
            placementsOverlap(b.placement, { position: [x, y, z], footprint: [1, 1], facingDeg: 0 })
          );
        return buildingAt(b, x, y - 0.5, z) === 'solid';
      });
    });
  }
  supportsBack(box: PlacementBox, hi: number) {
    if (box.facingDeg % 90 !== 0) return false;
    const inward = placementWorldDirection(box, [0, 0, -1]);
    const [width, depth] = box.footprint;
    const point = (x: number) => placementWorldPoint(box, [x, hi - 1e-8, -depth / 2]);
    const entry = this.wall(point(0), inward);
    if (!entry) return false;
    const [x, , z] = point(0);
    const [u, v] = placementLocalOffset(entry, x, z);
    const across =
      box.facingDeg % 180 === entry.facingDeg % 180
        ? u + entry.footprint[0] / 2
        : v + entry.footprint[1] / 2;
    if (Math.abs(across - Math.floor(across) - 0.5) > edge) return false;
    const limit = Math.ceil((width - 1) / 2 - edge);
    for (let i = 1; i <= limit; i++) {
      const offset = Math.min(i, width / 2 - edge);
      if (this.wall(point(offset), inward) !== entry || this.wall(point(-offset), inward) !== entry)
        return false;
    }
    return true;
  }
  wall(point: Point, inward: Point) {
    return this.buildings
      .queryRadius(point[0], point[2], 1)
      .find((b) => wallContact(b, point, inward))?.placement;
  }
  conflict(box: PlacementBox, bottom: number, top: number, rise = 0) {
    return this.buildings.findFirst(placementBounds(box), (b) =>
      intersects(b, box, bottom, top, rise),
    )?.placement.alias;
  }
}

/** The local origin denotes the centre of the anchor voxel, even on fractional world origins. */
export const planBlockStamp = (
  catalog: StampCatalog,
  asset: string,
  [x, groundY, z]: readonly [number, number, number],
  rotationY: number,
  grid: ColumnGrid,
  treeDesign?: string,
) => {
  const { step } = worldLod0ColumnGrid(grid);
  const index = (v: number) => columnAddress(grid, v, step) - columnAddress(grid, 0, step);
  const [bx, bz] = [index(x), index(z)];
  const tree = planTreeStamp(catalog, asset, bx, bz, treeDesign);
  const stamp: TreeStampPlan | NaturalStampPlan | null =
    tree ?? planNaturalStamp(catalog, asset, bx, bz, rotationY);
  return stamp ? { asset, stamp, tree, x, z, groundY } : null;
};

export class PlacementResolver {
  readonly solids = new PlacementSolids();
  private readonly occupied = new Map<number, Occupant[]>();
  private readonly step: number;
  private readonly width: number;

  constructor(
    readonly terrain: PlacementTerrain,
    private readonly catalog?: StampCatalog,
  ) {
    this.step = worldLod0ColumnGrid(terrain).step;
    this.width = Math.round(terrain.size / this.step);
  }

  /** Index the final masonry before resolving dressing or scatter. Exposed edges of
   * stairs also need clearance, so reserve the complete horizontal cell. */
  addCivil(blocks: readonly WorldZ3VoxelBlock[] = []) {
    const issues: string[] = [];
    const civilBlocks: WorldZ3VoxelBlock[] = [];
    for (const b of blocks) {
      const box = civilBox(b.x, b.y, b.z);
      const [bottom, top] = civilInterval(b);
      const source = b.kind + '/' + b.ownerId;
      const conflict = this.solids.conflict(box, bottom, top);
      if (conflict) {
        issues.push(this.failure(source, box.position, 'intrudes into ' + conflict));
        continue;
      }
      civilBlocks.push(b);
      for (const cell of cellsFor(this.terrain, box)) {
        if (!this.inside(cell)) continue;
        if (top <= this.level(cell)) continue;
        this.publish([[cell.z * this.width + cell.x, { box, bottom, top, source, anchors: [] }]]);
      }
    }
    return { issues, civilBlocks };
  }

  reserveStructure(
    p: WorldCompiledPlacement,
    ref: WorldStructureRef | undefined,
    padElevation?: number,
    supports?: Iterable<SupportColumn>,
  ): string | null {
    const source = p.settlement + '.' + p.alias;
    const error = this.frameViolation(source, p, padElevation);
    if (error) return error;
    const cell = this.address(p.position);
    if (padElevation !== undefined && p.position[1] !== padElevation)
      return placementError(source, cell, 'detached building pad');
    if (!ref) return placementError(source, cell, 'missing structure ' + p.structure);
    const [w, , d] = (ref.grid ?? ref).size;
    if (w !== p.footprint[0] || d !== p.footprint[1])
      return placementError(source, cell, 'structure footprint mismatch');
    if (ref.grid && padElevation !== undefined) {
      const start = groundLayer(ref.grid) * w * d;
      if (start < 0 || !ref.grid.voxels.subarray(start, start + w * d).some((v) => v > 0))
        return placementError(source, cell, 'no solid contact at building pad');
    } else if (ref.grid && !ref.grid.voxels.some((v) => v > 0))
      return placementError(source, cell, 'empty structure grid');
    const conflict = this.solids.add(p, ref, supports);
    return conflict ? placementError(source, cell, 'intrudes into ' + conflict) : null;
  }

  frameViolation(source: string, box: PlacementBox, padElevation?: number): string | null {
    const [x, y, z] = box.position;
    const cell = this.address(box.position);
    const [cx, cz] = placementCenter(this.terrain, [x, z], box.footprint, box.facingDeg);
    if (
      ![x, z, ...box.footprint].every(Number.isFinite) ||
      !Number.isInteger(y) ||
      Math.abs(x - cx) > epsilon ||
      Math.abs(z - cz) > epsilon ||
      box.facingDeg % 90 !== 0
    )
      return placementError(source, cell, 'off-grid structure frame');
    if (
      padElevation !== undefined &&
      padClearanceDelta(this.terrain, { ...box, padElevation }) !== 0
    )
      return placementError(source, cell, 'unsupported building pad');
    return null;
  }

  /** Integer displacements with exactly the requested radius, including diagonal pairs. */
  ringOffsets(radius: number): readonly Xz[] {
    const units = radius / this.step;
    const limit = Math.min(this.width - 1, Math.floor(units + epsilon));
    const offsets: Xz[] = [];
    for (let dx = -limit; dx <= limit; dx++) {
      const dz = Math.round(Math.sqrt(Math.max(0, units * units - dx * dx)));
      if (dz > limit || Math.abs(Math.hypot(dx, dz) * this.step - radius) > epsilon) continue;
      offsets.push([dx * this.step, dz * this.step]);
      if (dz) offsets.push([dx * this.step, -dz * this.step]);
    }
    return offsets;
  }

  private level({ x, z }: Cell): number {
    const coord = (i: number) => columnCoordinate(this.terrain, i, this.step);
    return columnLevel(this.terrain, coord(x), coord(z));
  }

  ground(at: Xz, facingDeg: number, geometry: PlacementGeometry): PlacementBox {
    const [x, z] = placementCenter(this.terrain, at, geometry.footprint, facingDeg);
    return this.atContact([x, z], facingDeg, geometry);
  }

  atContact(
    [x, z]: Xz,
    facingDeg: number,
    geometry: PlacementGeometry,
    explicitY?: number,
  ): PlacementBox {
    const [dx, dy, dz] = placementWorldDirection({ facingDeg }, geometry.pivot);
    if (explicitY !== undefined)
      return {
        position: [x - dx, explicitY - dy, z - dz],
        facingDeg,
        footprint: geometry.footprint,
      };
    return this.seat([x - dx, z - dz], facingDeg, geometry);
  }

  seat([x, z]: Xz, facingDeg: number, geometry: PlacementGeometry): PlacementBox {
    const { footprint, pivot } = geometry;

    const [dx, dy, dz] = placementWorldDirection({ facingDeg }, pivot);
    const position: Point = [x + dx, 0, z + dz];
    const contact = geometry.parts?.find((p) => p.center[1] === dy);
    const base = contact
      ? placementPartBox({ position: [x, 0, z], facingDeg }, contact)
      : { position, facingDeg, footprint };
    const first = cellsFor(this.terrain, base).next().value;
    const y = first ? this.level(first) : NaN;
    return { position: [x, y - dy, z], facingDeg, footprint };
  }

  private inside({ x, z }: Cell) {
    return x >= 0 && z >= 0 && x < this.width && z < this.width;
  }

  private check(cell: Cell, claim: Occupant, ground: boolean): string | null {
    const { x, z } = cell;
    if (!this.inside(cell)) return 'missing support column';
    const y = this.level(cell);
    if (!Number.isFinite(y)) return 'missing column height';
    if (y > claim.bottom + epsilon) return 'buried below column top ' + y;
    if (ground && y < claim.bottom - epsilon) return 'floating above column top ' + y;
    const conflict = this.occupied
      .get(z * this.width + x)
      ?.find(
        (o) =>
          o.bottom < claim.top - epsilon &&
          o.top > claim.bottom + epsilon &&
          !this.atJoint(claim, o, cell),
      );
    return conflict ? 'occupied by ' + conflict.source : null;
  }

  private atJoint(claim: Occupant, other: Occupant, cell: Cell) {
    return claim.anchors.some((a) => {
      // An anchor on a column boundary touches both adjacent cells.
      const [x, , z] = (a.owner ?? a.box).position;
      const gap = (i: number, v: number) =>
        Math.max(0, Math.abs(columnCoordinate(this.terrain, i, this.step) - v) - this.step / 2);
      const distance = Math.hypot(gap(cell.x, x), gap(cell.z, z));
      if (a === other) return distance <= epsilon;
      if (!other.anchors.includes(a)) return false;
      // Diverging spans also share the width of the joint at a bend.
      const reach = (claim.box.footprint[1] + other.box.footprint[1]) / 2;
      if (distance > reach + epsilon) return false;
      const direction = (o: Occupant) => [o.box.position[0] - x, o.box.position[2] - z] as const;
      const [u, v] = direction(claim),
        [r, s] = direction(other);
      return u * r + v * s <= epsilon;
    });
  }
  private slice(claim: Occupant, cell: Cell) {
    if (!claim.rise) return claim;
    const coord = (i: number) => columnCoordinate(this.terrain, i, this.step);
    return {
      ...claim,
      ...sliceInterval(claim.box, claim, coord(cell.x), coord(cell.z), this.step),
    };
  }
  reserveAsset(
    source: string,
    asset: string,
    pose: Pick<PlacementBox, 'position' | 'facingDeg'> & { treeDesign?: string },
    geometry: PlacementGeometry,
    scale: number,
  ): string | null {
    const stamp =
      this.catalog &&
      planBlockStamp(
        this.catalog,
        asset,
        pose.position,
        (pose.facingDeg * Math.PI) / 180,
        this.terrain,
        pose.treeDesign,
      );
    if (!stamp) return this.reserveGround(source, pose, geometry);
    if (!Number.isFinite(pose.facingDeg))
      return placementError(source, this.address(pose.position), 'invalid orientation');
    if (scale !== 1)
      return placementError(source, this.address(pose.position), 'block stamp requires unit scale');
    return this.reserveGround(
      source,
      { position: pose.position, facingDeg: 0 },
      stampGeometry(stamp.stamp),
    );
  }

  /** Validate every cell before publishing any part of a reservation. */
  reserveGround(
    source: string,
    pose: Pick<PlacementBox, 'position' | 'facingDeg'>,
    geometry: PlacementGeometry,
  ): string | null {
    const { position, facingDeg } = pose;
    const { footprint, pivot, height } = geometry;
    const [dx, dy, dz] = placementWorldDirection(pose, pivot);
    const [x, y, z] = [position[0] + dx, position[1] + dy, position[2] + dz];
    const cell = {
      x: columnAddress(this.terrain, x, this.step),
      z: columnAddress(this.terrain, z, this.step),
    };
    if (
      ![x, y, z, facingDeg, height, ...footprint].every(Number.isFinite) ||
      Math.min(height, ...footprint) <= 0
    )
      return placementError(source, cell, 'invalid geometry or transform');
    const [cx, cz] = placementCenter(this.terrain, [x, z], footprint, facingDeg);
    if (Math.abs(cx - x) > epsilon || Math.abs(cz - z) > epsilon)
      return placementError(source, cell, 'off-grid base');
    if (geometry.parts)
      return this.reserveParts(source, pose, geometry.parts, dy, geometry.clearance);
    const box: PlacementBox = { position: [x, y, z], footprint, facingDeg };
    return this.commit(box, { source, bottom: y, top: y + height, box, anchors: [] }, true);
  }

  failure(source: string, point: Point, reason: string) {
    return placementError(source, this.address(point), reason);
  }

  private address([x, , z]: Point): Cell {
    return {
      x: columnAddress(this.terrain, x, this.step),
      z: columnAddress(this.terrain, z, this.step),
    };
  }

  private anchor(point: Point, level: number) {
    const { x, z } = this.address(point);
    return this.occupied.get(z * this.width + x)?.find((o) => {
      const [ax, ay, az] = (o.owner ?? o.box).position;
      return (
        Math.hypot(ax - point[0], az - point[2]) < epsilon &&
        Math.abs(ay - level) < epsilon &&
        o.bottom <= point[1] &&
        o.top >= point[1]
      );
    });
  }

  private spanAnchors(box: PlacementBox, hi: number, rise: number) {
    const anchors: Occupant[] = [];
    const endpoint = (sign: number) => {
      const level = box.position[1] + (sign * rise) / 2;
      const point = placementWorldPoint(box, [
        (sign * box.footprint[0]) / 2,
        hi + (sign * rise) / 2,
        0,
      ]);
      const anchor = this.anchor(point, level);
      if (anchor) {
        anchors.push(anchor);
        return anchor;
      }
      return this.solids.wall(point, placementWorldDirection(box, [sign, 0, 0]));
    };
    const a = endpoint(-1),
      b = endpoint(1);
    return a && b && a !== b ? anchors : null;
  }

  reserveMount(
    source: string,
    box: PlacementBox,
    [lo, hi]: Xz,
    rise: number,
    span: boolean,
  ): string | null {
    const cell = this.address(box.position);
    const bottom = box.position[1] + lo - Math.abs(rise) / 2;
    const top = box.position[1] + hi + Math.abs(rise) / 2;
    if (
      ![...box.position, box.facingDeg, ...box.footprint, bottom, top].every(Number.isFinite) ||
      Math.min(...box.footprint, hi - lo) <= 0
    )
      return placementError(source, cell, 'invalid mount geometry');
    const anchors = span ? this.spanAnchors(box, hi, rise) : [];
    if (!anchors) return placementError(source, cell, 'unanchored span');
    if (!span) {
      if (!this.solids.supportsBack(box, hi))
        return placementError(source, cell, 'off supporting face');
    }
    return this.commit(box, { source, bottom, top, box, anchors, rise }, false);
  }

  private reserveParts(
    source: string,
    pose: Pick<PlacementBox, 'position' | 'facingDeg'>,
    parts: NonNullable<PlacementGeometry['parts']>,
    base: number,
    clearance = 0,
  ): string | null {
    const pending: [number, Occupant][] = [];
    let supported = false;
    const owner = { ...pose, footprint: [1, 1] as const };
    for (const part of parts) {
      const box = placementPartBox(pose, part);
      const bottom = box.position[1];
      const claim = { box, owner, bottom, top: bottom + part.height, anchors: [], source };
      const ground = part.center[1] === base;
      supported ||= ground;
      // Check support only under actual contact cells, then reserve the full margin.
      if (clearance && ground) {
        const unsupported = this.stage(box, claim, true, []);
        if (unsupported) return unsupported;
      }
      const [w, d] = box.footprint;
      const area = clearance
        ? { ...box, footprint: [w + 2 * clearance, d + 2 * clearance] as const }
        : box;
      const error = this.stage(area, claim, ground && !clearance, pending);
      if (error) return error;
    }
    if (!supported) return placementError(source, this.address(pose.position), 'empty support');
    return this.publish(pending);
  }

  private commit(box: PlacementBox, claim: Occupant, ground: boolean): string | null {
    const pending: [number, Occupant][] = [];
    return this.stage(box, claim, ground, pending) ?? this.publish(pending);
  }

  private stage(
    box: PlacementBox,
    claim: Occupant,
    ground: boolean,
    pending: [number, Occupant][],
  ): string | null {
    const obstacle = this.solids.conflict(box, claim.bottom, claim.top, claim.rise);
    if (obstacle)
      return placementError(claim.source, this.address(box.position), 'intrudes into ' + obstacle);
    const before = pending.length;
    for (const cell of cellsFor(this.terrain, box)) {
      const local = this.slice(claim, cell);
      const reason = this.check(cell, local, ground);
      if (reason) return placementError(claim.source, cell, reason);
      pending.push([cell.z * this.width + cell.x, local]);
    }
    return pending.length === before
      ? placementError(claim.source, this.address(box.position), 'empty support')
      : null;
  }

  private publish(pending: readonly [number, Occupant][]): null {
    for (const [key, claim] of pending) {
      const row = this.occupied.get(key) ?? [];
      row.push(claim);
      this.occupied.set(key, row);
    }
    return null;
  }
}

/** Check every LOD0 column intersecting the finished pad, including chunk seams. */
export const padClearanceDelta = (
  terrain: PlacementTerrain,
  p: PlacementBox & { readonly padElevation: number },
) => {
  const { step } = worldLod0ColumnGrid(terrain);
  let delta = 0;
  for (const { x, z } of cellsFor(terrain, p)) {
    if (x < 0 || z < 0 || x >= terrain.size / step || z >= terrain.size / step) return Infinity;
    const y = columnLevel(
      terrain,
      columnCoordinate(terrain, x, step),
      columnCoordinate(terrain, z, step),
    );
    delta = Math.max(delta, Math.abs(y - p.padElevation));
  }
  return delta;
};

/** Ground envelope in world metres, expressed relative to the local mount. */
export const groundGeometry = (
  fixtures: FixtureCatalog,
  asset: string,
  scale: number,
): PlacementGeometry => {
  const spec = fixtureSpecOf(fixtures, asset);
  if (spec?.geometry) return scaleGeometry(spec.geometry, scale);
  const [w, d] = spec?.half ?? [0.5, 0.5];
  return {
    footprint: [2 * w * scale, 2 * d * scale],
    pivot: [0, 0, 0],
    height: (spec?.structure?.heightM ?? spec?.solidM ?? 1) * scale,
  };
};

const missingSupport = (
  resolver: PlacementResolver,
  k: WorldKitStamp,
  id: string,
  blocks: ReadonlySet<string>,
) =>
  Array.from(kitColumns(resolver.terrain, k)).find(({ x, z, height }) => {
    for (let y = height; y < k.position[1]; y++)
      if (!blocks.has([id, x, y, z].join(':'))) return true;
    return false;
  });

const verifyFoundations = (resolver: PlacementResolver, world: WorldProduct, issues: string[]) => {
  const blocks = new Set(
    world.civilBlocks
      ?.filter((b) => b.kind === 'foundation' && b.shape === 'full')
      .map((b) => [b.ownerId, b.x, b.y, b.z].join(':')),
  );
  for (const s of world.settlements) {
    for (const [i, k] of (s.village?.fortification?.kit ?? []).entries()) {
      const id = s.name + '/fort/' + i;
      if (k.position[1] !== kitLevel(resolver.terrain, k)) {
        issues.push(resolver.failure(id, k.position, 'detached fort base'));
        continue;
      }
      const missing = missingSupport(resolver, k, id, blocks);
      if (missing)
        issues.push(
          resolver.failure(id, [missing.x, missing.height, missing.z], 'missing foundation'),
        );
    }
  }
};

const verifyBridgeEnds = (b: WorldProduct['bridges'][number]) => {
  if (
    !b.spanEndpoints ||
    b.deckEnds.some((y) => y !== b.deckY) ||
    b.position[1] !== b.deckY ||
    b.spanEndpoints.some((end, i) =>
      end.some(
        (v, j) => v !== b.position[j * 2]! + (2 * i - 1) * b.direction[j]! * Math.floor(b.span / 2),
      ),
    )
  )
    throw new Error('detached bridge endpoint');
};

const checkKit = (
  resolver: PlacementResolver,
  issues: string[],
  owner: string,
  stamps: readonly WorldKitStamp[] | undefined,
  expected: readonly Omit<WorldKitStamp, 'footprint'>[],
  origin: WorldKitStamp['position'],
) => {
  const problem = expected.find((p, i) => {
    const k = stamps?.[i];
    return (
      !k ||
      k.structure !== p.structure ||
      k.facingDeg !== p.facingDeg ||
      p.position.some((v, j) => v !== k.position[j])
    );
  });
  if (problem || expected.length !== (stamps?.length ?? 0))
    issues.push(resolver.failure(owner, problem?.position ?? origin, 'detached kit stamp'));
};

const verifyKits = (resolver: PlacementResolver, world: WorldProduct, issues: string[]) => {
  const lookup = kitLookup(new Map(Object.entries(world.structures ?? {})), (alias) => {
    throw new Error('missing kit ' + alias);
  });
  for (const b of world.bridges) {
    try {
      verifyBridgeEnds(b);
      const [plan] = attachBridgeKits(
        [b],
        world.stampKits,
        resolver.terrain,
        lookup,
        (_, reason) => {
          throw new Error(reason);
        },
      );
      checkKit(resolver, issues, b.name, b.kit, plan!.kit!, b.position);
    } catch (error) {
      issues.push(resolver.failure(b.name, b.position, String(error)));
    }
  }
  for (const s of world.settlements) {
    const fort = s.village?.fortification;
    if (!fort) continue;
    try {
      const pieces = [...fort.gatehouses, ...fort.towers].map((part) => {
        const { ref, facingDeg } = fortKit(part, lookup, world.stampKits.fort);
        return {
          structure: ref.id,
          facingDeg,
          position: [part.pos[0], part.baseY, part.pos[1]] as const,
        };
      });
      checkKit(resolver, issues, s.name, fort.kit, pieces, pieces[0]?.position ?? [0, 0, 0]);
    } catch (error) {
      issues.push(resolver.failure(s.name, [0, 0, 0], String(error)));
    }
  }
};

const indexKit = (
  resolver: PlacementResolver,
  structures: Readonly<Record<string, WorldStructureRef>>,
  issues: string[],
  owner: string,
  stamps: readonly WorldKitStamp[] = [],
) => {
  for (const [i, k] of stamps.entries()) {
    const alias = owner + '/' + k.structure + '/' + i;
    const problem = resolver.reserveStructure(
      { ...k, alias, settlement: owner, padElevation: k.position[1], maxClearanceDelta: 0 },
      structures[k.structure],
    );
    if (problem) issues.push(problem);
  }
};

const indexBuilding = (
  resolver: PlacementResolver,
  structures: Readonly<Record<string, WorldStructureRef>>,
  p: WorldCompiledSettlement['placements'][number],
) => {
  const frame = p.stack?.frame;
  if (
    frame &&
    (!p.stack?.levels.length ||
      Math.abs(frame.offsetX) * 2 + frame.footprint[0] > p.footprint[0] ||
      frame.footprint[1] !== p.footprint[1])
  )
    return resolver.failure(p.alias, p.position, 'invalid stack frame');
  let base = p.padElevation;
  for (const level of stackedPlacements([p])) {
    if (level !== p && level.position[1] !== base)
      return resolver.failure(level.alias, level.position, 'detached stack level');
    const ref = structures[level.structure];
    if (level !== p && ref && !resolver.solids.supportsLevel(level, ref))
      return resolver.failure(level.alias, level.position, 'unsupported stack contact');
    const reason = resolver.reserveStructure(level, ref, level === p ? p.padElevation : undefined);
    if (reason) return reason;
    base += structureTop(ref!);
  }
  return null;
};

export const addStructures = (
  resolver: PlacementResolver,
  settlements: readonly WorldCompiledSettlement[],
  structures: Readonly<Record<string, WorldStructureRef>>,
  bridges: WorldProduct['bridges'],
) => {
  const issues: string[] = [];
  for (const bridge of bridges) indexKit(resolver, structures, issues, bridge.name, bridge.kit);
  for (const s of settlements) {
    indexKit(resolver, structures, issues, s.name, s.village?.fortification?.kit);
    for (const p of s.placements) {
      const reason = indexBuilding(resolver, structures, p);
      if (reason) issues.push(reason);
    }
  }
  return issues;
};

export const mountOffset = (geometry: PlacementGeometry, facingDeg: number, stretchX = 1) => {
  const [x, , z] = geometry.pivot;
  return placementWorldDirection({ facingDeg }, [x * stretchX, 0, z]);
};

export const reserveFixture = (
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
  p: Pick<WorldVillageProp, 'asset' | 'position' | 'scale' | 'facingDeg' | 'riseY' | 'stretchX'>,
  id: string,
) => {
  const spec = fixtureSpecOf(fixtures, p.asset);
  const geometry = groundGeometry(fixtures, p.asset, p.scale);
  if (!spec?.hangs) {
    if (p.stretchX !== undefined || p.riseY !== undefined)
      return resolver.failure(id, p.position, 'unsupported ground transform');
    return resolver.reserveAsset(id, p.asset, p, geometry, p.scale);
  }
  const [lo, hi] = spec.mountHeightM ?? [0, 0];
  const [w, d] = geometry.footprint;
  const [dx, , dz] = mountOffset(geometry, p.facingDeg, p.stretchX);
  const [x, y, z] = p.position;
  return resolver.reserveMount(
    id,
    { ...p, position: [x + dx, y, z + dz], footprint: [w * (p.stretchX ?? 1), d] },
    [lo * p.scale, hi * p.scale],
    p.riseY ?? 0,
    p.stretchX !== undefined,
  );
};

export const reservePoi = (
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
  poi: WorldCompiledPoi,
) => reserveFixture(resolver, fixtures, poi, poi.name);

export const reserveScatter = (
  resolver: PlacementResolver,
  fixtures: FixtureCatalog,
  p: WorldScatterInstance,
) => {
  if (fixtureSpecOf(fixtures, p.asset)?.hangs)
    return resolver.failure(
      p.scatterName,
      p.position,
      'ground scatter requires a freestanding asset',
    );
  const pose = { position: p.position, facingDeg: (p.rotationY * 180) / Math.PI };
  return resolver.reserveAsset(
    p.scatterName,
    p.asset,
    pose,
    groundGeometry(fixtures, p.asset, p.scale),
    p.scale,
  );
};

export const placementViolations = (world: WorldProduct): string[] => {
  const resolver = new PlacementResolver(world.heightfield, world);
  const issues = addStructures(resolver, world.settlements, world.structures ?? {}, world.bridges);
  verifyKits(resolver, world, issues);
  verifyFoundations(resolver, world, issues);
  resolver.addCivil(world.civilBlocks).issues.forEach((issue) => issues.push(issue));
  const check = (reason: string | null) => {
    if (reason) issues.push(reason);
  };
  for (const poi of world.pois) check(reservePoi(resolver, world.fixtures, poi));
  for (const settlement of world.settlements) {
    for (const p of settlement.village?.props ?? []) {
      check(reserveFixture(resolver, world.fixtures, p, p.id));
    }
  }
  for (const p of world.scatters) check(reserveScatter(resolver, world.fixtures, p));
  return issues;
};
