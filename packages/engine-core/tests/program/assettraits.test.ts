import { exportStructureNbt } from '../../src/export/minecraft/nbtExport';
import { mock } from 'node:test';
import type { StructurePropInstance } from '../../src/compiler/structure/contract';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ASHFOX_WORKSPACE_VERSION, pickAsset, type AssetCandidate } from '../../src';
import {
  buildAssetProfile,
  createPropMeasure,
  FootprintBudget,
} from '../../src/compiler/assets/assetProfile';
import { DEFAULT_TRAITS, LANGUAGE_SCHEMAS } from '../../src/project/program/syntax/schemas';
import { parseAssetSource } from '../../src/project/program/asset/parse';
import { parseStructureSource } from '../../src/project/structure/parse';
import { compileDirectoryWorkspace } from '../support/camera';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';

const metal = 'std/core/material/metal';
const std = new Map([
  [metal, readFileSync(resolve(__dirname, '../../../', virtualLibraryLogicalPath(metal)), 'utf8')],
]);
const compileResult = (source: string, name: string, packageName = 'demo') => {
  const path = (name === 'sample' ? 'structures/' : 'models/') + name + '.ashfox';
  const config = JSON.stringify({
    format: 'ashfox-workspace',
    version: ASHFOX_WORKSPACE_VERSION,
    name: 'traits_demo',
    packages: [
      {
        name: packageName,
        root: 'assets',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name, path }],
          modules: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore: [],
    build: { directory: 'dist/build' },
    exports: [],
  });
  return compileDirectoryWorkspace(config, [{ path: 'assets/' + path, source }], std);
};
const compile = (source: string, name: string, packageName = 'demo') => {
  const result = compileResult(source, name, packageName);
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const product = result.products[0]!;
  assert.ok(product.kind === 'model' || product.kind === 'structure');
  return product;
};

const source = readFileSync(
  resolve(__dirname, '../../../../docs/showcase/assets/models/props/tide_light.ashfox'),
  'utf8',
);
const lantern = (traits: string) => source.replace(/traits\s*\{[^}]+\}/, traits);
const model = (traits: string) => compile(lantern(traits), 'village_lantern');
const defaults = model('');
assert.equal(defaults.kind, 'model');
const profile = defaults.assetProfile;
assert.deepEqual(profile.tags, []);
assert.deepEqual(profile.activities, []);
assert.deepEqual(profile.access, []);
assert.equal(profile.mount, 'ground');
assert.equal(profile.join, 'none');
assert.equal(profile.collision, 'solid');
assert.equal(profile.clearance, 0);
assert.deepEqual(profile.bounds, { min: [-5 / 16, 0, -5 / 16], max: [5 / 16, 58 / 16, 5 / 16] });
assert.deepEqual(profile.footprint, [[-1, -1, 1, 1]]);
assert.ok(profile.supportSurfaces.some((r) => r.y === 58 / 16 && r.maxX - r.minX === 0.25));
const fields = [
  'tags = [wood, seat, wood, style.worn];',
  'mount = wall;',
  'access = [west, north];',
  'clearance = 0.5m;',
  'collision = overhang;',
  'join = corner;',
  'activities = [rest, read];',
];
const block = 'traits { ' + fields.join(' ') + ' }';
const reversed = 'traits { ' + [...fields].reverse().join(' ') + ' }';
const first = model(block);
assert.equal(first.kind, 'model');
assert.deepEqual(first.model, defaults.model);
assert.deepEqual(first.hooks, defaults.hooks);
assert.deepEqual(first.assetProfile, model(block).assetProfile);
assert.deepEqual(first.assetProfile, model(reversed).assetProfile);
assert.deepEqual(first.assetProfile, {
  ...profile,
  tags: ['seat', 'style.worn', 'wood'],
  activities: ['read', 'rest'],
  clearance: 0.5,
  mount: 'wall',
  join: 'corner',
  access: ['north', 'west'],
  collision: 'overhang',
});
assert.ok(Object.isFrozen(first.assetProfile.tags));

const structure = (traits: string) => `ashfox 1
structure sample {
 ${traits}
 role = prop;
 size = (6b, 4b, 2b);
 palette { material = "minecraft:stone"; }
 set { at = (0b, 0b, 0b); block = material; }
 set { at = (5b, 1b, 0b); block = material; }
 anchor dock : std.entry { at = (1b, 1b, 1b); facing = east; }
}`;
const example = compile(LANGUAGE_SCHEMAS.asset_traits.example, 'sample');
assert.equal(example.kind, 'structure');
assert.equal(example.assetProfile.clearance, 0.5);
assert.deepEqual(example.assetProfile.tags, ['seat', 'stone']);
const built = compile(structure(block), 'sample');
assert.equal(built.kind, 'structure');
assert.equal(built.assetProfile, built.structure.assetProfile);
assert.deepEqual(built.assetProfile, compile(structure(reversed), 'sample').assetProfile);
assert.deepEqual(built.assetProfile.sockets, built.structure.hooks?.anchors);
assert.equal(built.assetProfile.sockets[0]?.id, 'dock');
assert.deepEqual(built.assetProfile.tags, first.assetProfile.tags);
assert.deepEqual(built.assetProfile.bounds, { min: [-3, 0, -1], max: [3, 2, 0] });
assert.deepEqual(built.assetProfile.footprint, [
  [-3, -1, -2, 0],
  [2, -1, 3, 0],
]);
assert.equal(built.assetProfile.supportSurfaces.length, 2);
const plain = compile(structure(''), 'sample');
assert.equal(plain.kind, 'structure');
assert.deepEqual(exportStructureNbt(built.structure), exportStructureNbt(plain.structure));
assert.deepEqual(built.structure.playableMeta, plain.structure.playableMeta);

for (const [name, authored] of [
  ['village_lantern', lantern(block)],
  ['sample', structure(block)],
] as const) {
  const candidates = ['north', 'south'].map((pkg) => {
    const { assetProfile } = compile(authored.replace('wood', pkg), name, pkg);
    assert.equal(assetProfile.id, `${pkg}:${name}`);
    assert.ok(assetProfile.tags.includes(pkg));
    return { profile: assetProfile, weight: 1 };
  });
  const select = (items: readonly AssetCandidate[]) => {
    const result = pickAsset({ all: ['seat'] }, items, 73, 'bench');
    assert.ok(result.ok);
    return result.asset;
  };
  assert.equal(select(candidates), select([...candidates].reverse()));
}

// Test measured supports at the inclusive width boundary and on a rotated top.
// The corners of the diamond's bounding box are outside the actual face.
const mesh = built.structure.bakedMesh;
const topProfile = (positions: readonly number[]) =>
  buildAssetProfile(
    'panel',
    DEFAULT_TRAITS,
    {
      kind: 'structure',
      models: {},
      measure: createPropMeasure(),
      file: 'panel.ashfox',
      mesh: {
        ...mesh,
        batches: [
          {
            ...mesh.batches[0]!,
            positions,
            normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
          },
        ],
      },
    },
    undefined,
  );
const panel = (width: number) => topProfile([0, 1, 0, 0, 1, 1, width, 1, 1, width, 1, 0]);
assert.equal(panel(0.199).supportSurfaces.length, 0);
assert.equal(panel(0.2).supportSurfaces.length, 1);
const diamond = topProfile([0, 1, -1, -1, 1, 0, 0, 1, 1, 1, 1, 0]);
assert.deepEqual(diamond.supportSurfaces, [{ minX: -0.5, maxX: 0.5, minZ: -0.5, maxZ: 0.5, y: 1 }]);
assert.deepEqual(diamond.footprint, [[-1, -1, 1, 1]]);
assert.deepEqual(topProfile([1, 1, 0, 0, 1, 1, -1, 1, 0, 0, 1, -1]), diamond);
assert.equal(topProfile([0, 1, 0, 0, 1, 1, 1, 2, 1, 1, 2, 0]).supportSurfaces.length, 0);

const wideDiamond = topProfile([0, 1, -3, 3, 1, 0, 0, 1, 3, -3, 1, 0]);
const occupied = (x: number, z: number) =>
  wideDiamond.footprint.some(([x0, z0, x1, z1]) => x0 <= x && x < x1 && z0 <= z && z < z1);
assert.equal(occupied(2, 2), false);
assert.equal(occupied(2, 1), false);
assert.equal(occupied(2, 0), true);
assert.equal(occupied(1, 1), true);
assert.equal(occupied(-1, -1), true);

for (const bad of [
  'mount = rail;',
  'collision = rigid;',
  'access = [up];',
  'clearance = -1m;',
  'clearance = 2s;',
  'join = bend;',
  'tags = [Bad];',
  'bounds = 1;',
  'sockets = [lamp];',
  'support_surfaces = [];',
  'mount = wall; mount = wall;',
  '} traits {',
]) {
  const invalid = 'traits { ' + bad + ' }';
  assert.ok(
    parseAssetSource('ashfox 1\nmodel example { ' + invalid + ' }').diagnostics.length,
    bad,
  );
  assert.throws(() => parseStructureSource(structure(invalid), 'sample.ashfox'), bad);
}

const candidate = (i: number): AssetCandidate => ({
  profile: { ...first.assetProfile, id: 'item_' + i },
  weight: i + 1,
});
const pool = Array.from({ length: 20 }, (_, i) => candidate(i));
const larger = [candidate(20), ...pool];
const query = { all: ['wood'], any: ['seat', 'desk'], none: ['metal'] };
const winner = (items: readonly AssetCandidate[], site: string) => {
  const result = pickAsset(query, items, 73, site);
  assert.ok(result.ok);
  return result.asset.id;
};
let changes = 0;
for (let i = 0; i < 1000; i++) {
  const site = String(i);
  const before = winner(pool, site);
  assert.equal(winner([...pool].reverse(), site), before);
  const after = winner(larger, site);
  if (before !== after) {
    assert.equal(after, 'item_20');
    changes++;
  }
}
assert.ok(changes > 0 && changes < 1000);
for (const required of [true, false]) {
  const miss = pickAsset({ all: ['seet'] }, pool, 73, 'position', required);
  assert.ok(!miss.ok);
  assert.equal(miss.diagnostic.severity, required ? 'error' : 'warning');
  assert.match(miss.diagnostic.message, /seat/);
  assert.equal(miss.diagnostic.suggestions[0], 'seat');
}
assert.equal(pickAsset({ none: ['wood'] }, pool, 1, 'slot').ok, false);
assert.throws(() => pickAsset({}, [{ profile, weight: 0 }], 1, 'slot'), RangeError);

const tagMiss = (name: string, tags: readonly string[]) => {
  const result = pickAsset(
    { all: [name] },
    [{ profile: { ...profile, tags }, weight: 1 }],
    1,
    'slot',
  );
  assert.ok(!result.ok);
  assert.equal(result.diagnostic.code, 'asset.no-match');
  return result.diagnostic.suggestions;
};
const ties = ['seet', 'seat', 'soot', 'soat', 'sent', 'seat'];
for (const tags of [ties, [...ties].reverse()])
  assert.deepEqual(tagMiss('seot', tags), ['seat', 'seet', 'sent']);

// 100 distinct 99-character candidates exactly fill the million-cell reservation.
const longTags = Array.from(
  { length: 101 },
  (_, i) => 'a'.repeat(48) + String(i).padStart(3, '0') + 'b'.repeat(48),
);
const longName = 'a'.repeat(48) + 'xyz' + 'b'.repeat(48);
assert.deepEqual(tagMiss(longName, longTags.slice(0, 100)), longTags.slice(0, 3));
assert.deepEqual(tagMiss(longName, longTags), []);
assert.deepEqual(tagMiss(longName, [...longTags].reverse()), []);
assert.deepEqual(tagMiss('a'.repeat(10000), ['b'.repeat(10000)]), []);

let reads = 0;
const hit = {
  ...profile,
  get tags() {
    reads++;
    return ['seat'];
  },
};
assert.ok(pickAsset({ all: ['seat'] }, [{ profile: hit, weight: 1 }], 1, 'slot').ok);
assert.equal(reads, 1, 'a successful match never revisits tags for suggestions');

const equal = pool.map(({ profile }) => ({ profile, weight: 1 }));
assert.equal(winner(equal, 'bench'), winner([...equal].reverse(), 'bench'));
assert.deepEqual(
  pickAsset({}, equal, 73, 'bench'),
  pickAsset({ all: [], any: [], none: [] }, equal, 73, 'bench'),
);
const duplicate: AssetCandidate = {
  weight: 1,
  profile: { ...equal[0]!.profile, bounds: { min: [0, 0, 0], max: [5, 5, 5] } },
};
for (const items of [
  [duplicate, ...equal],
  [...equal, duplicate],
]) {
  for (const filter of [query, { all: ['absent'] }])
    assert.throws(() => pickAsset(filter, items, 73, 'bench'), {
      name: 'RangeError',
      message: 'Duplicate asset profile ID: item_0.',
    });
}
for (const weight of [NaN, Infinity, 0, -1])
  assert.throws(() => pickAsset({ all: ['absent'] }, [{ profile, weight }], 1, 'slot'), RangeError);

const repeatedMiss = (size: number) => {
  const items = Array.from({ length: size }, (_, i) => candidate(i));
  const absent = 'missing'.repeat(150000);
  let reads = 0,
    probes = 0;
  const all = new Proxy([...Array<string>(size).fill('wood'), absent], {
    get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const has = Set.prototype.has;
  Set.prototype.has = function (this: Set<string>, tag: string) {
    if (tag === 'wood' || tag === absent) probes++;
    return has.call(this, tag);
  };
  try {
    const result = pickAsset(
      { all, any: ['seat', 'seat'], none: ['steel', 'steel'] },
      items,
      73,
      'bench',
    );
    assert.ok(!result.ok);
    assert.deepEqual(result.diagnostic.suggestions, []);
  } finally {
    Set.prototype.has = has;
  }
  assert.equal(reads, size + 1);
  assert.ok(probes <= 3 * size);
};
for (const n of [10000, 20000]) repeatedMiss(n);

// Two aliases and two designs share the same compiled multipart geometry.
const transforms: typeof import('../../src/model/transform') = require('../../src/model/transform');
const collider: typeof import('../../src/model/collider') = require('../../src/model/collider');
const measure = createPropMeasure();
const prop = defaults.model;
const placement = (instances: readonly StructurePropInstance[], file: string, lookup = measure) =>
  buildAssetProfile(
    'placed',
    DEFAULT_TRAITS,
    {
      kind: 'structure',
      file,
      models: { a: prop, b: prop },
      measure: lookup,
      mesh: { ...mesh, batches: [], instances },
    },
    undefined,
  );
const parts = collider.measureModelParts(prop.scene);
assert.ok(parts.length > 1);
const count = parts.reduce((n, p) => n + p.vertices.length, 0);
const read = mock.fn(() => parts);
const rotate = mock.fn(transforms.canonicalRotatePoint);
const partSpy = mock.getter(collider, 'measureModelParts', () => read);
const turnSpy = mock.getter(transforms, 'canonicalRotatePoint', () => rotate);
const placements: StructurePropInstance[] = [];
try {
  for (const rotation of [0, 90, 180, 270] as const) {
    for (const x of [0, 0.5]) {
      const pair: StructurePropInstance[] = [
        { assetKey: 'a', translation: [x, 0, 0], rotation },
        { assetKey: 'b', translation: [x - 5, 2, 3], rotation },
      ];
      const first = placement(pair, 'house.ashfox');
      const before = rotate.mock.callCount();
      assert.deepEqual(placement([...pair].reverse(), 'tower.ashfox'), first);
      assert.equal(rotate.mock.callCount(), before);
      placements.push(...pair);
    }
  }
  assert.equal(read.mock.callCount(), 1);
  assert.equal(rotate.mock.callCount(), 8 * count);
} finally {
  partSpy.mock.restore();
  turnSpy.mock.restore();
}
for (const instance of placements)
  assert.deepEqual(
    placement([instance], 'warm'),
    placement([instance], 'cold', createPropMeasure()),
  );
const origin = placement([placements[0]!], 'origin');
assert.deepEqual(origin.bounds, profile.bounds);
assert.deepEqual(origin.supportSurfaces, profile.supportSurfaces);
assert.deepEqual(origin.footprint, profile.footprint);

// A sparse oversize case must fail before mapping any of its vertices.
const huge = new Proxy(parts[0]!.vertices, {
  get: (target, key) => (key === 'length' ? 4_194_304 : Reflect.get(target, key)),
});
const budgetSpy = mock.getter(collider, 'measureModelParts', () => () => [
  { ...parts[0]!, vertices: huge },
]);
try {
  assert.throws(
    () => placement([placements[0]!], 'oversize.ashfox', createPropMeasure()),
    /Structure prop measurement budget exceeded/,
  );
} finally {
  budgetSpy.mock.restore();
}

// Exercise inflation after UV sizing and retain the authored source path.
for (const inflate of [3000000, 9000000]) {
  const inflated = source.replace(
    'cube foot{',
    `cube foot{rotation=(0,45deg,0);inflate=${inflate}u;`,
  );
  const result = compileResult(inflated, 'village_lantern');
  assert.ok(!result.ok);
  assert.deepEqual(
    result.diagnostics.map(({ code, file }) => [code, file]),
    [['source.budget', 'assets/models/village_lantern.ashfox']],
  );
}

type Vertices = (typeof parts)[number]['vertices'];
const footprint = (...sets: Vertices[]) =>
  buildAssetProfile(
    'test',
    DEFAULT_TRAITS,
    {
      kind: 'model',
      budget: new FootprintBudget(),
      file: 'test.ashfox',
      parts: sets.map((vertices) => ({ ...parts[0]!, vertices })),
    },
    undefined,
  ).footprint;
const kite = (rows: number, offset = 0): Vertices => [
  [0, 0, offset],
  [-1, 0, offset + rows / 2],
  [0, 0, offset + rows],
  [1, 0, offset + rows / 2],
  [0, 1, offset],
  [0, 1, offset + rows],
];
const far = 1_000_000_000;
const cells = (positions: number[]) => topProfile(positions).footprint;
assert.deepEqual(cells([0, 0, 0, 0, 0, 1, 0, 1, 1, 0, 1, 0]), []);
assert.deepEqual(cells([0, 0, 0, 2, 0, 0, 2, 0, far, 0, 0, far]), [[0, 0, 2, far]]);
assert.deepEqual(cells([0, 0, 0, 0.5, 0, far, 1, 0, 0, 0, 0, 0]), [[0, 0, 1, far]]);
const edge = 1 + 1e-9;
assert.deepEqual(cells([0, 0, 0, 3, 0, 0, 1, 0, edge, 0, 0, 0]), [[0, 0, 3, 1]]);
assert.deepEqual(wideDiamond.footprint, [
  [-1, -3, 1, -2],
  [-1, 2, 1, 3],
  [-2, -2, 2, -1],
  [-2, 1, 2, 2],
  [-3, -1, 3, 1],
]);

// Six vertices plus one row and one possible run consume eight units per strip.
const limit = 524288;
assert.deepEqual(footprint(kite(limit)), [[-1, 0, 1, limit]]);
const floor = Math.floor;
let floors = 0;
try {
  Math.floor = (value) => {
    floors++;
    return floor(value);
  };
  assert.deepEqual(footprint(kite(6, -far)), [[-1, -far, 1, 6 - far]]);
  assert.equal(floors, 2 + 6, 'two lower bounds and one left edge per affected row');
  floors = 0;
  assert.throws(() => footprint(kite(limit + 1)), /Asset footprint budget exceeded/);
  assert.equal(floors, 2);
  floors = 0;
  assert.throws(
    () => footprint(kite(limit / 2), kite(limit / 2 + 1)),
    /Asset footprint budget exceeded/,
  );
  assert.equal(floors, 4, 'both parts reserved before any strip scan');
} finally {
  Math.floor = floor;
}
assert.throws(() => footprint(kite(8, 2 ** 54)), /safe grid coordinates/);
