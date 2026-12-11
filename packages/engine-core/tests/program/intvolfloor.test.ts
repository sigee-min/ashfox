import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { StructureInputError } from '../../src/project/structure/contract';
import {
  FLOOR_PATTERN_STYLES,
  type FloorPatternStyle,
} from '../../src/project/structure/interiorDef';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import {
  collectSunkenMask,
  emitFloorZonePattern,
} from '../../src/compiler/structure/interior/shellFloor';
import { buildSculptedVolumes } from '../../src/compiler/structure/interior/volume';
import { resolvePlatformRect } from '../../src/compiler/structure/interior/zoneRect';
import { packCellKey } from '../../src/compiler/structure/tiles/voxelKey';

const U = SUBVOXEL_UNITS_PER_BLOCK;
const FILE = 'volfloor.ashfox';

const EXPECTED_TAGS: Readonly<Record<FloorPatternStyle, readonly string[]>> = {
  plank: ['floor_plank'],
  tatami: ['floor_tatami', 'floor_tatami_border'],
  grate: ['floor_grate_base', 'floor_grate'],
  tile: ['floor_tile'],
  stone_slab: ['floor_stone_slab'],
  herringbone: ['floor_herringbone'],
  flagstone: ['floor_flagstone'],
  packed_earth: ['floor_packed_earth'],
};

const compileRoom = (interiorBody: string, rotate = 0) => {
  const src = `ashfox 1
structure vol_floor_host {
  seed = 17;
  size = (16b, 8b, 16b);
  palette {
    oak = "minecraft:oak_planks";
    stone = "minecraft:stone_bricks";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  prefab unit {
    floor g {
      y = 0b; height = 6b;
      room hall {
        from = (1b, 1b); size = (12b, 12b); kind = living; floor = oak; wall = stone; ceiling = oak;
        interior {
          dna { arch = rustic; organic = 0; }
          architecture { floor_pattern = plank; baseboard = none; wainscot = none; ceiling = flat; }
          ${interiorBody}
        }
      }
      facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
    }
  }
  place unit { at = ${rotate === 90 ? '(14b, 0b, 1b)' : '(0b, 0b, 0b)'}; rotate = ${rotate}; }
}`;
  const product = compileStructureUnits(
    FILE,
    new Map([[FILE, parseStructureSource(src, FILE)]]),
    {},
    (_o, p) => p,
  );
  return product.grid.interiors![0]!;
};

const patternSignature = (boxes: readonly SubVoxelBoxIR[]): string =>
  JSON.stringify(
    boxes.map((b) => [
      b.semantic_tag,
      b.tile_id,
      b.color_tint ?? '',
      b.skip_mask ?? 0,
      b.from_16,
      b.to_16,
    ]),
  );

const assertZoneFloorGeometry = (
  kind: 'platform' | 'sunken',
  pattern: FloorPatternStyle,
  zoneId: string,
  room: InteriorRoomInput,
  irBoxes: readonly SubVoxelBoxIR[],
): readonly SubVoxelBoxIR[] => {
  const vol = room.volumes.find((v) => v.id === zoneId);
  assert.ok(vol && (vol.kind === 'platform' || vol.kind === 'sunken'));
  const rect = resolvePlatformRect(room, vol);
  const surfY = (room.bounds_from[1] + 1) * U + vol.height_16;
  const inset = kind === 'sunken' ? 2 : 0;
  const [minX, minZ, maxX, maxZ] = [
    rect.ox * U + inset,
    rect.oz * U + inset,
    (rect.ox + rect.w) * U - inset,
    (rect.oz + rect.d) * U - inset,
  ];
  const floorBoxes = irBoxes.filter(
    (b) => b.zone_id === zoneId && (b.semantic_tag ?? '').startsWith('floor_'),
  );
  assert.ok(floorBoxes.length > 0, `${kind}/${pattern} must emit zone floor boxes`);
  for (const tag of EXPECTED_TAGS[pattern]) {
    assert.ok(
      floorBoxes.some((b) => b.semantic_tag === tag),
      `${kind}/${pattern} missing tag ${tag}`,
    );
  }
  for (const b of floorBoxes) {
    assert.ok(b.from_16[0] >= minX && b.to_16[0] <= maxX, `${kind}/${pattern} X out of zone`);
    assert.ok(b.from_16[2] >= minZ && b.to_16[2] <= maxZ, `${kind}/${pattern} Z out of zone`);
    assert.ok(b.from_16[1] >= surfY - 1 && b.to_16[1] <= surfY + 1, `${kind}/${pattern} Y drift`);
    if (pattern === 'herringbone') assert.equal(b.skip_mask, 15);
  }
  const baseTag = kind === 'platform' ? 'volume_platform' : 'volume_sunken';
  const baseBox = irBoxes.find((b) => b.zone_id === zoneId && b.semantic_tag === baseTag);
  assert.ok(baseBox);
  assert.equal(baseBox.to_16[1], pattern === 'grate' ? surfY - 1 : surfY);
  return floorBoxes;
};

const assertMaskAndNestedAgreement = (
  kind: 'platform' | 'sunken',
  pattern: FloorPatternStyle,
  zoneId: string,
  compiled: ReturnType<typeof compileRoom>,
): void => {
  const { input, ir, audit } = compiled;
  const vol = input.volumes.find((v) => v.id === zoneId);
  assert.ok(vol && (vol.kind === 'platform' || vol.kind === 'sunken'));
  const rect = resolvePlatformRect(input, vol);
  const surfY = (input.bounds_from[1] + 1) * U + vol.height_16;
  const mask = collectSunkenMask(input, new Set());
  for (let z = rect.oz; z < rect.oz + rect.d; z += 1) {
    for (let x = rect.ox; x < rect.ox + rect.w; x += 1) {
      assert.equal(mask.has(packCellKey(x, z)), true, `${kind}/${pattern} missing floor mask cell`);
    }
  }
  const roomFloorInZone = ir.boxes.filter(
    (b) =>
      b.id.startsWith('fl_') &&
      b.to_16[0] > rect.ox * U &&
      b.from_16[0] < (rect.ox + rect.w) * U &&
      b.to_16[2] > rect.oz * U &&
      b.from_16[2] < (rect.oz + rect.d) * U,
  );
  assert.equal(roomFloorInZone.length, 0, `${kind}/${pattern} room floor leaked into zone`);
  const propBoxes = ir.boxes.filter((b) => b.id.startsWith('zone_seat:'));
  assert.ok(propBoxes.length > 0, `${kind}/${pattern} missing nested prop boxes`);
  assert.equal(Math.min(...propBoxes.map((b) => b.from_16[1])), surfY);
  const volRes = buildSculptedVolumes(input);
  const surface = volRes.zone_surfaces.find((s) => s.id === zoneId);
  assert.deepEqual(surface, {
    id: zoneId,
    kind,
    x0_b: rect.ox,
    x1_b: rect.ox + rect.w - 1,
    z0_b: rect.oz,
    z1_b: rect.oz + rect.d - 1,
    surface_y_16: surfY,
  });
  assert.equal(audit.metrics.floating_block_count, 0, `${kind}/${pattern} floating blocks`);
};

const testAllVolumeFloorPatternsDistinctAndAligned = (): void => {
  for (const kind of ['platform', 'sunken'] as const) {
    const baseCompiled = compileRoom(
      `${kind} zone { from = (3, 3); size = (3, 2); height = 0.25b; chair zone_seat {} }`,
    );
    const baseFloor = baseCompiled.ir.boxes.filter(
      (b) => b.zone_id === 'zone' && (b.semantic_tag ?? '').startsWith('floor_'),
    );
    assert.equal(baseFloor.length, 0, `${kind} without floor_pattern must stay plain`);
    const seen = new Set<string>([patternSignature(baseFloor)]);

    for (const pat of FLOOR_PATTERN_STYLES) {
      const body = `${kind} zone { from = (3, 3); size = (3, 2); height = 0.25b; floor_pattern = ${pat}; chair zone_seat {} }`;
      const compiled = compileRoom(body);
      const floorBoxes = assertZoneFloorGeometry(
        kind,
        pat,
        'zone',
        compiled.input,
        compiled.ir.boxes,
      );
      assertMaskAndNestedAgreement(kind, pat, 'zone', compiled);
      const sig = patternSignature(floorBoxes);
      assert.equal(seen.has(sig), false, `${kind}/${pat} must produce a distinct finish`);
      seen.add(sig);
      assert.deepEqual(
        compileRoom(body).ir.boxes,
        compiled.ir.boxes,
        `${kind}/${pat} deterministic`,
      );
    }
  }
};

const testMinimumSunkenBoundaryAndRotatedPrefab = (): void => {
  for (const pat of FLOOR_PATTERN_STYLES) {
    const compiled = compileRoom(
      `sunken tiny { from = (5, 5); size = (1, 1); height = 0.5b; floor_pattern = ${pat}; }`,
    );
    const boxes = compiled.ir.boxes.filter(
      (b) => b.zone_id === 'tiny' && (b.semantic_tag ?? '').startsWith('floor_'),
    );
    assert.ok(boxes.length > 0, `1x1 sunken ${pat} must emit clipped finish`);
    for (const b of boxes) {
      assert.ok(b.from_16[0] >= 5 * U + 2 && b.to_16[0] <= 6 * U - 2);
      assert.ok(b.from_16[2] >= 5 * U + 2 && b.to_16[2] <= 6 * U - 2);
    }
  }
  const rotated = compileRoom(
    `platform stage { on = north; size = (3, 2); height = 0.5b; floor_pattern = tatami; chair zone_seat {} }`,
    90,
  );
  assertZoneFloorGeometry('platform', 'tatami', 'stage', rotated.input, rotated.ir.boxes);
  assertMaskAndNestedAgreement('platform', 'tatami', 'stage', rotated);
};

const testInvalidFloorPatternsFailClosed = (): void => {
  for (const kind of ['platform', 'sunken'] as const) {
    assert.throws(
      () => compileRoom(`${kind} bad { from = (3, 3); size = (2, 2); floor_pattern = mosaic; }`),
      StructureInputError,
    );
  }
  const tiles = [
    'oak_planks',
    'spruce_planks',
    'timber_trim',
    'plaster_cream',
    'stone_bricks',
    'dark_oak_planks',
  ] as const;
  assert.throws(
    () =>
      Reflect.apply(emitFloorZonePattern, null, [
        { x0: 2, x1: 3, z0: 2, z1: 3 },
        20,
        'bogus_zone_floor',
        tiles,
      ]),
    /Unknown interior floor_pattern: bogus_zone_floor/,
  );
  const valid = compileRoom(
    `platform bad_rt { from = (3, 3); size = (2, 2); height = 0.25b; floor_pattern = plank; }`,
  ).input;
  const tampered: InteriorRoomInput = {
    ...valid,
    volumes: valid.volumes.map((v) =>
      v.kind === 'platform'
        ? ({ ...v, floor_pattern: 'bogus_vol' as unknown as FloorPatternStyle } as const)
        : v,
    ),
  };
  assert.throws(() => buildSculptedVolumes(tampered), /Unknown interior floor_pattern: bogus_vol/);
};

testAllVolumeFloorPatternsDistinctAndAligned();
testMinimumSunkenBoundaryAndRotatedPrefab();
testInvalidFloorPatternsFailClosed();
console.log('ashfox interior volume floor pattern tests ok');
