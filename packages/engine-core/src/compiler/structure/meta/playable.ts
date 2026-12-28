import { ColliderBoundsIndex } from './colliderMerge';
import { brickField, writeCell, cellIndices, readCell, type BrickField } from '../bricks';

import type { Vec3 } from '../../../model/identity';
import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import type {
  PlayableInteractable,
  PlayableLight,
  PlayableStructureMeta,
  PlayableZone,
  StructureGrid,
  StructureOpeningMeta,
  StructureSocketMeta,
} from '../contract';
import { doorHingeCorner } from '../mesh/subvoxel';
import {
  classifyFootprintCell,
  isEnclosedRoom,
  cavityLightScale,
  readFacing,
  socketFramePoint,
  structureFrameOffset,
  packVoxelKey,
} from '../spatial';
import { stateParts } from '../../../project/structure/block';
import type { IntVec3 } from '../../../project/structure/contract';
import { describeBlockState, type BlockDescriptor, type GridState } from '../tiles';
import { collectInteriorColliders, mergeGridColliders } from './colliders';
import { isStandCell } from './physics';

// --- Interior lights & playable structure metadata ---

const tintHexWarm = (color: string, warmth: number) => {
  if (!warmth || !/^#[0-9a-f]{6}$/i.test(color)) return color;
  const ch = (start: number, loss: number) =>
    Math.round(parseInt(color.slice(start, start + 2), 16) * (1 - warmth * loss))
      .toString(16)
      .padStart(2, '0');
  return color.slice(0, 3) + ch(3, 0.2) + ch(5, 0.5);
};

const applyRoomLightTarget = (
  out: PlayableLight[],
  start: number,
  target: { readonly level: number; readonly warmth: number },
): void => {
  let total = 0;
  for (let n = start; n < out.length; n++) total += out[n]!.intensity;
  if (!total) return;
  for (let n = start; n < out.length; n++) {
    const light = out[n]!;
    out[n] = {
      ...light,
      color: tintHexWarm(light.color, target.warmth),
      intensity: target.level * (light.intensity / total),
    };
  }
};

export const collectInteriorLights = (grid: StructureGrid, existing: readonly PlayableLight[]) => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const seen = new Set(existing.map((l) => l.id));
  const out: PlayableLight[] = [...existing];
  const inactive = new Set<string>();
  for (const room of grid.interiors ?? []) {
    const start = out.length;
    for (const hook of room.playable_meta.hooks) {
      if (hook.kind !== 'toggle_light' || seen.has(hook.light_id)) continue;
      seen.add(hook.light_id);
      if (!hook.default_on) inactive.add(hook.light_id);
      out.push({
        id: hook.light_id,
        position: [hook.position[0] + dx, hook.position[1] + dy, hook.position[2] + dz],
        intensity: 12,
        kind: 'emissive_prop',
        radius: 6,
        ...hook.emission,
        color: hook.color,
      });
    }
    if (room.input.program?.light) applyRoomLightTarget(out, start, room.input.program.light);
    else {
      let total = 0;
      for (let n = start; n < out.length; n++) total += out[n]!.intensity;
      const scale = cavityLightScale(room.input.bounds_from, room.input.bounds_to, total);
      if (scale < 1) {
        for (let n = start; n < out.length; n++) {
          const light = out[n]!;
          out[n] = { ...light, intensity: light.intensity * scale };
        }
      }
    }
  }
  // Resolve the room budget once. Throwing a switch must not change another lamp’s power.
  return { all: out, initial: inactive.size ? out.filter((l) => !inactive.has(l.id)) : out };
};

const indexDoorOpenings = (
  openings: readonly StructureOpeningMeta[],
): ReadonlyMap<number, StructureOpeningMeta> => {
  const byCell = new Map<number, StructureOpeningMeta>();
  for (const opening of openings) {
    if (opening.kind !== 'door') continue;
    for (let y = opening.from[1]; y <= opening.to[1]; y += 1)
      for (let z = opening.from[2]; z <= opening.to[2]; z += 1)
        for (let x = opening.from[0]; x <= opening.to[0]; x += 1) {
          const key = packVoxelKey(x, y, z);
          byCell.set(key, byCell.get(key) ?? opening);
        }
  }
  return byCell;
};

const buildInteractablePalette = (
  states: readonly GridState[],
  descriptors: readonly BlockDescriptor[],
) =>
  states.map((s, idx) => {
    if (idx === 0) return null;
    const props = stateParts(s).properties;
    const desc = descriptors[idx]!;
    const kind =
      (desc.interact === 'door' && props.half === 'upper') ||
      (desc.interact === 'bed' && props.part === 'foot')
        ? null
        : desc.interact;
    return kind
      ? {
          kind: kind as PlayableInteractable['kind'],
          facing: readFacing(props),
          hinge: props.hinge,
        }
      : null;
  });

const buildInteractables = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): readonly PlayableInteractable[] => {
  const [w, , d] = grid.size;
  const originY = grid.originY ?? 0;
  const palette = buildInteractablePalette(grid.states, descriptors);
  const doorsByCell = indexDoorOpenings(grid.openings);
  const out: PlayableInteractable[] = [];
  for (const idx of cellIndices(grid.voxels, 1)) {
    const v = readCell(grid.voxels, idx);
    const meta = v > 0 ? palette[v]! : null;
    if (!meta) continue;
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    const [wx, wy, wz] = [x - w / 2 + 0.5, y + originY, z - d / 2 + 0.5];
    const connectsZones =
      meta.kind === 'door' ? doorsByCell.get(packVoxelKey(x, y, z))?.connectsRooms : undefined;
    const [cx, , cz] = meta.kind === 'door' ? doorHingeCorner(meta.facing, meta.hinge) : [0, 0, 0];
    out.push({
      id: `${meta.kind}_${out.length}`,
      kind: meta.kind,
      position: [wx, wy, wz],
      facing: meta.facing,
      ...(meta.kind === 'door' ? { hingePivot: [wx + cx / 16 - 0.5, wy, wz + cz / 16 - 0.5] } : {}),
      ...(connectsZones ? { connectsZones } : {}),
    });
  }
  return out;
};

const openObstructions = (grid: StructureGrid, interiors: PlayableStructureMeta['colliders']) => {
  const [w, , d] = grid.size;
  const obstacles = new ColliderBoundsIndex(interiors);
  const rooms = grid.rooms.filter(isEnclosedRoom);
  const floors = new Set(grid.floors.map((f) => f.y));
  return (x: number, y: number, z: number) => {
    // A room roof only serves as a deck when the author declares a floor there.
    if (
      !floors.has(y - 1) &&
      rooms.some(
        (r) => y > r.to[1] && classifyFootprintCell(x, z, r.from, r.to, r.shape) !== 'outside',
      )
    )
      return true;
    if (!interiors.length) return false;
    const from: IntVec3 = [x - w / 2, y + (grid.originY ?? 0), z - d / 2];
    const to: IntVec3 = [from[0] + 1, from[1] + 2, from[2] + 1];
    return obstacles.some({ from, to }, 0, (i) =>
      from.every((n, axis) => n < interiors[i]!.to[axis]! && to[axis]! > interiors[i]!.from[axis]!),
    );
  };
};

const buildNavigation = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  walkable: BrickField | undefined,
  interiors: PlayableStructureMeta['colliders'],
): PlayableStructureMeta['navigation'] => {
  const [w, h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const entryCells: IntVec3[] = [];
  const floorSet = new Set<number>(grid.floors.map((f) => f.y + originY));
  let walkableCellCount = 0;
  const blocked = walkable && openObstructions(grid, interiors);
  const record = (x: number, y: number, z: number) => {
    if (!isStandCell(grid, descriptors, x, y, z) || blocked?.(x, y, z)) return;
    if (walkable) writeCell(walkable, (y * d + z) * w + x, 1);
    walkableCellCount++;
    if (!grid.floors.length) floorSet.add(y - 1 + originY);
  };
  for (const idx of cellIndices(grid.voxels, 1)) {
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    const v = readCell(grid.voxels, idx);
    if (
      y >= 1 &&
      y < h - 1 &&
      descriptors[v]!.shape === 'door' &&
      grid.states[v]!.properties?.half !== 'upper'
    )
      entryCells.push([x, y + originY, z]);
    if (y >= 1 && readCell(grid.voxels, idx - w * d) <= 0) record(x, y, z);
    record(x, y + 1, z);
  }
  if (walkable)
    for (const {
      schema,
      position: [x, y, z],
    } of grid.sockets)
      if (
        schema === 'std.entry' &&
        !entryCells.some(([a, b, c]) => a === x && b === y + originY && c === z)
      )
        entryCells.push([x, y + originY, z]);
  if (floorSet.size === 0) floorSet.add(originY);
  return { entryCells, walkableCellCount, floorLevels: [...floorSet].sort((a, b) => a - b) };
};

export const buildPlayableStructureMeta = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lights: readonly PlayableLight[],
  descriptors: readonly BlockDescriptor[] = grid.states.map(describeBlockState),
): { playableMeta: PlayableStructureMeta; walkable: BrickField | undefined } => {
  const [w, h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const boundsMin: Vec3 = [-w / 2, originY, -d / 2];
  const boundsMax: Vec3 = [w / 2, h + originY, d / 2];
  const zones: PlayableZone[] = grid.rooms.map((r) => ({
    id: r.name,
    kind: r.kind,
    from: [r.from[0] - w / 2, r.from[1] + originY, r.from[2] - d / 2],
    to: [r.to[0] + 1 - w / 2, r.to[1] + 1 + originY, r.to[2] + 1 - d / 2],
    enclosed: r.enclosed,
    acousticSpace: r.acousticSpace,
  }));
  const subVols = zones
    .filter((z) => z.from[1] < 0)
    .map((z) => ({ id: z.id, min: z.from, max: [z.to[0], Math.min(0, z.to[1]), z.to[2]] as Vec3 }));
  if (subVols.length === 0 && boundsMin[1] < 0)
    subVols.push({ id: 'subterranean', min: boundsMin, max: [boundsMax[0], 0, boundsMax[2]] });
  const sockets: StructureSocketMeta[] = grid.sockets.map((s) => {
    const position = socketFramePoint(grid, s);
    return { ...s, position, ...(position[1] < 0 ? { subterranean: true } : {}) };
  });
  const walkable = grid.enclosure === 'open' ? brickField(grid.size) : undefined;
  const interiors = collectInteriorColliders(catalog, grid);
  return {
    walkable,
    playableMeta: {
      schemaVersion: 1,
      id: grid.id,
      unitsPerBlock: 1,
      bounds: { min: boundsMin, max: boundsMax },
      ...(subVols.length > 0 ? { subterraneanVolumes: subVols } : {}),
      colliders: [...mergeGridColliders(grid, descriptors, false), ...interiors],
      zones,
      lights,
      interactables: buildInteractables(grid, descriptors),
      sockets,
      navigation: buildNavigation(grid, descriptors, walkable, interiors),
      ...(grid.interiors?.length ? { interiors: grid.interiors.map((i) => i.playable_meta) } : {}),
    },
  };
};
