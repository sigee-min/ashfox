import { publishReadonly } from '../../src/readonlyBuffer';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  compileStructureUnits,
  decodeStructureNbt,
  evaluateStructureQuality,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureGrid,
  type StructureProduct,
} from '../../src/index';
import { sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import { testStructureSource } from '../support/structuresource';

const validator = require('gltf-validator');
const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const emptyMesh: StructureProduct['bakedMesh'] = {
  batches: [],
  textures: {},
  instances: [],
  rawFaceCount: 0,
  mergedQuadCount: 0,
};

const makeLighting = ([w, h, d]: readonly [
  number,
  number,
  number,
]): StructureProduct['lighting'] => ({
  size: [w, h, d],
  sky: new Uint8Array(w * h * d).fill(15),
});

const buildEnvelopeTestGrid = (breached: boolean): StructureGrid => {
  const [w, h, d] = [11, 8, 11] as const;
  const voxels = new Int32Array(w * h * d).fill(-1);
  const states = ['minecraft:air', 'minecraft:oak_planks', 'minecraft:stone_bricks'];
  const set = (x: number, y: number, z: number, s: number) => {
    voxels[(y * d + z) * w + x] = s;
  };
  for (let y = 0; y <= 5; y += 1) {
    for (let z = 1; z <= 9; z += 1) {
      for (let x = 1; x <= 9; x += 1) {
        const edge = y === 0 || y === 5 || x === 1 || x === 9 || z === 1 || z === 9;
        set(x, y, z, edge ? (y === 0 ? 2 : 1) : 0);
      }
    }
  }
  set(5, 1, 9, 2);
  if (breached) set(5, 2, 1, 0);
  return {
    id: 'env_gate_test',
    dataVersion: 3955,
    density: 2,
    seed: 1,
    size: [w, h, d],
    states,
    voxels: publishReadonly(voxels),
    customTags: new Array<string | null>(w * h * d).fill(null),
    customPlacements: [],
    floors: [{ name: 'ground', y: 0, height: 5 }],
    rooms: [
      {
        name: 'hall',
        kind: 'living',
        enclosed: true,
        acousticSpace: 'timber_room',
        from: [1, 0, 1],
        to: [9, 5, 9],
      },
    ],
    openings: [],
    sockets: [],
    hasRoofTrim: true,
    roofCount: 1,
    dormerCount: 0,
    chimneyCount: 0,
    semanticStats: {
      roomCount: 1,
      facadeCount: 0,
      stairCount: 0,
      weatheringCount: 0,
      rawSetCount: 0,
    },
  };
};

const testExteriorEnvelopeGate = (): void => {
  const intact = evaluateStructureQuality(
    buildEnvelopeTestGrid(false),
    1,
    makeLighting([11, 8, 11]),
    emptyMesh,
  );
  assert.equal(intact.hardGates.find((g) => g.id === 'exterior_envelope_integrity')?.passed, true);

  const breached = evaluateStructureQuality(
    buildEnvelopeTestGrid(true),
    1,
    makeLighting([11, 8, 11]),
    emptyMesh,
  );
  const gate = breached.hardGates.find((g) => g.id === 'exterior_envelope_integrity');
  assert.equal(gate?.passed, false);
  assert.ok(
    gate?.targets.some((t) => t.includes('hall')),
    'breach target must identify room',
  );
};

const testWallThicknessAwareAlcoves = (): void => {
  const thinSrc = `ashfox 1 structure thin_niche { size = (15b, 10b, 15b); palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } floor f { y = 0b; height = 7b; room r { from = (2b, 2b); size = (11b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; } alcove hearth { kind = fireplace; wall = north; at = 2; width = 3; height = 3; } alcove shrine { kind = display; wall = east; at = 2; width = 3; height = 3; } } } facade r.south { door { at = center; width = 1b; height = 2b; block = door; } } } }`;
  const thin = compileStructureUnits(
    'thin.ashfox',
    new Map([['thin.ashfox', parseStructureSource(thinSrc, 'thin.ashfox')]]),
    {},
    rel,
  );
  assert.equal(
    thin.audit.hardGates.find((g) => g.id === 'exterior_envelope_integrity')?.passed,
    true,
  );
  const eastBoxes = thin.grid.interiors![0]!.ir.boxes.filter((b) => b.id.startsWith('alc_shrine_'));
  assert.ok(eastBoxes.length >= 3 && eastBoxes.every((b) => b.to_16[0] <= 12 * 16));
  const thickSrc = `ashfox 1 structure thick_alc { size = (15b, 10b, 15b); palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } box { from = (2b, 0b, 1b); to = (12b, 7b, 1b); block = oak; } floor f { y = 0b; height = 7b; room r { from = (2b, 2b); size = (11b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; } alcove hearth { kind = fireplace; wall = north; at = 3; width = 3; height = 3; } } } facade r.south { door { at = center; width = 1b; height = 2b; block = door; } } } }`;
  const thick = compileStructureUnits(
    'ta.ashfox',
    new Map([['ta.ashfox', parseStructureSource(thickSrc, 'ta.ashfox')]]),
    {},
    rel,
  );
  const [tw, , td] = thick.grid.size;
  assert.equal(thick.grid.states[thick.grid.voxels[(2 * td + 2) * tw + 7]!], 'minecraft:air');
  const nbt = decodeStructureNbt(thick.nbt);
  const oakIdx = nbt.palette.findIndex((p) => p.Name === 'minecraft:oak_planks');
  assert.equal(
    nbt.blocks.some(
      (b) => b.pos[0] === 7 && b.pos[1] === 2 && b.pos[2] === 2 && b.state === oakIdx,
    ),
    false,
  );
  const octSrc = `ashfox 1 structure oct_env { size = (11b, 8b, 11b); palette { stone = "minecraft:stone_bricks"; oak = "minecraft:oak_planks"; roof = "minecraft:spruce_stairs"; ridge = "minecraft:spruce_slab[type=bottom]"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; } floor f { y = 0b; height = 5b; room tower { from = (1b, 1b); size = (9b, 9b); shape = octagon; kind = tower; plinth = stone; floor = oak; wall = stone; ceiling = oak; } facade tower.south { door { at = center; width = 1b; height = 2b; block = door; } } } roof { on = tower; style = hip; pitch = steep; stair = roof; ridge = ridge; } }`;
  const oct = compileStructureUnits(
    'oct.ashfox',
    new Map([['oct.ashfox', parseStructureSource(octSrc, 'oct.ashfox')]]),
    {},
    rel,
  );
  assert.equal(
    oct.audit.hardGates.find((g) => g.id === 'exterior_envelope_integrity')?.passed,
    true,
    JSON.stringify(oct.audit.hardGates.find((g) => g.id === 'exterior_envelope_integrity')),
  );
};

const SHOWCASE_STRUCTURES = [
  'tavern',
  'blacksmith',
  'timber_house',
  'watchtower',
  'thatch_cottage',
  'hay_barn',
  'mercenary_camp',
  'stone_chapel',
  'dungeon_gate',
] as const;

const testShowcaseEnvelopesAndGlb = async (): Promise<void> => {
  const ws = sliceShowcaseWorkspaceCached({ structures: SHOWCASE_STRUCTURES });
  for (const name of SHOWCASE_STRUCTURES) {
    const prod = ws.products.find(
      (p): p is Extract<(typeof ws.products)[number], { kind: 'structure' }> =>
        p.kind === 'structure' && p.entry.entryName === name,
    );
    assert.ok(prod, `Missing showcase structure product ${name}`);
    const st = prod.structure;
    const failed = st.audit.hardGates.filter((g) => !g.passed);
    assert.equal(failed.length, 0, `${name} failed hard gates: ${JSON.stringify(failed)}`);
    assert.equal(
      st.audit.hardGates.find((g) => g.id === 'exterior_envelope_integrity')?.passed,
      true,
      `${name} must pass exterior_envelope_integrity`,
    );
    const bundle = await exportStructureGltfResolved(st, name, testStructureSource(name));
    const glb = bundle.files.find((f) => f.path === `${name}.glb`);
    assert.ok(glb?.kind === 'binary', `${name} missing .glb binary`);
    const report = await validator.validateBytes(glb.data);
    assert.equal(
      report.issues.numErrors,
      0,
      `${name} gltf-validator errors: ${JSON.stringify(report.issues.messages)}`,
    );
  }
};

const run = async (): Promise<void> => {
  testExteriorEnvelopeGate();
  testWallThicknessAwareAlcoves();
  await testShowcaseEnvelopesAndGlb();
  console.log('ashfox exterior envelope integrity and showcase audit tests ok');
};

const pending = run().catch((err) => {
  console.error(err);
  process.exit(1);
});
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
