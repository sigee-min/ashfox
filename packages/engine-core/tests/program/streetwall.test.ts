import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_CHUNK_GLB_BYTES } from '../../src/audit/world/chunkPerf';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import type {
  WorldCompiledSettlement,
  WorldProduct,
  WorldStructureRef,
} from '../../src/compiler/world/contract';
import { placementBounds } from '../../src/compiler/world/footprint';
import type {
  BoulevardCrossing,
  BoulevardSection,
} from '../../src/compiler/world/village/boulevard/contract';
import { planStreetwall, type StreetwallLot } from '../../src/compiler/world/village/streetwall';
import { resolveTowerStack } from '../../src/compiler/world/village/towerStack';
import { buildSingleChunkGlb } from '../../src/export/targets/gltf/world/worldChunkGlb';
import { waitForMeshoptEncoder } from '../../src/index';
import type { WorldTowerStackSpec } from '../../src/project/world/contract';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { compileWithStdLook } from '../support/look';

// #503: a boulevard `streetwall` lines both frontages with stacked towers on 16b and 32b podiums.

const ASSETS = path.resolve(__dirname, '../../../../showcase/assets');
const SHOWCASE = 'worlds/cbd_boulevard.ashfox';
const MODULES = ['cbd_podium_lobby', 'cbd_slab_podium', 'cbd_curtain_shaft', 'cbd_crown'];
const STUB_SIZES = {
  cbd_podium_lobby: [16, 9, 16],
  cbd_slab_podium: [32, 9, 16],
  cbd_curtain_shaft: [16, 5, 16],
  cbd_crown: [16, 9, 16],
} as const;

const failsWith = (code: string) => (error: unknown) =>
  error instanceof WorldInputError && error.detail.code === code;

const readAsset = (logical: string): string | undefined => {
  const file = path.join(ASSETS, logical.replace(/^\.\.\//, ''));
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
};

const world = (boulevard: string, wall: string): string =>
  `ashfox 1
world wall_probe {
  ${MODULES.map((m) => `import "../structures/cbd/${m}.ashfox" as ${m};`).join('\n  ')}
  terrain { size = 704u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 340; elevation = 24; climate = temperate; blend = 20; }
  boulevard avenue {
    ${boulevard}
    lanes = 8; median = planted; sidewalk_width = 5.5; crossings = [120, 320, 520];
    frontage_setback = 1.5;
    streetwall { ${wall} }
  }
}`;

const WALL =
  'podiums = [cbd_slab_podium, cbd_podium_lobby]; variants = [cbd_curtain_shaft]; crown = cbd_crown;';
const AXIS = 'from = (0, -320); to = (0, 320);';

const wallOf = (product: WorldProduct): WorldCompiledSettlement =>
  product.settlements.find((s) => s.name.endsWith('_streetwall'))!;

const modulesOf = (product: WorldProduct) => ({
  podiumWidths: [32, 16],
  shaftWidth: 16,
  depth: product.structures!.cbd_podium_lobby!.size[2],
});

const crossesZebra = (section: BoulevardSection, a: number, b: number): boolean =>
  section.crossings.some((c) => c.station > a && c.station < b);

const assertSideCadence = (section: BoulevardSection, lots: readonly StreetwallLot[]): void => {
  for (let i = 1; i < lots.length; i += 1) {
    const [prev, lot] = [lots[i - 1]!, lots[i]!];
    const gap = lot.station[0] - prev.station[1];
    if (!crossesZebra(section, prev.station[1], lot.station[0])) {
      assert.ok(gap >= 4 && gap <= 8, `podium gap ${gap} m in 4..8 (${lot.side} ${i})`);
    }
    assert.notEqual(lot.floors, prev.floors, 'no adjacent towers of equal height');
    assert.notEqual(lot.variant, prev.variant, 'adjacent shaft designs differ');
    assert.ok(lot.floors >= 20 && lot.floors <= 40, `floors ${lot.floors} in 20..40`);
  }
};

const assertClearOfSection = (section: BoulevardSection, wall: WorldCompiledSettlement): void => {
  const sidewalkEdge = Math.max(...section.sidewalks.map((s) => Math.abs(s.outerOffset)));
  const points = [
    ...section.treePits.map((t) => [t.position[0], t.position[2]] as const),
    ...section.furnitureSlots.map((f) => [f.position[0], f.position[2]] as const),
  ];
  for (const p of wall.placements) {
    const b = placementBounds(p);
    assert.ok(Math.min(Math.abs(b.minX), Math.abs(b.maxX)) >= sidewalkEdge, `${p.alias} sidewalk`);
    for (const [x, z] of points) {
      const inside = x >= b.minX && x <= b.maxX && z >= b.minZ && z <= b.maxZ;
      assert.ok(!inside, `${p.alias} clears tree pits and furniture slots`);
    }
  }
};

const testShowcaseStreetwall = (): WorldProduct => {
  const unit = parseWorldSource(readAsset(SHOWCASE)!, SHOWCASE);
  const { structures, trees } = resolveWorldStructures(unit, SHOWCASE, readAsset);
  const product = compileWithStdLook(unit, { structures, trees, file: SHOWCASE });
  const again = compileWithStdLook(unit, { structures, trees, file: SHOWCASE });
  assert.equal(JSON.stringify(wallOf(product)), JSON.stringify(wallOf(again)), 'deterministic');
  const section = product.boulevards[0]!;
  assert.ok(section.length >= 640, '640 m+ boulevard');
  const plan = planStreetwall(section, unit.boulevards[0]!.streetwall!, modulesOf(product), 5010);
  for (const [i, continuity] of plan.continuity.entries()) {
    assert.ok(
      continuity >= 0.85 && continuity <= 1,
      `side ${i} podium continuity ${continuity.toFixed(3)} in [0.85, 1]`,
    );
  }
  for (const side of ['left', 'right'] as const) {
    assertSideCadence(
      section,
      plan.lots.filter((l) => l.side === side),
    );
  }
  const wall = wallOf(product);
  assert.equal(wall.regime, 'modern_urban', 'streetwall renders modern mullions and glow');
  assert.equal(wall.placements.length, plan.lots.length, 'one tower per planned lot');
  assert.ok(
    wall.placements.every((p) => p.stack && p.stack.levels.length > 0),
    'every lot is a tower',
  );
  assertClearOfSection(section, wall);
  return product;
};

const towerChunks = (product: WorldProduct): readonly (readonly [number, number])[] => {
  const hf = product.heightfield;
  const origin = -hf.size / 2;
  const keys = new Set<string>();
  for (const p of wallOf(product).placements) {
    const b = placementBounds(p);
    for (const x of [b.minX, b.maxX - 1e-3]) {
      for (const z of [b.minZ, b.maxZ - 1e-3]) {
        keys.add(
          `${Math.floor((x - origin) / hf.chunkSize)},${Math.floor((z - origin) / hf.chunkSize)}`,
        );
      }
    }
  }
  return [...keys].sort().map((k) => k.split(',').map(Number) as unknown as [number, number]);
};

const testChunkBudget = (product: WorldProduct): void => {
  const hf = product.heightfield;
  const origin = -hf.size / 2;
  const baseline: WorldProduct = {
    ...product,
    settlements: product.settlements.map((s) => ({
      ...s,
      placements: s.placements.map(({ stack: _s, ...rest }) => rest),
    })),
  };
  let largest = { bytes: 0, key: '', draws: 0 };
  for (const [cx, cz] of towerChunks(product)) {
    const [ox, oz] = [origin + cx * hf.chunkSize, origin + cz * hf.chunkSize];
    const chunk = buildSingleChunkGlb(product, cx, cz, ox, oz, 0, 260, []);
    const base = buildSingleChunkGlb(baseline, cx, cz, ox, oz, 0, 260, []);
    const bytes = chunk.glbBytes.byteLength;
    assert.ok(
      bytes <= MAX_CHUNK_GLB_BYTES,
      `chunk ${cx},${cz} GLB ${bytes} bytes <= ${MAX_CHUNK_GLB_BYTES}`,
    );
    assert.ok(
      chunk.drawCallsLod0 <= base.drawCallsLod0,
      `chunk ${cx},${cz} 0 extra draw calls (${chunk.drawCallsLod0} vs ${base.drawCallsLod0})`,
    );
    if (bytes > largest.bytes) largest = { bytes, key: `${cx},${cz}`, draws: chunk.drawCallsLod0 };
  }
  const kb = (largest.bytes / 1024).toFixed(1);
  console.log(`streetwall largest chunk ${largest.key}: ${kb} KB, ${largest.draws} LOD0 draws`);
};

const CROSSING_CASES: readonly {
  readonly label: string;
  readonly length: number;
  readonly spans: readonly (readonly [number, number])[];
  readonly available: number;
  readonly expectLots: boolean;
}[] = [
  {
    label: 'disjoint',
    length: 120,
    spans: [
      [40, 8],
      [80, 8],
    ],
    available: 104,
    expectLots: true,
  },
  {
    label: 'touching',
    length: 120,
    spans: [
      [40, 10],
      [50, 10],
    ],
    available: 100,
    expectLots: true,
  },
  {
    label: 'overlapping-and-nested',
    length: 120,
    spans: [
      [46, 16],
      [40, 16],
      [44, 6],
    ],
    available: 98,
    expectLots: true,
  },
  {
    label: 'heavily-overlapping',
    length: 80,
    spans: [
      [36, 24],
      [38, 24],
      [40, 24],
      [42, 24],
    ],
    available: 50,
    expectLots: true,
  },
  {
    label: 'fully-crossed-union',
    length: 40,
    spans: [
      [10, 24],
      [30, 24],
    ],
    available: 0,
    expectLots: false,
  },
  {
    label: 'fully-crossed-single',
    length: 20,
    spans: [[10, 30]],
    available: 0,
    expectLots: false,
  },
];

const assertLotsClearCrossings = (
  label: string,
  lots: readonly StreetwallLot[],
  spans: readonly (readonly [number, number])[],
): void => {
  for (const lot of lots) {
    for (const [station, width] of spans) {
      const [z0, z1] = [station - width / 2, station + width / 2];
      assert.ok(
        lot.station[1] <= z0 || lot.station[0] >= z1,
        `${label} ${lot.side} lot clears crossing [${z0}, ${z1}]`,
      );
    }
  }
};

const testCrossingContinuity = (
  base: BoulevardSection,
  spec: NonNullable<ReturnType<typeof parseWorldSource>['boulevards'][number]['streetwall']>,
): void => {
  const template: BoulevardCrossing = base.crossings[0]!;
  const modules = { podiumWidths: [32, 16], shaftWidth: 16, depth: 16 };
  for (const c of CROSSING_CASES) {
    const section: BoulevardSection = {
      ...base,
      length: c.length,
      crossings: c.spans.map(([station, zebraWidth]) => ({ ...template, station, zebraWidth })),
    };
    const plan = planStreetwall(section, spec, modules, 7);
    if (!c.expectLots) {
      assert.equal(plan.lots.length, 0, `${c.label}: no lots on fully crossed frontage`);
      assert.deepEqual(plan.continuity, [0, 0], `${c.label}: zero continuity`);
      continue;
    }
    assert.ok(plan.lots.length > 0, `${c.label}: builds lots on available frontage`);
    assertLotsClearCrossings(c.label, plan.lots, c.spans);
    for (const [i, side] of (['left', 'right'] as const).entries()) {
      const covered = plan.lots
        .filter((l) => l.side === side)
        .reduce((s, l) => s + l.station[1] - l.station[0], 0);
      const continuity = plan.continuity[i]!;
      assert.equal(continuity, covered / c.available, `${c.label} ${side} exact continuity`);
      assert.ok(continuity >= 0 && continuity <= 1, `${c.label} ${side} continuity in [0, 1]`);
    }
  }
};

const testBoundaries = (): void => {
  const unit = parseWorldSource(world(AXIS, WALL), 'w.ashfox');
  const product = compileTestWorld(unit, STUB_SIZES);
  const section = product.boulevards[0]!;
  const spec = unit.boulevards[0]!.streetwall!;
  const modules = { podiumWidths: [32, 16], shaftWidth: 16, depth: 16 };
  const short: BoulevardSection = { ...section, length: 12, crossings: [] };
  const empty = planStreetwall(short, spec, modules, 1);
  assert.equal(empty.lots.length, 0, 'no buildable frontage yields no lots');
  assert.deepEqual(empty.continuity, [0, 0]);
  testCrossingContinuity(section, spec);
  const tall = parseWorldSource(world(AXIS, `${WALL} floors = (100, 110);`), 'w.ashfox');
  assert.throws(() => compileTestWorld(tall, STUB_SIZES), failsWith('world.layout'), 'height');
  const diagonal = parseWorldSource(
    world('from = (-200, -200); to = (200, 200);', WALL),
    'w.ashfox',
  );
  assert.throws(() => compileTestWorld(diagonal, STUB_SIZES), failsWith('world.layout'), 'axis');
  const bad: readonly [string, string][] = [
    [`${WALL} height = 3;`, 'world.syntax'],
    [`${WALL} floors = (30, 30);`, 'world.syntax'],
    ['variants = [cbd_curtain_shaft]; crown = cbd_crown;', 'world.syntax'],
  ];
  for (const [body, code] of bad) {
    assert.throws(
      () => parseWorldSource(world(AXIS, body), 'w.ashfox'),
      (e: unknown) => {
        return e instanceof WorldInputError && e.detail.code.startsWith(code.split('.')[0]!);
      },
      body,
    );
  }
};

const ref = (id: string, w: number, h: number, d: number): WorldStructureRef => ({
  id,
  size: [w, h, d],
});

const testWidePodiumRule = (): void => {
  const structures = new Map([
    ['shaft', ref('shaft', 16, 5, 16)],
    ['crown', ref('crown', 16, 9, 16)],
  ]);
  const tower = (anchor?: number): WorldTowerStackSpec =>
    ({
      shaft: 'shaft',
      floors: 2,
      crown: 'crown',
      ...(anchor === undefined ? {} : { anchor }),
      span: { start: { line: 1, column: 1, offset: 0 }, end: { line: 1, column: 2, offset: 1 } },
    }) as WorldTowerStackSpec;
  const wide = resolveTowerStack(tower(16), ref('slab', 32, 9, 16), structures, 'w');
  assert.deepEqual(wide.frame, { offsetX: 8, footprint: [16, 16] }, 'containing podium + anchor');
  const narrow = ref('slab', 12, 9, 16);
  assert.throws(
    () => resolveTowerStack(tower(0), narrow, structures, 'w'),
    failsWith('world.layout'),
  );
  const deep = ref('slab', 32, 9, 20);
  assert.throws(
    () => resolveTowerStack(tower(8), deep, structures, 'w'),
    failsWith('world.layout'),
  );
  const slab = ref('slab', 32, 9, 16);
  assert.throws(() => resolveTowerStack(tower(), slab, structures, 'w'), failsWith('world.layout'));
  assert.throws(
    () => resolveTowerStack(tower(17), slab, structures, 'w'),
    failsWith('world.layout'),
  );
};

const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  testWidePodiumRule();
  testBoundaries();
  testChunkBudget(testShowcaseStreetwall());
  console.log('streetwall tests ok');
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
