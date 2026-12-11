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

// Rebased for canonical emitter-derived interior lights (#1010) and furniture-aware wall
// decoration composed after furniture placement/facing resolution (#1002); all 52 metric tuples
// below remain identical to the historical pre-finish baseline.
const BASELINE_ASSET_HASHES: Readonly<Record<string, string>> = {
  'artisan_shop.ashfox': '1218b78855798ecaaa7210467647553ac23ad1d3f1b7ea853cb8f45a8de2d7c9',
  'blacksmith.ashfox': 'a97c3efeeff150c1394a235010e1023f8ccc40b238ba6c9bed52698901fbb049',
  'brick_row_house.ashfox': '126e115b84170fb329724a34a20b8b8a2661450278cce120c588a8b80a943fc5',
  'cbd/cbd_crown.ashfox': '04614efaacb1d3ecf43e2b54baf4a6cfba0989c4d39d0cd7f54cd9aa3f68a5c3',
  'cbd/cbd_curtain_shaft.ashfox':
    '68fa91013df8cbe5cba890477696f3cb0549f17cbd1288a7eecc3b55cb5155a0',
  'cbd/cbd_podium_lobby.ashfox': '18af473c75b7f17293a990724f68c144cdcb9ec74631b804aa9c5874f1e66062',
  'cbd/cbd_slab_podium.ashfox': '819b66c89d1766f9c8cc9aebadf5d538acc251cb317f504601d98e8338f8cf5a',
  'dungeon_gate.ashfox': 'd3f2627146764b6ae46516f266cf9e2f78d325d5497b78b9b70295358e2b9dd8',
  'hay_barn.ashfox': '972f627638f232b9d5c989b46cab925c2dc5d06b4c4e08dc83a74f262feeb3a5',
  'homestead.ashfox': '6503821404783b8e9cb3d7cb51052bc1332eba1ada1f975c8cda90d4b90868c5',
  'loft_cottage.ashfox': 'a3343ca3b0a459f223fd8359112b005844c2d48cba7dc2ff91545ce4840fc1aa',
  'modern_corner_cafe.ashfox': 'da5500d2b8a9270718537a484bbf5e3922f97da36f07785f784b33de2d4785c5',
  'modern_office_tower.ashfox': 'b8b903e2ba0a673bd1291211fcf5ad865aa23ac1456a74e6ea28c1e5bed51760',
  'modern_transit_hub.ashfox': '7fc55993856286a28e3d44f6c57242d1465056337af9cc628f9e279bcf0c1e50',
  'narrow_cottage.ashfox': 'e0f29baf1a1d271fc7935e10fb9fc260733d3266f77fc3988bb520062c85fa3a',
  'slate_row_house.ashfox': '6b3d3ded063fac92d819e539713d32890cf9b90dd09d9dd8d2446dd8eaf5b0f5',
  'stone_chapel.ashfox': '206a5c24560098e2d6656d689ca1e878d0fd0309cdf8fffe727bad9ea092278b',
  // The tavern's two bay windows emit connected front and side replacement panes.
  'tavern.ashfox': '159279830088259f52a673f4e415cc485ed07c6cb7bbb00a375b66076ceef764',
  'thatch_cottage.ashfox': '97342e5de1ecb5a8c87bfb20d5e7980c563b8607c194b1ce34e2e0c7e648b9aa',
  'timber_house.ashfox': '34f9fb56dabe229137de94cebef47a30160054c1f8852adbc88ff7a4169c9984',
  'watchtower.ashfox': '679223b4244e6547cf5df916580a9f13158e8c8e3904aa8858e1a610c421c2cb',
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
  'mercenary_camp/command_tent': '2160fa38c3c2ae5da50bacca8e9f445d881c568460ce97912129eedc2aa04c13',
  'mercenary_camp/barracks_tent':
    'b631442ac6eee0ad29ae97c77e1e958e9e64725535d73bc1f50a977974749172',
  'modern_alley_shophouse/loft_flat':
    '7d8549d056561436764ea6761361a8f198edfafbffa569ec4949860766f86c03',
  'modern_midrise_mixed/apt_2': '0ec0bc8f04ae8591fddefe2b5d59991736aa6115a252ccaaaf68cd0be8290de8',
  'modern_midrise_mixed/apt_3': '675c48554270bb75a75205644d2ac422bfc5c432b1a225f5dac73219fbc3c39c',
  'modern_midrise_mixed/apt_5': '6e1238c945d8894a0efdd48ab923d1da8763f29c0b8b0ed9b19bc5ddb5defbfa',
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
