import { cellIndices, readCell } from '../bricks';

import type { RegionalLeaf } from '../../../../../library/sdk/spec/regionalIndex';
import type { SpatialBody, SpatialBox } from '../../../../../library/sdk/spec/spatial';
import type { ModelColliderSet } from '../../../model/collider';
import type { SceneGraph, SceneNode } from '../../../model/scene';
import { restPoint } from '../../../model/measurement/geometry';
import type { Vec3 } from '../../../model/identity';
import { add3, scale3, sub3 } from '../../../math/vec3';
import type { StructureGrid } from '../contract';
import { structureFrameOffset, socketFramePoint } from '../spatial';
import { boxYawCosSin } from '../interior/propFootprint';
import { gridOccupancyQuery } from './physics';

type Frames = Record<string, SpatialBody['frames'][string]>;
const unit: SpatialBody['frames'][string]['basis'] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

/** Join only identical cross-sections and metadata. No tolerance or gap filling. */
function sweep(boxes: readonly SpatialBox[], axis: number) {
  const groups = new Map<string, SpatialBox[]>();
  for (const box of boxes) {
    const key = JSON.stringify(box.filter((_, i) => i !== axis && i !== axis + 3));
    const row = groups.get(key) ?? [];
    row.push(box);
    groups.set(key, row);
  }
  const result: SpatialBox[] = [];
  for (const row of groups.values()) {
    const at = (b: SpatialBox, i: number) => b[i] as number;
    row.sort((a, b) => at(a, axis) - at(b, axis));
    let last: SpatialBox | undefined;
    for (const b of row) {
      if (!last || at(b, axis) > at(last, axis + 3)) {
        last = b;
        result.push(last);
      } else if (at(b, axis + 3) > at(last, axis + 3)) {
        const merged: [...SpatialBox] = [...last];
        merged[axis + 3] = at(b, axis + 3);
        last = merged;
        result[result.length - 1] = last;
      }
    }
  }
  return result;
}
export function spatialBoxes(boxes: SpatialBox[]) {
  for (const axis of [2, 4, 3]) boxes = sweep(boxes, axis);
  return boxes;
}

function interiors(
  grid: StructureGrid,
  boxes: SpatialBox[],
  frames: Frames,
  offset: Vec3,
  meters: number,
) {
  for (const [i, room] of (grid.interiors ?? []).entries()) {
    for (const b of room.ir.boxes) {
      if (b.leaf) {
        boxes.push([
          'door',
          b.tile_id,
          ...sub3(b.from_16, b.leaf.pivot),
          ...sub3(b.to_16, b.leaf.pivot),
          b.leaf.id,
        ]);
        continue;
      }
      if (!b.collides) continue;
      const pivot = b.pivot_16 ?? [0, 0, 0];
      const [c, s] = boxYawCosSin(b.rotation_y_deg);
      const key = 'fixture/' + i + '/' + b.id;
      const tag = b.pivot_16 ? key : undefined;
      if (tag)
        frames[tag] = {
          pos: scale3(add3(offset, pivot), meters / 16),
          basis: [
            [c, 0, s],
            [0, 1, 0],
            [-s, 0, c],
          ],
        };
      const delta = tag ? scale3(pivot, -1) : offset;
      const box = [
        'structure',
        b.tile_id,
        ...add3(delta, b.from_16),
        ...add3(delta, b.to_16),
      ] as const;
      boxes.push(tag ? [...box, tag] : box);
    }
  }
}

export function spatialGrid(grid: StructureGrid, meters: number): SpatialBody {
  const [w, , d] = grid.size;
  const offset = scale3(structureFrameOffset(grid), 16);
  const occupancy = gridOccupancyQuery(grid);
  const pivots = new Map(grid.leaves?.map((l) => [l.id, l.pivot]));
  const frames: Frames = {};
  const boxes: SpatialBox[] = [];
  for (const [id, pivot] of pivots)
    frames[id] = { pos: scale3(add3(offset, pivot), meters / 16), basis: unit };
  for (const i of cellIndices(grid.voxels, 1)) {
    const state = readCell(grid.voxels, i);
    if (state <= 0 || (grid.customTags.get(i) ?? null) != null) continue;
    const x = i % w,
      z = Math.floor(i / w) % d,
      y = Math.floor(i / (w * d));
    const { material } = grid.states[state]!.descriptor;
    const cell = add3(offset, [x * 16, y * 16, z * 16]);
    const pieces = occupancy.solidAt(x, y, z);
    const key = grid.leafCells?.[i];
    if (!key) {
      for (const b of pieces) {
        // A box crossing a cell edge belongs to the placing cell even after a neighbour edit.
        if (grid.states[state]!.collision && b.from.some((n, j) => n < 0 || b.to[j]! > 16)) {
          const owner = 'cell/' + cell.join('/');
          frames[owner] = { pos: scale3(cell, meters / 16), basis: unit };
          boxes.push(['structure', material, ...b.from, ...b.to, owner]);
        } else boxes.push(['structure', material, ...add3(cell, b.from), ...add3(cell, b.to)]);
      }
      continue;
    }
    const hinge = sub3(pivots.get(key)!, [x * 16, y * 16, z * 16]);
    for (const b of pieces)
      boxes.push(['door', material, ...sub3(b.from, hinge), ...sub3(b.to, hinge), key]);
  }
  interiors(grid, boxes, frames, offset, meters);
  const ports = grid.sockets.map((s) => ({
    ...s,
    position: scale3(socketFramePoint(grid, s), meters),
  }));
  return { boxes: spatialBoxes(boxes), frames, solids: [], sockets: [], ports };
}

/** Resolve the exact rest affine from the same chain as measureModelPhysics.
 * The part transform has already been applied to GameSolid vertices. */
export function spatialModel(scene: SceneGraph, set: ModelColliderSet) {
  const frames: Frames = Object.create(null);
  const sockets = set.spaces ?? [];
  const moving = Object.values(scene.nodes).filter((node) => node.kind === 'bone' && node.leaf);
  for (const { bone } of [
    ...set.colliders,
    ...sockets,
    ...moving.map((node) => ({ bone: node.id })),
  ]) {
    if (frames[bone]) continue;
    const chain: SceneNode[] = [];
    let node: SceneNode | undefined = scene.nodes[bone];
    if (!node) throw new Error('Missing spatial bone ' + bone);
    while (node?.kind === 'bone') {
      chain.push(node);
      node = node.parentId ? scene.nodes[node.parentId] : undefined;
    }
    const pos = restPoint([0, 0, 0], chain);
    const axis = (i: number) => sub3(restPoint(unit[i]!, chain), pos);
    frames[bone] = { pos: scale3(pos, 1 / 16), basis: [axis(0), axis(1), axis(2)] };
  }
  const leaves: RegionalLeaf[] = [];
  for (const node of moving) {
    if (node.kind !== 'bone' || !node.leaf) continue;
    const id = node.id;
    const frame = frames[id]!;
    const axis = unit['xyz'.indexOf(node.leaf.slice(-1))]!;
    const motion = node.leaf.startsWith('hinge') ? 'hinge' : 'slide';
    leaves.push({ id, pivot: scale3(frame.pos, 16), axis, motion, role: 'exterior', rest: 0 });
  }
  const body: SpatialBody = { boxes: [], frames, solids: set.colliders, sockets, ports: [] };
  return { body, leaves: leaves.length ? leaves : undefined };
}

/** Hook volumes have already had their parent and placement transforms applied.
 * Keep the authored axes, including any shear, instead of the enclosing AABB. */
export function spatialVolumes(
  body: SpatialBody,
  volumes: readonly import('../../../hooks/contract').CompiledVolume[],
  unitMeters: number,
  blockMeters: number,
): SpatialBody {
  if (!volumes.length) return body;
  const frames = { ...body.frames };
  const boxes = [...body.boxes];
  for (const { id, schema, space, obb } of volumes) {
    if (space !== '3d' || obb.halfExtents.some((v) => v <= 0)) continue;
    const key = 'volume/' + id;
    const half = scale3(obb.halfExtents, (16 * unitMeters) / blockMeters);
    frames[key] = { pos: scale3(obb.center, unitMeters), basis: obb.axes };
    boxes.push(['trigger', schema, ...scale3(half, -1), ...half, key]);
  }
  return { ...body, boxes, frames };
}
