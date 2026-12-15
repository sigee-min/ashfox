import { testBiomes } from '../support/look';
import { testBridgeProfiles } from '../support/look';
import { loadTestTreeCatalog } from '../support/trees';
import assert from 'node:assert/strict';
import { collectCivilAuditGates, createCivilPathQueries } from '../../src/audit/world/civilAudit';
import { evaluateWorldAudit } from '../../src/audit/world/evaluate';
import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldProduct,
  WorldScatterInstance,
} from '../../src/compiler/world/contract';
import { distToPolyline2d, scatterPropRadius } from '../../src/compiler/world/landUse';
import { generateWorldScatter } from '../../src/compiler/world/scatter';
import { createScatterPolicies } from '../../src/compiler/world/scatterPolicy';
import { worldGridIndex } from '../../src/compiler/world/walkability';
import { parseWorldSource } from '../../src/project/world';
import { WORLD_SCATTER_AVOIDS, type WorldScatterSpec } from '../../src/project/world/contract';
import { compileWithStdLook } from '../support/look';
const generate = ({ heightfield: hf, ...product }: WorldProduct, rule: WorldScatterSpec) => {
  return generateWorldScatter(
    testBridgeProfiles,
    { ...product.source, scatters: [rule] },
    product.settlements,
    product.roads,
    hf.heights,
    hf.normals,
    hf.biomes,
    hf.climates,
    hf.riverMask,
    hf.waterLevel,
    hf.gridSize,
    product.landUse,
    product.caves,
    hf.cavePortalMask,
    Object.keys(product.trees ?? {}),
    product.growth,
    product.pois,
    product.fixtures,
  );
};
type Fixture = ReturnType<typeof probeFor>;
const fixture = (seed: number, chunkQuads: number): Fixture => {
  const source = parseWorldSource(
    `ashfox 1
world scatter_audit {
  terrain { size = 64u; chunk_size = 32u; chunk_quads = ${chunkQuads}; sea_level = 0; seed = ${seed}; hydrology { rivers = 0; lakes = false; } }
  region meadow { landform = continent; at = (0, 0); radius = 40; elevation = 10; climate = temperate; }
  scatter props { asset = crystal_prop; density = 0.01; avoid = []; scale = (0.5, 2); }
}`,
    'scatter_audit.ashfox',
  );
  const rule = source.scatters[0]!;
  const base = compileWithStdLook({ ...source, scatters: [] });
  const hf = base.heightfield;
  const count = hf.heights.length;
  const normals = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) normals[i * 3 + 1] = 1;
  const trees = loadTestTreeCatalog();
  const product: WorldProduct = {
    ...base,
    trees: { silver_birch: trees.silver_birch!, english_oak: trees.english_oak! },
    source,
    heightfield: {
      ...hf,
      heights: new Float32Array(count).fill(10),
      normals,
      biomes: new Uint8Array(count).fill(testBiomes.indexOf('tundra')),
      riverMask: new Float32Array(count),
      waterLevel: new Float32Array(count).fill(-10),
      cavePortalMask: new Uint8Array(count),
    },
    landUse: { ...base.landUse, cells: new Uint8Array(count) },
  };
  return probeFor(product, rule);
};
const probeFor = (product: WorldProduct, rule: WorldScatterSpec) => {
  const instances = generate(product, rule);
  assert.equal(instances.length, 1);
  const probe = instances[0]!;
  const [x, , z] = probe.position;
  return { product, rule, probe, x, z, idx: worldGridIndex(product.heightfield, x, z) };
};
const assertAudit = (
  product: WorldProduct,
  rule: WorldScatterSpec,
  scatters: readonly WorldScatterInstance[],
  reason: string | null,
): void => {
  const audit = evaluateWorldAudit({
    ...product,
    source: { ...product.source, scatters: [rule] },
    scatters,
  });
  const gate = audit.hardGates.find((g) => g.id === 'scatter_avoidance')!;
  assert.equal(gate.passed, reason === null, gate.message);
  assert.equal(audit.metrics.scatterViolations, reason === null ? 0 : 1);
  assert.deepEqual(gate.targets, reason === null ? [] : [rule.name]);
  if (reason !== null) assert.ok(gate.message.includes(`${rule.name} (${reason})`), gate.message);
};
// The unobstructed seed's first candidate is replayed against each modified input.
// The audit receives that same candidate even when generation now refuses to place it.
const assertParity = (
  f: Fixture,
  product: WorldProduct,
  rule: WorldScatterSpec,
  reason: string | null,
): void => {
  const generated = generate(product, rule);
  const containsProbe = generated.some((i) => i.position[0] === f.x && i.position[2] === f.z);
  assert.equal(containsProbe, reason === null, `${reason ?? 'allowed'} at ${f.x},${f.z}`);
  const original = generate(f.product, rule)[0]!;
  assert.deepEqual(original.position, f.probe.position);
  assertAudit(product, rule, [original], reason);
  assertAudit(product, rule, generated, null);
};

const withHeightfield = (f: Fixture, patch: Partial<WorldHeightfield>): WorldProduct => ({
  ...f.product,
  heightfield: { ...f.product.heightfield, ...patch },
});

const withGridValue = (
  f: Fixture,
  field: 'heights' | 'riverMask' | 'waterLevel' | 'normals',
  value: number,
): WorldProduct => {
  const values = new Float32Array(f.product.heightfield[field]);
  if (field === 'heights')
    values.fill(value); // Keep the entire scaled base supported.
  else values[field === 'normals' ? f.idx * 3 + 1 : f.idx] = value;
  return withHeightfield(f, { [field]: values });
};

const roadAt = (
  f: Fixture,
  kind: WorldCompiledRoad['kind'],
  offset: number,
): WorldCompiledRoad => ({
  name: kind,
  kind,
  width: 4,
  surface: 'stone',
  actualMaxSlope: 0,
  maxSlopeLimit: 1,
  points: [
    [f.x + offset, 10, f.z - 5],
    [f.x + offset, 10, f.z + 5],
  ],
});

const settlementAt = (f: Fixture, offset: number): WorldCompiledSettlement => ({
  name: 'town',
  at: [f.x + offset, f.z],
  radius: 4,
  safeZone: 4,
  padElevation: 10,
  placements: [],
});

const withSettlement = (f: Fixture, settlement: WorldCompiledSettlement): WorldProduct => ({
  ...f.product,
  settlements: [settlement],
});

const withRotatedMask = (f: Fixture, offset: number): WorldProduct => {
  const angle = 37;
  const rad = (angle * Math.PI) / 180;
  const center = [f.x - Math.cos(rad) * offset, f.z + Math.sin(rad) * offset] as const;
  const settlement = settlementAt(f, 20);
  return withSettlement(f, {
    ...settlement,
    village: {
      plan: 'plaza_ring',
      center: 'none',
      dressing: 'low',
      plazaCenter: settlement.at,
      plazaRadius: 1,
      plazaElevation: 10,
      lanes: [],
      plinths: [],
      props: [],
      exclusionMasks: [{ kind: 'parcel', center, halfSize: [1, 3], rotationDeg: angle }],
    },
  });
};

type Boundary = { readonly product: WorldProduct; readonly blocked: boolean };
const roadVariants = (f: Fixture, road: WorldCompiledRoad): readonly WorldCompiledRoad[] => {
  const [a, b] = [road.points[0]!, road.points[1]!];
  const mid: WorldCompiledRoad['points'][number] = [a[0], 12, f.z];
  return [
    road,
    { ...road, points: [a, mid, b] },
    { ...road, points: [b, mid, a] },
    { ...road, points: [a, a, b, b] },
  ];
};

const casesForPath = (f: Fixture, kind: WorldCompiledRoad['kind']): Boundary[] => [
  ...[3.49, 3.5, 3.51].flatMap((offset) => {
    const road = roadAt(f, kind, offset);
    const singleton: WorldCompiledRoad = { ...road, points: [[f.x + offset, 12, f.z]] };
    return [...roadVariants(f, road), singleton].map((r) => ({
      product: { ...f.product, roads: [r] },
      blocked: offset <= 3.5,
    }));
  }),
  {
    product: { ...f.product, roads: [{ ...roadAt(f, kind, 0), points: [] }] },
    blocked: false,
  },
];

const casesForSettlement = (f: Fixture): Boundary[] => [
  ...[5.49, 5.5, 5.51].map((offset) => ({
    product: withSettlement(f, settlementAt(f, offset)),
    blocked: offset <= 5.5,
  })),
  { product: withRotatedMask(f, 1.99), blocked: true },
  { product: withRotatedMask(f, 2.01), blocked: false },
];

const casesForWater = (f: Fixture): Boundary[] => [
  { product: withGridValue(f, 'heights', 0.39), blocked: true },
  { product: withGridValue(f, 'heights', 0.41), blocked: false },
  { product: withGridValue(f, 'riverMask', 0.101), blocked: true },
  { product: withGridValue(f, 'riverMask', 0.099), blocked: false },
  { product: withGridValue(f, 'waterLevel', 9.91), blocked: true },
  { product: withGridValue(f, 'waterLevel', 9.89), blocked: false },
];

const assertAuthoredParity = (f: Fixture): void => {
  const cases = {
    roads: casesForPath(f, 'road'),
    routes: casesForPath(f, 'route'),
    settlements: casesForSettlement(f),
    water: casesForWater(f),
    cliffs: [
      { product: withGridValue(f, 'normals', 0.779), blocked: true },
      { product: withGridValue(f, 'normals', 0.781), blocked: false },
    ],
  };
  for (const avoid of WORLD_SCATTER_AVOIDS) {
    for (const { product, blocked } of cases[avoid]) {
      assertParity(f, product, { ...f.rule, avoid: [avoid] }, blocked ? avoid : null);
      assertParity(f, product, f.rule, null);
    }
  }
  // Roads and routes are independent authoring options even inside the same safety margin.
  assertParity(f, cases.roads[0]!.product, { ...f.rule, avoid: ['routes'] }, null);
  assertParity(f, cases.routes[0]!.product, { ...f.rule, avoid: ['roads'] }, null);
};

const withBuilding = (f: Fixture, offset: number): WorldProduct =>
  withSettlement(f, {
    ...settlementAt(f, 20),
    placements: [
      {
        settlement: 'town',
        structure: 'house',
        alias: 'house',
        position: [f.x + offset, 10, f.z],
        facingDeg: 90,
        footprint: [2, 4],
        padElevation: 10,
        maxClearanceDelta: 0,
      },
    ],
  });

const withCaveOpening = (
  f: Fixture,
  offset: number,
  kind: WorldCompiledCave['openings'][number]['kind'],
): WorldProduct => ({
  ...f.product,
  caves: [
    {
      name: 'cave',
      profile: 'karst_cavern',
      section: testBridgeProfiles.cave('test.ashfox', 'karst_cavern').value,
      lighting: 'none',
      connectRoads: false,
      entrance: [f.x + offset, 10, f.z],
      direction: [1, 0],
      radius: 2,
      height: 4,
      portals: [],
      chambers: [],
      openings: [{ position: [f.x + offset, 10, f.z], radius: 2, kind }],
      segments: [],
      walkableCells: 0,
    },
  ],
});

const assertPaletteClearance = (f: Fixture): void => {
  const edge = withSettlement(f, settlementAt(f, 5));
  assertParity(f, edge, { ...f.rule, asset: 'english_oak' }, 'forest crown intersects settlement');
  const { rule, probe: placed } = f;
  assert.equal(placed.asset, 'silver_birch');
  const paletteRadius = f.product.growth.species.english_oak!.maxSpreadM / 2;
  assert.ok(paletteRadius > scatterPropRadius(f.product.growth, placed.asset));
  const limit = 2 + paletteRadius + 0.75;
  assertParity(f, withBuilding(f, limit - 0.01), rule, 'building clearance');
  assertParity(f, withBuilding(f, limit + 0.01), rule, null);
};

const assertMandatoryParity = (f: Fixture): void => {
  // No authored avoid flags: radius 1.5 * maxScale 2 + 0.75 m, measured from a rotated box.
  for (const offset of [5.74, 5.75, 5.76]) {
    assertParity(f, withBuilding(f, offset), f.rule, offset < 5.75 ? 'building clearance' : null);
  }
  // A block-stamped natural prop reserves its unscaled radius despite the authored scale range.
  const rock = probeFor(f.product, { ...f.rule, asset: 'granite_boulder' });
  for (const offset of [4.24, 4.25, 4.26]) {
    const reason = offset < 4.25 ? 'building clearance' : null;
    assertParity(rock, withBuilding(rock, offset), rock.rule, reason);
  }
  // Both portal and skylight openings require 2 + 3 + 2.2 m clearance.
  for (const kind of ['portal', 'skylight'] as const) {
    assertParity(f, withCaveOpening(f, 7.19, kind), f.rule, 'cave clearance');
    assertParity(f, withCaveOpening(f, 7.21, kind), f.rule, null);
  }
  for (const flag of [1, 2, 4]) {
    const cavePortalMask = new Uint8Array(f.product.heightfield.cavePortalMask);
    cavePortalMask[f.idx] = flag;
    assertParity(
      f,
      withHeightfield(f, { cavePortalMask }),
      f.rule,
      flag === 4 ? null : 'cave clearance',
    );
  }
  // Stable land-use mask codes: wild, yard, plaza, road, footprint, water.
  for (const code of [0, 1, 2, 3, 4, 5]) {
    const cells = new Uint8Array(f.product.landUse.cells);
    cells[f.idx] = code;
    const product = { ...f.product, landUse: { ...f.product.landUse, cells } };
    assertParity(f, product, f.rule, code >= 1 && code <= 4 ? 'land use' : null);
  }
};

const assertBridgeAudit = (
  f: Fixture,
  bridge: WorldCompiledBridge,
  roads: readonly WorldCompiledRoad[],
  orphan: boolean,
): void => {
  const product = { ...f.product, bridges: [bridge], roads };
  const gate = collectCivilAuditGates(product, createCivilPathQueries(product)).find(
    (g) => g.id === 'zero_orphan_bridge',
  )!;
  assert.equal(gate.passed, !orphan, gate.message);
  assert.deepEqual(gate.targets, orphan ? [bridge.name] : []);
};

const assertBridgeCenterline = (f: Fixture): void => {
  const bridge: WorldCompiledBridge = {
    name: 'bridge',
    roadName: 'road',
    position: [f.x, 15, f.z],
    deckEnds: [15, 15],
    direction: [0, 1],
    span: 4,
    width: 4,
    profile: testBridgeProfiles.authored('test.ashfox', 'timber'),
  };
  // Both the minimum tolerance and width-dependent tolerance include their exact boundary.
  for (const width of [4, 10]) {
    const tolerance = Math.max(2.5, width * 0.6);
    for (const offset of [0, tolerance - 0.125, tolerance, tolerance + 0.125]) {
      const road = roadAt(f, 'road', offset);
      for (const variant of roadVariants(f, road)) {
        assert.equal(distToPolyline2d(f.x, f.z, variant.points), offset);
        assertBridgeAudit(f, { ...bridge, width }, [variant], offset > tolerance);
      }
      const singleton: WorldCompiledRoad = { ...road, points: [[f.x + offset, 20, f.z]] };
      assertBridgeAudit(f, { ...bridge, width }, [singleton], offset > tolerance);
    }
  }
  const road = roadAt(f, 'road', 0);
  assertBridgeAudit(f, bridge, [{ ...road, points: [] }], true);
  assertBridgeAudit(f, bridge, [], true);
  assertBridgeAudit(f, bridge, [{ ...road, name: 'another_road' }], true);
};

const assertPolylineGeometry = (): void => {
  assert.equal(distToPolyline2d(3, 4, []), Infinity);
  assert.equal(distToPolyline2d(3, 4, [[0, 100, 0]]), 5);
  assert.equal(
    distToPolyline2d(3, 4, [
      [0, 100, 0],
      [0, -100, 0],
    ]),
    5,
  );
  const points = [
    [-5, 1, 0],
    [0, 2, 0],
    [0, 3, -5],
  ] as const;
  assert.equal(distToPolyline2d(3, 4, points), 5);
  assert.equal(distToPolyline2d(-8, 4, points), 5);
  assert.equal(distToPolyline2d(3, -2, points), 3);
  const diagonal = [
    [-4, 1, -4],
    [4, 2, 4],
  ] as const;
  assert.equal(distToPolyline2d(3, -3, diagonal), Math.hypot(3, 3));
  assert.equal(distToPolyline2d(3, -3, [diagonal[0], [0, 8, 0], diagonal[1]]), Math.hypot(3, 3));
  // A nonzero sub-millimetre segment must still admit an interior projection.
  assert.equal(
    distToPolyline2d(1 / 8192, 0, [
      [0, 0, 0],
      [1 / 4096, 0, 0],
    ]),
    0,
  );
};

const assertFixedStreetTreeParity = (f: Fixture, populated: boolean): void => {
  let scans = 0;
  const tracked = <T>(items: readonly T[]) =>
    new Proxy(items, {
      get(target, key, receiver) {
        if (key === Symbol.iterator) scans += 1;
        return Reflect.get(target, key, receiver);
      },
    });
  const obstacle = (name: string, x: number, z: number) => ({
    name,
    asset: populated ? 'urban_street_tree' : 'silver_birch',
    position: [x, 10, z] as const,
    facingDeg: 0,
    scale: 1,
  });
  const template = withRotatedMask(f, 0).settlements[0]!.village!;
  const settlements = [obstacle('west', -0.1, 0.2), obstacle('south', -16.1, -16.2)].map(
    (prop) => ({
      ...settlementAt(f, 20),
      name: prop.name,
      village: {
        ...template,
        exclusionMasks: [],
        props: tracked([{ ...prop, id: prop.name, kind: 'tree' }]),
      },
    }),
  );
  const product = { ...f.product, settlements, pois: tracked([obstacle('east', 15.9, 15.8)]) };
  const policyFor = createScatterPolicies(product);
  const lampRule = { ...f.rule, asset: 'modern_streetlight' };
  const lamp = policyFor(lampRule);
  const birch = policyFor({ ...f.rule, asset: 'silver_birch' });
  const hugeLamp = policyFor({ ...lampRule, scaleRange: [1, 1e20] });
  const clearance = populated ? 'street crown clearance' : null;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    assert.deepEqual(
      [
        lamp.exclusionAt(2.95, 0.5, lampRule.asset),
        lamp.exclusionAt(2.97, 0.5, lampRule.asset),
        lamp.exclusionAt(-15.5, -16.5, lampRule.asset),
        lamp.exclusionAt(16.5, 15.5, lampRule.asset),
        birch.exclusionAt(4.5, 0.5, 'silver_birch'),
        birch.exclusionAt(5.5, 0.5, 'silver_birch'),
        hugeLamp.exclusionAt(-30.5, 30.5, lampRule.asset),
      ],
      [clearance, null, clearance, clearance, clearance, null, clearance],
    );
  }
  assert.equal(scans, 3, 'each settlement prop list and the POI list are scanned once');
  assertParity(probeFor(f.product, lampRule), product, lampRule, clearance);
};

const fixtures = [fixture(3, 16), fixture(17, 32)];
for (const populated of [false, true]) assertFixedStreetTreeParity(fixtures[0]!, populated);
// Probes straddle a chunk boundary across two heightfield resolutions, including a grid-cell tie.
assert.deepEqual(
  fixtures.map((f) => [f.x, f.z, f.idx]),
  [
    [1, 1, 17 * 33 + 17],
    [-24, 11, 43 * 65 + 8],
  ],
);
for (const f of fixtures) {
  assertBridgeCenterline(f);
  assertAuthoredParity(f);
  assertMandatoryParity(f);
  assertPaletteClearance(probeFor(f.product, { ...f.rule, asset: 'wild_tree' }));
}
assertPolylineGeometry();
