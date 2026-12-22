import type { WorldCompiledPlacement, WorldStructureRef, WorldZ3VoxelBlock } from './contract';
import { stampGeometry } from './stampShape';
import { resolveBlockStamp, type StampCatalog } from './worldTreePlan';
import { groundLayer } from './village/shell';
import { StreetOccupancy } from './streetOccupancy';
import { sliceInterval, civilBox, PlacementSolids, type SupportColumn } from './placementSolids';
import type { PlacementGeometry } from './placementShape';
import {
  columnAddress,
  columnCoordinate,
  worldLod0ColumnGrid,
  type ColumnGrid,
} from './columnGrid';
import { columnGridIndex, columnTopHeight, type ColumnTerrain } from './columnTop';
import {
  placementPartBox,
  placementWorldPoint,
  placementBounds,
  placementsOverlap,
  placementWorldDirection,
  type PlacementBox,
} from './footprint';

type Xz = readonly [number, number];
type Point = PlacementBox['position'];
export type PlacementTerrain = ColumnGrid & ColumnTerrain;
type Cell = Readonly<{ x: number; z: number }>;

interface Occupant {
  readonly box: PlacementBox;
  readonly anchors: readonly Occupant[];
  readonly owner?: PlacementBox;
  readonly rise?: number;
  readonly source: string;
  readonly bottom: number;
  readonly top: number;
}

const epsilon = 1e-8;

export const columnLevel = (terrain: PlacementTerrain, x: number, z: number): number => {
  const idx = columnGridIndex(terrain, x, z);
  return columnTopHeight(terrain, idx, x, z) + 0;
};

/** Align the centre of the rotated support pattern, then restore the model origin. */
export const placementCenter = (grid: ColumnGrid, at: Xz, footprint: Xz, facingDeg: number): Xz => {
  const { step } = worldLod0ColumnGrid(grid);
  const b = placementBounds({ position: [0, 0, 0], footprint, facingDeg });
  const align = (v: number, extent: number) => {
    const count = Math.max(1, Math.ceil(extent / step - epsilon));
    const first = Math.round((v + grid.size / 2) / step - count / 2 + epsilon);
    return columnCoordinate(grid, first, step) + ((count - 1) * step) / 2;
  };
  return [align(at[0], b.maxX - b.minX), align(at[1], b.maxZ - b.minZ)];
};

export const cellsFor = function* (grid: ColumnGrid, box: PlacementBox): Generator<Cell> {
  const { step } = worldLod0ColumnGrid(grid);
  const b = placementBounds(box);
  const index = (value: number) => columnAddress(grid, value, step);
  const coord = (i: number) => columnCoordinate(grid, i, step);
  const cardinal = box.facingDeg % 90 === 0;
  const maxX = index(b.maxX - epsilon),
    maxZ = index(b.maxZ - epsilon);
  for (let z = index(b.minZ); z <= maxZ; z++) {
    for (let x = index(b.minX); x <= maxX; x++) {
      if (
        cardinal ||
        placementsOverlap(box, {
          position: [coord(x), 0, coord(z)],
          facingDeg: 0,
          footprint: [step, step],
        })
      )
        yield { x, z };
    }
  }
};

export const visitPlacementColumns = (
  grid: ColumnGrid,
  box: PlacementBox,
  visit: (x: number, y: number, z: number) => void,
) => {
  const { step } = worldLod0ColumnGrid(grid);
  for (const cell of cellsFor(grid, box)) {
    visit(
      columnCoordinate(grid, cell.x, step),
      box.position[1],
      columnCoordinate(grid, cell.z, step),
    );
  }
};

const placementError = (source: string, { x, z }: Cell, reason: string): string =>
  source + ' cell (' + x + ', ' + z + '): ' + reason;

const civilInterval = (b: WorldZ3VoxelBlock) =>
  [
    b.y + (b.shape === 'slab' && b.half === 'top' ? 0.5 : 0),
    b.y + (b.shape === 'slab' && b.half !== 'top' ? 0.5 : 1),
  ] as const;
export class PlacementResolver {
  readonly solids = new PlacementSolids();
  readonly streetOccupancy = new StreetOccupancy();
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
    const resolved = this.catalog
      ? resolveBlockStamp(
          this.catalog,
          asset,
          pose.position,
          (pose.facingDeg * Math.PI) / 180,
          this.terrain,
          pose.treeDesign,
        )
      : { kind: 'none' as const };
    if (resolved.kind === 'rejected')
      return placementError(source, this.address(pose.position), resolved.reason);
    if (resolved.kind === 'none') return this.reserveGround(source, pose, geometry);
    const stamp = resolved.entry;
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
