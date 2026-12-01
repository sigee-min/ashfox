import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import { parseBlockState } from '../../../project/structure/state';
import type {
  PlayableInteractable,
  PlayableLight,
  PlayableStructureMeta,
  PlayableZone,
  StructureGrid,
  StructureSocketMeta,
} from '../contract';
import { describeBlockState, type BlockDescriptor } from '../tiles/blocks';
import { collectInteriorColliders, mergeColliders } from './colliders';

const buildZones = (grid: StructureGrid): readonly PlayableZone[] => {
  const [w, _h, d] = grid.size;
  const hw = w / 2;
  const hd = d / 2;
  return grid.rooms.map((r) => ({
    id: r.name,
    kind: r.kind,
    from: [r.from[0] - hw, r.from[1], r.from[2] - hd],
    to: [r.to[0] + 1 - hw, r.to[1] + 1, r.to[2] + 1 - hd],
    enclosed: r.enclosed,
    acousticSpace: r.acousticSpace,
  }));
};

const hingePivotForDoor = (
  wx: number,
  wy: number,
  wz: number,
  facing: CardinalFacing,
  hinge: string | undefined,
): Vec3 => {
  const left = hinge !== 'right';
  if (facing === 'north') return [wx + (left ? -0.5 : 0.5), wy, wz - 0.5];
  if (facing === 'south') return [wx + (left ? 0.5 : -0.5), wy, wz + 0.5];
  if (facing === 'east') return [wx + 0.5, wy, wz + (left ? -0.5 : 0.5)];
  return [wx - 0.5, wy, wz + (left ? 0.5 : -0.5)];
};

const interactableKindFor = (
  name: string,
  props: Readonly<Record<string, string>>,
): PlayableInteractable['kind'] | null => {
  if (name.includes('_door') && !name.includes('trapdoor')) {
    return props.half === 'upper' ? null : 'door';
  }
  if (name.includes('chest')) return 'chest';
  if (name.includes('furnace')) return 'furnace';
  if (name.includes('anvil')) return 'anvil';
  if (name.includes('_bed')) return props.part === 'foot' ? null : 'bed';
  if (
    name.includes('table') ||
    name.includes('barrel') ||
    name.includes('cauldron') ||
    name.includes('lectern')
  ) {
    return 'workstation';
  }
  return null;
};

interface InteractablePaletteEntry {
  readonly kind: PlayableInteractable['kind'];
  readonly facing: CardinalFacing;
  readonly hinge: string | undefined;
}

const buildInteractablePalette = (
  states: readonly string[],
): readonly (InteractablePaletteEntry | null)[] =>
  states.map((s, idx) => {
    if (idx === 0) return null;
    const parsed = parseBlockState(s);
    const kind = interactableKindFor(parsed.name, parsed.properties);
    if (!kind) return null;
    const rawF = parsed.properties.facing;
    const facing: CardinalFacing =
      rawF === 'south' || rawF === 'east' || rawF === 'west' ? rawF : 'north';
    return { kind, facing, hinge: parsed.properties.hinge };
  });

const makeInteractable = (
  grid: StructureGrid,
  meta: InteractablePaletteEntry,
  x: number,
  y: number,
  z: number,
  seq: number,
): PlayableInteractable => {
  const [w, _h, d] = grid.size;
  const wx = x - w / 2 + 0.5;
  const wz = z - d / 2 + 0.5;
  const opening =
    meta.kind === 'door'
      ? grid.openings.find(
          (o) =>
            o.kind === 'door' && x >= o.from[0] && x <= o.to[0] && z >= o.from[2] && z <= o.to[2],
        )
      : undefined;
  return {
    id: `${meta.kind}_${seq}`,
    kind: meta.kind,
    position: [wx, y, wz],
    facing: meta.facing,
    ...(meta.kind === 'door'
      ? {
          hingePivot: hingePivotForDoor(wx, y, wz, meta.facing, meta.hinge),
        }
      : {}),
    ...(opening?.connectsRooms ? { connectsZones: opening.connectsRooms } : {}),
  };
};

const buildInteractables = (grid: StructureGrid): readonly PlayableInteractable[] => {
  const [w, h, d] = grid.size;
  const palette = buildInteractablePalette(grid.states);
  const out: PlayableInteractable[] = [];
  for (let idx = 0; idx < w * h * d; idx += 1) {
    const v = grid.voxels[idx]!;
    const meta = v > 0 ? palette[v]! : null;
    if (!meta) continue;
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    out.push(makeInteractable(grid, meta, x, y, z, out.length));
  }
  return out;
};

const isPassableVoxel = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  const v = grid.voxels[(y * d + z) * w + x]!;
  if (v <= 0) return true;
  const desc = descriptors[v]!;
  return (
    desc.shape === 'door' ||
    desc.shape === 'carpet' ||
    desc.shape === 'torch' ||
    desc.shape === 'lantern'
  );
};

const isWalkableNavCell = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, _h, d] = grid.size;
  const below = grid.voxels[((y - 1) * d + z) * w + x]!;
  return (
    below > 0 &&
    isPassableVoxel(grid, descriptors, x, y, z) &&
    isPassableVoxel(grid, descriptors, x, y + 1, z)
  );
};

const buildNavigation = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
): PlayableStructureMeta['navigation'] => {
  const [w, h, d] = grid.size;
  const entryCells: IntVec3[] = [];
  const floorSet = new Set<number>(grid.floors.map((f) => f.y));
  let walkableCellCount = 0;
  for (let idx = w * d; idx < (h - 1) * w * d; idx += 1) {
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    const v = grid.voxels[idx]!;
    if (v > 0 && descriptors[v]!.shape === 'door' && !grid.states[v]!.includes('half=upper')) {
      entryCells.push([x, y, z]);
    }
    if (isWalkableNavCell(grid, descriptors, x, y, z)) {
      walkableCellCount += 1;
      if (grid.floors.length === 0) floorSet.add(y - 1);
    }
  }
  if (floorSet.size === 0) floorSet.add(0);
  return {
    entryCells,
    walkableCellCount,
    floorLevels: [...floorSet].sort((a, b) => a - b),
  };
};

const transformSockets = (grid: StructureGrid): readonly StructureSocketMeta[] => {
  const [w, _h, d] = grid.size;
  const hw = w / 2;
  const hd = d / 2;
  return grid.sockets.map((s) => ({
    ...s,
    position: [s.position[0] - hw + 0.5, s.position[1], s.position[2] - hd + 0.5],
  }));
};

export const collectInteriorLights = (
  grid: StructureGrid,
  existing: readonly PlayableLight[],
): readonly PlayableLight[] => {
  const [w, , d] = grid.size;
  const [hw, hd] = [w / 2, d / 2];
  const seen = new Set(existing.map((l) => l.id));
  const out: PlayableLight[] = [...existing];
  for (const room of grid.interiors ?? []) {
    for (const hook of room.playable_meta.hooks) {
      if (hook.kind !== 'toggle_light' || seen.has(hook.light_id)) continue;
      seen.add(hook.light_id);
      out.push({
        id: hook.light_id,
        position: [hook.position[0] - hw, hook.position[1], hook.position[2] - hd],
        color: hook.color,
        intensity: 1.5,
        radius: 6,
        kind:
          hook.light_id.includes('hearth') || hook.light_id.includes('flame')
            ? 'hearth'
            : 'emissive_prop',
      });
    }
  }
  return out;
};

export const buildPlayableStructureMeta = (
  grid: StructureGrid,
  lights: readonly PlayableLight[],
  descriptors: readonly BlockDescriptor[] = grid.states.map(describeBlockState),
): PlayableStructureMeta => {
  const [w, h, d] = grid.size;
  return {
    schemaVersion: 1,
    id: grid.id,
    unitsPerBlock: 1,
    bounds: { min: [-w / 2, 0, -d / 2], max: [w / 2, h, d / 2] },
    colliders: [...mergeColliders(grid, descriptors), ...collectInteriorColliders(grid)],
    zones: buildZones(grid),
    lights: collectInteriorLights(grid, lights),
    interactables: buildInteractables(grid),
    sockets: transformSockets(grid),
    navigation: buildNavigation(grid, descriptors),
    ...(grid.interiors && grid.interiors.length > 0
      ? { interiors: grid.interiors.map((i) => i.playable_meta) }
      : {}),
  };
};
