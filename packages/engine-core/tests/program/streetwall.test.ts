import { registerTest } from '../support/pending';
import { STUB_SIZES } from '../support/towerproxy';
import assert from 'node:assert/strict';

import type { WorldStructureRef } from '../../src/compiler/world/contract';

import type {
  BoulevardCrossing,
  BoulevardSection,
} from '../../src/compiler/world/village/boulevard/contract';
import { planStreetwall, type StreetwallLot } from '../../src/compiler/world/village/streetwall';
import { resolveTowerStack } from '../../src/compiler/world/village/towerStack';

import { waitForMeshoptEncoder } from '../../src/index';
import type { WorldTowerStackSpec } from '../../src/project/world/contract';
import { WorldInputError, parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';

// #503: a boulevard `streetwall` lines both frontages with stacked towers on 16b and 32b podiums.

const MODULES = Object.keys(STUB_SIZES);

const failsWith = (code: string) => (error: unknown) =>
  error instanceof WorldInputError && error.detail.code === code;

const world = (boulevard: string, wall: string): string =>
  `ashfox 1
world wall_probe {
  ${MODULES.map((m) => `import "../structures/blocks/${m}.ashfox" as ${m};`).join('\n  ')}
  terrain { size = 192u; chunk_size = 64u; seed = 7; hydrology { rivers = 0; lakes = false; } }
  region core { landform = continent; at = (0, 0); radius = 84; elevation = 24; climate = temperate; blend = 20; }
  boulevard avenue {
    ${boulevard}
    lanes = 8; median = planted; sidewalk_width = 5.5; crossings = [64];
    frontage_setback = 1.5;
    streetwall { ${wall} }
  }
}`;

const WALL = 'podiums = [concourse, foyer]; variants = [storey]; crown = attic;';
const AXIS = 'from = (0, -64); to = (0, 64);';

import { testChunkBudget, testCompiledStreetwall } from '../support/streetwall';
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
  const diagonal = parseWorldSource(world('from = (-48, -48); to = (48, 48);', WALL), 'w.ashfox');
  assert.throws(() => compileTestWorld(diagonal, STUB_SIZES), failsWith('world.layout'), 'axis');
  const bad: readonly [string, string][] = [
    [`${WALL} height = 3;`, 'world.syntax'],
    [`${WALL} floors = (30, 30);`, 'world.syntax'],
    ['variants = [storey]; crown = attic;', 'world.syntax'],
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
  testChunkBudget(testCompiledStreetwall(112));
  console.log('streetwall tests ok');
};

registerTest(run());
