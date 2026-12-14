import { compileFurnishedRoom } from '../support/camera';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { emitInteriorBakedMeshes } from '../../src/compiler/structure/interior/mesh';
import { propFitsBounds } from '../../src/compiler/structure/interior/propFootprint';
import { BatchStore } from '../../src/compiler/structure/mesh/batch';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { StructureInputError } from '../../src/project/structure/contract';

const testContactAoPropagationAndOversizedPropRejection = (): void => {
  const makeAoSrc = (ao: number) =>
    `ashfox 1 structure ao_room { size = (9b, 7b, 9b); palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } floor f { y = 0b; height = 5b; room r { from = (1b, 1b); size = (7b, 7b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; organic = 0; } lighting { contact_ao_strength = ${ao}; } table tbl { at = (4, 1, 4); size = (2, 1); facing = north; } } } facade r.south { door { at = center; width = 1b; height = 2b; block = door; } } } }`;
  const compileOne = (s: string) =>
    compileStructureUnits(
      testStructureCatalog,
      'h.ashfox',
      new Map([['h.ashfox', parseStructureSource(s, 'h.ashfox')]]),
      {},
      (_o, p) => p,
    );
  const compileAoColorAvg = (ao: number): number => {
    const p = compileOne(makeAoSrc(ao));
    const batches = new BatchStore();
    emitInteriorBakedMeshes(p.grid, batches, {}, 99);
    const cols = [...batches.values()].flatMap((b) => b.colors.toArray());
    return cols.reduce((acc, v) => acc + v, 0) / cols.length;
  };
  assert.ok(compileAoColorAvg(0) > compileAoColorAvg(0.85));
  const badSrc =
    'ashfox 1 structure x { size = (9b, 6b, 9b); floor f { y = 0b; height = 5b; room r { from = (0b, 0b); size = (9b, 9b); kind = living; interior { table huge { size = (1000000, 1000000); } } } } }';
  assert.throws(() => parseStructureSource(badSrc, 'x.ashfox'), StructureInputError);
  const hugeP = {
    id: 'h',
    kind: 'table',
    at: [2, 1, 2],
    size: [1e6, 1e6],
    facing: 'north',
  } as const;
  assert.equal(propFitsBounds(hugeP, 2, 2, { x0: 1, x1: 8, z0: 1, z1: 8 }), false);
  const stove = compileFurnishedRoom(
    'ao_room',
    makeAoSrc(0.4)
      .replace(
        'structure ao_room {',
        'structure ao_room { import "std/asset/furniture/basalt_stove" as stove;',
      )
      .replace(
        'table tbl { at = (4, 1, 4); size = (2, 1); facing = north; }',
        'place hearth { asset = stove; at = (2,1,2); facing=south; }',
      ),
  );
  assert.equal(
    stove.grid.interiors![0]!.playable_meta.hooks.filter(
      (h) => h.kind === 'audio_emitter' && h.cue_kind === 'fire_loop',
    ).length,
    1,
  );
  const [h0, h90] = [0, 90].map((d) =>
    compileFurnishedRoom(
      'ao_room',
      makeAoSrc(0.4)
        .replace(
          'structure ao_room {',
          'structure ao_room { import "std/asset/furniture/holo_screen" as screen;',
        )
        .replace(
          'table tbl { at = (4, 1, 4); size = (2, 1); facing = north; }',
          `place scr { asset = screen; at = (4, 1, 4); facing = north; rotation_deg = ${d}; }`,
        ),
    ),
  );
  assert.notDeepEqual(
    h0!.grid.interiors![0]!.custom_mounts,
    h90!.grid.interiors![0]!.custom_mounts,
  );
  assert.notDeepEqual(h0!.playableMeta.lights, h90!.playableMeta.lights);
  assert.ok(h0!.bakedMesh.instances.every((i) => !('lightRgb' in i)));
  const lids = new Set(h0!.playableMeta.lights.map((l) => l.id));
  const tids = h0!.grid
    .interiors![0]!.playable_meta.hooks.filter((h) => h.kind === 'toggle_light')
    .map((h) => h.light_id);
  assert.ok(
    tids.length >= 3 && tids.every((id) => lids.has(id)) && new Set(tids).size === tids.length,
  );
};

testContactAoPropagationAndOversizedPropRejection();
