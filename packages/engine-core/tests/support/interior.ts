import { testStructureCatalog } from './look';
import { DEFAULT_TRAITS } from '../../src/project/program/syntax/schemas';
import type { AssetProfile } from '../../src/compiler/assets/contract';
export const boxProfile = (width = 1, height = 1, depth = 1): AssetProfile => ({
  ...DEFAULT_TRAITS,
  id: 'box',
  bounds: { min: [0, 0, 0], max: [width, height, depth] },
  footprint: [[0, 0, width, depth]],
  sockets: [],
  supportSurfaces: [],
});
import assert from 'node:assert/strict';
import { cell } from './blocks';
import type { InteriorRoomInput, SubVoxelBoxIR } from '../../src/compiler/structure/contract';
import { resolveStructuralOccupancy } from '../../src/compiler/structure/interior/occupancy';
import { buildInteriorShell } from '../../src/compiler/structure/interior/shell';
import type { CirculationSnapshot } from '../../src/compiler/structure/interior/circulationSnapshot';
import { placementResolver } from '../../src/compiler/structure/interior/placementAssets';
import { solveInteriorLayout } from '../../src/compiler/structure/interior/solver';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/partition';
import { gridOccupancyQuery } from '../../src/compiler/structure/meta/physics';

export const solidBoxFlags = { collides: true, contactShade: false, lightSource: false };
export const lampFlags = { ...solidBoxFlags, lightSource: true };

// Keep the parent geometry digests intact and check the newly explicit physics independently.
export function frozenGeometry(_key: string, value: unknown): unknown {
  if (
    !value ||
    typeof value !== 'object' ||
    !('tile_id' in value && 'from_16' in value && 'layer' in value)
  )
    return value;
  const { collides, contactShade, lightSource, fixture, clutter, ...geometry } =
    value as SubVoxelBoxIR;
  const tag = geometry.semantic_tag ?? '';
  const passable =
    /^(drapery:|floor_|baseboard_|wainscot_|molding_|ceiling_|window_pane_|partition_door|story[:_]|clutter:|wall_sconce|wall_frame|wall_shelf|corner_post|rug|alcove_(display|shrine|altar|tokonoma))/;
  assert.equal(collides, !passable.test(tag), geometry.id);
  assert.equal(
    lightSource,
    geometry.layer === 'emissive' || /neon|led_strip|strip_light|emissive/i.test(tag),
    geometry.id,
  );
  const caster =
    /leg|baseboard|plinth|beam|truss|pillar|pilaster|furniture|chair|table|bed|cabinet|wardrobe|counter|barrel|fireplace|bench|stove|anvil|loom|woodpile|trough|partition|wainscot|corner_post|carcass|frame|jamb|hearth|shelf|cradle|sack|basket|molding_window|molding_door|molding_stair|stair_storage|alcove/i;
  if (!lightSource && geometry.layer !== 'translucent')
    assert.equal(
      contactShade,
      geometry.contact_ao !== undefined || (!/^(floor_|rug|drapery)/.test(tag) && caster.test(tag)),
      geometry.id + ' ' + tag,
    );
  return geometry;
}

/** Test room physics is built from its shell and declared floor recesses. */
export const testStructure = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) =>
  resolveStructuralOccupancy(room, boxes, { physics: physicsOf(room) });

/** Structural occupancy of a hand-written room, with its volumes sculpted as in production. */
export const structureOf = (room: InteriorRoomInput) =>
  testStructure(room, buildSculptedVolumes(testStructureCatalog, room).boxes);

export const shellOf = (
  room: InteriorRoomInput,
  corbels: Parameters<typeof buildInteriorShell>[3] = [],
): ReturnType<typeof buildInteriorShell> =>
  buildInteriorShell(testStructureCatalog, room, structureOf(room), corbels);

/** Solves a hand-written room; `shellBoxes` defaults to an undecorated room. */
export const solveRoom = (
  room: InteriorRoomInput,
  shellBoxes: readonly SubVoxelBoxIR[] = [],
): ReturnType<typeof solveInteriorLayout> =>
  solveInteriorLayout(testStructureCatalog, room, structureOf(room), shellBoxes);

/** Circulation snapshot of exactly `boxes`, without running the layout solver. */
export const snapshotOf = (room: InteriorRoomInput, boxes: readonly SubVoxelBoxIR[]) =>
  solveInteriorLayout(
    testStructureCatalog,
    { ...room, props: [], stories: [], draperies: [] },
    testStructure(room, []),
    boxes,
  ).circulation;

/** Solid blocks of a hand-written room: plank shell, open openings and recessed pit floors. */
const physicsOf = (room: InteriorRoomInput) => {
  const [from, to] = [room.bounds_from, room.bounds_to];
  const size = [to[0] + 1, to[1] + 1, to[2] + 1] as const;
  const voxels = new Int32Array(size[0] * size[1] * size[2]);
  const fill = (a: readonly number[], b: readonly number[], state: number): void => {
    for (let y = a[1]!; y <= b[1]!; y += 1)
      for (let z = a[2]!; z <= b[2]!; z += 1)
        for (let x = a[0]!; x <= b[0]!; x += 1) voxels[(y * size[2] + z) * size[0] + x] = state;
  };
  fill(from, to, 1);
  fill(
    from.map((v) => v + 1),
    to.map((v) => v - 1),
    0,
  );
  for (const o of room.openings) fill(o.from, o.to, 0);
  for (const cell of buildSculptedVolumes(testStructureCatalog, room).sunken_cells)
    fill(cell, cell, 2);
  const states = ['minecraft:air', 'minecraft:oak_planks', 'minecraft:oak_slab[type=bottom]'];
  return gridOccupancyQuery({ size, voxels, states: states.map(cell) });
};

export const solidsOf = (room: InteriorRoomInput) => physicsOf(room).solidAt;

import type { CardinalFacing } from '../../src/project/structure/contract';
export const emptyHall = (): InteriorRoomInput => ({
  room_id: 'r',
  kind: 'hall',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: { floor_pattern: 'plank', baseboard: 'none', wainscot: 'none', ceiling: 'flat' },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [],
  volumes: [],
  seed: 1,
});

export const STEP: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

export const ceilingBeam =
  (top16: number) =>
  (x: number, z: number, bottom16: number): SubVoxelBoxIR => ({
    id: `beam_${x}_${z}`,
    from_16: [x * 16, 16 + bottom16, z * 16],
    to_16: [(x + 1) * 16, top16, (z + 1) * 16],
    ...solidBoxFlags,
    tile_id: 'oak_planks',
    layer: 'opaque',
    semantic_tag: 'ceiling_beam',
  });

export const auditGatesOf = (room: InteriorRoomInput, circulation: CirculationSnapshot) =>
  evaluateInteriorAudit(testStructureCatalog, {
    room,
    ir: {
      room_id: room.room_id,
      units_per_block: 16,
      boxes: [],
      clear_path_cells: circulation.clear_path_cells,
      corbel_blocked_cells: [],
    },
    circulation,
    solids: () => [],
    sunShafts: [],
    playableMeta: {
      schema_version: 1,
      room_id: room.room_id,
      acoustic_space: 'timber_room',
      hooks: [],
      clear_path_cells: circulation.clear_path_cells,
      walkable_ratio: circulation.walkable_ratio,
    },
  }).hard_gates;

export const stairHall = (): InteriorRoomInput => ({
  ...emptyHall(),
  openings: [
    { id: 'south', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] },
    { id: 'north', kind: 'door', wall: 'north', from: [8, 1, 0], to: [8, 2, 0] },
  ],
  stairs: [
    {
      id: 'st',
      style: 'straight',
      y_from: 0,
      y_to: 5,
      facing: 'east',
      exit_facing: 'east',
      step_cells: [
        [4, 1, 2],
        [5, 2, 2],
      ],
      entry_cells: [
        [3, 1, 2],
        [2, 1, 2],
      ],
      exit_cells: [[6, 6, 2]],
    },
  ],
});
