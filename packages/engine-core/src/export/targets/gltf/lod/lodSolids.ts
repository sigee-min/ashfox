import { sub3, scale3 } from '../../../../math/vec3';
import type { ModelBoundsAnalysis } from './modelLodShell';
import { compareText } from '@ashfox/internal-contracts';
import { CUBE_FACE_DIRECTIONS, type ProjectDocument, cubeFaceCorners } from '../../../../model';
import { CUBE_FACE_FRAMES } from '../../../../model/scene';
import type { ModelAabb } from '../../../../model/collider';
import { createFaceOpacityCheck } from '../../../../textures/faceOpacity';
import { invertAffineMat4, transformPointMat4 } from '../../../../math/affine';
import { type LodPartNode, type Detail, texturedGroups } from './lodRig';
import { envelope, area, touches, axes, neighbours, connectedGroups } from './lodRegions';
import type { Projection } from './lodContacts';
import { subtractFace } from './lodSurfaces';
import * as raster from './lodProjection';

export const solidParts = (
  a: ModelBoundsAnalysis & { details: Detail[] },
  textured?: {
    owners: ReadonlySet<string>;
    frame: (node: LodPartNode) => string;
  },
  groups?: Detail[][],
) => {
  const boxes: raster.Solid[] = [];
  for (const parts of groups ?? a.details.map((p) => [p])) {
    const p = parts[0]!;
    const { node } = p;
    const size = a.parts.get(node.id)!;
    if (!groups && !size.triCount) continue;
    const [x, y, z] = sub3(p.max, p.min);
    const solid =
      node.kind === 'cube' &&
      node.geometryMode === 'axis-box' &&
      size.exposedTriangles === 12 &&
      Math.abs(x * y * z * 16 ** 3 - size.volume) < 1e-6;
    boxes.push({
      ...envelope(parts),
      parts,
      driver: p.driver,
      solid: parts.length > 1 || solid,
      frame: textured?.frame(node) ?? p.driver,
      fixed: !!textured?.owners.has(node.id),
      cost: parts.length > 1 ? 12 : (size.exposedTriangles ?? size.triCount),
    });
  }
  return boxes;
};
const compareSolids = (a: raster.Solid, b: raster.Solid) =>
  area(b) - area(a) || compareText(a.parts[0]!.node.id, b.parts[0]!.node.id);
const rigidContact = (a: raster.Solid, b: raster.Solid) =>
  a.driver === b.driver && touches(a, b) && a.parts.some((p) => b.parts.some((q) => touches(p, q)));
const silhouettes = (scale: number, boxes: raster.Solid[]): raster.Silhouettes => {
  const frames = new Map<string, raster.Solid[]>();
  for (const b of boxes) frames.set(b.driver, [...(frames.get(b.driver) ?? []), b]);
  return new Map(
    [...frames].map(([driver, parts]) => {
      const bounds = envelope(parts);
      const views = axes.map((axis) => raster.silhouette(scale, parts, axis, bounds));

      return [driver, views];
    }),
  );
};
// Measure the worst empty-pixel loss against both boxes and the unmerged source.
const joinLoss = (
  scale: number,
  a: raster.Solid,
  b: raster.Solid,
  views: readonly raster.Silhouette[],
) => {
  const bounds = envelope([a, b]);
  const span = sub3(bounds.max, bounds.min);
  const u = sub3(a.max, a.min),
    v = sub3(b.max, b.min);
  const overlap = axes.map((i) => u[i] + v[i] - span[i]);
  if (overlap.filter((x) => x > 1e-7).length < 2) return Infinity;
  let loss = Math.max(
    ...axes.map((i) => {
      const j = axes[(i + 1) % 3]!;
      const filled = span[i] * span[j] - u[i] * u[j] - v[i] * v[j] + overlap[i]! * overlap[j]!;
      return filled * scale ** 2;
    }),
  );
  if (loss < 1e-7) return 0;
  for (const view of views) {
    const rect = raster.cellRect(view, bounds);
    if (view.openings(rect)) return Infinity;
    loss = Math.max(loss, view.empty(rect));
  }
  return loss;
};
// Keep the aligned carrier with the largest visible texture first.
const joinSolids = (a: raster.Solid, b: raster.Solid): raster.Solid => {
  const first = a.solid && (!b.solid || area(a.parts[0]!) >= area(b.parts[0]!));
  const [host, other] = first ? [a, b] : [b, a];
  const parts = [...host.parts, ...other.parts];
  return { ...host, ...envelope([a, b]), parts, cost: 12 };
};
const consolidate = (
  scale: number,
  boxes: raster.Solid[],
  loss: number,
  views: raster.Silhouettes,
) => {
  const live = new Set(boxes);
  for (;;) {
    const pairs: { a: raster.Solid; b: raster.Solid; error: number }[] = [];
    const parts = [...live].filter((b) => !b.fixed);
    for (const [i, j] of neighbours(parts, 0, rigidContact)) {
      const a = parts[i]!,
        b = parts[j]!;
      if (!a.solid && !b.solid) continue;
      const error = joinLoss(scale, a, b, views.get(a.driver)!);
      if (error <= loss) pairs.push({ a, b, error });
    }
    if (!pairs.length) return [...live].sort(compareSolids);
    for (const { a, b } of pairs.sort((a, b) => a.error - b.error)) {
      if (!live.has(a) || !live.has(b)) continue;
      live.delete(a);
      live.delete(b);
      live.add(joinSolids(a, b));
    }
  }
};
const boxExterior = (box: raster.Solid, index: number, boxes: raster.Solid[]) => {
  if (!box.solid) return { cost: box.cost, walls: [] };
  const neighbours = boxes.filter(
    (b) => b !== box && b.solid && b.frame === box.frame && touches(b, box),
  );
  const walls = CUBE_FACE_DIRECTIONS.flatMap((face) => {
    const normal = CUBE_FACE_FRAMES[face].normal;
    const axis = axes.find((i) => normal[i])!;
    const [end, start] = normal[axis] > 0 ? (['max', 'min'] as const) : (['min', 'max'] as const);
    const edge = box[end][axis];
    let pieces: ModelAabb[] = [box];
    // Coplanar walls must not overlap. A buried one only goes if that saves a face.
    for (const b of neighbours) {
      if ((b[start][axis] - edge) * normal[axis] > 0) continue;
      const beyond = (b[end][axis] - edge) * normal[axis];
      if (beyond < 0 || (beyond === 0 && boxes.indexOf(b) > index)) continue;
      const open = pieces.flatMap((p) => subtractFace(p, b, axis));
      if (beyond === 0 || open.length <= pieces.length) pieces = open;
    }
    return pieces.map((p) => ({ ...p, face }));
  });
  return { cost: walls.length * 2, walls };
};
export interface Exterior {
  boxes: raster.Solid[];
  faces: ReturnType<typeof boxExterior>[];
  cost: number;
}
// Added boxes only change the walls of the boxes they touch.
export const exterior = (added: raster.Solid[], plan?: Exterior): Exterior => {
  const boxes = [...(plan?.boxes ?? []), ...added];
  const faces = boxes.map((box, i) => {
    const known = plan?.faces[i];
    return known && !added.some((b) => touches(b, box)) ? known : boxExterior(box, i, boxes);
  });
  return { boxes, faces, cost: faces.reduce((n, f) => n + f.cost, 0) };
};

interface Supports {
  /** The next part on the shortest way to the root of an island. */
  path: Map<raster.Solid, raster.Solid>;
  corners: Map<raster.Solid, { other: raster.Solid; posts: raster.Solid[] }[]>;
}
// Preserve outer corner supports. Interior supports compete for budget.
const cornerSupports = (island: raster.Solid[], corners: Supports['corners']) => {
  const spans = new Map<
    string,
    { axis: 0 | 1 | 2; ends: [raster.Solid, raster.Solid]; braces: raster.Solid[] }
  >();
  for (const box of island) {
    const lengths = sub3(box.max, box.min);
    const axis = axes.find((i) => lengths[i] === Math.max(...lengths))!;
    const ends = island.filter(
      (b) =>
        b !== box &&
        touches(box, b) &&
        axes.every((i) => i === axis || (b.min[i] < box.max[i] && b.max[i] > box.min[i])),
    );
    const lo = ends.find((b) => b.max[axis] <= box.min[axis] + 1e-7);
    const hi = ends.find((b) => b.min[axis] >= box.max[axis] - 1e-7);
    if (!lo || !hi) continue;
    const key = [axis, island.indexOf(lo), island.indexOf(hi)].join();
    const span = spans.get(key) ?? { axis, ends: [lo, hi], braces: [] };
    span.braces.push(box);
    spans.set(key, span);
  }
  for (const { axis, ends, braces } of spans.values()) {
    const [u, v] = axes.filter((i) => i !== axis);
    const posts = [1, -1].flatMap((x) =>
      [1, -1].map((y) => {
        const reach = (b: raster.Solid) =>
          x * (b.min[u!] + b.max[u!]) + y * (b.min[v!] + b.max[v!]);
        return braces.reduce((a, b) => (reach(b) > reach(a) + 1e-7 ? b : a));
      }),
    );
    for (const [end, other] of [ends, [...ends].reverse()] as [raster.Solid, raster.Solid][])
      corners.set(end, [...(corners.get(end) ?? []), { other, posts }]);
  }
};
export const middleVehicle = (
  scale: number,
  document: ProjectDocument,
  a: ModelBoundsAnalysis & { details: Detail[] },
  owners: ReadonlySet<string>,
  budget: number,
  projection: Projection,
) => {
  const isOpaque = createFaceOpacityCheck(document);
  // The textured tier culls faces between opaque cubes of the same parent.
  const frame = (node: LodPartNode) =>
    node.kind === 'cube' && CUBE_FACE_DIRECTIONS.every((d) => isOpaque(node.faces[d]))
      ? `parent:${node.parentId}`
      : node.id;
  const plan = rigidOutline(scale, solidParts(a, { owners, frame }), a, projection, budget);
  budget -= plan.cost;
  const groups: Detail[][] = [];
  for (const b of plan.boxes) {
    const extra =
      b.parts.reduce((n, p) => n + (a.parts.get(p.node.id)!.exposedTriangles ?? 0), 0) - b.cost;
    if (b.parts.length > 1 && extra <= budget) {
      budget -= extra;
      groups.push(...b.parts.map((p) => [p]));
    } else groups.push(b.parts);
  }
  return texturedGroups(groups, a.worlds);
};
// Use original contacts so trim along a wall cannot create new load paths.
const supportsOf = (islands: raster.Solid[][]): Supports => {
  const supports: Supports = { path: new Map(), corners: new Map() };
  const { path, corners } = supports;
  for (const island of islands) {
    const root = island[0]!;
    const queue = [root];
    for (const p of queue)
      for (const b of island) {
        if (b === root || path.has(b) || !rigidContact(p, b)) continue;
        path.set(b, p);
        queue.push(b);
      }
    cornerSupports(island, corners);
  }
  return supports;
};
// Include the path to selected parts and any corner supports the part completes.
const missingParts = (
  b: raster.Solid,
  chosen: ReadonlySet<raster.Solid>,
  { path, corners }: Supports,
) => {
  const parts = new Set<raster.Solid>();
  for (let p: raster.Solid | undefined = b; p && !chosen.has(p); p = path.get(p)) parts.add(p);
  for (const p of [...parts])
    for (const { other, posts } of corners.get(p) ?? [])
      if (chosen.has(other) || parts.has(other))
        for (const post of posts) if (!chosen.has(post)) parts.add(post);
  return [...parts];
};
const projectedSolid = (b: raster.Solid, a: ModelBoundsAnalysis, projection: Projection) => {
  const joint = b.driver || b.parts[0]!.binding!;
  const inverse = joint && invertAffineMat4(a.worlds.get(joint)!);
  const corners = [
    ...cubeFaceCorners('up', b.min, b.max),
    ...cubeFaceCorners('down', b.min, b.max),
  ];
  return projection.project(
    joint,
    corners.map((v) => scale3(inverse ? transformPointMat4(inverse, v) : v, 16)),
    2,
  );
};
const reserveSolids = (
  boxes: raster.Solid[],
  scores: Map<raster.Solid, ReturnType<Projection['project']>>,
  a: ModelBoundsAnalysis,
  projection: Projection,
) => {
  for (const b of boxes) if (!scores.has(b)) scores.set(b, projectedSolid(b, a, projection));
  boxes.sort((p, q) => scores.get(q)!.score - scores.get(p)!.score || compareSolids(p, q));
  const providers = new Map(boxes.map((b) => [b, scores.get(b)!.ends]));
  const islands = connectedGroups(boxes, 0, rigidContact);
  const required = new Set(islands.map((g) => g[0]!));
  for (const b of boxes) if (b.fixed) required.add(b);
  const { keep: ends } = raster.reserveEndpoints(required, {
    providers,
    covered: new Uint8Array(projection.capacity).fill(1),
  });
  const supports = supportsOf(islands);
  const keep = new Set<raster.Solid>();
  for (const b of ends) for (const p of missingParts(b, keep, supports)) keep.add(p);
  return { keep, scores, supports };
};
// Pay for new outline pixels including supports before covered relief.
const spendSolids = (
  boxes: raster.Solid[],
  { keep, scores, supports }: ReturnType<typeof reserveSolids>,
  views: raster.Silhouettes,
  budget: number,
) => {
  const chosen = new Set(keep);
  const covered = new Map(
    [...views].map(([id, v]) => [id, v.map((s) => new Uint8Array(s.outline.length))]),
  );
  const cover = (b: raster.Solid) => {
    views.get(b.driver)!.forEach((v, i) => raster.paint(v, covered.get(b.driver)![i]!, b));
  };
  keep.forEach(cover);
  const missing = (b: raster.Solid) => missingParts(b, chosen, supports);
  const uncovered = (b: raster.Solid) => {
    let open = 0,
      total = 0;
    for (const [i, view] of views.get(b.driver)!.entries()) {
      const cells = covered.get(b.driver)![i]!;
      const { x0, x1, y0, y1 } = raster.cellRect(view, b);
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) open += 1 - cells[y * view.width + x]!;
      total += (x1 - x0) * (y1 - y0);
    }
    return open / total;
  };
  const score = (b: raster.Solid) => {
    const parts = missing(b);
    const gain = parts.reduce((n, p) => n + scores.get(p)!.score * (uncovered(p) + 0.01), 0);
    return parts.length ? gain / parts.reduce((n, p) => n + p.cost, 0) : 0;
  };
  return raster.spendOutline(
    exterior([...keep]),
    boxes.filter((b) => !keep.has(b)).map((item) => ({ item, score: () => score(item) })),
    budget,
    (p, b) => {
      const parts = missing(b);
      const next = parts.length ? exterior(parts, p) : p;
      if (next.cost <= budget)
        for (const q of parts) {
          chosen.add(q);
          cover(q);
        }
      return next;
    },
  );
};
const outlineError = (views: raster.Silhouettes, boxes: raster.Solid[]) => {
  let error = 0;
  for (const [driver, frame] of views)
    for (const view of frame) {
      const cells = new Uint8Array(view.outline.length);
      for (const b of boxes) if (b.driver === driver) raster.paint(view, cells, b);
      for (const [i, cell] of cells.entries()) error += cell ^ view.outline[i]!;
    }
  return error;
};

// Join only as far as it helps: the admissible outline closest to the source wins.
export const rigidOutline = (
  scale: number,
  boxes: raster.Solid[],
  a: ModelBoundsAnalysis,
  projection: Projection,
  budget: number,
) => {
  const views = silhouettes(scale, boxes);
  const scores = new Map<raster.Solid, ReturnType<Projection['project']>>();
  let best: { plan: Exterior; error: number } | undefined;
  // No join can fill more pixels than its frame has.
  const pixels = Math.max(0, ...[...views.values()].flat().map((v) => v.outline.length));
  for (let loss = 0; loss <= pixels; loss = loss * 2 || 1) {
    boxes = consolidate(scale, boxes, loss, views);
    const reserved = reserveSolids(boxes, scores, a, projection);
    let plan = exterior([...reserved.keep]);
    // A distant tier never costs more than the near one it replaces.
    if (plan.cost <= budget)
      plan = spendSolids(boxes, reserved, views, Math.min(budget, a.lod0TriCount));
    // Without an admissible plan the cheapest one explains the rejection.
    const error = plan.cost > budget ? Infinity : outlineError(views, plan.boxes);
    if (!best || error < best.error || (error === best.error && plan.cost < best.plan.cost))
      best = { plan, error };
    // Coarser joins cannot improve a complete outline or one already past its best.
    else if (best.error < Infinity) break;
    if (!error || (plan.boxes.length === boxes.length && plan.cost <= budget)) break;
  }
  return best!.plan;
};
