/** Pure frame-box helpers that anchor structure lights and bound their indoor enclosure. */
import type { Vec3 } from '../../model/identity';
import type { StructureGrid as CompiledGrid } from '../structure/contract';
import { structureFrameOffset } from '../structure/spatial';
import { WorldSpatialBins } from './spatialBins';

export type StructureGrid = CompiledGrid;
type InteriorRoom = NonNullable<StructureGrid['interiors']>[number];

/** A box in the structure output frame, from its low corner to its high one. */
export interface FrameBox {
  readonly from: Vec3;
  readonly to: Vec3;
}

export const roomFrameBox = (grid: StructureGrid, room: InteriorRoom): FrameBox => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  const [ax, ay, az] = room.input.bounds_from;
  const [bx, by, bz] = room.input.bounds_to;
  return { from: [ax + dx, ay + dy, az + dz], to: [bx + 1 + dx, by + 1 + dy, bz + 1 + dz] };
};

const shellFrameBox = (grid: StructureGrid): FrameBox => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  return { from: [dx, dy, dz], to: [grid.size[0] + dx, grid.size[1] + dy, grid.size[2] + dz] };
};

/** The box of a declared room in the structure output frame. */
export const zoneFrameBox = (
  grid: StructureGrid,
  zone: StructureGrid['rooms'][number],
): FrameBox => {
  const [dx, dy, dz] = structureFrameOffset(grid);
  return {
    from: [zone.from[0] + dx, zone.from[1] + dy, zone.from[2] + dz],
    to: [zone.to[0] + 1 + dx, zone.to[1] + 1 + dy, zone.to[2] + 1 + dz],
  };
};

const frameBoxVolume = ({ from, to }: FrameBox): number =>
  (to[0] - from[0]) * (to[1] - from[1]) * (to[2] - from[2]);

/**
 * The box a viewer must stand in for a fixture's reserved indoor slot. The smallest declared zone
 * holding the fixture decides first: an open zone (a porch) leaves it with no enclosure, so it
 * ranks like any outdoor light, and an enclosed zone bounds it. Only a fixture in no zone falls
 * back to the whole building shell.
 */
export const indexLightEnclosures = (grid: StructureGrid) => {
  const shell = shellFrameBox(grid);
  const bins = new WorldSpatialBins<{ box: FrameBox; enclosed: boolean }>(
    Math.max(8, ...grid.size.map((n) => n / 16)),
  );
  const zones = grid.rooms.map((room) => ({
    enclosed: room.enclosed,
    box: zoneFrameBox(grid, room),
  }));
  zones.sort((a, b) => frameBoxVolume(a.box) - frameBoxVolume(b.box));
  for (const zone of zones) {
    const { from, to } = zone.box;
    bins.add({ minX: from[0], maxX: to[0], minZ: from[2], maxZ: to[2] }, zone);
  }
  return ([x, y, z]: Vec3): FrameBox | undefined => {
    const zone = bins.at(x, z)?.find(
      ({
        value: {
          box: { from, to },
        },
      }) => x >= from[0] && x <= to[0] && y >= from[1] && y <= to[1] && z >= from[2] && z <= to[2],
    )?.value;
    return zone && !zone.enclosed ? undefined : (zone?.box ?? shell);
  };
};
