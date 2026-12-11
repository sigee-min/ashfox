import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { emitCeiling } from '../../src/compiler/structure/interior/ceilingTrim';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type InteriorRoomInput,
  type SubVoxelBoxIR,
  type TrussStyle,
} from '../../src/compiler/structure/interior/contract';
import { parseClosedStyleDna } from '../../src/compiler/structure/interior/styleDna';
import { resolveShellTiles } from '../../src/compiler/structure/interior/shell';
import { emitOpenTruss, type VolCtx } from '../../src/compiler/structure/interior/volumeOps';
import { CEILING_STYLES } from '../../src/project/structure/interiorDef';
import {
  compileStructureUnits,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const rel = (owner: string, spec: string): string => {
  if (spec.startsWith('std/')) return spec.endsWith('.ashfox') ? spec : `${spec}.ashfox`;
  const p = path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));
  return p.endsWith('.ashfox') ? p : `${p}.ashfox`;
};

const loadAshfoxDir = (dir: string, prefix: string): Map<string, StructureSourceUnit> => {
  const map = new Map<string, StructureSourceUnit>();
  const walk = (d: string, p: string): void => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      const key = p ? `${p}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, key);
      else if (ent.name.endsWith('.ashfox')) {
        try {
          map.set(key, parseStructureSource(fs.readFileSync(full, 'utf8'), key));
        } catch {
          // Non-structure asset units are skipped.
        }
      }
    }
  };
  walk(dir, prefix);
  return map;
};

const roomSource = (archBody: string, extra = ''): string => `ashfox 1
structure ceil_test {
  size = (9b, 6b, 9b);
  palette {
    oak = "minecraft:oak_planks";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f {
    y = 0b; height = 4b;
    room hall {
      from = (0b, 0b); size = (9b, 9b); kind = living; floor = oak; wall = oak; ceiling = oak;
      interior {
        dna { arch = modern; mood = minimal_bright; }
        architecture { ${archBody} }
        ${extra}
      }
    }
    facade hall.south { door { at = 4b; width = 1b; height = 2b; block = door; } }
  }
}`;

const testCeilingFinishParsing = (): void => {
  for (const finish of ['full', 'exposed'] as const) {
    const unit = parseStructureSource(
      roomSource(`ceiling = coffered; ceiling_finish = ${finish};`),
      'valid.ashfox',
    );
    const floorOp = unit.ops.find((o) => o.op === 'floor');
    assert.ok(floorOp && floorOp.op === 'floor');
    const roomOp = floorOp.ops.find((o) => o.op === 'room');
    assert.ok(roomOp && roomOp.op === 'room' && roomOp.interior);
    assert.equal(roomOp.interior.architecture?.ceiling_finish, finish);
  }

  for (const bad of ['bare', 'none', '4']) {
    let caught: unknown;
    try {
      parseStructureSource(
        roomSource(`ceiling = coffered; ceiling_finish = ${bad};`),
        'bad_finish.ashfox',
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error, `expected parse error for ceiling_finish = ${bad}`);
    assert.match(caught.message, /ceiling_finish/);
    const detail = (caught as { detail?: { file?: string; span?: { start?: { line?: number } } } })
      .detail;
    assert.equal(detail?.file, 'bad_finish.ashfox');
    assert.ok(
      typeof detail?.span?.start?.line === 'number' && detail.span.start.line > 0,
      'error must carry source line',
    );
  }
};

const testExposedCeilingEmitters = (): void => {
  const from = [0, 0, 0] as const;
  const to = [8, 4, 8] as const;
  const ceilingY = to[1] * U;
  const palette = resolveShellTiles('modern');

  for (const style of CEILING_STYLES) {
    const fullBoxes = emitCeiling(from, to, style, palette, '#fff1d0', new Set(), 'full');
    assert.ok(
      fullBoxes.some((b) => b.from_16[1] < ceilingY),
      `full ${style} ceiling should emit finish geometry below ceiling elevation`,
    );
    const exposedBoxes = emitCeiling(from, to, style, palette, '#fff1d0', new Set(), 'exposed');
    assert.equal(
      exposedBoxes.length,
      0,
      `exposed ${style} ceiling must emit no finish geometry below ceiling elevation`,
    );
  }

  const trussStyles: readonly TrussStyle[] = ['a_frame', 'king_post', 'steel_web'];
  for (const style of trussStyles) {
    for (const axis of ['x', 'z'] as const) {
      const runTruss = (ceiling_finish?: 'full' | 'exposed'): readonly SubVoxelBoxIR[] => {
        const room: InteriorRoomInput = {
          room_id: 'truss_room',
          kind: 'storage',
          style_dna: parseClosedStyleDna({ arch: 'rustic', mood: 'warm_hearth', organic: 0 }),
          architecture: {
            floor_pattern: 'plank',
            baseboard: 'none',
            wainscot: 'none',
            ceiling: 'open_truss',
            ...(ceiling_finish ? { ceiling_finish } : {}),
          },
          bounds_from: from,
          bounds_to: to,
          openings: [],
          volumes: [],
          props: [],
          stories: [],
          draperies: [],
          seed: 1,
        };
        const ctx: VolCtx = {
          room,
          tile: 'timber_trim',
          boxes: [],
          zones: [],
          carves: [],
          carveSpecs: [],
          doorways: [],
          sunken: [],
        };
        emitOpenTruss(ctx, { kind: 'open_truss', id: 't1', style, axis });
        return ctx.boxes;
      };

      const fullBoxes = runTruss('full');
      assert.ok(
        fullBoxes.some((b) => b.from_16[1] === ceilingY - 4),
        `full open_truss (${style}/${axis}) should drop 4 subvoxels below ceiling`,
      );
      const exposedBoxes = runTruss('exposed');
      assert.ok(exposedBoxes.length > 0, `exposed open_truss (${style}/${axis}) must still emit`);
      for (const box of exposedBoxes) {
        assert.ok(
          box.from_16[1] >= ceilingY,
          `exposed open_truss (${style}/${axis}) box ${box.id} projects below ceiling: ${box.from_16[1]} < ${ceilingY}`,
        );
      }
    }
  }
};

const testExposedCompiledHeadroom = (): void => {
  for (const style of CEILING_STYLES) {
    const src = roomSource(
      `floor_pattern = plank; baseboard = none; wainscot = none; molding = none; ceiling = ${style}; ceiling_finish = exposed;`,
    );
    const unit = parseStructureSource(src, `exposed_${style}.ashfox`);
    const prod = compileStructureUnits(
      `exposed_${style}.ashfox`,
      new Map([[`exposed_${style}.ashfox`, unit]]),
      {},
      rel,
    );
    const room = prod.grid.interiors?.[0];
    assert.ok(room, `missing compiled room for ${style}`);
    const ceilingY = room.input.bounds_to[1] * U;
    const belowFinish = room.ir.boxes.filter(
      (b) =>
        (b.semantic_tag?.startsWith('ceiling_') || b.semantic_tag?.startsWith('truss_')) &&
        b.from_16[1] < ceilingY,
    );
    assert.equal(
      belowFinish.length,
      0,
      `exposed ${style} room emitted ceiling/truss box below ceilingY`,
    );
    assert.ok(
      room.audit.metrics.min_headroom_b >= 3,
      `exposed ${style} 4b room min_headroom_b ${room.audit.metrics.min_headroom_b} < 3`,
    );
    assert.equal(room.audit.metrics.comfortable_headroom_ratio, 1);
  }
};

// Rebased pre-ceiling_finish compiler: b317b9f340fffa298903b2c54c9bb8ebe0a9c8c5.
// Collision-review fixes independently applied to that source: f8eaffd370798a763f75e270908b28da84eb9af9.
// The only review-correction hash delta is modern_corner_cafe/studio (thin shelf relocation);
// its metrics are preserved. All other hashes and all 52 metric tuples below are from the
// historical pre-finish baseline. Reproduction script and both raw snapshots are in
// review-artifacts/1138, along with the independent baseline compiler history.
const BASELINE_ASSET_HASHES: Readonly<Record<string, string>> = {
  'artisan_shop.ashfox': 'f66ef98f50fb6a001b072617e330bc37d28dc86a504b5766bd1f2fce1057b7c4',
  'blacksmith.ashfox': '95d6780ccd8909db997ee90062093e90bb045a294bb0d036b19b8533ee9ddcf8',
  'brick_row_house.ashfox': 'e5e1d49f1f677e0de6801db9d2214c4d02fdec6e1d86767bdd68827c3b2cb4d1',
  'cbd/cbd_crown.ashfox': '8283fe0a6840ee853b5bd1ea0ac15d8e4d1238fb44b0b06ba7ae23becda48336',
  'cbd/cbd_curtain_shaft.ashfox':
    '8540e1776aeebf161fd01276df40ef1352693b804c4cdbc7815ed9ded906fc78',
  'cbd/cbd_podium_lobby.ashfox': 'd47dd34793c18239fc4197dfaeea4b05a7d1aba96ec96d89a5bbe77385f00258',
  'cbd/cbd_slab_podium.ashfox': '8d38b3f49ea46fa1f0dbec14a46aa904dc8fec55169b8995a2508826a4eeb3c0',
  'dungeon_gate.ashfox': 'a87d881b23b1a72bd304f150659ad59c24b55ae8d8e89945bbcb8798e5ba1eb1',
  'hay_barn.ashfox': '9c5dcd4adae9faa5cd5bed61e8ffa741db457a029e7240d83b14bd685ccec229',
  'homestead.ashfox': 'cc027f6769dcbeda0ffeee9b7ebddf8b12f56c76522389ac9fc05e673d61dcc0',
  'loft_cottage.ashfox': '5ef88217deb326e305a24077836d1918c4573e4926f5c86b3b6b4b78f77d353b',
  'modern_corner_cafe.ashfox': '539ae2b13f40779cb45684815cac921a7959df2e677d0d516bf5cae446151cfc',
  'modern_office_tower.ashfox': '4a3cf9848e6ba7c60aafe6ca423f5dc7e623cf40c790d9391a2192e044c7430d',
  'modern_transit_hub.ashfox': '73f991b9764d4197f9a2827811a875bf36a1beafca1be4aad9cbd3b1717cf6d1',
  'narrow_cottage.ashfox': 'e3f13bdaa9dfb9ce502fbf5326add1494d4958d47caf50d81b8125f7cce682c4',
  'slate_row_house.ashfox': '84f6cabfe69939a6f1d80b9c47899b8b7bdf98eb6f4e33c11f2af165518a165d',
  'stone_chapel.ashfox': '451ee9a34635ac8ccbc4fc604d97150d175c3df419adc4cfdb8772052200479d',
  'tavern.ashfox': 'add3fd8409db89034bcc6e0736e8e610e4cf9a86f6e454d4ef9d0ae227c83725',
  'thatch_cottage.ashfox': '7188ffd1f667d70e33978f416d92fee1735544a82fd56c689f3890508116147d',
  'timber_house.ashfox': '854eb5ce0c357edc75ebd90c77ced173d176858da436467381da9efe50f60928',
  'watchtower.ashfox': '69d14ddefbb6c06dc4eada08649e7596ca5df03a41b5e154eb079f583590cf1d',
};

const EMPTY_ASSETS = new Set([
  'civil/bridge_arch.ashfox',
  'civil/bridge_ford.ashfox',
  'civil/bridge_girder.ashfox',
  'civil/bridge_timber.ashfox',
  'civil/fort_bastion_tower.ashfox',
  'civil/fort_gatehouse.ashfox',
  'nature/deadfall.ashfox',
  'nature/natural_boulder.ashfox',
  'nature/shrub_hedge.ashfox',
  'oak_sapling.ashfox',
  'trees/alpine_snag.ashfox',
  'trees/blossom_maple.ashfox',
  'trees/english_oak.ashfox',
  'trees/norway_spruce.ashfox',
  'trees/orchard_tree.ashfox',
  'trees/savanna_cypress.ashfox',
  'trees/scots_pine.ashfox',
  'trees/silver_birch.ashfox',
  'trees/urban_street_tree.ashfox',
  'trees/weeping_willow.ashfox',
]);

const EXPOSED_ROOMS = new Set([
  'mercenary_camp/supply_tent',
  'modern_alley_shophouse/alley_bar',
  'modern_midrise_mixed/apt_4',
  'modern_midrise_mixed/retail',
]);

// A mixed asset cannot use the whole-asset hash. Test each room independently instead.
const MIXED_ROOM_HASHES: Readonly<Record<string, string>> = {
  'mercenary_camp/command_tent': '3ad0fe003104af4c9f584cb2296a9e2bfefd5a8ece10701d34847e10275cbca3',
  'mercenary_camp/barracks_tent':
    '8b92c097e0e1264bc1957bb177bae14dc15a5104b89d028ccc6b3ff8e3a03a97',
  'modern_alley_shophouse/loft_flat':
    'f3d8a88c036b6292bc9dc8d0742d08192f80d6fdd0fde7aef32d078659dc5a18',
  'modern_midrise_mixed/apt_2': '78eeec2a1c22be30eae2553fc82a0d7f5503be90cc66c5a6a4d762dcfd9558d7',
  'modern_midrise_mixed/apt_3': 'c651ddf6f2920a0d3670ea52c946ad841e04f9c1825e0568e103ddea89a9fda8',
  'modern_midrise_mixed/apt_5': '29312cc3a9bed2c81fa7a38ad1e7ad321b8c8a31486d062e98a8f69ee3bb3c6d',
};

// Score, physical minimum headroom, reachable cell count and comfort coverage.
const BASELINE_ROOM_METRICS: Readonly<Record<string, readonly number[]>> = {
  'artisan_shop/shop': [93, 2.2625, 21, 0],
  'artisan_shop/chamber': [92, 2.3812499999999996, 24, 0],
  'blacksmith/smithy': [96, 3.25, 38, 1],
  'blacksmith/shop': [96, 2, 27, 0.9259259259259259],
  'blacksmith/loft': [93, 2, 28, 0.35714285714285715],
  'brick_row_house/parlour': [91, 2.2625, 18, 0],
  'brick_row_house/chamber': [91, 2.3812499999999996, 16, 0],
  'cbd/cbd_crown/plant_room': [86, 2.5125, 33, 0],
  'cbd/cbd_curtain_shaft/suite_low': [86, 2.5125, 136, 0],
  'cbd/cbd_podium_lobby/lobby': [87, 5.0125, 94, 1],
  'cbd/cbd_slab_podium/slab_lobby': [87, 5.0125, 249, 1],
  'dungeon_gate/gate_hall': [96, 2, 50, 0.96],
  'dungeon_gate/trap_vestibule': [96, 3, 13, 1],
  'dungeon_gate/upper_watch': [96, 3.2624999999999993, 19, 1],
  'hay_barn/threshing_floor': [95, 4.25, 34, 1],
  'hay_barn/stall': [93, 4.2625, 16, 1],
  'homestead/hearth': [87, 2.38125, 10, 0],
  'loft_cottage/hearth': [86, 2, 11, 0],
  'loft_cottage/chamber': [86, 2.3812499999999996, 10, 0],
  'mercenary_camp/command_tent': [88, 2.2625, 30, 0.26666666666666666],
  'mercenary_camp/barracks_tent': [86, 2.75, 10, 0.2],
  'mercenary_camp/supply_tent': [84, 2.2625, 9, 0.2222222222222222],
  'modern_alley_shophouse/alley_bar': [84, 2, 26, 0],
  'modern_alley_shophouse/loft_flat': [85, 2.5125, 27, 0],
  'modern_corner_cafe/cafe_floor': [87, 2, 22, 0],
  'modern_corner_cafe/studio': [93, 2.5125, 29, 0],
  'modern_midrise_mixed/retail': [82, 2, 52, 0],
  'modern_midrise_mixed/apt_2': [91, 2, 47, 0],
  'modern_midrise_mixed/apt_3': [89, 2, 45, 0],
  'modern_midrise_mixed/apt_4': [84, 2, 46, 0],
  'modern_midrise_mixed/apt_5': [93, 2.5124999999999993, 51, 0],
  'modern_office_tower/lobby': [86, 2, 54, 0.9629629629629629],
  'modern_office_tower/suite_2': [86, 2, 47, 0],
  'modern_office_tower/penthouse': [88, 2.512500000000003, 28, 0],
  'modern_transit_hub/concourse': [87, 2, 80, 0.975],
  'modern_transit_hub/gallery': [85, 2.5124999999999993, 79, 0],
  'narrow_cottage/hearth': [85, 2.38125, 9, 0],
  'slate_row_house/parlour': [91, 2, 15, 0],
  'slate_row_house/chamber': [86, 2.3812499999999996, 10, 0],
  'stone_chapel/nave': [100, 4.75, 59, 1],
  'stone_chapel/tower_base': [99, 2, 13, 0.9230769230769231],
  'stone_chapel/ringing_chamber': [87, 3, 5, 1],
  'tavern/taproom': [100, 3, 60, 1],
  'tavern/snug': [99, 3, 9, 1],
  'tavern/inn_hall': [89, 2.2624999999999993, 74, 0],
  'tavern/inn_suite': [93, 2, 13, 0.15384615384615385],
  'thatch_cottage/hearth': [91, 2.38125, 22, 0],
  'timber_house/kitchen': [94, 2, 36, 0.9722222222222222],
  'timber_house/chamber': [89, 2.2624999999999993, 52, 0.36538461538461536],
  'watchtower/guard_post': [99, 2, 19, 0.9473684210526315],
  'watchtower/armory': [90, 3, 9, 1],
  'watchtower/lookout': [89, 2.2624999999999993, 42, 0.30952380952380953],
};

const testShowcaseInvarianceAndHeadroomGate = (): void => {
  const root = path.resolve(__dirname, '../../../..');
  const stdUnits = loadAshfoxDir(path.join(root, 'library/std'), 'std');
  const assetUnits = loadAshfoxDir(path.join(root, 'showcase/assets'), 'assets');
  const baseUnits = new Map<string, StructureSourceUnit>([...stdUnits, ...assetUnits]);

  const structDir = path.join(root, 'showcase/assets/structures');
  const files: string[] = [];
  const walk = (d: string, prefix: string): void => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, ent.name);
      const key = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(full, key);
      else if (ent.name.endsWith('.ashfox')) files.push(key);
    }
  };
  walk(structDir, '');
  files.sort();

  const digest = (interiors: unknown): string =>
    crypto
      .createHash('sha256')
      .update(JSON.stringify(interiors ?? []))
      .digest('hex');

  let roomCount = 0;
  let checkedUnsetAssets = 0;
  let checkedExplicitFull = 0;
  const seenRooms = new Set<string>();
  const seenExposed = new Set<string>();

  for (const relFile of files) {
    const entryKey = `assets/structures/${relFile}`;
    const prod = compileStructureUnits(entryKey, baseUnits, {}, rel);
    for (const room of prod.grid.interiors ?? []) {
      roomCount += 1;
      const roomKey = `${relFile.replace(/\.ashfox$/, '')}/${room.room_id}`;
      assert.ok(!seenRooms.has(roomKey), roomKey);
      seenRooms.add(roomKey);
      const baseline = BASELINE_ROOM_METRICS[roomKey];
      assert.ok(baseline, `missing baseline for ${roomKey}`);
      if (room.input.architecture.ceiling_finish === 'exposed') {
        assert.ok(EXPOSED_ROOMS.has(roomKey), `unexpected exposed room ${roomKey}`);
        seenExposed.add(roomKey);
      } else {
        assert.deepEqual(
          [
            room.audit.score,
            room.audit.metrics.min_headroom_b,
            room.ir.clear_path_cells.length,
            room.audit.metrics.comfortable_headroom_ratio,
          ],
          baseline,
          `${roomKey} metrics must match the historical baseline`,
        );
        const mixedHash = MIXED_ROOM_HASHES[roomKey];
        if (mixedHash) assert.equal(digest(room), mixedHash, roomKey);
      }
      assert.ok(
        room.audit.score >= 85,
        `${relFile}/${room.room_id} score ${room.audit.score} < 85`,
      );
      assert.ok(
        room.audit.metrics.min_headroom_b >= 2,
        `${relFile}/${room.room_id} min_headroom_b ${room.audit.metrics.min_headroom_b} < 2`,
      );
    }

    const raw = fs.readFileSync(path.join(structDir, relFile), 'utf8');
    if (raw.includes('ceiling_finish')) continue;
    checkedUnsetAssets += 1;
    const expected = EMPTY_ASSETS.has(relFile) ? digest([]) : BASELINE_ASSET_HASHES[relFile];
    assert.ok(expected, `missing pre-finish asset snapshot for ${relFile}`);
    assert.equal(digest(prod.grid.interiors), expected, `${relFile} pre-finish asset hash`);
    const withExplicitFull = raw.replace(
      /architecture\s*\{/g,
      'architecture { ceiling_finish = full;',
    );
    if (withExplicitFull === raw) continue;
    checkedExplicitFull += 1;
    const altUnits = new Map(baseUnits);
    altUnits.set(entryKey, parseStructureSource(withExplicitFull, entryKey));
    const altProd = compileStructureUnits(entryKey, altUnits, {}, rel);
    assert.equal(
      digest(altProd.grid.interiors),
      digest(prod.grid.interiors),
      `${relFile} must compile identically with omitted vs explicit ceiling_finish = full`,
    );
  }

  assert.equal(roomCount, 52, `expected 52 showcase rooms, got ${roomCount}`);
  assert.deepEqual([...seenRooms].sort(), Object.keys(BASELINE_ROOM_METRICS).sort());
  assert.deepEqual([...seenExposed].sort(), [...EXPOSED_ROOMS].sort());
  assert.equal(checkedUnsetAssets, Object.keys(BASELINE_ASSET_HASHES).length + EMPTY_ASSETS.size);
  assert.equal(checkedUnsetAssets, 41);
  assert.equal(checkedExplicitFull, 15, 'must compile every applicable explicit-full alternative');
};

testCeilingFinishParsing();
testExposedCeilingEmitters();
testExposedCompiledHeadroom();
testShowcaseInvarianceAndHeadroomGate();
console.log('ashfox interior ceiling_finish tests ok');
