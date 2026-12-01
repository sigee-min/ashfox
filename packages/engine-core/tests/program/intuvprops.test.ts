import assert from 'node:assert/strict';
import { BatchStore } from '../../src/compiler/structure/mesh/batch';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type InteriorStoryKind,
  type InteriorSubVoxelIR,
  type StyleDna,
  type SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { emitInteriorBakedMeshes } from '../../src/compiler/structure/interior/mesh';
import { compileInteriorProp } from '../../src/compiler/structure/interior/props';
import {
  computeInteriorRadiosity,
  computeRadiosityColorContrast,
  defaultRadiosityConfig,
} from '../../src/compiler/structure/interior/radiosity';
import { compileStoryVignette } from '../../src/compiler/structure/interior/vignettes';
import { compileStructureUnits, parseStructureSource } from '../../src/index';

const makeMinimalGrid = (room: InteriorRoomInput, ir: InteriorSubVoxelIR): StructureGrid => {
  const [w, h, d] = [10, 6, 10];
  const radiosity = computeInteriorRadiosity(room, ir);
  return {
    id: 'uv_test',
    dataVersion: 3955,
    size: [w, h, d],
    density: 1,
    seed: 1,
    states: ['minecraft:air'],
    voxels: new Int32Array(w * h * d),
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
      furnishCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
    interiors: [
      {
        room_id: room.room_id,
        input: room,
        ir,
        radiosity,
        radiosity_config: defaultRadiosityConfig(room.style_dna.mood),
        sun_shafts: [],
        window_panes: [],
        nbt_lowering: {
          data_version: 3955,
          size: [w, h, d],
          palette: ['minecraft:air'],
          blocks: [],
          clearance: {
            min_headroom_b: 4,
            floating_block_count: 0,
            blocked_opening_count: 0,
            passed: true,
          },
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
            bounce_color_contrast: 0.2,
            sun_shaft_count: 0,
            organic_calibration_delta: 0,
            clear_path_ratio: 1,
            min_headroom_b: 4,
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

const baseRoom = (style_dna: StyleDna): InteriorRoomInput => ({
  room_id: 'uv_room',
  kind: 'tavern',
  style_dna,
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'beamed',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [9, 5, 9],
  openings: [],
  volumes: [],
  seed: 42,
});

const assertQuadProportionalUvs = (
  batch: ReturnType<BatchStore['get']>,
  expectedAreaUnitsSq: number,
): void => {
  const pos = batch.positions.toArray();
  const nrm = batch.normals.toArray();
  const uvs = batch.uvs.toArray();
  const idx = batch.indices.toArray();
  assert.ok(uvs.length > 0 && idx.length % 6 === 0);
  let totalWorldArea = 0;
  for (let v = 0; v < uvs.length; v += 2) {
    assert.ok(uvs[v]! >= 0 && uvs[v]! <= 1, `u out of [0,1]: ${uvs[v]}`);
    assert.ok(uvs[v + 1]! >= 0 && uvs[v + 1]! <= 1, `v out of [0,1]: ${uvs[v + 1]}`);
  }
  const quadCount = pos.length / 12;
  for (let q = 0; q < quadCount; q += 1) {
    const pBase = q * 12;
    const uBase = q * 8;
    const nx = Math.abs(nrm[pBase]!);
    const ny = Math.abs(nrm[pBase + 1]!);
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let c = 0; c < 4; c += 1) {
      minX = Math.min(minX, pos[pBase + c * 3]!);
      maxX = Math.max(maxX, pos[pBase + c * 3]!);
      minY = Math.min(minY, pos[pBase + c * 3 + 1]!);
      maxY = Math.max(maxY, pos[pBase + c * 3 + 1]!);
      minZ = Math.min(minZ, pos[pBase + c * 3 + 2]!);
      maxZ = Math.max(maxZ, pos[pBase + c * 3 + 2]!);
    }
    const duWorld = nx > 0.5 ? maxZ - minZ : maxX - minX;
    const dvWorld = ny > 0.5 ? maxZ - minZ : maxY - minY;
    const duUv = Math.abs(uvs[uBase + 2]! - uvs[uBase]!);
    const dvUv = Math.abs(uvs[uBase + 5]! - uvs[uBase + 1]!);
    assert.ok(Math.abs(duUv - duWorld) < 1e-5, `U span ${duUv} must match world span ${duWorld}`);
    assert.ok(Math.abs(dvUv - dvWorld) < 1e-5, `V span ${dvUv} must match world span ${dvWorld}`);
    totalWorldArea += duWorld * dvWorld;
  }
  assert.ok(
    Math.abs(totalWorldArea - expectedAreaUnitsSq) < 1e-4,
    `Expected total surface area ${expectedAreaUnitsSq}, got ${totalWorldArea}`,
  );
};

const testProportionalWorldSpaceBoxProjectedUvs = (): void => {
  const dna: StyleDna = { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 };
  const room = baseRoom(dna);
  const tabletop: SubVoxelBoxIR = {
    id: 'tabletop',
    from_16: [16, 29.5, 16],
    to_16: [64, 32, 32],
    tile_id: 'oak_planks',
    layer: 'opaque',
  };
  const thinLeg: SubVoxelBoxIR = {
    id: 'leg',
    from_16: [3, 0, 3],
    to_16: [4.5, 7, 4.5],
    tile_id: 'timber_trim',
    layer: 'opaque',
  };
  const mullion: SubVoxelBoxIR = {
    id: 'mullion',
    from_16: [21, 10, 21],
    to_16: [22.2, 24, 22.2],
    tile_id: 'iron_flue',
    layer: 'opaque',
  };
  const grid = makeMinimalGrid(room, {
    room_id: room.room_id,
    units_per_block: SUBVOXEL_UNITS_PER_BLOCK,
    boxes: [tabletop, thinLeg, mullion],
    clear_path_cells: [],
    corbel_blocked_cells: [],
  });
  const batches = new BatchStore();
  emitInteriorBakedMeshes(grid, batches, {}, 99);

  // Tabletop: 3 x 1 x (2.5/16) blocks -> area = 2*(3*1 + 3*(2.5/16) + 1*(2.5/16))
  assertQuadProportionalUvs(
    batches.get('opaque', 'oak_planks'),
    2 * (3 + 3 * (2.5 / 16) + 2.5 / 16),
  );
  // Thin leg: (1.5/16) x (7/16) x (1.5/16)
  assertQuadProportionalUvs(
    batches.get('opaque', 'timber_trim'),
    2 * ((1.5 / 16) * (1.5 / 16) + 2 * (1.5 / 16) * (7 / 16)),
  );
  // Mullion spanning y=10..24 (crosses voxel boundary y=16): (1.2/16) x (14/16) x (1.2/16)
  const ironBatch = batches.get('opaque', 'iron_flue');
  assertQuadProportionalUvs(ironBatch, 2 * ((1.2 / 16) * (1.2 / 16) + 2 * (1.2 / 16) * (14 / 16)));
  assert.ok(ironBatch.positions.toArray().length / 12 > 6, 'Boundary-crossing mullion must tile');

  // Verify full structure compile keeps all atlas UVs strictly inside [0, 1].
  const src = `ashfox 1 structure uv_struct { size = (11b, 7b, 11b); palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } floor f { y = 0b; height = 5b; room r { from = (1b, 1b); size = (9b, 9b); kind = tavern; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; } dining_set d { at = (4, 1, 4); size = (3, 1); facing = north; } counter bar { at = (2, 1, 2); size = (3, 1); facing = south; } } } facade r.south { door { at = center; width = 1b; height = 2b; block = door; } } } }`;
  const product = compileStructureUnits(
    'uv.ashfox',
    new Map([['uv.ashfox', parseStructureSource(src, 'uv.ashfox')]]),
    {},
    (_o, p) => p,
  );
  const atlasBatches = product.bakedMesh.batches.filter((b) =>
    b.textureId.startsWith('struct_atlas_'),
  );
  assert.ok(atlasBatches.length > 0, 'Expected packed struct_atlas_* batches');
  for (const b of atlasBatches) {
    for (const uv of b.uvs) {
      assert.ok(uv >= 0 && uv <= 1, `Compiled batch ${b.textureId} UV out of [0,1]: ${uv}`);
    }
  }
};

const testFurnitureSilhouettesAndVignettes = (): void => {
  const rustic: StyleDna = { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 };
  const scifi: StyleDna = { arch: 'scifi', furn: 'scifi', mood: 'cyber_neon', organic: 0 };

  const tbl = compileInteriorProp(
    { id: 't', kind: 'table', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    rustic,
    1,
  );
  assert.ok(tbl.boxes.some((b) => b.id.includes(':sub_top:')));
  assert.ok(tbl.boxes.some((b) => b.id.includes(':foot:')));
  assert.ok(tbl.boxes.some((b) => b.id.includes(':stretcher_mid:')));

  const counter = compileInteriorProp(
    { id: 'c', kind: 'counter', at: [2, 1, 2], size: [3, 1], facing: 'north' },
    rustic,
    1,
  );
  assert.ok(counter.boxes.some((b) => b.id.includes(':handle_l:')));
  assert.ok(counter.boxes.some((b) => b.id.includes(':footrail:')));

  const sofa = compileInteriorProp(
    { id: 'sf', kind: 'sofa', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    rustic,
    1,
  );
  assert.ok(sofa.boxes.some((b) => b.id.includes(':back_pad:')));
  assert.ok(sofa.boxes.some((b) => b.id.includes(':arm_cap_l:')));

  const chair = compileInteriorProp(
    { id: 'ch', kind: 'chair', at: [2, 1, 2], facing: 'north' },
    rustic,
    1,
  );
  assert.ok(chair.boxes.some((b) => b.id.includes(':crest:')));
  assert.ok(chair.boxes.some((b) => b.id.includes(':stretcher_f:')));

  const swivel = compileInteriorProp(
    { id: 'sw', kind: 'swivel_chair', at: [2, 1, 2], facing: 'north' },
    scifi,
    1,
  );
  assert.ok(swivel.boxes.some((b) => b.id.includes(':caster_w:')));
  assert.ok(swivel.boxes.some((b) => b.id.includes(':spine:')));

  const term = compileInteriorProp(
    { id: 'tm', kind: 'terminal', at: [2, 1, 2], size: [2, 1], facing: 'north' },
    scifi,
    1,
  );
  assert.ok(term.boxes.some((b) => b.id.includes(':key_glow:') && b.layer === 'emissive'));
  assert.ok(term.boxes.some((b) => b.id.includes(':screen:') && b.layer === 'emissive'));

  const dcase = compileInteriorProp(
    { id: 'dc', kind: 'display_case', at: [2, 1, 2], facing: 'north' },
    scifi,
    1,
  );
  assert.ok(dcase.boxes.some((b) => b.id.includes(':mullion_fl:')));

  const cab = compileInteriorProp(
    { id: 'cb', kind: 'cabinet', at: [2, 1, 2], facing: 'north' },
    rustic,
    1,
  );
  assert.ok(cab.boxes.some((b) => b.id.includes(':handle_l:')));

  const stories: readonly InteriorStoryKind[] = [
    'tavern_meal',
    'tea_ceremony',
    'scholar_study',
    'modern_workspace',
    'scifi_diagnostics',
    'hearth_prep',
    'alchemy_brew',
  ];
  for (const kind of stories) {
    const res = compileStoryVignette(
      {
        id: `v_${kind}`,
        kind,
        on_target: 'table',
        surface_y_16: 32,
        center_xz_16: [48, 48],
        facing: 'north',
      },
      rustic,
      17,
    );
    assert.ok(res.boxes.length >= 8, `Expected enriched vignette cluster >=8 boxes for ${kind}`);
  }
};

const testWarmVsCoolRadiosityContrast = (): void => {
  const warmDna: StyleDna = { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 };
  const coolDna: StyleDna = { arch: 'scifi', furn: 'scifi', mood: 'cyber_neon', organic: 0 };
  const fp = compileInteriorProp(
    { id: 'fp', kind: 'fireplace', at: [4, 1, 2], size: [2, 1], facing: 'south' },
    warmDna,
    1,
  );
  const tm = compileInteriorProp(
    { id: 'tm', kind: 'terminal', at: [4, 1, 2], size: [2, 1], facing: 'south' },
    coolDna,
    1,
  );
  const warmIr: InteriorSubVoxelIR = {
    room_id: 'w',
    units_per_block: 16,
    boxes: fp.boxes,
    clear_path_cells: [],
    corbel_blocked_cells: [],
  };
  const coolIr: InteriorSubVoxelIR = {
    room_id: 'c',
    units_per_block: 16,
    boxes: tm.boxes,
    clear_path_cells: [],
    corbel_blocked_cells: [],
  };
  const warmRad = computeInteriorRadiosity(baseRoom(warmDna), warmIr);
  const coolRad = computeInteriorRadiosity(baseRoom(coolDna), coolIr);
  assert.ok(computeRadiosityColorContrast(warmRad) > 0.2);
  assert.ok(computeRadiosityColorContrast(coolRad) > 0.2);

  const [w, , d] = warmRad.size;
  const idx = (2 * d + 3) * w + 4;
  assert.ok(warmRad.bounce_r[idx]! > warmRad.bounce_b[idx]!, 'Warm hearth bounce must favor R > B');
  assert.ok(coolRad.bounce_b[idx]! > coolRad.bounce_r[idx]!, 'Cool scifi bounce must favor B > R');
};

testProportionalWorldSpaceBoxProjectedUvs();
testFurnitureSilhouettesAndVignettes();
testWarmVsCoolRadiosityContrast();
console.log('ashfox interior UV projection, silhouettes & radiosity contrast tests ok');
