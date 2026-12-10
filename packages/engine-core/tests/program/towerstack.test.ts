import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { compileWorld } from '../../src/compiler/world';
import type { WorldCompiledPlacement, WorldProduct } from '../../src/compiler/world/contract';
import { stackedPlacements } from '../../src/compiler/world/village/towerStack';
import { evaluateStructureDesignGrids } from '../../src/compiler/structure';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

// #502: a `tower` building stacks a podium, `floors` shaft repeats and a crown on one footprint
// through the existing structure stamping path, and fails closed at the tower's source span.

const ASSETS = path.resolve(__dirname, '../../../../showcase/assets');
const MODULES = ['cbd_podium_lobby', 'cbd_curtain_shaft', 'cbd_crown'] as const;

const failsWith = (code: string) => (error: unknown) =>
  error instanceof WorldInputError &&
  error.detail.code === code &&
  (error.detail.span?.start.line ?? 0) >= 1;

const IMPORTS = MODULES.map((m) => `import "../structures/cbd/${m}.ashfox" as ${m};`).join('\n  ');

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
    buildings {
      tower spire_one { ${towerBody} }
    }
  }
}`;

const tower = (floors: number, shaft = 'cbd_curtain_shaft', extra = ''): string =>
  `podium = cbd_podium_lobby; shaft = ${shaft}; floors = ${floors}; crown = cbd_crown; offset = (0, 0, 0); facing = 180; ${extra}`;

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
  const { structures } = resolveWorldStructures(unit, 'worlds/tower_probe.ashfox', readAsset);
  const bronze = structures.get('cbd_curtain_shaft.bronze');
  assert.equal(bronze?.id, 'cbd_curtain_shaft.bronze');
  assert.ok(bronze?.grid, 'design variants carry their evaluated grid');
  const product = compileWorld(unit, { structures, file: 'worlds/tower_probe.ashfox' });
  const podium = towerPlacement(product);
  assert.equal(podium.stack?.[0]?.structure, 'cbd_curtain_shaft.bronze');
  assert.ok(product.structures?.['cbd_curtain_shaft.bronze'], 'variant ships in the catalog');
};

testGrammar();
testStubComposition();
testAuthoredModules();
testDesignCatalog();
console.log('tower stack tests ok');
