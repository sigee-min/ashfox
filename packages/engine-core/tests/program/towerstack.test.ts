import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { compileWorld } from '../../src/compiler/world';
import type {
  WorldCompiledPlacement,
  WorldProduct,
  WorldStructureCatalog,
} from '../../src/compiler/world/contract';
import { stackedPlacements } from '../../src/compiler/world/village/towerStack';
import { evaluateStructureDesignGrids } from '../../src/compiler/structure';
import { stampWorldArchBlocks } from '../../src/export/targets/gltf/world/worldArchBlocks';
import { buildSingleChunkGlb } from '../../src/export/targets/gltf/world/worldChunkGlb';
import { buildChunkVoxelVolume } from '../../src/export/targets/gltf/world/worldChunkVolume';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
} from '../../src/export/targets/gltf/world/worldColumns';
import { buildPlacementWindowToneGrid } from '../../src/export/targets/gltf/world/worldWindowLod';
import {
  compileStructureUnits,
  parseStructureSource,
  waitForMeshoptEncoder,
} from '../../src/index';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { loadStdLibsCached } from '../support/showcasecache';
import { compileTestWorld } from '../support/world';

// #502: a `tower` building stacks a podium, `floors` shaft repeats and a crown on one footprint
// through the existing structure stamping path, and fails closed at the tower's source span.

const ASSETS = path.resolve(__dirname, '../../../../showcase/assets');
const MODULES = ['cbd_podium_lobby', 'cbd_curtain_shaft', 'cbd_crown'] as const;

const failsWith = (code: string) => (error: unknown) =>
  error instanceof WorldInputError &&
  error.detail.code === code &&
  (error.detail.span?.start.line ?? 0) >= 1;

const IMPORTS = [
  ...MODULES.map((m) => `import "../structures/cbd/${m}.ashfox" as ${m};`),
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

const tower = (
  floors: number,
  shaft = 'cbd_curtain_shaft',
  extra = '',
  offset = '(0, 0, 0)',
): string =>
  `podium = cbd_podium_lobby; shaft = ${shaft}; floors = ${floors}; crown = cbd_crown; offset = ${offset}; facing = 180; ${extra}`;

const STUB_SIZES = {
  cbd_podium_lobby: [16, 9, 16],
  cbd_curtain_shaft: [16, 5, 16],
  cbd_crown: [16, 9, 16],
} as const;

const testGrammar = (): void => {
  const unit = parseWorldSource(world(tower(40)), 'w.ashfox');
  const b = unit.settlements[0]!.buildings[0]!;
  assert.equal(b.structure, 'cbd_podium_lobby');
  assert.equal(b.alias, 'spire_one');
  assert.deepEqual(
    { shaft: b.tower?.shaft, floors: b.tower?.floors, crown: b.tower?.crown },
    { shaft: 'cbd_curtain_shaft', floors: 40, crown: 'cbd_crown' },
  );
  const invalid: readonly (readonly [string, string, string])[] = [
    [
      'podium = cbd_podium_lobby; shaft = cbd_curtain_shaft; floors = 2;',
      'world.syntax',
      'no crown',
    ],
    [tower(2, 'cbd_curtain_shaft', 'floors = 3;'), 'world.syntax', 'duplicate key'],
    [tower(2, 'cbd_curtain_shaft', 'height = 3;'), 'world.syntax', 'closed key set'],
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
  assert.equal(podium.stack?.length, 41, '40 shaft repeats plus a crown');
  assert.deepEqual(
    podium.stack!.map((l) => l.yOffset),
    Array.from({ length: 41 }, (_, i) => 9 + i * 5),
  );
  const expanded = stackedPlacements(a.settlements[0]!.placements);
  const modules = expanded.filter((p) => p.alias.startsWith('spire_one'));
  assert.equal(modules.length, 42, 'stamped frames are the podium plus every module');
  assert.equal(modules.at(-1)!.structure, 'cbd_crown');
  assert.equal(modules.at(-1)!.position[1], podium.position[1] + 209);
  assert.ok(modules.every((p) => p.position[0] === podium.position[0]));
  assert.equal(stackedPlacements(a.settlements[0]!.placements), expanded, 'one cached expansion');
  const mismatch = { ...STUB_SIZES, cbd_crown: [12, 9, 16] as const };
  assert.throws(() => compileTestWorld(unit, mismatch), failsWith('world.layout'), 'footprint');
  const tall = parseWorldSource(world(tower(120)), 'w.ashfox');
  assert.throws(() => compileTestWorld(tall, STUB_SIZES), failsWith('world.layout'), 'height');
  const noDesign = parseWorldSource(world(tower(2, 'cbd_curtain_shaft.mauve')), 'w.ashfox');
  assert.throws(() => compileTestWorld(noDesign, STUB_SIZES), failsWith('world.import'), 'design');
};

const readAsset = (logical: string): string | undefined => {
  if (logical.startsWith('library/') && logical.endsWith('.ashfox')) {
    return loadStdLibsCached().get(logical.slice('library/'.length, -'.ashfox'.length));
  }
  const full = path.join(ASSETS, logical.replace(/^assets\//, ''));
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : undefined;
};

const moduleUnits = (name: string) => {
  const key = `structures/cbd/${name}.ashfox`;
  return { key, units: new Map([[key, parseStructureSource(readAsset(key)!, key)]]) };
};

const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const testAuthoredModules = (): void => {
  for (const name of MODULES) {
    const { key, units } = moduleUnits(name);
    const product = compileStructureUnits(key, units, {}, rel);
    const failed = product.audit.hardGates.filter((g) => !g.passed).map((g) => g.id);
    assert.deepEqual(failed, [], `${name} hard gates`);
    assert.ok(product.audit.passed, `${name} audit score ${product.audit.score}`);
    const [x, , z] = product.grid.size;
    assert.deepEqual([x, z], [16, 16], `${name} shares the tower footprint`);
  }
  const { key, units } = moduleUnits('cbd_curtain_shaft');
  const grids = evaluateStructureDesignGrids(key, units, rel);
  assert.deepEqual([...grids.keys()], ['blue_grey', 'bronze', 'vertical_fin']);
  const digests = [...grids.values()].map((g) =>
    createHash('sha256').update(Buffer.from(g.voxels.buffer)).update(g.states.join()).digest('hex'),
  );
  assert.equal(new Set(digests).size, 3, 'every shaft design has its own voxel digest');
};

const testDesignCatalog = (): void => {
  const src = world(tower(20, 'cbd_curtain_shaft.bronze'));
  const unit = parseWorldSource(src, 'worlds/tower_probe.ashfox');
  const { structures, trees } = resolveWorldStructures(
    unit,
    'worlds/tower_probe.ashfox',
    readAsset,
  );
  const bronze = structures.get('cbd_curtain_shaft.bronze');
  assert.equal(bronze?.id, 'cbd_curtain_shaft.bronze');
  assert.ok(bronze?.grid, 'design variants carry their evaluated grid');
  const product = compileWorld(unit, { structures, trees, file: 'worlds/tower_probe.ashfox' });
  const podium = towerPlacement(product);
  assert.equal(podium.stack?.[0]?.structure, 'cbd_curtain_shaft.bronze');
  assert.ok(product.structures?.['cbd_curtain_shaft.bronze'], 'variant ships in the catalog');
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
  const offsetOverflow = parseWorldSource(
    world(tower(90, 'cbd_curtain_shaft', '', '(0, 24, 0)')),
    'w.ashfox',
  );
  assert.throws(
    () => compileTestWorld(offsetOverflow, STUB_SIZES),
    failsWith('world.layout'),
    'padElevation + offset[1] + stackTotalHeight > WORLD_HEIGHT_LIMIT fails closed',
  );
};

const testSubterraneanOriginY = (): void => {
  const unit = parseWorldSource(world(tower(2)), 'worlds/tower_probe.ashfox');
  const { structures, trees } = resolveWorldStructures(
    unit,
    'worlds/tower_probe.ashfox',
    readAsset,
  );
  const basePodium = structures.get('cbd_podium_lobby')!;
  const baseShaft = structures.get('cbd_curtain_shaft')!;
  const baseCrown = structures.get('cbd_crown')!;
  const withBasementPodium: WorldStructureCatalog = new Map([
    ...structures,
    [
      'cbd_podium_lobby',
      {
        ...basePodium,
        size: [16, 13, 16],
        grid: { ...basePodium.grid!, size: [16, 13, 16], originY: -4 },
      },
    ],
  ]);
  const compiled = compileWorld(unit, { structures: withBasementPodium, trees, file: 'w.ashfox' });
  assert.deepEqual(
    towerPlacement(compiled).stack!.map((l) => l.yOffset),
    [9, 14, 19],
    'podium top is size[1] + originY = 13 + (-4) = 9',
  );
  const badShaft: WorldStructureCatalog = new Map([
    ...structures,
    ['cbd_curtain_shaft', { ...baseShaft, grid: { ...baseShaft.grid!, originY: -2 } }],
  ]);
  assert.throws(
    () => compileWorld(unit, { structures: badShaft, trees, file: 'w.ashfox' }),
    failsWith('world.layout'),
    'shaft with originY < 0 fails closed',
  );
  const badCrown: WorldStructureCatalog = new Map([
    ...structures,
    ['cbd_crown', { ...baseCrown, grid: { ...baseCrown.grid!, originY: -2 } }],
  ]);
  assert.throws(
    () => compileWorld(unit, { structures: badCrown, trees, file: 'w.ashfox' }),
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
    unit,
    'worlds/tower_probe.ashfox',
    readAsset,
  );
  const a = compileWorld(unit, { structures, trees, file: 'worlds/tower_probe.ashfox' });
  const b = compileWorld(unit, { structures, trees, file: 'worlds/tower_probe.ashfox' });
  assert.equal(JSON.stringify(a.settlements), JSON.stringify(b.settlements), 'deterministic');

  const glbA = buildSingleChunkGlb(a, 1, 1, -32, -32, 0, 260, []);
  const glbB = buildSingleChunkGlb(b, 1, 1, -32, -32, 0, 260, []);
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

const testCbdShowcaseChunkBudget = (): void => {
  const src = readAsset('worlds/cbd_towers.ashfox')!;
  const unit = parseWorldSource(src, 'worlds/cbd_towers.ashfox');
  const towers = unit.settlements[0]!.buildings.filter((b) => b.tower);
  assert.equal(towers.length, 12, 'cbd_towers has 12 towers');
  const floors = towers.map((b) => b.tower!.floors);
  assert.ok(
    floors.every((f) => f >= 20 && f <= 40),
    `all tower floors in 20..40, got ${floors.join(',')}`,
  );
  assert.equal(Math.min(...floors), 20);
  assert.equal(Math.max(...floors), 40);

  const { structures, trees } = resolveWorldStructures(unit, 'worlds/cbd_towers.ashfox', readAsset);
  const product = compileWorld(unit, { structures, trees, file: 'worlds/cbd_towers.ashfox' });
  const baseline: WorldProduct = {
    ...product,
    settlements: product.settlements.map((s) => ({
      ...s,
      placements: s.placements.map(({ stack: _stack, ...rest }) => rest),
    })),
  };
  // Chunk (5, 2) covers x=[32,64), z=[-64,-32) containing 40-floor delta_tower at (48, -40).
  const towerChunk = buildSingleChunkGlb(product, 5, 2, 32, -64, 0, 260, []);
  const baseChunk = buildSingleChunkGlb(baseline, 5, 2, 32, -64, 0, 260, []);
  assert.ok(
    towerChunk.glbBytes.byteLength <= 1536 * 1024,
    `chunk GLB ${towerChunk.glbBytes.byteLength} bytes <= 1536 KB`,
  );
  assert.ok(
    towerChunk.drawCallsLod0 <= baseChunk.drawCallsLod0,
    `0 extra draw calls (${towerChunk.drawCallsLod0} vs baseline ${baseChunk.drawCallsLod0})`,
  );
};

const testUpperShaftWindowTone = (): void => {
  const { key, units } = moduleUnits('cbd_curtain_shaft');
  const shaftGrid = compileStructureUnits(key, units, {}, rel).grid;
  const base: WorldCompiledPlacement = {
    settlement: 'cbd_core',
    structure: 'cbd_curtain_shaft',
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
  testGrammar();
  testStubComposition();
  testAuthoredModules();
  testDesignCatalog();
  testPlacementHeightLimit();
  testSubterraneanOriginY();
  testFortyFloorStampedEquivalenceAndDeterminism();
  testCbdShowcaseChunkBudget();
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
