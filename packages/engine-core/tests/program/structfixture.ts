import { posix } from 'node:path';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import type {
  InteriorRoomInput,
  InteriorSubVoxelIR,
} from '../../src/compiler/structure/interior/contract';
import {
  compileStructureUnits,
  parseStructureSource,
  type CompiledModel,
  type StructureSourceUnit,
} from '../../src/index';
import { publishReadonly } from '../../src/readonlyBuffer';
import { cell } from '../support/blocks';
import { emptyHall } from '../support/interior';
import { fixtureProfile, testStructureCatalog } from '../support/look';

export const resolveRel = (owner: string, spec: string): string =>
  posix.normalize(posix.join(posix.dirname(owner), spec));

export const compileStructUnit = (
  unit: StructureSourceUnit,
  file = 'test.ashfox',
  customModel?: CompiledModel,
  customKey = `${file}#fixture`,
) =>
  compileStructureUnits(
    customModel
      ? {
          ...testStructureCatalog,
          profiles: new Map([[customKey, fixtureProfile(file, customModel, 'ceiling')]]),
        }
      : testStructureCatalog,
    file,
    new Map([[file, unit]]),
    customModel ? { [customKey]: customModel } : {},
    resolveRel,
  );

export const compileStruct = (source: string, file = 'test.ashfox') =>
  compileStructUnit(parseStructureSource(source, file), file);

export const roomOf = (overrides: Partial<InteriorRoomInput> = {}): InteriorRoomInput => ({
  ...emptyHall(),
  ...overrides,
});

export const makeRoomGrid = (
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
  opts: {
    readonly id?: string;
    readonly size?: readonly [number, number, number];
    readonly states?: readonly string[];
    readonly fillCell?: (x: number, y: number, z: number) => number;
  } = {},
): StructureGrid => {
  const [w, h, d] = opts.size ?? [10, 6, 10];
  const voxels = new Int32Array(w * h * d);
  if (opts.fillCell) {
    for (let y = 0; y < h; y += 1)
      for (let z = 0; z < d; z += 1)
        for (let x = 0; x < w; x += 1) voxels[(y * d + z) * w + x] = opts.fillCell(x, y, z);
  }
  return {
    id: opts.id ?? 'room_grid',
    trim: testStructureCatalog.trim,
    dataVersion: 3955,
    size: [w, h, d],
    density: 1,
    seed: 1,
    states: (opts.states ?? ['minecraft:air']).map(cell),
    voxels: publishReadonly(voxels),
    customTags: new Array(w * h * d).fill(null),
    customPlacements: [],
    rooms: [],
    floors: [],
    openings: [],
    sockets: [],
    hasRoofTrim: false,
    roofCount: 0,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 1,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
    interiors: [
      {
        room_id: room.room_id,
        input: room,
        ir,
        contact_ao_strength: 0.45,
        sun_shafts: [],
        window_panes: [],
        nbt_lowering: {
          data_version: 3955,
          size: [w, h, d],
          palette: ['minecraft:air'],
          blocks: [],
          clearance: { min_headroom_b: 4, blocked_opening_count: 0, passed: true },
        },
        playable_meta: {
          schema_version: 1,
          room_id: room.room_id,
          acoustic_space: 'timber_room',
          hooks: [],
          clear_path_cells: [],
          walkable_ratio: 1,
        },
        audit: {
          schema_version: 1,
          passed: true,
          score: 90,
          grade: 'excellent',
          hard_gates: [],
          submetrics: [],
          metrics: {
            volume_feature_count: 0,
            shell_layer_count: 5,
            light_fixture_count: 0,
            sunlit_opening_count: 0,
            organic_calibration_delta: 0,
            clear_path_ratio: 1,
            min_headroom_b: 4,
            comfortable_headroom_ratio: 1,
            floating_block_count: 0,
            blocked_opening_count: 0,
            playable_hook_count: 0,
          },
        },
        custom_mounts: [],
      },
    ],
  };
};
