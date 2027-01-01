import * as model from '../../../../model';
import type { ModelAabb } from '../../../../model/collider';
import { projectCardinalBasis } from '../../../../model/identity';
import { sub3, scale3 } from '../../../../math/vec3';
import { CUBE_FACE_FRAMES } from '../../../../model/scene';
import type { ModelBoundsAnalysis } from './modelLodShell';
import { MODEL_LOD } from '../../../../model/compiled';
import { invertAffineMat4, transformPointMat4 } from '../../../../math/affine';
import type { Region } from './lodRig';
import { connectedGroups, axes, type FigureGroup, touches, envelope } from './lodRegions';
import type { Projection, ProjectedFigure } from './lodContacts';
import { spendOutline, reserveEndpoints } from './lodProjection';
import { vertical } from './lodScore';
import * as contours from './lodContours';

// Share walls only across overlapping rigid attachments. Touching joints can bend.
const rigidWall = (parts: Region[]) => {
  if (parts.every((p) => p.joint.id === p.binding)) return true;
  if (parts.some((p) => p.joint.limb || p.joint.role === 'neck')) return false;
  return (
    connectedGroups(
      parts,
      0,
      (a, b) =>
        a.joint === b.joint || axes.every((i) => a.min[i] < b.max[i] && b.min[i] < a.max[i]),
    ).length === 1
  );
};
// The outer wall is double-sided. At a planted support, reserve its sole
// before the opposite wall. A tip needs the forward and lateral projections.
const outlineFaces = (
  doc: model.ProjectDocument,
  box: ModelAabb,
  group: FigureGroup,
  support: boolean,
  reach: number,
): model.CubeFaceDirection[] => {
  const { parts, tip } = group;
  const joint = parts[0]!.joint;
  const [axis] = projectCardinalBasis(doc.settings.forward).right;
  const sign = box.min[axis] + box.max[axis] < 0 ? -1 : 1;
  const [width, height, depth] = sub3(box.max, box.min);
  const narrow = reach
    ? parts.some((p) => p.joint.role === 'lower_limb' || p.joint.role === 'neck')
    : joint.role === 'tail' ||
      joint.role === 'digit' ||
      joint.role === 'neck' ||
      joint.limb === 'wing';
  const compact =
    reach === 1 &&
    !support &&
    joint.role !== 'head' &&
    parts[0]!.driver === parts[0]!.binding &&
    rigidWall(parts);
  if (compact || tip || narrow || (support && height < Math.min(width, depth)))
    return [doc.settings.forward, vertical.find((d) => CUBE_FACE_FRAMES[d].normal[axis] === sign)!];
  return vertical.filter((d) => (!reach && !support) || CUBE_FACE_FRAMES[d].normal[axis] !== -sign);
};
const capPriority = (joint: model.BoneNode) => {
  if (joint.limb === 'leg') return 3;
  if (joint.limb) return 2;
  return joint.role === 'head' ? 1 : 0;
};
// Spend spare walls on thin edge-on profiles before caps, outermost first.
const profileFace = (scale: number, box: ModelAabb, axis: number, i: number) => {
  const extent = sub3(box.max, box.min);
  const side = axes.filter((a) => a !== axis).sort((a, b) => extent[a] - extent[b])[0]!;
  if (!extent[side] || extent[axis]! * scale < 1) return [];
  const sign = box.min[side] + box.max[side] < 0 ? -1 : 1;
  const face = model.CUBE_FACE_DIRECTIONS.find((d) => CUBE_FACE_FRAMES[d].normal[side] === sign)!;
  const size = Math.abs(box.min[side] + box.max[side]);
  // Compare the exposed side area to the two ends of the strip.
  // Both areas contain the same thickness.
  const priority = Math.max(...extent) / (2 * extent[side]);
  return [{ i, face, size, priority, required: false }];
};
const extraFaces = (
  scale: number,
  groups: FigureGroup[],
  boxes: ReturnType<typeof fitOutline>[],
  gap: number,
) => {
  return groups
    .flatMap(({ parts }, i) => {
      const box = boxes[i]!;
      if (box.plane) return rigidWall(parts) ? profileFace(scale, box, box.plane.axis, i) : [];
      const neighbours = boxes.filter((other) => other !== box && touches(box, other, gap));
      const limb = parts[0]!.joint.limb;
      const end = limb || groups[i]!.support ? 'down' : 'up';
      const size = (box.max[0] - box.min[0]) * (box.max[2] - box.min[2]);
      return (['down', 'up'] as const).flatMap((face) => {
        // A cap buried against a rigid neighbour cannot become visible in motion.
        if (
          neighbours.some(
            (other) =>
              groups[boxes.indexOf(other)]!.parts.every((p) => p.joint === parts[0]!.joint) &&
              parts.every((p) => p.joint === parts[0]!.joint) &&
              other.min[0] <= box.min[0] &&
              other.max[0] >= box.max[0] &&
              other.min[2] <= box.min[2] &&
              other.max[2] >= box.max[2] &&
              (face === 'down' ? other.max[1] === box.min[1] : other.min[1] === box.max[1]),
          )
        )
          return [];
        const required = face === end && !neighbours.length;
        const priority = face === end ? capPriority(parts[0]!.joint) : 0;
        return [{ i, face, priority, size, required }];
      });
    })
    .sort(
      (a, b) =>
        Number(b.required) - Number(a.required) || b.priority - a.priority || b.size - a.size,
    );
};
// Centre planes stay within the error budget. Keep ground contacts and tips.
const fitOutline = (box: ModelAabb, gap: number, support: boolean, tip: boolean) => {
  const min: [number, number, number] = [...box.min],
    max: [number, number, number] = [...box.max];
  if (gap && !support && !tip) {
    const axis = axes.find((i) => max[i] - min[i] <= 2 * gap);
    if (axis !== undefined) {
      const plane = model.CUBE_FACE_DIRECTIONS.find((d) => CUBE_FACE_FRAMES[d].normal[axis] === 1)!;
      return { min, max, plane: { face: plane, axis } };
    }
  }
  return { min, max };
};
// Keep each rigid profile. Projected ends determine which transverse walls remain.
const interiorSection = (
  g: FigureGroup,
  groups: FigureGroup[],
  boxes: ReturnType<typeof fitOutline>[],
  i: number,
) => {
  const main = g.parts[0]!;
  if (boxes[i]!.plane || g.support || g.tip || g.detached || !rigidWall(g.parts)) return false;
  return groups.some(
    (other, j) =>
      other.parts[0]!.driver === main.driver &&
      other.parts[0]!.binding !== main.binding &&
      boxes[j]!.max[1] > boxes[i]!.min[1] &&
      boxes[j]!.min[1] < boxes[i]!.max[1] &&
      touches(boxes[i]!, boxes[j]!),
  );
};
const fillWalls = (
  groups: FigureGroup[],
  boxes: ReturnType<typeof fitOutline>[],
  faces: model.CubeFaceDirection[][],
  extras: ReturnType<typeof extraFaces>,
  walls: number,
  worlds: ModelBoundsAnalysis['worlds'],
  projection: Projection | undefined,
  budget: number,
) => {
  const limit = Math.min(budget, MODEL_LOD.maxLod2Triangles);
  if (2 * walls + 2 > limit) return;
  const score = (i: number, face: model.CubeFaceDirection, size: number) => {
    if (!projection) return size;
    const joint = groups[i]!.parts[0]!.binding;
    const box = boxes[i]!;
    const inverse = invertAffineMat4(worlds.get(joint)!);
    return projection.project(
      joint,
      model
        .cubeFaceCorners(face, box.min, box.max)
        .map((v) => scale3(transformPointMat4(inverse, v), 16)),
      2,
    ).score;
  };
  const choice = (i: number, face: model.CubeFaceDirection, priority: number, size: number) => {
    const value = score(i, face, size);
    return { item: { i, face }, priority, score: () => value };
  };
  const choices = extras
    .filter((x) => !x.required)
    .map(({ i, face, priority, size }) => choice(i, face, priority, size));
  for (const [i, g] of groups.entries()) {
    if (g.tip || boxes[i]!.plane) continue;
    for (const face of vertical)
      if (!faces[i]!.includes(face)) choices.push(choice(i, face, -1, 0));
  }
  spendOutline({ cost: 2 * walls }, choices, limit, (p, { i, face }) => {
    faces[i]!.push(face);
    return { cost: p.cost + 2 };
  });
};

export const figureFaces = (
  scale: number,
  doc: model.ProjectDocument,
  groups: FigureGroup[],
  budget: number,
  reach: number,
  worlds: ModelBoundsAnalysis['worlds'],
  projection?: ProjectedFigure,
) => {
  const gap = reach / scale;
  const boxes = groups.map((g) =>
    fitOutline(
      envelope(g.parts),
      g.detached ? 0 : gap,
      g.support,
      g.tip && connectedGroups(g.parts).length === 1,
    ),
  );
  const faces = groups.map((group, i) => {
    const box = boxes[i]!;
    if (box.plane) return [box.plane.face];
    return outlineFaces(
      doc,
      box,
      group,
      group.support && (gap > 0 || boxes.some((other) => other !== box && touches(other, box))),
      group.detached ? 0 : reach,
    );
  });
  const outlines = () =>
    groups.map((g, i) => outlinePlan(scale, doc, g, boxes[i]!, faces[i]!, gap));
  if (groups.length * 2 > budget) return { groups, walls: outlines() };
  if (projection && reach === 1) {
    for (const [i, g] of groups.entries()) {
      if (interiorSection(g, groups, boxes, i))
        faces[i] = faces[i]!.filter(
          (f) =>
            CUBE_FACE_FRAMES[f].normal[projectCardinalBasis(doc.settings.forward).right[0]] !== 0,
        );
    }
  }
  let walls = faces.reduce((sum, f) => sum + f.length, 0);

  const extras = extraFaces(scale, groups, boxes, gap);
  for (const { required, i, face } of extras)
    if (required) {
      faces[i]!.push(face);
      walls++;
    }
  if (projection) {
    walls += reserveWalls(scale, doc, groups, boxes, faces, gap, worlds, projection);
  }
  const base = outlines();
  if (walls * 2 > budget) return { groups, walls: base };
  const exterior = contours.exteriorWalls(base, boxes);
  contours.trimSplitWalls(exterior, budget);
  const limit =
    walls * 2 <= MODEL_LOD.maxLod2Triangles ? Math.min(budget, MODEL_LOD.maxLod2Triangles) : budget;
  const contour = contours.wallContours(scale, groups, exterior, limit, worlds, projection);
  fillWalls(groups, boxes, faces, extras, contour.cost / 2, worlds, projection, budget);
  const finished = outlines().map((list, i) => [
    ...contour.walls[i]!,
    ...list.filter((w) => !base[i]!.some((b) => b.face === w.face)),
  ]);
  const result = contours.exteriorWalls(finished, boxes);
  return { groups, walls: contours.wallCost(result) <= budget ? result : contour.walls };
};

// Only a full-height front or back wall can carry the span below a lateral cut.
// At the last reach the profile may end on the rigid upper section. Finer
// profiles keep the lower joint on the moving edge at the bend.
const limbCut = (
  scale: number,
  parts: Region[],
  faces: model.CubeFaceDirection[],
  axis: number,
  depth: number,
  gap: number,
) => {
  if (
    !gap ||
    !faces.some((d) => CUBE_FACE_FRAMES[d].normal[depth] !== 0) ||
    !faces.some((d) => CUBE_FACE_FRAMES[d].normal[axis] !== 0)
  )
    return;
  const upper = parts.find((p) => p.joint.limb && p.joint.role === 'upper_limb');
  if (!upper) return;
  const lower =
    gap < 1 / scale
      ? parts.filter((p) => p.joint.role === 'lower_limb').sort((a, b) => b.max[1] - a.max[1])[0]
      : undefined;
  return { height: lower?.max[1] ?? upper.min[1], joint: lower?.joint };
};
const outlinePlan = (
  scale: number,
  doc: model.ProjectDocument,
  group: FigureGroup,
  box: ReturnType<typeof fitOutline>,
  faces: model.CubeFaceDirection[],
  gap: number,
) => {
  const {
    forward: [depth, sign],
    right: [axis],
  } = projectCardinalBasis(doc.settings.forward);
  const { parts } = group;
  box = { ...box, min: [...box.min], max: [...box.max] };
  if (box.plane && faces.length === 1) {
    const { axis } = box.plane;
    box.min[axis] = box.max[axis] = (box.min[axis] + box.max[axis]) / 2;
  }
  const end = parts.find((p) => p.joint.role === 'end_limb');
  const neck = gap && parts.find((p) => p.joint.role === 'neck');
  const knee = limbCut(scale, parts, faces, axis, depth, gap);
  if (knee) {
    if (box.min[axis] + box.max[axis] < 0) box.max[axis] += gap / 2;
    else box.min[axis] -= gap / 2;
  }
  const inset = gap === 1 / scale && !box.plane && !group.support && !group.tip && !group.detached;
  const front = sign === 1 ? box.max[depth] : box.min[depth];
  return model.CUBE_FACE_DIRECTIONS.filter((face) => faces.includes(face)).map((face) => {
    const side = CUBE_FACE_FRAMES[face].normal[axis] !== 0;
    const cut = side && knee;
    const min: model.Vec3 = cut ? [box.min[0], cut.height, box.min[2]] : box.min;
    const bottom = cut ? cut.joint : end?.joint;
    const binding = neck
      ? {
          axis: depth,
          edge: front,
          id: side ? neck.joint.id : parts[0]!.joint.id,
        }
      : bottom
        ? { axis: 1, edge: min[1], id: bottom.id }
        : undefined;
    // Share the allowed error between the facing plane and its missing
    // rear edge while leaving the profile at full depth.
    if (inset && !binding && face === doc.settings.forward) {
      const a: [number, number, number] = [...min],
        b: [number, number, number] = [...box.max];
      a[depth] = b[depth] = front - (sign * gap) / 2;
      return { face, min: a, max: b };
    }
    return { face, min, max: box.max, binding };
  });
};
// Check bindings across the chain before buying a missing vertical edge.
const reserveWalls = (
  scale: number,
  doc: model.ProjectDocument,
  groups: FigureGroup[],
  boxes: ReturnType<typeof fitOutline>[],
  faces: model.CubeFaceDirection[][],
  gap: number,
  worlds: ModelBoundsAnalysis['worlds'],
  { project, capacity }: ProjectedFigure,
) => {
  const front = doc.settings.forward;
  const back = CUBE_FACE_FRAMES[front].opposite;
  const options = groups.map((group, i) => {
    if (boxes[i]!.plane) return [];
    const sides = group.parts[0]!.joint.limb ? vertical : [front, back];
    return sides.filter((face) => !faces[i]!.includes(face));
  });
  const active = new Set(
    groups.filter((_, i) => options[i]!.length).map((g) => g.parts[0]!.driver),
  );
  // Only discretionary walls compete. Clear the ends already supplied by
  // the required walls of their chain without retaining their sample lists.
  const missing = new Uint8Array(capacity).fill(1);
  type Choice = { i: number; face: model.CubeFaceDirection };
  const providers = new Map<Choice, number[]>();
  for (const [i, group] of groups.entries()) {
    const { driver, binding } = group.parts[0]!;
    if (!active.has(driver)) continue;
    const selected = faces[i]!;
    for (const wall of outlinePlan(
      scale,
      doc,
      group,
      boxes[i]!,
      [...selected, ...options[i]!],
      gap,
    )) {
      const ends = contours.wallEndpoints(wall, binding, worlds, project);
      if (selected.includes(wall.face)) for (const end of ends) missing[end] = 0;
      else providers.set({ i, face: wall.face }, ends);
    }
  }
  const { keep } = reserveEndpoints(new Set<Choice>(), {
    providers,
    covered: missing,
  });
  for (const { i, face } of keep) faces[i]!.push(face);
  return keep.size;
};
