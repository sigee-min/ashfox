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

// Stair rail cells and molding reflect successful placements only (#1577).
// The showcase snapshots include emitter-derived lights (#1010), resolved wall decoration
// (#1002), and layouts with doorway clearance and shared group offsets (#928).
const BASELINE_ASSET_HASHES: Readonly<Record<string, string>> = {
  'artisan_shop.ashfox': '3271d7c0e552c66b389be9224790705577530b5d59cd941224486f3a38282d55',
  'blacksmith.ashfox': '16346d00411d7f97d2afc1dedfbb465ca8495c7243b6b5fff14f7865593c9eee',
  'brick_row_house.ashfox': 'b5fab6de5fcbc8abbe658caf901ee00a317fea1b104170b8dac359bfd6ef7c48',
  'cbd/cbd_crown.ashfox': '04614efaacb1d3ecf43e2b54baf4a6cfba0989c4d39d0cd7f54cd9aa3f68a5c3',
  'cbd/cbd_curtain_shaft.ashfox':
    '68fa91013df8cbe5cba890477696f3cb0549f17cbd1288a7eecc3b55cb5155a0',
  'cbd/cbd_podium_lobby.ashfox': '18af473c75b7f17293a990724f68c144cdcb9ec74631b804aa9c5874f1e66062',
  'cbd/cbd_slab_podium.ashfox': '819b66c89d1766f9c8cc9aebadf5d538acc251cb317f504601d98e8338f8cf5a',
  'dungeon_gate.ashfox': '8524481ce18abbca1ed700a3a415bcf1236378725965ed50d04bd9b7fbbaf4df',
  'hay_barn.ashfox': 'ca9ccca0853da51135984197797d02973739c7deabf6e52edd3652ab739adb27',
  'homestead.ashfox': '8e7e3c9167ef6cc3a89bf7e161082eb2286d385219ca821c8d3bca7e3b8bec9d',
  'loft_cottage.ashfox': 'c94678bcb3b28b4334a5d607d913f409c80dcb46fa125b05ec984c09b2a2b0b1',
  'modern_corner_cafe.ashfox': '4abfde3aa934145a7e7d1bae5fc7f469acc4c597e9f51e15a473cea59642a185',
  'modern_office_tower.ashfox': '3cf82218b4c76cf6a7656af7c11b26b5fb0ba5e832b0596aea328f33bc5e2d5c',
  'modern_transit_hub.ashfox': '3cecb7eeda39bbcb40743686f24c241227c94862ab107d3cbdb9c7bf84211615',
  'narrow_cottage.ashfox': 'f8f90615869f656f6c65619654bb546cc0d19a60d169d9471b70b06941ffa86f',
  'slate_row_house.ashfox': '3d57653a23516c7465f1b497aae8d5fd6d008d1a5939bc746e4972d0c762b046',
  'stone_chapel.ashfox': 'c3797cff7bb0f8fbe92324805cfc93bb918bfd172a45b4b182d34187d5e43a37',
  // The tavern's two bay windows emit connected front and side replacement panes.
  'tavern.ashfox': '739b9119cea2ea42fc9d010d8c6f071726bb6e55b53481daae7e40980888636f',
  'thatch_cottage.ashfox': 'faab8362b02405d77d8e955262f6d8edcf8a92e49fcd615f23ba3adb372945fd',
  'timber_house.ashfox': '8f9d820b0ca936b8547842e67336017ec7bc1241d3bd1135a6839d4e661d2117',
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
  'mercenary_camp/command_tent': 'c4348ec317f8b7062b69ee0aeec892cf6c3a0fac1b6feeeab9dea82a03bf5c2f',
  'mercenary_camp/barracks_tent':
    'ded564dc822c8ee5aa32462d1411ad56b742a2e4bf0b31020596eb6aac281c71',
  'modern_alley_shophouse/loft_flat':
    '6a9619c49472d9c81a889c7da81621aa93ea39c70ff30de6dc96a752697eb49b',
  'modern_midrise_mixed/apt_2': '183e1c769fc05feb6017f02d27e678eafa8995125bc9c74f3fc596724ac443cc',
  'modern_midrise_mixed/apt_3': '106a732cab7b58471ebca903154c534a0217aafe87dd1f9a3e5c7e71fe189a38',
  'modern_midrise_mixed/apt_5': '4053a302f0b72b1a84beb9495826eedf3dae35b812116b80cdc436ea71f959e1',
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
  'hay_barn/threshing_floor': [95, 4.25, 35, 1],
  'hay_barn/stall': [93, 4.2625, 16, 1],
  'homestead/hearth': [87, 2.38125, 10, 0],
  'loft_cottage/hearth': [86, 2, 11, 0],
  'loft_cottage/chamber': [89, 2.3812499999999996, 12, 0],
  'mercenary_camp/command_tent': [88, 2.2625, 30, 0.23333333333333334],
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
  'modern_office_tower/penthouse': [88, 2.424999999999997, 28, 0],
  'modern_transit_hub/concourse': [87, 2, 80, 0.975],
  'modern_transit_hub/gallery': [85, 2.5124999999999993, 79, 0],
  'narrow_cottage/hearth': [85, 2.38125, 9, 0],
  'slate_row_house/parlour': [91, 2, 15, 0],
  'slate_row_house/chamber': [86, 2.3812499999999996, 10, 0],
  'stone_chapel/nave': [100, 4.75, 59, 1],
  'stone_chapel/tower_base': [99, 2, 13, 0.9230769230769231],
  'stone_chapel/ringing_chamber': [87, 3, 5, 1],
  'tavern/taproom': [100, 3, 60, 1],
  'tavern/snug': [98, 2.75, 9, 0.8888888888888888],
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
