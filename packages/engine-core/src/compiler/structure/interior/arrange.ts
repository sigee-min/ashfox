import {
  propBoxRotation16,
  propCellRect,
  propFitsBounds,
  propFootprintCoords,
  orientLocalBox16,
} from './propFootprint';
import { moves, type openingSpace } from './opening';
import { DIRS4, OPPOSITE, failEval } from '../spatial';
import { isCellBlockedAt, propHeight, propSpanY, resolveZoneRect } from './occupancy';
import {
  type CellSpan,
  hashSeed01,
  type OccupiedMap,
  type ZoneFootprint,
  type StructuralOccupancy,
} from './shellTypes';
import { blockedAccessSides, type Item, profileAccessSides } from './facingSolver';
import { type CirculationSpine } from './circulation';
import {
  isGridAccessCell,
  isLowMount,
  isMounted,
  isPassable,
  mountIsBelowStepHeight,
  overlapsDoorway,
  propGridConflict,
} from './occupancy';
import type { Vec3 } from '../../../model/identity';
import { type CardinalFacing } from '../../../project/structure/contract';
import { tagMatcher } from '../../assets/tagQuery';
import {
  type InteriorPropSpec,
  type InteriorRoomInput,
  type InteriorStorySpec,
  type PlayableInteriorHook,
  STATION_HOOK,
  type StructureOpeningMeta,
  type StyleDna,
  type SubVoxelBoxIR,
} from '../contract';
import { packCellKey, type StructureCatalog } from '../tiles';
import { CLOCKWISE_FACING } from '../../../project/structure/facings';
import type { EvalState } from '../ops/evalState';

export const resolveArrangement = (
  state: EvalState,
  owner: string,
  spec: InteriorPropSpec,
  ref: string,
) => {
  const [alias, name, ...rest] = ref.split('.');
  const imp = name && state.units.get(owner)?.imports.find((i) => i.alias === alias);
  const file = imp ? state.relative(owner, imp.path) : owner;
  const record = state.units.get(file)?.records?.[imp ? name! : ref];
  if (rest.length || record?.schema !== 'arrangement')
    return failEval(owner, 'structure.unknown-arrangement', 'Unknown arrangement ' + ref);
  if (imp) state.usedImports.get(owner)?.add(imp.alias);
  if (!spec.profile || !tagMatcher(record.value.anchor.query)(spec.profile.tags))
    return failEval(owner, 'structure.invalid-anchor', spec.id + ' does not match ' + ref);
  return record.value;
};

const centered = (low: number, high: number, size: number, reversed = false) => {
  const midpoint = (low + high + 1 - size) / 2;
  return reversed ? Math.ceil(midpoint) : Math.floor(midpoint);
};

const beside = (
  r: ZoneFootprint,
  w: number,
  d: number,
  side: CardinalFacing,
  n: number,
  facing: CardinalFacing,
) => {
  // Half-cell ties go to the lower coordinate in the anchor's local frame.
  const x = centered(r.x0, r.x1, w, facing === 'south' || facing === 'east'),
    z = centered(r.z0, r.z1, d, facing === 'south' || facing === 'west');
  const offset = Math.ceil(n / 2) * (n % 2 ? 1 : -1);
  switch (side) {
    case 'north':
      return [x + offset * w, r.z0 - d] as const;
    case 'south':
      return [x + offset * w, r.z1 + 1] as const;
    case 'east':
      return [r.x1 + 1, z + offset * d] as const;
    case 'west':
      return [r.x0 - w, z + offset * d] as const;
  }
};

export const projectedSize = (spec: InteriorPropSpec, facing: CardinalFacing) => {
  const [w, d] = spec.size!;
  return facing === 'east' || facing === 'west' ? ([d, w] as const) : ([w, d] as const);
};

const atOpening = (
  child: InteriorPropSpec,
  opening: StructureOpeningMeta | undefined,
  owner: string,
): InteriorPropSpec => {
  if (!opening) return failEval(owner, 'structure.missing-opening', 'No opening for ' + child.id);
  const facing = OPPOSITE[opening.side];
  const [w, d] = projectedSize(child, facing);
  const [x, y, z] = opening.from;
  const [u, , v] = opening.to;
  const at = [centered(x, u, w), y, centered(z, v, d)] as const;
  return { ...child, at, facing, facing_explicit: true, at_explicit: true };
};

const stacked = (
  anchor: InteriorPropSpec,
  child: InteriorPropSpec,
  relation: 'above' | 'under',
  r: ZoneFootprint,
  owner: string,
): InteriorPropSpec => {
  const { facing } = anchor;
  const [w, d] = projectedSize(child, facing);
  const x = centered(r.x0, r.x1, w),
    z = centered(r.z0, r.z1, d);
  const member = { ...child, group_id: anchor.id, facing, facing_explicit: true };
  if (child.mount_on === 'ceiling') return { ...member, at: [x, child.at[1], z] };
  // Both poses translate together, so their footprint contact is invariant during search.
  const cells = propFootprintCoords(anchor, anchor.at[0], anchor.at[2], undefined, r);
  const support = new Set(cells.map((cell) => packCellKey(...cell)));
  if (!propFootprintCoords(member, x, z).some((cell) => support.has(packCellKey(...cell))))
    return failEval(owner, 'structure.interior-prop-unplaced', child.id + ' misses ' + anchor.id);
  const span = propSpanY(anchor);
  const y = relation === 'above' ? span.y1 : span.y0 - propHeight(child.profile);
  return { ...member, at: [x, y, z], group_support: true };
};

export const relativePlacement = (
  anchor: InteriorPropSpec,
  child: InteriorPropSpec,
  item: Item,
  index: number,
  openings: readonly StructureOpeningMeta[],
  owner: string,
  mirrored: boolean,
): InteriorPropSpec => {
  if (item.at === 'on_top') return child;
  if (item.at === 'along_wall') return { ...child, against: 'wall', facing_explicit: false };
  if (item.at === 'in_opening') return atOpening(child, openings[index], owner);
  const r = propCellRect(anchor);
  if (item.at === 'under' || item.at === 'above') return stacked(anchor, child, item.at, r, owner);
  const sides = item.at === 'beside' ? [1, 3] : [0, 2, 1, 3];
  const offset = sides[index % sides.length]!;
  const side =
    CLOCKWISE_FACING[
      (CLOCKWISE_FACING.indexOf(anchor.facing) + (mirrored ? 4 - offset : offset)) % 4
    ]!;
  const facing =
    item.facing === 'parallel' ? anchor.facing : item.facing === 'outward' ? side : OPPOSITE[side];
  const [w, d] = projectedSize(child, facing);
  const [x, z] = beside(r, w, d, side, Math.floor(index / sides.length), anchor.facing);
  return { ...child, group_id: anchor.id, at: [x, child.at[1], z], facing, facing_explicit: true };
};

interface StoryCompileResult {
  readonly boxes: readonly SubVoxelBoxIR[];
  readonly hooks: readonly PlayableInteriorHook[];
}

export const compileStoryVignette = (
  catalog: StructureCatalog,
  spec: InteriorStorySpec,
  styleDna: StyleDna,
  roomSeed: number,
  file = spec.id,
): StoryCompileResult => {
  const palette = catalog.style(styleDna.furn).furnishings;
  const mood = catalog.mood(styleDna.mood);
  const seed = spec.seed ?? roomSeed;
  const rotDeg = (hashSeed01(seed, `story:${spec.id}`) * 2 - 1) * 10 * styleDna.organic;
  const origin16: Vec3 = [spec.center_xz_16[0] - 8, spec.surface_y_16, spec.center_xz_16[1] - 8];
  const vignette = catalog.vignette(spec.kind, file);
  const rotation = propBoxRotation16([origin16[0] + 8, origin16[1], origin16[2] + 8], rotDeg);
  const boxes = vignette.parts.map(
    ({ name, from, to, role, surface, layer = 'opaque', glow, tint }, index): SubVoxelBoxIR => {
      const bounds = orientLocalBox16(from, to, origin16, 16, 16, spec.facing);
      const atBase = bounds.from_16[1] === origin16[1];
      const color = glow ? mood[glow] : tint;
      return {
        id: `${spec.id}:${name}:${index}`,
        ...bounds,
        collides: false,
        contactShade: atBase || vignette.contact_shade,
        lightSource: layer === 'emissive',
        tile_id: role ? palette[role] : surface!,
        layer,
        ...(color ? { color_tint: color } : {}),
        ...rotation,
        semantic_tag: `story:${spec.kind}`,
        fixture: 'story',
      };
    },
  );
  const worldPos: Vec3 = [
    spec.center_xz_16[0] / 16,
    spec.surface_y_16 / 16,
    spec.center_xz_16[1] / 16,
  ];
  const hooks: PlayableInteriorHook[] = [
    {
      kind: STATION_HOOK,
      id: `${spec.id}:station`,
      position: worldPos,
      facing: spec.facing,
      station_kind: spec.kind,
    },
  ];
  return { boxes, hooks };
};

interface FrontSpan extends CellSpan {
  readonly owner?: string;
  readonly inferred: boolean;
}

export type ReservationUndo = (() => void)[];

/** Bounded per-search reservation overlay over immutable StructuralOccupancy. */
export interface PlacementSearch {
  readonly openings: ReturnType<typeof openingSpace>;
  readonly room: InteriorRoomInput;
  readonly structure: StructuralOccupancy;
  readonly clearanceOverlay: OccupiedMap;
  readonly bodiesOverlay: OccupiedMap;
  readonly reservedFront: Map<number, FrontSpan[]>;
  readonly spine: CirculationSpine;
}

export interface PoseGeometry {
  readonly rect: ZoneFootprint;
  readonly coords: readonly (readonly [number, number])[];
  readonly cells: readonly number[];
  readonly span: CellSpan;
  readonly highMount: boolean;
}

const isClearanceBlocked = (search: PlacementSearch, key: number, span: CellSpan): boolean =>
  isCellBlockedAt(search.structure.solids, key, span) ||
  isCellBlockedAt(search.clearanceOverlay, key, span);

const isFrontBlockedAt = (
  map: ReadonlyMap<number, readonly FrontSpan[]>,
  k: number,
  span: CellSpan,
  owner: string | undefined,
  includeInferred: boolean,
): boolean =>
  (map.get(k) ?? []).some(
    (s) =>
      !(s.y1 <= span.y0 || s.y0 >= span.y1) &&
      (!owner || s.owner !== owner) &&
      (includeInferred || !s.inferred),
  );

const reserveSpan = <T extends CellSpan>(
  map: Map<number, T[]>,
  cell: number,
  span: T,
  undo: ReservationUndo | undefined,
): void => {
  const spans = map.get(cell) ?? [];
  const entry = { ...span };
  spans.push(entry);
  map.set(cell, spans);
  undo?.push(() => {
    spans.splice(spans.indexOf(entry), 1);
    if (!spans.length) map.delete(cell);
  });
};

export const reservePropGeometry = (
  spec: InteriorPropSpec,
  geom: PoseGeometry,
  search: PlacementSearch,
  undo?: ReservationUndo,
): void => {
  search.openings?.reserve(spec, undo);
  if (isPassable(spec)) return;
  for (const cell of geom.cells) {
    reserveSpan(search.bodiesOverlay, cell, geom.span, undo);
    if (!geom.highMount) reserveSpan(search.clearanceOverlay, cell, geom.span, undo);
  }
  if (geom.highMount || !spec.profile?.access.length) return;
  const frontSpan: FrontSpan = {
    ...geom.span,
    owner: spec.group_id,
    inferred: spec.facing_explicit === false,
  };
  for (const [x, z] of profileAccessSides(spec, geom.rect).flat()) {
    reserveSpan(search.reservedFront, packCellKey(x, z), frontSpan, undo);
  }
};

export const resolvePoseGeometry = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  structure: StructuralOccupancy,
): PoseGeometry => {
  const [x, , z] = spec.at;
  const rect = propCellRect(spec);
  const coords = propFootprintCoords(spec, x, z, bounds, rect);
  return {
    rect,
    coords,
    cells: coords.map(([cx, cz]) => packCellKey(cx, cz)),
    span: propSpanY(spec),
    highMount: isMounted(spec) && !isLowMount(structure, spec),
  };
};

const isCellFreeForProp = (
  search: PlacementSearch,
  cell: number,
  span: CellSpan,
  passable: boolean,
  highMount: boolean,
): boolean => {
  if (isCellBlockedAt(search.structure.stairClear, cell, span)) return false;
  if (passable) return true;
  if (!highMount && isClearanceBlocked(search, cell, span)) return false;
  return !isCellBlockedAt(search.bodiesOverlay, cell, span);
};

const legalPoseGeometry = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
): PoseGeometry | undefined => {
  const [x, , z] = spec.at;
  const rect = propCellRect(spec);
  if (!propFitsBounds(spec, x, z, bounds, rect)) return undefined;
  const coords = propFootprintCoords(spec, x, z, bounds, rect);
  const { structure } = search;
  if (propGridConflict(structure, spec, x, z, { rect, coords })) return undefined;
  const span = propSpanY(spec);
  if (overlapsDoorway(structure, spec, coords, span)) return undefined;
  const highMount = isMounted(spec) && !isLowMount(structure, spec);
  const passable = isPassable(spec);
  const cells = coords.map(([cx, cz]) => packCellKey(cx, cz));
  if (!cells.every((c) => isCellFreeForProp(search, c, span, passable, highMount)))
    return undefined;
  return { rect, coords, cells, span, highMount };
};

const reservationPenalty = (
  spec: InteriorPropSpec,
  geom: PoseGeometry,
  { structure, spine }: PlacementSearch,
): number => {
  if (mountIsBelowStepHeight(structure, spec, geom.span)) return 0;
  let penalty = 0;
  for (const cell of geom.cells) {
    if (!isPassable(spec) && isCellBlockedAt(spine.lockedMap, cell, geom.span)) penalty += 100000;
    if (spec.profile && isCellBlockedAt(structure.windowClear, cell, geom.span)) penalty += 100000;
  }
  return penalty;
};

const hasAdjacentOpenCell = (
  x: number,
  z: number,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  span: CellSpan,
): boolean => {
  const [ix, iz] = [Math.floor(x), Math.floor(z)];
  for (const [dx, dz] of DIRS4) {
    const [nx, nz] = [ix + dx, iz + dz];
    if (nx < bounds.x0 || nx > bounds.x1 || nz < bounds.z0 || nz > bounds.z1) continue;
    if (
      isGridAccessCell(search.structure, nx, nz, span.y0) &&
      !isClearanceBlocked(search, packCellKey(nx, nz), span)
    )
      return true;
  }
  return false;
};

const criticalPenalty = (
  spec: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  geom: PoseGeometry,
  includeInferred: boolean,
): number => {
  const { span, cells, rect } = geom;
  if (spec.profile?.access.length && spec.mount_on !== 'ceiling') {
    const blocked = blockedAccessSides(
      spec,
      rect,
      (x, z) =>
        isGridAccessCell(search.structure, x, z, span.y0) &&
        !isClearanceBlocked(search, packCellKey(x, z), span),
    );
    const obstructs = cells.some((c) =>
      isFrontBlockedAt(search.reservedFront, c, span, spec.group_id, includeInferred),
    );
    return (blocked ? 120 : 0) + (obstructs ? 120 : 0);
  }
  let pen = hasAdjacentOpenCell(spec.at[0], spec.at[2], bounds, search, span) ? 0 : 25;
  for (const c of cells) {
    if (isFrontBlockedAt(search.reservedFront, c, span, spec.group_id, includeInferred)) pen += 120;
  }
  return pen;
};

export const scorePose = (
  pose: InteriorPropSpec,
  bounds: ZoneFootprint,
  search: PlacementSearch,
  phase: 'anchor' | 'candidate' = 'candidate',
): { readonly score: number; readonly geom: PoseGeometry } | undefined => {
  const geom = legalPoseGeometry(pose, bounds, search);
  if (!geom || search.openings?.conflict(pose)) return undefined;
  return {
    geom,
    score:
      criticalPenalty(pose, bounds, search, geom, phase !== 'anchor') +
      reservationPenalty(pose, geom, search),
  };
};

interface ScoredCandidate<T> {
  readonly score: number;
  readonly value: T;
}

const selectMinGridCandidate = <T>(
  x0: number,
  x1: number,
  z0: number,
  z1: number,
  candidateAt: (x: number, z: number) => ScoredCandidate<T> | undefined,
): ScoredCandidate<T> | undefined => {
  let best: ScoredCandidate<T> | undefined;
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const candidate = candidateAt(x, z);
      if (candidate && (!best || candidate.score < best.score)) best = candidate;
    }
  }
  return best;
};

export const poseOptions = (spec: InteriorPropSpec): readonly InteriorPropSpec[] => {
  if (spec.facing_explicit !== false || isPassable(spec) || spec.mount_on === 'ceiling')
    return [spec];
  return (['north', 'south', 'east', 'west'] as const).map((facing) =>
    facing === spec.facing ? spec : { ...spec, facing },
  );
};

export const anchorOptions = (spec: InteriorPropSpec): readonly InteriorPropSpec[] => {
  const options = poseOptions(spec);
  return options[0] === spec ? options : [spec, ...options.filter((pose) => pose !== spec)];
};

const moveProp = (spec: InteriorPropSpec, x: number, z: number): InteriorPropSpec =>
  x === spec.at[0] && z === spec.at[2] ? spec : { ...spec, at: [x, spec.at[1], z] };

const findPosition = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
  bounds: ZoneFootprint,
  anchored: number | undefined,
): ScoredCandidate<InteriorPropSpec> | undefined => {
  const [sx, sz] = [Math.round(spec.at[0]), Math.round(spec.at[2])];
  return selectMinGridCandidate(bounds.x0, bounds.x1, bounds.z0, bounds.z1, (x, z) => {
    const pose = moveProp(spec, x, z);
    const cost = pose === spec ? anchored : scorePose(pose, bounds, search)?.score;
    if (cost === undefined) return undefined;
    return {
      value: pose,
      score:
        Math.abs(x - sx) +
        Math.abs(z - sz) +
        cost +
        hashSeed01(search.room.seed, `${spec.id}:${x},${z}`) * 0.1,
    };
  });
};

export const findCandidatePlacement = (
  spec: InteriorPropSpec,
  search: PlacementSearch,
): GroupPlacement => {
  const bounds = resolveZoneRect(search.room, spec.zone_id);
  const fixed = spec.at_explicit && spec.facing_explicit && moves(spec);
  const anchors: { readonly pose: InteriorPropSpec; readonly score: number | undefined }[] = [];
  for (const pose of anchorOptions(spec)) {
    const scored = scorePose(pose, bounds, search, 'anchor');
    if (scored && (scored.score === 0 || fixed)) return { kind: 'placed', poses: [pose] };
    anchors.push({ pose, score: scored?.score });
  }
  if (fixed) return { kind: 'unplaceable', prop: spec };
  let best: ScoredCandidate<InteriorPropSpec> | undefined;
  for (const { pose, score } of anchors) {
    const placed = findPosition(pose, search, bounds, score);
    if (
      placed &&
      (!best ||
        placed.score < (best.value.facing === spec.facing ? Math.floor(best.score) : best.score))
    )
      best = placed;
  }
  return best ? { kind: 'placed', poses: [best.value] } : { kind: 'unplaceable', prop: spec };
};

interface GroupMember {
  readonly spec: InteriorPropSpec;
  readonly bounds: ZoneFootprint;
}

interface GroupCandidate {
  readonly poses: InteriorPropSpec[];
  failedIndex: number;
}

const scoreGroupMembers = (
  members: readonly GroupMember[],
  [dx, dz]: readonly [number, number],
  search: PlacementSearch,
  candidate: GroupCandidate,
): number | undefined => {
  const index = candidate.poses.length;
  const member = members[index];
  if (!member) return 0;
  candidate.failedIndex = Math.max(candidate.failedIndex, index);
  const { spec, bounds } = member;
  const options = anchorOptions(moveProp(spec, spec.at[0] + dx, spec.at[2] + dz));
  const tried = options.length > 1 ? new Set<string>() : undefined;
  for (const pose of options) {
    const scored = scorePose(pose, bounds, search);
    if (!scored) continue;
    if (tried && !search.openings && !isPassable(pose)) {
      const signature = JSON.stringify([
        scored.geom.cells,
        scored.geom.span,
        scored.geom.highMount,
      ]);
      if (tried.has(signature)) continue;
      tried.add(signature);
    }
    const undo: ReservationUndo = [];
    reservePropGeometry(pose, scored.geom, search, undo);
    candidate.poses.push(pose);
    const remaining = scoreGroupMembers(members, [dx, dz], search, candidate);
    for (const restore of undo.reverse()) restore();
    if (remaining !== undefined) return scored.score + remaining;
    candidate.poses.pop();
  }
  return undefined;
};

export const findGroupPlacement = (
  group: readonly InteriorPropSpec[],
  search: PlacementSearch,
): GroupPlacement => {
  const members = group.map((spec) => ({
    spec,
    bounds: resolveZoneRect(search.room, spec.zone_id),
  }));
  let failedIndex = 0;
  const evaluateOffset = (dx: number, dz: number) => {
    const candidate: GroupCandidate = { poses: [], failedIndex: 0 };
    const score = scoreGroupMembers(members, [dx, dz], search, candidate);
    failedIndex = Math.max(failedIndex, candidate.failedIndex);
    return score === undefined ? undefined : { value: candidate.poses, score };
  };
  const anchored = evaluateOffset(0, 0);
  if (anchored?.score === 0) return { kind: 'placed', poses: anchored.value };
  const { x0, x1, z0, z1 } = members[0]!.bounds;
  const [spanX, spanZ] = [x1 - x0, z1 - z0];
  const best = selectMinGridCandidate(-spanX, spanX, -spanZ, spanZ, (dx, dz) => {
    const candidate = dx === 0 && dz === 0 ? anchored : evaluateOffset(dx, dz);
    if (!candidate) return undefined;
    return {
      value: candidate.value,
      score:
        Math.abs(dx) +
        Math.abs(dz) +
        candidate.score +
        hashSeed01(search.room.seed, `${dx},${dz}`) * 0.1,
    };
  });
  return best
    ? { kind: 'placed', poses: best.value }
    : { kind: 'unplaceable', prop: group[failedIndex]! };
};

type GroupPlacement =
  | { readonly kind: 'placed'; readonly poses: readonly InteriorPropSpec[] }
  | { readonly kind: 'unplaceable'; readonly prop: InteriorPropSpec };
