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

// Derived from 72a8103da with explicit programs, the program finish diagnostic and
// removal of inferred merchant coins and prosperity goblets only.
const BASELINE_ASSET_HASHES: Readonly<Record<string, string>> = {
  'carousel_pavilion.ashfox': 'ea42c609c71f991578e25d3205509cd45373b041176b76eaf0944a7193240aff',
  'cliff_archive.ashfox': 'c13ffc027480931eff6f8f047b500f1b2255fb7748787c6eadb0c4a46ce21d81',
  'hillside_greenhouse.ashfox': '20e9d6156612800a5b65a7064c682acced987ce5bfc5735073c876c323a2dd78',
  'kiln_hall.ashfox': 'd333172a973070ef12ca27d9ffdca24f2273740f80d3f2f8a743f29df7768365',
  'tidal_observatory.ashfox': '4aeccef336740b6f9a94c041a35363997d38b89d42521cbdd592facc80596984',
};
const BASELINE_ROOM_METRICS: Readonly<Record<string, readonly number[]>> = {
  'carousel_pavilion/gallery': [88, 3.675, 57, 1],
  'cliff_archive/gallery': [93, 2, 62, 0.9516129032258065],
  'cliff_archive/scriptorium': [86, 2.4124999999999996, 65, 0],
  'hillside_greenhouse/gallery': [93, 3.2125000000000004, 81, 1],
  'kiln_hall/gallery': [94, 3.2125000000000004, 63, 1],
  'tidal_observatory/gallery': [93, 4.2125, 38, 1],
};

const testShowcaseInvarianceAndHeadroomGate = (): void => {
  const root = path.resolve(__dirname, '../../../..');
  const stdUnits = loadAshfoxDir(path.join(root, 'packages/library/std'), 'std');
  const assetUnits = loadAshfoxDir(path.join(root, 'docs/showcase/assets'), 'assets');
  const baseUnits = new Map<string, StructureSourceUnit>([...stdUnits, ...assetUnits]);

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
    const entryKey = `assets/structures/${relFile}`;
    const prod = compileShowcaseStructure(relFile).structure;
    for (const room of prod.grid.interiors ?? []) {
      roomCount += 1;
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
    const altUnits = new Map(baseUnits);
    altUnits.set(entryKey, parseStructureSource(withExplicitFull, entryKey));
    const altProd = compileStructureUnits(testStructureCatalog, entryKey, altUnits, {}, rel);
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
