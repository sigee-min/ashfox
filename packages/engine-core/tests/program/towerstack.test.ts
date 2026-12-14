import { stateKey } from '../../src/project/structure/block';
import { testStructureCatalog } from '../support/look';
import { fixture } from '../support/trimprobe';

import { collectStructureLighting } from '../../src/compiler/world/worldState';

import { compileWorldLife } from '../../src/compiler/world/village/life';
import { placementWorldPoint } from '../../src/compiler/world/footprint';
import { roomFrameBox, placedBox } from '../../src/compiler/world/lightEnclosure';
import { STUB_SIZES } from '../support/towerproxy';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { checkWorldChunkByteBudget } from '../../src/audit/world/chunkPerf';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { stackedPlacements } from '../../src/compiler/world/village/towerStack';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';
import { buildTestChunk } from '../support/chunk';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldVolumeStamp';
import { buildPlacementWindowToneGrid } from '../../src/export/targets/gltf/world/worldWindowLod';
import { waitForMeshoptEncoder } from '../../src/index';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { compileWithStdLook, testWorldAmbient } from '../support/look';
import { compileBlock, readBlock as readAsset, withBasement } from '../support/highrise';
import type {
  WorldCompiledPlacement,
  WorldProduct,
  WorldStructureCatalog,
} from '../../src/compiler/world/contract';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
const MODULES = ['foyer', 'storey', 'attic'] as const;
const failsWith = (code: string) => (error: unknown) =>
  error instanceof WorldInputError &&
  error.detail.code === code &&
  (error.detail.span?.start.line ?? 0) >= 1;
const IMPORTS = [
  ...MODULES.map((m) => `import "../structures/blocks/${m}.ashfox" as ${m};`),
  'import "../structures/trees/urban_street_tree.ashfox" as urban_street_tree;',
].join('\n  ');
const world = (towerBody: string, size = 256): string =>
  `ashfox 1
world tower_probe {
  ${IMPORTS}
  terrain { size = ${size}u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 120; elevation = 24; climate = temperate; blend = 12; }
  settlement downtown {
    at = (0, 0);
    radius = 40;
    flatten { blend = 12; elevation = 24; }
    palette = concrete_glass;
    center = none;
    dressing = low;
    buildings {
      tower spire_one { ${towerBody} }
    }
  }
}`;

const tower = (floors: number, shaft = 'storey', extra = '', offset = '(0, 0, 0)'): string =>
  `podium = foyer; shaft = ${shaft}; floors = ${floors}; crown = attic; offset = ${offset}; facing = 180; ${extra}`;

const testGrammar = (): void => {
  const unit = parseWorldSource(world(tower(40)), 'w.ashfox');
  const b = unit.settlements[0]!.buildings[0]!;
  assert.equal(b.structure, 'foyer');
  assert.equal(b.alias, 'spire_one');
  assert.deepEqual(
    { shaft: b.tower?.shaft, floors: b.tower?.floors, crown: b.tower?.crown },
    { shaft: 'storey', floors: 40, crown: 'attic' },
  );
  const invalid: readonly (readonly [string, string, string])[] = [
    ['podium = foyer; shaft = storey; floors = 2;', 'world.syntax', 'no crown'],
    [tower(2, 'storey', 'floors = 3;'), 'world.syntax', 'duplicate key'],
    [tower(2, 'storey', 'height = 3;'), 'world.syntax', 'closed key set'],
    [tower(0), 'world.syntax', 'zero floors'],
    [tower(2.5), 'world.syntax', 'fractional floors'],
    [tower(2, 'missing_shaft'), 'world.import', 'unknown module'],
  ];
  for (const [body, code, label] of invalid) {
    assert.throws(() => parseWorldSource(world(body), 'w.ashfox'), failsWith(code), label);
  }
};

const towerPlacement = (product: WorldProduct): WorldCompiledPlacement =>
  product.settlements[0]!.placements.find((p) => p.alias === 'spire_one')!;

const testStubComposition = (): void => {
  const unit = parseWorldSource(world(tower(40)), 'w.ashfox');
  const a = compileTestWorld(unit, STUB_SIZES);
  const b = compileTestWorld(unit, STUB_SIZES);
  assert.equal(JSON.stringify(a.settlements), JSON.stringify(b.settlements), 'deterministic');
  const podium = towerPlacement(a);
  assert.equal(podium.stack?.levels.length, 41, '40 shaft repeats plus a crown');
  assert.deepEqual(
    podium.stack!.levels.map((l) => l.yOffset),
    Array.from({ length: 41 }, (_, i) => 9 + i * 5),
  );
  const expanded = stackedPlacements(a.settlements[0]!.placements);
  const modules = expanded.filter((p) => p.alias.startsWith('spire_one'));
  assert.equal(modules.length, 42, 'stamped frames are the podium plus every module');
  assert.equal(modules.at(-1)!.structure, 'attic');
  assert.equal(modules.at(-1)!.position[1], podium.position[1] + 209);
  assert.ok(modules.every((p) => p.position[0] === podium.position[0]));
  assert.equal(stackedPlacements(a.settlements[0]!.placements), expanded, 'one cached expansion');
  const mismatch = { ...STUB_SIZES, attic: [12, 9, 16] as const };
  assert.throws(() => compileTestWorld(unit, mismatch), failsWith('world.layout'), 'footprint');
  const tall = parseWorldSource(world(tower(120)), 'w.ashfox');
  assert.throws(() => compileTestWorld(tall, STUB_SIZES), failsWith('world.layout'), 'height');
  const noDesign = parseWorldSource(world(tower(2, 'storey.mauve')), 'w.ashfox');
  assert.throws(() => compileTestWorld(noDesign, STUB_SIZES), failsWith('world.import'), 'design');
};

const testStackLights = () => {
  const product = compileTestWorld(parseWorldSource(world(tower(2)), 'w.ashfox'), STUB_SIZES);
  const base = towerPlacement(product);
  const room = fixture.interiors![0]!;
  const hook = room.playable_meta.hooks.find((h) => h.kind === 'toggle_light')!;
  const playable_meta = { ...room.playable_meta, hooks: [hook] };
  const grid = { ...fixture, interiors: [{ ...room, playable_meta }] };
  const ref = { emissiveAliases: {}, grid, id: 'storey', size: grid.size };
  const result = collectStructureLighting(product.settlements, {
    foyer: { ...ref, id: 'foyer', grid: { ...grid, interiors: [] } },
    storey: ref,
    attic: { ...ref, id: 'attic' },
  });
  assert.equal(result.interiorLights.length, 3);
  assert.equal(result.sunlitRooms.length, 3);
  for (const [i, p] of stackedPlacements([base]).slice(1).entries()) {
    const light = result.interiorLights[i]!;
    assert.equal(light.id, `downtown/spire_one/${i + 1}/${hook.light_id}`);
    const [x, y, z] = hook.position;
    assert.deepEqual(light.position, placementWorldPoint(p, [x - 7.5, y, z - 7.5]));
    const { min, max } = placedBox(p, roomFrameBox(grid, room));
    assert.deepEqual(result.sunlitRooms[i], { min: [min[0], min[1] + 1, min[2]], max });
  }
  const ambient = testWorldAmbient('w.ashfox');
  const { buildingsBySettlement: buildings, sunlitRooms: rooms } = result;
  assert.equal(buildings.get('downtown')!.length, 1);
  const life = compileWorldLife(product, buildings, ambient, [], [], rooms);
  assert.deepEqual(life!.residents, product.worldState.life!.residents);
};

const testAuthoredModules = (): void => {
  for (const name of MODULES) {
    const product = compileBlock(name).structure;
    const failed = product.audit.hardGates.filter((g) => !g.passed).map((g) => g.id);
    assert.deepEqual(failed, [], `${name} hard gates`);
    assert.ok(product.audit.passed, `${name} audit score ${product.audit.score}`);
    const [x, , z] = product.grid.size;
    assert.deepEqual([x, z], [16, 16], `${name} shares the tower footprint`);
  }
  const { variants } = compileBlock('storey');
  assert.deepEqual(Object.keys(variants), ['inset', 'center', 'outset']);
  const digests = Object.values(variants).map(({ grid: g }) => {
    assert.ok(g.voxels instanceof Int32Array);
    return createHash('sha256')
      .update(Buffer.from(g.voxels.buffer))
      .update(g.states.map(stateKey).join())
      .digest('hex');
  });
  assert.equal(new Set(digests).size, 3, 'every shaft design has its own voxel digest');
};

const designModuleProbe = () => {
  const file = 'worlds/tower_probe.ashfox';
  const unit = parseWorldSource(world(tower(2)), file);
  const shaft = 'storey';
  const probe = {
    ...unit,
    entryImports: unit.entryImports.filter((imp) => imp.alias === shaft),
  };
  const root = 'structures/blocks/storey.ashfox';
  const middle = 'structures/blocks/frame.ashfox';
  const leaf = 'structures/blocks/trim.ashfox';
  const sources = new Map([
    [
      root,
      `ashfox 1
structure storey {
  import "./frame.ashfox" as frame;
  size = (3b, 3b, 3b);
  params { x = 0; }
  export design right { x: int = 2; }
  place frame.Panel { at = (x, 0b, 0b); rotate = 0; }
}`,
    ],
    [
      middle,
      `ashfox 1
module frame {
  import "./trim.ashfox" as trim;
  export prefab Panel { place trim.Edge { at = (0b, 0b, 0b); rotate = 0; } }
}`,
    ],
    [
      leaf,
      `ashfox 1
module trim {
  palette { stone = "minecraft:stone"; }
  export prefab Edge { set { at = (0b, 0b, 0b); block = stone; } }
}`,
    ],
  ]);
  return { probe, file, sources, root, middle, leaf, shaft };
};

const testDesignModuleReads = (): void => {
  const { probe, file, sources, root, middle, leaf, shaft } = designModuleProbe();
  const reads: string[] = [];
  const resolve = () =>
    resolveWorldStructures(testStructureCatalog, probe, file, (key) => {
      reads.push(key);
      return sources.get(key);
    }).structures;
  const catalog = resolve();
  assert.deepEqual(reads, [root, middle, leaf]);
  for (const [alias, x] of [
    [shaft, 0],
    [shaft + '.right', 2],
  ] as const) {
    const grid = catalog.get(alias)?.grid;
    assert.ok(grid);
    assert.equal(grid.states[grid.voxels[x]!]?.block, 'stone');
  }
  sources.delete(leaf);
  reads.length = 0;
  assert.throws(
    resolve,
    (error: unknown) =>
      error instanceof WorldInputError &&
      error.detail.code === 'world.import' &&
      error.detail.file === middle &&
      error.detail.actual === './trim.ashfox',
  );
  assert.deepEqual(reads, [root, middle, leaf]);
};

const testDesignCatalog = (): void => {
  const src = world(tower(20, 'storey.center'));
  const unit = parseWorldSource(src, 'assets/worlds/tower_probe.ashfox');
  const { structures, trees } = resolveWorldStructures(
    testStructureCatalog,
    unit,
    'assets/worlds/tower_probe.ashfox',
    readAsset,
  );
  const { structure, variants } = compileBlock('storey');
  assert.deepEqual(structures.get('storey')?.grid, structure.grid);
  for (const [name, variant] of Object.entries(variants)) {
    assert.deepEqual(structures.get(`storey.${name}`)?.grid, variant.grid);
  }
  const center = structures.get('storey.center');
  assert.equal(center?.id, 'storey.center');
  assert.ok(center?.grid, 'design variants carry their evaluated grid');
  const product = compileWithStdLook(unit, {
    structures,
    trees,
    file: 'assets/worlds/tower_probe.ashfox',
  });
  const podium = towerPlacement(product);
  assert.equal(podium.stack?.levels[0]?.structure, 'storey.center');
  assert.ok(product.structures?.['storey.center'], 'variant ships in the catalog');
};

const testPlacementHeightLimit = (): void => {
  // 9 + 96*5 + 9 = 498 <= 512 alone, but padElevation 24 pushes top Y to 522 > 512.
  const padOverflow = parseWorldSource(world(tower(96)), 'w.ashfox');
  assert.throws(
    () => compileTestWorld(padOverflow, STUB_SIZES),
    failsWith('world.layout'),
    'padElevation + stackTotalHeight > WORLD_HEIGHT_LIMIT fails closed',
  );
  // 9 + 90*5 + 9 = 468; at pad 24 + offsetY 0 => 492 <= 512 succeeds, offsetY 24 => 516 fails.
  const fits = parseWorldSource(world(tower(90)), 'w.ashfox');
  assert.equal(towerPlacement(compileTestWorld(fits, STUB_SIZES)).position[1], 24);
  const offsetOverflow = parseWorldSource(world(tower(90, 'storey', '', '(0, 24, 0)')), 'w.ashfox');
  assert.throws(
    () => compileTestWorld(offsetOverflow, STUB_SIZES),
    failsWith('world.layout'),
    'padElevation + offset[1] + stackTotalHeight > WORLD_HEIGHT_LIMIT fails closed',
  );
};

const testSubterraneanOriginY = (): void => {
  const unit = parseWorldSource(world(tower(2)), 'worlds/tower_probe.ashfox');
  const { structures, trees } = resolveWorldStructures(
    testStructureCatalog,
    unit,
    'worlds/tower_probe.ashfox',
    readAsset,
  );
  const basePodium = structures.get('foyer')!;
  const baseShaft = structures.get('storey')!;
  const baseCrown = structures.get('attic')!;
  assert.ok(baseShaft.grid && baseCrown.grid);
  const withBasementPodium: WorldStructureCatalog = new Map([
    ...structures,
    ['foyer', withBasement(basePodium, 4)],
  ]);
  const compiled = compileWithStdLook(unit, {
    structures: withBasementPodium,
    trees,
    file: 'w.ashfox',
  });
  assert.deepEqual(
    towerPlacement(compiled).stack!.levels.map((l) => l.yOffset),
    [9, 14, 19],
    'podium top is size[1] + originY = 13 + (-4) = 9',
  );
  const badShaft: WorldStructureCatalog = new Map([
    ...structures,
    ['storey', { ...baseShaft, grid: { ...baseShaft.grid, originY: -2 } }],
  ]);
  assert.throws(
    () => compileWithStdLook(unit, { structures: badShaft, trees, file: 'w.ashfox' }),
    failsWith('world.layout'),
    'shaft with originY < 0 fails closed',
  );
  const badCrown: WorldStructureCatalog = new Map([
    ...structures,
    ['attic', { ...baseCrown, grid: { ...baseCrown.grid, originY: -2 } }],
  ]);
  assert.throws(
    () => compileWithStdLook(unit, { structures: badCrown, trees, file: 'w.ashfox' }),
    failsWith('world.layout'),
    'crown with originY < 0 fails closed',
  );
};

const stampChunk = (product: WorldProduct, originX: number, originZ: number, n: number) => {
  const scratch = ensureChunkColumnScratch(null, n * n + 1);
  fillChunkColumnScratch(product, originX, originZ, 1, n, scratch);
  const vol = buildChunkVoxelVolume(product, scratch, originX, originZ, n, 1);
  stampWorldArchBlocks(vol, product);
  return vol;
};

const testFortyFloorStampedEquivalenceAndDeterminism = (): void => {
  const unit = parseWorldSource(world(tower(40)), 'worlds/tower_probe.ashfox');
  const { structures, trees } = resolveWorldStructures(
    testStructureCatalog,
    unit,
    'worlds/tower_probe.ashfox',
    readAsset,
  );
  const a = compileWithStdLook(unit, { structures, trees, file: 'worlds/tower_probe.ashfox' });
  const b = compileWithStdLook(unit, { structures, trees, file: 'worlds/tower_probe.ashfox' });
  assert.equal(JSON.stringify(a.settlements), JSON.stringify(b.settlements), 'deterministic');

  const glbA = buildTestChunk(a, 1, 1, -32, -32, 0, 260, []);
  const glbB = buildTestChunk(b, 1, 1, -32, -32, 0, 260, []);
  assert.ok(Buffer.from(glbA.glbBytes).equals(Buffer.from(glbB.glbBytes)), 'byte-identical GLB');

  const settlement = a.settlements[0]!;
  const flat: WorldProduct = {
    ...a,
    settlements: [
      {
        ...settlement,
        placements: stackedPlacements(settlement.placements).map(
          ({ stack: _stack, ...rest }) => rest,
        ),
      },
    ],
  };
  const volStacked = stampChunk(a, -16, -16, 32);
  const volFlat = stampChunk(flat, -16, -16, 32);
  assert.equal(volStacked.minY, volFlat.minY);
  assert.equal(volStacked.height, volFlat.height);
  assert.ok(Buffer.from(volStacked.layers).equals(Buffer.from(volFlat.layers)), 'voxel layers');
  assert.deepEqual(volStacked.subVoxels, volFlat.subVoxels, 'sub-voxels match flat sum');
  assert.ok(
    volStacked.subVoxels.some((sv) => sv.y >= 24 + 200),
    '40th shaft/crown stamped at full height',
  );
};

const testTowerChunkBudget = (): void => {
  const stacks = Array.from({ length: 12 }, (_, i) => {
    const x = (i % 4) * 32 - 48;
    const z = Math.floor(i / 4) * 40 - 40;
    return `tower bank_${i} { ${tower(i === 3 ? 40 : 20 + i, 'storey', '', `(${x}, 0, ${z})`)} }`;
  });
  const src = world('')
    .replace('tower spire_one {  }', stacks.join('\n'))
    .replace('radius = 40;', 'radius = 94;')
    .replace('chunk_size = 64u;', 'chunk_size = 32u;');
  const unit = parseWorldSource(src, 'assets/worlds/banking.ashfox');
  const towers = unit.settlements[0]!.buildings.filter((b) => b.tower);
  assert.equal(towers.length, 12, 'banking has 12 towers');
  const floors = towers.map((b) => b.tower!.floors);
  assert.ok(
    floors.every((f) => f >= 20 && f <= 40),
    `all tower floors in 20..40, got ${floors.join(',')}`,
  );
  assert.equal(Math.min(...floors), 20);
  assert.equal(Math.max(...floors), 40);

  const { structures, trees } = resolveWorldStructures(
    testStructureCatalog,
    unit,
    'assets/worlds/banking.ashfox',
    readAsset,
  );
  const product = compileWithStdLook(unit, {
    structures,
    trees,
    file: 'assets/worlds/banking.ashfox',
  });
  assert.ok(
    product.settlements[0]!.placements.some(
      (p) =>
        p.alias === 'bank_3' &&
        p.position[0] === 48 &&
        p.position[2] === -40 &&
        p.stack?.levels.length === 41,
    ),
  );
  const baseline: WorldProduct = {
    ...product,
    settlements: product.settlements.map((s) => ({
      ...s,
      placements: s.placements.map(({ stack: _stack, ...rest }) => rest),
    })),
  };
  // Chunk (5, 2) covers x=[32,64), z=[-64,-32) containing 40-floor bank_3 at (48, -40).
  const towerChunk = buildTestChunk(product, 5, 2, 32, -64, 0, 260, []);
  const baseChunk = buildTestChunk(baseline, 5, 2, 32, -64, 0, 260, []);
  assert.ok(
    checkWorldChunkByteBudget({
      chunkSize: 64,
      chunks: [{ ...towerChunk, glbPath: 'towerstack.glb' }],
    }).gate.passed,
    `chunk GLB ${towerChunk.glbBytes.byteLength} bytes exceeds byte budget`,
  );
  assert.ok(
    towerChunk.drawCallsLod0 <= baseChunk.drawCallsLod0,
    `0 extra draw calls (${towerChunk.drawCallsLod0} vs baseline ${baseChunk.drawCallsLod0})`,
  );
};

const testUpperShaftWindowTone = (): void => {
  const shaftGrid = compileBlock('storey').structure.grid;
  const base: WorldCompiledPlacement = {
    settlement: 'banking',
    structure: 'storey',
    alias: 'spire_one',
    position: [0, 24, 0],
    facingDeg: 180,
    footprint: [16, 16],
    padElevation: 24,
    maxClearanceDelta: 0,
  };
  const groundTones = new Set(buildPlacementWindowToneGrid(base, shaftGrid, true)!.values());
  assert.ok(!groundTones.has('cool'), 'ground-floor windows use storefront palette (no cool)');

  const upperTones = new Set<string>();
  for (let floor = 0; floor < 6; floor += 1) {
    const upper: WorldCompiledPlacement = {
      ...base,
      alias: `spire_one/${floor + 1}`,
      position: [0, 24 + 9 + floor * 5, 0],
    };
    for (const tone of buildPlacementWindowToneGrid(upper, shaftGrid, true)!.values()) {
      upperTones.add(tone);
    }
  }
  assert.ok(upperTones.has('cool'), 'upper shaft floors receive office cool tone');
};

const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  testDesignModuleReads();
  testGrammar();
  testStubComposition();
  testStackLights();
  testAuthoredModules();
  testDesignCatalog();
  testPlacementHeightLimit();
  testSubterraneanOriginY();
  testFortyFloorStampedEquivalenceAndDeterminism();
  testTowerChunkBudget();
  testUpperShaftWindowTone();
  console.log('tower stack tests ok');
};

const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
