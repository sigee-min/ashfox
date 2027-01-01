import type { ModelAabb } from '../../../../model/collider';
import { CUBE_FACE_FRAMES } from '../../../../model/scene';
import {
  type CubeFaceDirection,
  type ProjectDocument,
  type Vec3,
  CUBE_FACE_DIRECTIONS,
} from '../../../../model';
import type { FaceSource, FaceColor } from './lodMat';
import { linearToSrgbByte } from '../../../../textures/colorSpace';
import type { Region, Patches } from './lodRig';
import { touches, outerPlane, axes, envelope, area } from './lodRegions';
import {
  type Wall,
  wallAxis,
  wallPlane,
  subtractFace,
  faceColor,
  paintedWalls,
  wallOverlap,
} from './lodSurfaces';
import { cellRect, paintRect } from './lodProjection';

// Clip at the wall. A 45-degree ray shifts the shadow by one unit per unit of depth.
const shadow = (wall: Wall, box: ModelAabb, slope: number) => {
  const axis = wallAxis(wall.face);
  const sign = CUBE_FACE_FRAMES[wall.face].normalSign;
  const depth = wallPlane(wall, axis);
  const far = sign * (wallPlane({ ...box, face: wall.face }, axis) - depth);
  if (far < 0) return;
  if (!slope) return box;
  const near = Math.max(0, sign * ((sign > 0 ? box.min : box.max)[axis] - depth));
  const side = axis === 2 ? 0 : 2;
  const min: [number, number, number] = [...box.min],
    max: [number, number, number] = [...box.max];
  min[side] += slope > 0 ? near : -far;
  max[side] += slope > 0 ? far : -near;
  return { min, max };
};
const exposedWalls = (wall: Wall, parts: Region[], owner: Region, slope: number) => {
  const axis = wallAxis(wall.face);
  let pieces: ModelAabb[] = [wall];
  for (const p of parts) {
    if (p === owner || p.max[1] <= wall.min[1] || p.min[1] >= wall.max[1]) continue;
    const block = shadow(wall, p, slope);
    if (block) pieces = pieces.flatMap((piece) => subtractFace(piece, block, axis));
    if (!pieces.length) break;
  }
  return pieces.map((piece) => ({ ...piece, face: wall.face }));
};
// Triple the front weight and foreshorten both faces on diagonals.
const frontWeight = 3;
const projectedArea = (wall: Wall, slope: number) => {
  const side = wallAxis(wall.face) === 2 ? 0 : 2;
  const weight = slope ? Math.SQRT1_2 : wall.face === 'north' ? frontWeight : 1;
  return (wall.max[1] - wall.min[1]) * (wall.max[side] - wall.min[side]) * weight;
};

interface FigureSurface {
  colors: Map<CubeFaceDirection, { rgb: number[]; emits: boolean }>;
  walls: { wall: Wall; weight: number; slope: number; painted: boolean }[];
}
export type FigureSurfaces = Map<Region, FigureSurface>;
export const figureSurfaces = (doc: ProjectDocument, parts: Region[], patches: Patches) => {
  const ctx = {
    doc,
    patches,
    rasters: new Map<string, FaceSource | null>(),
    colorsCache: new Map<string, FaceColor>(),
  };
  const sample = (p: Region, face: CubeFaceDirection) => {
    const source = p.node.kind === 'plane' ? undefined : p.node.faces[face];
    const { rgb, emits } = faceColor(ctx, source?.textureId ?? null, source?.uv);
    return { rgb: rgb.map(linearToSrgbByte), emits };
  };
  const surfaces = parts.map((owner) => {
    const colors: FigureSurface['colors'] = new Map(
      vertical.map((face) => [face, sample(owner, face)]),
    );
    const paint = paintedWalls(doc, owner, patches);
    const walls = [...paint, ...vertical.map((face) => ({ ...owner, face }))].flatMap((wall) =>
      (wallAxis(wall.face) === 1 ? [0] : [0, 1, -1]).flatMap((slope) =>
        exposedWalls(wall, parts, owner, slope).map((piece) => ({
          wall: piece,
          slope,
          painted: paint.includes(wall),
          weight: projectedArea(piece, slope),
        })),
      ),
    );
    return [owner, { colors, walls }] as const;
  });
  return new Map(surfaces);
};
const contrast = (a: FigureSurface, b: FigureSurface, face: CubeFaceDirection) => {
  const source = a.colors.get(face)!,
    target = b.colors.get(face)!;
  if (source.emits !== target.emits) return Infinity;
  return Math.sqrt(source.rgb.reduce((sum, c, i) => sum + (c - target.rgb[i]!) ** 2, 0) / 3) / 255;
};
export const detailPriority = (surfaces: FigureSurfaces, p: Region) => {
  const surface = surfaces.get(p)!;
  const neighbors = [...surfaces.keys()].filter((q) => q !== p && touches(p, q));
  let score = 0;
  for (const { wall, weight, painted } of surface.walls) {
    if (painted || surface.colors.get(wall.face)!.emits) return Infinity;
    let difference = 0;
    for (const q of neighbors) {
      const overlap = wallOverlap({ min: q.min, max: q.max, face: wall.face }, wall);
      if (overlap)
        difference = Math.max(difference, overlap * contrast(surface, surfaces.get(q)!, wall.face));
    }
    score += weight * difference ** 2;
  }
  return score;
};
// On a resolved front patch, quarter-scale contrast counts as full contrast.
const panelContrast = (
  scale: number,
  owner: Region,
  face: CubeFaceDirection,
  slope: number,
  weight: number,
) =>
  !slope &&
  face === 'north' &&
  weight * scale ** 2 >= frontWeight * 8 ** 2 &&
  (outerPlane(owner, 2) || outerPlane(owner, 1))
    ? 4
    : 1;
// A refit can bury a third part, even one on another driver. Charge the
// covered fraction of each visible patch. Reject changes in emission,
// strong colour substitutions and coverage of most of a painted patch.
export const surfaceLoss = (
  scale: number,
  surfaces: FigureSurfaces,
  into: Region,
  bounds: ModelAabb,
  keep: ReadonlySet<string>,
) => {
  const target = surfaces.get(into)!;
  let loss = 0;
  for (const [owner, surface] of surfaces) {
    if (owner === into || owner.max[1] < bounds.min[1] || owner.min[1] > bounds.max[1]) continue;
    for (const { wall, slope, painted, weight } of surface.walls) {
      const block = shadow(wall, bounds, slope);
      if (!block) continue;
      const fraction = wallOverlap({ ...block, face: wall.face }, wall);
      if (!fraction) continue;
      const difference = painted ? 1 : contrast(surface, target, wall.face);
      if (!slope && fraction >= 0.5 && difference >= 0.7 && keep.has(owner.node.id))
        return Infinity;
      loss +=
        fraction *
        weight *
        (difference * panelContrast(scale, owner, wall.face, slope, weight)) ** 2;
    }
  }
  return loss;
};

const outlineViews = [
  [1, 0],
  [0, 1],
  [Math.SQRT1_2, Math.SQRT1_2],
] as const;
const outlineProjections = outlineViews.map(([x, z]) => {
  const plane = (a: Vec3): Vec3 => [x * a[0] + z * a[2], a[1], 0];
  return {
    weight: z === 0 ? frontWeight : 1,
    project: (b: ModelAabb) => ({ min: plane(b.min), max: plane(b.max) }),
  };
});
// Count only the part of the projected box outside the retained silhouette.
export const outlineGain = (p: ModelAabb, retained: ModelAabb[]) => {
  let total = 0;
  for (const { project, weight } of outlineProjections) {
    let gaps = [project(p)];
    for (const q of retained) {
      if (!gaps.length) break;
      if (p.max[1] <= q.min[1] || p.min[1] >= q.max[1]) continue;
      const b = project(q);
      gaps = gaps.flatMap((g) => subtractFace(g, b, 2));
    }
    total += weight * gaps.reduce((n, g) => n + (g.max[0] - g.min[0]) * (g.max[1] - g.min[1]), 0);
  }
  return total;
};
export const outlineGrowth = (scale: number, bounds: ModelAabb, parts: Region[]) => {
  let growth = 0;
  for (const axis of axes) {
    const u = axes[(axis + 1) % 3]!,
      v = axes[(axis + 2) % 3]!;
    const size = (p: ModelAabb) => (p.max[u]! - p.min[u]!) * (p.max[v]! - p.min[v]!);
    let gaps = [bounds];
    for (const part of parts) gaps = gaps.flatMap((gap) => subtractFace(gap, part, axis));
    const excess = gaps.reduce((sum, gap) => sum + size(gap), 0);
    // Beyond a quarter of any wall, tolerate only narrow seams.
    if (excess > size(bounds) * 0.25) {
      const width = Math.max(
        ...gaps.map((gap) => Math.min(gap.max[u] - gap.min[u], gap.max[v] - gap.min[v])),
      );
      if (Math.round(width * scale) > 8) return Infinity;
      if (width >= 1 / 16) growth += 16 ** 3 * excess;
    }
    growth += excess;
  }
  return growth;
};

// One cell per run of snapped edges preserves connectivity in every selection.
const outlineCells = (scale: number, parts: ModelAabb[]) => {
  const bounds = envelope(parts);
  const grid = { min: bounds.min, sides: [0, 1] as const, scale: scale * 2 };
  const { x1, y1 } = cellRect(grid, bounds);
  const rects = parts.map((p) => cellRect(grid, p));
  const ranks = (values: number[]) =>
    new Map([...new Set(values)].sort((a, b) => a - b).map((v, i) => [v, i]));
  const x = ranks([x1 + 1, ...rects.flatMap((r) => [r.x0, r.x1])]);
  const y = ranks([y1 + 1, ...rects.flatMap((r) => [r.y0, r.y1])]);
  const cells = new Map(
    parts.map((p, i) => {
      const r = rects[i]!;
      return [p, { x0: x.get(r.x0)!, x1: x.get(r.x1)!, y0: y.get(r.y0)!, y1: y.get(r.y1)! }];
    }),
  );
  return { width: x.size - 1, height: y.size - 1, cells };
};
// Flood from outside and source openings to isolate newly exposed background.
const exposedCells = (
  scale: number,
  parts: (ModelAabb & { id: string })[],
  keep: ReadonlySet<string>,
) => {
  const { width, height, cells } = outlineCells(scale, parts);
  const source = new Uint8Array(width * height);
  const solid = new Uint8Array(source.length);
  for (const part of parts) {
    paintRect(width, source, cells.get(part)!);
    if (keep.has(part.id)) paintRect(width, solid, cells.get(part)!);
  }
  const queue = new Uint32Array(source.length);
  let size = 0;
  for (let i = 0; i < source.length; i++) {
    if (solid[i] || (source[i] && i >= width && i % width)) continue;
    solid[i] = 1;
    queue[size++] = i;
  }
  for (let k = 0; k < size; k++) {
    const i = queue[k]!;
    for (const next of [i - 1, i + 1, i - width, i + width])
      if (solid[next] === 0) {
        solid[next] = 1;
        queue[size++] = next;
      }
  }
  return (part: ModelAabb) => {
    const { x0, x1, y0, y1 } = cells.get(part)!;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++)
        if (!solid[y * width + x]) {
          paintRect(width, solid, cells.get(part)!);
          return true;
        }
    }
    return false;
  };
};
export const interiorProviders = (
  scale: number,
  parts: { id: string; box: ModelAabb }[],
  keep: ReadonlySet<string>,
) => {
  const needed = new Set<string>();
  for (const { project } of outlineProjections) {
    const projected = parts.map((p) => ({ id: p.id, ...project(p.box) }));
    const retained = projected.filter((p) => keep.has(p.id));
    if (!retained.length || retained.length === parts.length) break;
    const exposes = exposedCells(scale, projected, keep);
    for (const p of projected) if (!keep.has(p.id) && exposes(p)) needed.add(p.id);
  }
  return needed;
};
export const reserveOutline = (
  scale: number,
  ordered: Region[],
  keep: Set<string>,
  surfaces: FigureSurfaces,
  fixed: Set<string>,
) => {
  // Compare a shallow inset with its front footprint. Its buried sides
  // do not dilute the contrast that earns it a separate chart.
  for (const p of ordered) {
    if (!outerPlane(p, 2)) continue;
    const front = (p.max[0] - p.min[0]) * (p.max[1] - p.min[1]);
    if (detailPriority(surfaces, p) >= front) {
      fixed.add(p.node.id);
      keep.add(p.node.id);
    }
  }
  const projected = ordered.map((p) => ({ id: p.node.id, box: p }));
  for (const id of interiorProviders(scale, projected, keep)) keep.add(id);
  // Reserve a voxel of outline on average, or a patch whose weighted
  // contrast is at least as strong as the entire unweighted part.
  const outline = ordered.filter((p) => keep.has(p.node.id));
  for (const p of ordered)
    if (
      !keep.has(p.node.id) &&
      (outlineGain(p, outline) * 16 ** 2 > 5 || detailPriority(surfaces, p) >= area(p))
    ) {
      keep.add(p.node.id);
      outline.push(p);
    }
};
export const vertical = CUBE_FACE_DIRECTIONS.filter((d) => d !== 'up' && d !== 'down');
