import { decodeStructureNbt, exportStructureNbt } from '../../src/export/minecraft/nbt';
import { frozenGeometry } from '../support/interior';
import { testStructureCatalog } from '../support/look';
import { compileShowcaseStructure } from '../support/showworld';
import { showcaseEntryNames } from '../support/showcasecache';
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
import { resolveStyleDna } from '../../src/compiler/structure/interior/styleDna';
import { resolveShellTiles } from '../../src/compiler/structure/interior/shell';
import { emitOpenTruss, type VolCtx } from '../../src/compiler/structure/interior/volumeOps';
import { CEILING_STYLES } from '../../src/project/structure/interiorDef';
import { compileStructureUnits, parseStructureSource } from '../../src/index';

const U = SUBVOXEL_UNITS_PER_BLOCK;

const rel = (owner: string, spec: string): string => {
  if (spec.startsWith('std/')) return spec.endsWith('.ashfox') ? spec : `${spec}.ashfox`;
  const p = path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));
  return p.endsWith('.ashfox') ? p : `${p}.ashfox`;
};

const roomSource = (archBody: string, extra = ''): string => `ashfox 1
structure ceil_test {
  size = (9b, 6b, 9b);
  palette {
    oak = oak_planks;
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  floor f {
    at = 0b; height = 4b;
    room hall {
      from = (0b, 0b); size = (9b, 9b); kind = living; floor = oak; wall = oak; ceiling = oak;
      interior {
        dna { arch = modern; mood = minimal_bright; }
        architecture { ${archBody} }
        ${extra}
      }
    }
    facade hall.south { door { at = 4b; size = (1b, 2b); block = door; } }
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
    const detail = (
      caught as {
        detail?: { file?: string; span?: { start?: { line?: number } } };
      }
    ).detail;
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
  const palette = resolveShellTiles(testStructureCatalog, 'modern');

  for (const style of CEILING_STYLES) {
    const fullBoxes = emitCeiling(
      from,
      to,
      style,
      palette,
      'window_glow',
      '#fff1d0',
      new Set(),
      'full',
    );
    assert.ok(
      fullBoxes.some((b) => b.from_16[1] < ceilingY),
      `full ${style} ceiling should emit finish geometry below ceiling elevation`,
    );
    const exposedBoxes = emitCeiling(
      from,
      to,
      style,
      palette,
      'window_glow',
      '#fff1d0',
      new Set(),
      'exposed',
    );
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
          style_dna: resolveStyleDna(testStructureCatalog, {
            arch: 'rustic',
            mood: 'warm_hearth',
            organic: 0,
          }),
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
      testStructureCatalog,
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

// Model-backed rooms. Compare the full explicit finish below as well as the
// fixture against these snapshots so an implicit finish change cannot pass.
const BASELINE_ASSET_HASHES: Readonly<Record<string, string>> = {
  'carousel_pavilion.ashfox': '980f617676619bee04751b514a5df3121001a96dd365833bfd13b3aa869f4881',
  'cliff_archive.ashfox': '76343e2fc01547304f55d03fdda82d95077349912a81b9bb5746f6b48db5aeaa',
  'hillside_greenhouse.ashfox': '0317ffdc269b5c7d3cff67e40abd8df0744b21426f03c0bab9d9c33f7052b736',
  'kiln_hall.ashfox': 'eb842dc68d320782ea92323e18d67c625e05b7707518a2518cb2229b04fc0833',
  'tidal_observatory.ashfox': '06f739dcd4cfb0bd4036d75effd9f184762e26f762687180176a8f0d50dd0e96',
};
const BASELINE_ROOM_METRICS: Readonly<Record<string, readonly number[]>> = {
  'carousel_pavilion/gallery': [93, 2.875, 60, 0.9833333333333333],
  'cliff_archive/gallery': [93, 2, 62, 0.9516129032258065],
  'cliff_archive/scriptorium': [86, 2.4875000000000007, 64, 0],
  'hillside_greenhouse/gallery': [93, 2.875, 80, 0.9875],
  'kiln_hall/gallery': [93, 2.875, 63, 0.9841269841269841],
  'tidal_observatory/gallery': [93, 3.875, 37, 1],
};

const verifyHangingLight = (
  room: NonNullable<
    ReturnType<typeof compileShowcaseStructure>['structure']['grid']['interiors']
  >[number],
) => {
  const mounted = room.custom_mounts.filter((m) => m.mount_on === 'ceiling');
  const lights =
    room.anchors?.filter(
      (a) =>
        a.schema === 'std.toggle_light' &&
        mounted.some((m) => a.id.startsWith(room.room_id + ':' + m.id + ':')),
    ) ?? [];
  assert.equal(lights.length, 1, room.room_id);
  const [light] = lights;
  const cell = light!.position.map((v, i) => Math.floor(v) - room.input.bounds_from[i]!);
  assert.equal(cell[1], room.nbt_lowering.size[1] - 2);
  const blocks = room.nbt_lowering.blocks;
  assert.equal(new Set(blocks.map((b) => b.pos.join(','))).size, blocks.length);
  const match = blocks.filter((b) => b.pos.join(',') === cell.join(','));
  assert.equal(match.length, 1);
  assert.match(match[0]!.state, /^minecraft:(soul_)?lantern\[hanging=true\]$/);
  assert.ok(room.nbt_lowering.clearance.passed);
  assert.equal(
    room.playable_meta.hooks.filter((h) => h.kind === 'toggle_light' && h.light_id === light!.id)
      .length,
    1,
  );
};

const verifyIntegratedLights = (prod: ReturnType<typeof compileShowcaseStructure>['structure']) => {
  const decoded = decodeStructureNbt(exportStructureNbt(prod));
  const [w, , d] = prod.grid.size;
  const cells = new Map(
    decoded.blocks.map(({ pos: [x, y, z], state }) => [
      (y * d + z) * w + x,
      decoded.palette[state]!,
    ]),
  );
  const fixtures = prod.grid.nbtSuspensions ?? [];
  assert.equal(fixtures.length, prod.grid.interiors!.length);
  for (const { light, ceiling, trussState } of fixtures) {
    assert.equal(cells.get(light)?.Properties?.hanging, 'true');
    assert.equal(ceiling, light + w * d);
    if (trussState) {
      assert.equal(prod.grid.voxels[ceiling], 0);
      assert.equal(cells.get(ceiling)?.Name, 'minecraft:dark_oak_planks');
    } else assert.ok(prod.grid.voxels[ceiling]! > 0);
  }
};

const testShowcaseInvarianceAndHeadroomGate = (): void => {
  const root = path.resolve(__dirname, '../../../..');
  const structDir = path.join(root, 'docs/showcase/assets/structures');
  const files = showcaseEntryNames('structures').map((name) => name + '.ashfox');
  const digest = (interiors: unknown): string =>
    crypto
      .createHash('sha256')
      .update(JSON.stringify(interiors ?? [], frozenGeometry))
      .digest('hex');

  let roomCount = 0;
  let checkedUnsetAssets = 0;
  let checkedExplicitFull = 0;
  const seenRooms = new Set<string>();

  for (const relFile of files) {
    const prod = compileShowcaseStructure(relFile).structure;
    if (prod.grid.interiors?.length) verifyIntegratedLights(prod);
    for (const room of prod.grid.interiors ?? []) {
      roomCount += 1;
      verifyHangingLight(room);
      assert.ok(room.audit.passed);
      assert.equal(room.custom_mounts.length, room.input.props?.length);
      for (const prop of room.input.props ?? []) {
        assert.ok(!('kind' in prop), prop.id);
        assert.ok(prop.profile, prop.id);
        assert.ok(
          room.custom_mounts.some((m) => m.id === prop.id && m.asset_alias === prop.asset_alias),
        );
      }
      const roomKey = `${relFile.replace(/\.ashfox$/, '')}/${room.room_id}`;
      assert.ok(!seenRooms.has(roomKey), roomKey);
      seenRooms.add(roomKey);
      const baseline = BASELINE_ROOM_METRICS[roomKey];
      assert.ok(baseline, `missing baseline for ${roomKey}`);
      assert.equal(room.input.architecture.ceiling_finish, undefined);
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
    const expected = BASELINE_ASSET_HASHES[relFile];
    assert.ok(expected, `missing pre-finish asset snapshot for ${relFile}`);
    assert.equal(digest(prod.grid.interiors), expected, `${relFile} pre-finish asset hash`);
    const withExplicitFull = raw.replace(
      /architecture\s*\{/g,
      'architecture { ceiling_finish = full;',
    );
    if (withExplicitFull === raw) continue;
    checkedExplicitFull += 1;
    const altProd = compileShowcaseStructure(relFile, withExplicitFull).structure;
    assert.equal(
      JSON.stringify(altProd.grid.interiors),
      JSON.stringify(prod.grid.interiors),
      `${relFile} must compile identically with omitted vs explicit ceiling_finish = full`,
    );
  }

  assert.equal(roomCount, 6);
  assert.deepEqual([...seenRooms].sort(), Object.keys(BASELINE_ROOM_METRICS).sort());
  assert.equal(checkedUnsetAssets, Object.keys(BASELINE_ASSET_HASHES).length);
  assert.equal(
    checkedExplicitFull,
    files.length,
    'every structure must compile its explicit-full alternative',
  );
};

testCeilingFinishParsing();
testExposedCeilingEmitters();
testExposedCompiledHeadroom();
testShowcaseInvarianceAndHeadroomGate();
console.log('ashfox interior ceiling_finish tests ok');
