import type { GridState } from '../../../compiler/structure/tiles/blocks';
import { stateParts } from '../../../project/structure/block';
import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';

import type {
  PlayableInteractable,
  PlayableLight,
  PlayableStructureMeta,
  PlayableZone,
  StructureGrid,
  StructureOpeningMeta,
  StructureSocketMeta,
} from '../contract';
import { describeBlockState, type BlockDescriptor } from '../tiles/blocks';
import { readFacing } from '../gridQuery';
import { packVoxelKey } from '../tiles/voxelKey';
import { doorHingeCorner } from '../mesh/subvoxel';
import { isStandCell } from './blockPhysics';
import { socketFramePoint } from './frame';
import { collectInteriorColliders, mergeColliders } from './colliders';
import { collectInteriorLights } from './interiorLights';

const buildZones = (grid: StructureGrid): readonly PlayableZone[] => {
  const [w, _h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const hw = w / 2;
  const hd = d / 2;
  return grid.rooms.map((r) => ({
    id: r.name,
    kind: r.kind,
    from: [r.from[0] - hw, r.from[1] + originY, r.from[2] - hd],
    to: [r.to[0] + 1 - hw, r.to[1] + 1 + originY, r.to[2] + 1 - hd],
    enclosed: r.enclosed,
    acousticSpace: r.acousticSpace,
  }));
};

/** Hinge post of the door leaf, from the same box frame the mesher draws the leaf in. */
const hingePivotForDoor = (
  wx: number,
  wy: number,
  wz: number,
  facing: CardinalFacing,
  hinge: string | undefined,
): Vec3 => {
  const [cx, _cy, cz] = doorHingeCorner(facing, hinge);
  return [wx + cx / 16 - 0.5, wy, wz + cz / 16 - 0.5];
};

const interactableKindFor = (
  desc: BlockDescriptor,
  props: Readonly<Record<string, string>>,
): PlayableInteractable['kind'] | null => {
  if (desc.interact === 'door' && props.half === 'upper') return null;
  if (desc.interact === 'bed' && props.part === 'foot') return null;
  return desc.interact;
};

interface InteractablePaletteEntry {
  readonly kind: PlayableInteractable['kind'];
  readonly facing: CardinalFacing;
  readonly hinge: string | undefined;
}

const buildInteractablePalette = (
  states: readonly GridState[],
  descriptors: readonly BlockDescriptor[],
): readonly (InteractablePaletteEntry | null)[] =>
  states.map((s, idx) => {
    if (idx === 0) return null;
    const parsed = stateParts(s);
    const kind = interactableKindFor(descriptors[idx]!, parsed.properties);
    if (!kind) return null;
    const facing = readFacing(parsed.properties);
    return { kind, facing, hinge: parsed.properties.hinge };
  });

const indexDoorOpenings = (
  openings: readonly StructureOpeningMeta[],
): ReadonlyMap<number, StructureOpeningMeta> => {
  const byCell = new Map<number, StructureOpeningMeta>();
  for (const opening of openings) {
    if (opening.kind !== 'door') continue;
    const { from, to } = opening;
    for (let y = from[1]; y <= to[1]; y += 1) {
      for (let z = from[2]; z <= to[2]; z += 1) {
        for (let x = from[0]; x <= to[0]; x += 1) {
          const key = packVoxelKey(x, y, z);
          byCell.set(key, byCell.get(key) ?? opening);
        }
      }
    }
  }
  return byCell;
};

const makeInteractable = (
  grid: StructureGrid,
  meta: InteractablePaletteEntry,
  x: number,
  y: number,
  z: number,
  seq: number,
  connectsZones: PlayableInteractable['connectsZones'],
): PlayableInteractable => {
  const [w, _h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const wx = x - w / 2 + 0.5;
  const wy = y + originY;
  const wz = z - d / 2 + 0.5;
  return {
    id: `${meta.kind}_${seq}`,
    kind: meta.kind,
    position: [wx, wy, wz],
    facing: meta.facing,
    ...(meta.kind === 'door'
      ? {
          hingePivot: hingePivotForDoor(wx, wy, wz, meta.facing, meta.hinge),
        }
      : {}),
    ...(connectsZones ? { connectsZones } : {}),
  };
};

const buildInteractables = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): readonly PlayableInteractable[] => {
  const [w, h, d] = grid.size;
  const palette = buildInteractablePalette(grid.states, descriptors);
  const doorsByCell = indexDoorOpenings(grid.openings);
  const out: PlayableInteractable[] = [];
  for (let idx = 0; idx < w * h * d; idx += 1) {
    const v = grid.voxels[idx]!;
    const meta = v > 0 ? palette[v]! : null;
    if (!meta) continue;
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    const connectsZones =
      meta.kind === 'door' ? doorsByCell.get(packVoxelKey(x, y, z))?.connectsRooms : undefined;
    out.push(makeInteractable(grid, meta, x, y, z, out.length, connectsZones));
  }
  return out;
};

const buildNavigation = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): PlayableStructureMeta['navigation'] => {
  const [w, h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const entryCells: IntVec3[] = [];
  const floorSet = new Set<number>(grid.floors.map((f) => f.y + originY));
  let walkableCellCount = 0;
  for (let idx = w * d; idx < (h - 1) * w * d; idx += 1) {
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    const v = grid.voxels[idx]!;
    if (v > 0 && descriptors[v]!.shape === 'door' && grid.states[v]!.properties?.half !== 'upper') {
      entryCells.push([x, y + originY, z]);
    }
    if (isStandCell(grid, descriptors, x, y, z)) {
      walkableCellCount += 1;
      if (grid.floors.length === 0) floorSet.add(y - 1 + originY);
    }
  }
  if (floorSet.size === 0) floorSet.add(originY);
  return {
    entryCells,
    walkableCellCount,
    floorLevels: [...floorSet].sort((a, b) => a - b),
  };
};

const collectSubterraneanVolumes = (
  zones: readonly PlayableZone[],
  boundsMin: Vec3,
  boundsMax: Vec3,
): readonly { readonly id: string; readonly min: Vec3; readonly max: Vec3 }[] => {
  const out: { readonly id: string; readonly min: Vec3; readonly max: Vec3 }[] = [];
  for (const z of zones) {
    if (z.from[1] >= 0) continue;
    out.push({ id: z.id, min: z.from, max: [z.to[0], Math.min(0, z.to[1]), z.to[2]] });
  }
  if (out.length === 0 && boundsMin[1] < 0) {
    out.push({ id: 'subterranean', min: boundsMin, max: [boundsMax[0], 0, boundsMax[2]] });
  }
  return out;
};

const transformSockets = (grid: StructureGrid): readonly StructureSocketMeta[] =>
  grid.sockets.map((s) => {
    const position = socketFramePoint(grid, s);
    return { ...s, position, ...(position[1] < 0 ? { subterranean: true } : {}) };
  });

export const buildPlayableStructureMeta = (
  catalog: import('../../surface/surfaceLookup').SurfaceCatalog,
  grid: StructureGrid,
  lights: readonly PlayableLight[],
  descriptors: readonly BlockDescriptor[] = grid.states.map(describeBlockState),
): PlayableStructureMeta => {
  const [w, h, d] = grid.size;
  const originY = grid.originY ?? 0;
  const boundsMin: Vec3 = [-w / 2, originY, -d / 2];
  const boundsMax: Vec3 = [w / 2, h + originY, d / 2];
  const zones = buildZones(grid);
  const subVols = collectSubterraneanVolumes(zones, boundsMin, boundsMax);
  return {
    schemaVersion: 1,
    id: grid.id,
    unitsPerBlock: 1,
    bounds: { min: boundsMin, max: boundsMax },
    ...(subVols.length > 0 ? { subterraneanVolumes: subVols } : {}),
    colliders: [...mergeColliders(grid, descriptors), ...collectInteriorColliders(catalog, grid)],
    zones,
    lights: collectInteriorLights(grid, lights),
    interactables: buildInteractables(grid, descriptors),
    sockets: transformSockets(grid),
    navigation: buildNavigation(grid, descriptors),
    ...(grid.interiors && grid.interiors.length > 0
      ? { interiors: grid.interiors.map((i) => i.playable_meta) }
      : {}),
  };
};
