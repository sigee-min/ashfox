import type { ModelAabb } from '../../../../model/collider';
import { CUBE_FACE_FRAMES } from '../../../../model/scene';
import type { ModelBoundsAnalysis } from './modelLodShell';
import { type Vec3, cubeFaceCorners } from '../../../../model';
import { invertAffineMat4, transformPointMat4 } from '../../../../math/affine';
import { scale3 } from '../../../../math/vec3';
import type { Region } from './lodRig';
import { area, envelope, type FigureGroup, axes } from './lodRegions';
import type { Projection, ProjectedFigure } from './lodContacts';
import * as surfaces from './lodSurfaces';
import * as raster from './lodProjection';

// Assign each point on a two-sided wall once, even across drivers.
export const exteriorWalls = (walls: surfaces.Wall[][], boxes: ModelAabb[]) => {
  const result = walls.map((): surfaces.Wall[] => []);
  const planes = new Map<string, surfaces.Wall[]>();
  const ordered = walls.flatMap((list, i) => list.map((w) => ({ i, w })));
  for (const { i, w } of ordered.sort((a, b) => area(b.w) - area(a.w))) {
    const axis = surfaces.wallAxis(w.face);
    const key = (value: number) => axis + ':' + value.toFixed(7);
    const depth = surfaces.wallPlane(w, axis);
    let plane = planes.get(key(depth)) ?? [];
    let face = w;
    // If two inset walls coincide, the exposed surface of the smaller
    // attachment can still sit at its own authored depth.
    if (w.min[axis] === w.max[axis] && plane.some((other) => surfaces.wallOverlap(w, other) > 0)) {
      const outer = surfaces.wallPlane({ ...w, ...boxes[i]! }, axis);
      const min: [number, number, number] = [...w.min],
        max: [number, number, number] = [...w.max];
      min[axis] = max[axis] = outer;
      face = { ...w, min, max };
      plane = planes.get(key(outer)) ?? [];
    }
    let pieces = [face];
    for (const other of plane)
      pieces = pieces.flatMap((piece) =>
        surfaces.subtractFace(piece, other, axis).map((p) => ({ ...piece, ...p })),
      );
    result[i]!.push(...pieces);
    plane.push(...pieces);
    planes.set(key(surfaces.wallPlane(face, axis)), plane);
  }
  return result;
};
// Subtract maximal empty rectangles on the source grid without moving voxel edges.
const voids = (parts: Region[], view: raster.Silhouette) => {
  const [u, v] = view.sides;
  const edges = (i: number) =>
    [...new Set(parts.flatMap((p) => [p.min[i]!, p.max[i]!]))].sort((a, b) => a - b);
  const x = edges(u),
    y = edges(v);
  const starts = x.map(() => y[0]!);
  const gaps = [];
  const box = envelope(parts);
  for (let row = 1; row < y.length; row++) {
    const top = y[row]!;
    const active = parts.filter((p) => p.min[v] < top && p.max[v] > y[row - 1]!);
    const stack: { left: number; bottom: number }[] = [];
    for (const [i, right] of x.entries()) {
      if (active.some((p) => p.min[u] <= right && p.max[u] > right)) starts[i] = top;
      const bottom = i === x.length - 1 ? top : starts[i]!;
      let left = right;
      while (stack.length && stack.at(-1)!.bottom < bottom) {
        const run = stack.pop()!;
        left = run.left;
        const min: [number, number, number] = [...box.min],
          max: [number, number, number] = [...box.max];
        min[u] = left;
        max[u] = right;
        min[v] = run.bottom;
        max[v] = top;
        gaps.push({ min, max });
      }
      if (bottom < top && stack.at(-1)?.bottom !== bottom) stack.push({ left, bottom });
    }
  }
  return gaps;
};
const projectedCuts = (group: FigureGroup, walls: surfaces.Wall[], views: raster.Silhouette[]) => {
  const { parts } = group;
  if (parts.length < 2 || walls.some((w) => w.binding)) return [];
  const bounds = envelope(parts);
  return [...new Set(walls.map((w) => surfaces.wallAxis(w.face)))].flatMap((axis) => {
    const view = views[axis]!;
    return voids(parts, view).flatMap((gap) => {
      const rect = raster.cellRect(view, gap);
      const pixels = view.empty(rect);
      const opening = view.openings(rect);
      if (!pixels || (!opening && Math.min(rect.x1 - rect.x0, rect.y1 - rect.y0) < 2)) return [];
      const edges = view.sides.filter(
        (i) => gap.min[i] === bounds.min[i] || gap.max[i] === bounds.max[i],
      ).length;
      return [{ axis, gap, pixels: pixels + opening, priority: Number(opening > 0 && edges < 2) }];
    });
  });
};
// Fit each rectangle to its source, including steps outside the jambs.
const cutWalls = (parts: Region[], walls: surfaces.Wall[], axis: number, gap: ModelAabb) =>
  walls.flatMap((wall) => {
    if (surfaces.wallAxis(wall.face) !== axis) return [wall];
    return surfaces.subtractFace(wall, gap, axis).flatMap((piece) => {
      const contributors = parts.filter(
        (p) => surfaces.wallOverlap({ ...piece, face: wall.face }, p) > 0,
      );
      if (!contributors.length) return [];
      const bounds = envelope(contributors);
      const min: [number, number, number] = [...piece.min],
        max: [number, number, number] = [...piece.max];
      for (const i of axes)
        if (i !== axis) {
          min[i] = Math.max(min[i], bounds.min[i]);
          max[i] = Math.min(max[i], bounds.max[i]);
        }
      return [{ ...wall, min, max }];
    });
  });
// Spend on the largest clipped pieces while preserving each group’s last wall.
export const trimSplitWalls = (exterior: surfaces.Wall[][], budget: number) => {
  let cost = wallCost(exterior);
  if (cost <= budget) return;
  const pieces = exterior.flatMap((list) => list.map((w) => ({ list, w, size: wallFootprint(w) })));
  for (const { list, w } of pieces.sort((a, b) => a.size - b.size)) {
    if (cost <= budget) break;
    if (!list.some((other) => other !== w && other.face === w.face)) continue;
    list.splice(list.indexOf(w), 1);
    cost -= 2;
  }
};
const wallFootprint = (wall: surfaces.Wall) => {
  const [, u, v] = CUBE_FACE_FRAMES[wall.face].axes;
  return (wall.max[u] - wall.min[u]) * (wall.max[v] - wall.min[v]);
};
export const wallCost = (walls: surfaces.Wall[][]) => walls.reduce((n, w) => n + 2 * w.length, 0);
// A two-sided step needs its reverse only where the transverse walls
// cannot supply the sampled depth. Use the same endpoint reservation as
// the original shell and charge the actual clipped rectangles.
const contourWalls = (
  group: FigureGroup,
  original: surfaces.Wall[],
  axis: number,
  gap: ModelAabb,
  worlds: ModelBoundsAnalysis['worlds'],
  projection?: Projection,
) => {
  const cut = cutWalls(group.parts, original, axis, gap);
  const face = original.find((w) => surfaces.wallAxis(w.face) === axis)?.face;
  if (!projection || !face) return cut;
  const back = CUBE_FACE_FRAMES[face].opposite;
  const { binding } = group.parts[0]!;
  const ends = (w: surfaces.Wall) => wallEndpoints(w, binding, worlds, projection.project);
  const covered = new Uint8Array(projection.capacity);
  for (const w of original) for (const end of ends(w)) covered[end] = 1;
  const providers = new Map(cut.map((w) => [w, ends(w)]));
  const fixed = new Set(cut.filter((w) => w.face !== back));
  const { keep } = raster.reserveEndpoints(fixed, { providers, covered });
  for (const w of keep) for (const end of providers.get(w)!) covered[end] = 0;
  return covered.includes(1) ? original : cut.filter((w) => keep.has(w));
};

export const wallContours = (
  scale: number,
  groups: FigureGroup[],
  walls: surfaces.Wall[][],
  budget: number,
  worlds: ModelBoundsAnalysis['worlds'],
  projection?: Projection,
) => {
  if (wallCost(walls) >= budget) return { walls, cost: wallCost(walls) };
  const parts = groups.flatMap((g) => g.parts);
  const views = axes.map((axis) => raster.silhouette(scale, parts, axis, envelope(parts)));
  const choices = groups.flatMap((g, i) =>
    projectedCuts(g, walls[i]!, views).map(({ axis, gap, pixels, priority }) => ({
      priority,
      item: { i, axis, gap },
      score: ({ walls: chosen }: { walls: surfaces.Wall[][] }) => {
        const sides = chosen[i]!.filter((w) => surfaces.wallAxis(w.face) === axis);
        return (
          (pixels * sides.reduce((sum, w) => sum + surfaces.wallOverlap(w, gap), 0)) /
          Math.max(1, sides.length)
        );
      },
    })),
  );
  return raster.spendOutline(
    { cost: wallCost(walls), walls },
    choices,
    budget,
    (plan, { i, axis, gap }) => {
      const next = plan.walls.slice();
      next[i] = contourWalls(groups[i]!, next[i]!, axis, gap, worlds, projection);
      return { cost: wallCost(next), walls: next };
    },
  );
};
export const wallEndpoints = (
  wall: surfaces.Wall,
  driver: string,
  worlds: ModelBoundsAnalysis['worlds'],
  project: ProjectedFigure['project'],
) => {
  const vertices = new Map<string, Vec3[]>();
  for (const v of cubeFaceCorners(wall.face, wall.min, wall.max)) {
    const id = surfaces.wallJoint(driver, v, wall.binding);
    const points = vertices.get(id) ?? [];
    points.push(v);
    vertices.set(id, points);
  }
  return [...vertices].flatMap(([joint, points]) => {
    const inverse = invertAffineMat4(worlds.get(joint)!);
    return project(
      joint,
      points.map((v) => scale3(transformPointMat4(inverse, v), 16)),
      2,
    ).ends;
  });
};
