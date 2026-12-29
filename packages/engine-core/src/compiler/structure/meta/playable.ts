import { ColliderBoundsIndex } from './colliderMerge';
import { brickField, writeCell, cellIndices, readCell, type BrickField } from '../bricks';

import type { Vec3 } from '../../../model/identity';
import type { SurfaceCatalog } from '../../surface/surfaceLookup';
import type {
  PlayableCollider,
  PlayableInteractable,
  PlayableLight,
  PlayableStructureMeta,
  PlayableZone,
  StructureGrid,
  StructureSocketMeta,
} from '../contract';
import type { HooksDocument } from '../../../hooks/contract';
import {
  visitFootprintBoxes,
  cavityLightScale,
  readFacing,
  socketFramePoint,
  structureFrameOffset,
} from '../spatial';
import { stateParts } from '../../../project/structure/block';
import type { IntVec3 } from '../../../project/structure/contract';
import { describeBlockState, type BlockDescriptor, type GridState } from '../tiles';
import { collectInteriorColliders, mergeGridColliders } from './colliders';
import { isStandCell } from './physics';

// --- Interior lights & playable structure metadata ---

export const collectInteriorLights = (
  grid: StructureGrid,
  existing: readonly PlayableLight[],
  installed = false,
) => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const seen = new Set(existing.map((l) => l.id));
  const out: PlayableLight[] = [...existing];
  const inactive = new Set<string>();
  for (const room of grid.interiors ?? []) {
    const start = out.length;
    for (const hook of room.playable_meta.hooks) {
      if (installed && room.anchors?.some((a) => a.id === hook.id)) continue;
      if (hook.kind !== 'toggle_light' || seen.has(hook.id)) continue;
      seen.add(hook.id);
      if (!hook.default_on) inactive.add(hook.id);
      out.push({
        id: hook.id,
        position: [hook.position[0] + dx, hook.position[1] + dy, hook.position[2] + dz],
        ...hook.emission,
        color: hook.color,
      });
    }
    if (installed) continue;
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
  // Resolve the room budget once. Throwing a switch must not change another lamp’s power.
  return { all: out, initial: inactive.size ? out.filter((l) => !inactive.has(l.id)) : out };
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
      (desc.shape === 'door' && props.half === 'upper') ||
      (desc.interact === 'bed' && props.part === 'foot')
        ? null
        : desc.interact;
    return kind
      ? {
          kind: kind as PlayableInteractable['kind'],
          facing: readFacing(props),
        }
      : null;
  });

const buildInteractables = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  hooks: HooksDocument | undefined,
): readonly PlayableInteractable[] => {
  const [w, , d] = grid.size;
  const originY = grid.originY ?? 0;
  const palette = buildInteractablePalette(grid.states, descriptors);
  const panels = new Map(grid.panels?.map((p) => [p.source, p]));
  const bindings = new Map(
    hooks?.anchors
      .filter((a) => a.capability?.kind === 'hinge' || a.capability?.kind === 'slide')
      .map((a) => [a.placement, a]),
  );
  const out: PlayableInteractable[] = [];
  for (const idx of cellIndices(grid.voxels, 1)) {
    const v = readCell(grid.voxels, idx);
    const meta = v > 0 ? palette[v]! : null;
    if (!meta) continue;
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    const [wx, wy, wz] = [x - w / 2 + 0.5, y + originY, z - d / 2 + 0.5];
    const panel = panels.get(idx);
    const binding = panel && bindings.get(panel.placement);
    const connectsZones = panel?.opening?.connectsRooms;
    out.push({
      id: binding?.id ?? `${meta.kind}_${out.length}`,
      kind: meta.kind,
      position: [wx, wy, wz],
      facing: meta.facing,
      ...(binding
        ? {
            panel: {
              capability: binding.capability,
              placement: binding.placement,
              ...(binding.aperture ? { aperture: binding.aperture } : {}),
              position: binding.position,
            },
          }
        : {}),
      ...(connectsZones ? { connectsZones } : {}),
    });
  }
  return out;
};

const openObstructions = (grid: StructureGrid, interiors: readonly PlayableCollider[]) => {
  const [w, , d] = grid.size;
  const obstacles = new ColliderBoundsIndex(interiors);
  return (x: number, y: number, z: number) => {
    const from: IntVec3 = [x - w / 2, y + (grid.originY ?? 0), z - d / 2];
    const to: IntVec3 = [from[0] + 1, from[1] + 2, from[2] + 1];
    return obstacles.some({ from, to }, 0, (i) =>
      from.every((n, axis) => n < interiors[i]!.to[axis]! && to[axis]! > interiors[i]!.from[axis]!),
    );
  };
};

// A floor supplies elevation. Its rooms supply the actual footprint, including open courtyards.
const visitWalkingSurfaces = (
  grid: StructureGrid,
  record: (x: number, y: number, z: number) => void,
) => {
  const footprint = ([x0, y, z0]: IntVec3, [x1, , z1]: IntVec3) => {
    for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) record(x, y + 1, z);
  };
  for (const room of grid.rooms) visitFootprintBoxes(room, footprint);
  for (const stair of grid.stairs ?? []) {
    // Treads and turn landings are supports. Approach cells already describe feet.
    for (const [x, y, z] of stair.stepCells) record(x, y + 1, z);
    for (const cell of stair.entryCells) record(...cell);
    for (const cell of stair.exitCells) record(...cell);
  }
};

const scanNavigation = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  authored: boolean,
  record: (x: number, y: number, z: number) => void,
) => {
  const [w, h, d] = grid.size;
  const entryCells: IntVec3[] = [];
  for (const idx of cellIndices(grid.voxels, 1)) {
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    const v = readCell(grid.voxels, idx);
    if (
      y >= 1 &&
      y < h - 1 &&
      descriptors[v]!.shape === 'door' &&
      grid.states[v]!.properties?.half !== 'upper'
    )
      entryCells.push([x, y, z]);
    if (authored) {
      if (descriptors[v]!.climbable) record(x, y, z);
    } else {
      if (y >= 1 && readCell(grid.voxels, idx - w * d) <= 0) record(x, y, z);
      record(x, y + 1, z);
    }
  }
  return entryCells;
};

const buildNavigation = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  walkable: BrickField | undefined,
  interiors: readonly PlayableCollider[],
): PlayableStructureMeta['navigation'] => {
  const [w, , d] = grid.size;
  const originY = grid.originY ?? 0;
  const floorSet = new Set<number>(grid.floors.map((f) => f.y + originY));
  let walkableCellCount = 0;
  const authored = walkable !== undefined && grid.rooms.length > 0;
  const blocked = walkable && interiors.length ? openObstructions(grid, interiors) : undefined;
  const record = (x: number, y: number, z: number) => {
    if (!isStandCell(grid, descriptors, x, y, z) || blocked?.(x, y, z)) return;
    if (walkable) {
      const idx = (y * d + z) * w + x;
      if (readCell(walkable, idx)) return;
      writeCell(walkable, idx, 1);
    }
    walkableCellCount++;
    if (!grid.floors.length) floorSet.add(y - 1 + originY);
  };
  const entryCells = scanNavigation(grid, descriptors, authored, record);
  if (walkable)
    for (const {
      capability,
      position: [x, y, z],
    } of grid.sockets)
      if (
        capability?.kind === 'entry' &&
        !entryCells.some(([a, b, c]) => a === x && b === y && c === z)
      )
        entryCells.push([x, y, z]);
  if (authored) {
    visitWalkingSurfaces(grid, record);
    entryCells.forEach((cell) => record(...cell));
  }
  if (floorSet.size === 0) floorSet.add(originY);
  return {
    entryCells: entryCells.map(([x, y, z]) => [x, y + originY, z]),
    walkableCellCount,
    floorLevels: [...floorSet].sort((a, b) => a - b),
  };
};

export const buildPlayableStructureMeta = (
  catalog: SurfaceCatalog,
  grid: StructureGrid,
  lights: readonly PlayableLight[],
  hooks: HooksDocument | undefined,
  descriptors: readonly BlockDescriptor[] = grid.states.map(describeBlockState),
): {
  colliders: import('../../../model/collider').ModelColliderSet;
  playableMeta: PlayableStructureMeta;
  walkable: BrickField | undefined;
} => {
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
    colliders: {
      profile: 'prop',
      aabb: { min: boundsMin, max: boundsMax },
      colliders: [...mergeGridColliders(grid, descriptors), ...interiors].map(
        ({ from: min, to: max }) => ({ shape: 'box', bone: 'root', min, max }),
      ),
    },
    playableMeta: {
      schemaVersion: 1,
      id: grid.id,
      unitsPerBlock: 1,
      bounds: { min: boundsMin, max: boundsMax },
      ...(subVols.length > 0 ? { subterraneanVolumes: subVols } : {}),
      zones,
      lights,
      interactables: buildInteractables(grid, descriptors, hooks),
      sockets,
      navigation: buildNavigation(grid, descriptors, walkable, interiors),
      ...(grid.interiors?.length ? { interiors: grid.interiors.map((i) => i.playable_meta) } : {}),
    },
  };
};
