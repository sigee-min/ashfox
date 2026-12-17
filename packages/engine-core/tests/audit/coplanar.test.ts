import { cell } from '../support/blocks';
import { testStructureCatalog, testSurfaceCatalog } from '../support/look';
import { shapeBoxSpecs } from '../../src/compiler/structure/mesh/shapes';
import assert from 'node:assert/strict';
import { compiledModelToProjectDocument } from '../../src/project/create';
import {
  buildStructureBakedMesh,
  compileStructureUnits,
  evaluateAssetQuality,
  measureSceneGeometry,
  parseStructureSource,
} from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { firstSurfaceIssue } from '../../src/model/measurement/coplanar';
import {
  IDENTITY_TRANSFORM,
  mapCubeFaces,
  type AxisCubeNode,
  type CubeNode,
  type SceneGraph,
} from '../../src/model/scene';
import type { Vec3 } from '../../src/model/identity';
import { doorBoxes, glassPaneBoxes } from '../../src/compiler/structure/mesh/subvoxel';
import { ironBarsBoxes } from '../../src/compiler/structure/mesh/shapes';
import type { LocalBoxSpec } from '../../src/compiler/structure/mesh/subvoxelBox';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { partitionBoxes } from '../../src/compiler/structure/mesh/partition';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import {
  createShapeLookup,
  isBoxBoundaryOccluded,
} from '../../src/compiler/structure/mesh/greedyMask';
import { DIRS6 } from '../../src/compiler/structure/gridQuery';
import { blockCollisionBoxes } from '../../src/compiler/structure/meta/collisionBoxes';
import { resolveStructureTrimProfile } from '../../src/compiler/structure/trim/roomTrim';
import type { StructureGrid } from '../../src/compiler/structure/contract';
import { modelWorkspaceConfig } from './harness';

const config = modelWorkspaceConfig('surface-test');
const compile = (
  x: number,
  separate: boolean,
  rotation: number,
  rewrite: (s: string) => string = (s) => s,
) =>
  compileDirectoryWorkspace(config, [
    {
      path: 'assets/models/main.ashfox',
      source: rewrite(`ashfox 1
model main {
  resource R : rig_contract {
    joint root { parent = none; role = root; channels = rotation; }
    joint side { parent = root; role=chest; channels = rotation; }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind side { parent_origin = (0u, 0u, 0u); }
  }
  resource Skin : surface_contract {
    chart paint { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface coat: Skin {
    material = opaque;
    texture t {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #121418; tone = ramp(#485260, cool); }
      chart paint { layout = box; fill = tone; }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone side to skeleton.side;
    geometry {
      bone root {
        cube a { at = (0u, 0u, 0u); size = (10u, 2u, 1u); pivot = (0u, 0u, 0u); rotate = (0deg, 0deg, ${rotation}deg); surface = skin.paint; }
        ${separate ? 'bone side {' : ''}
        cube b { at = (${x}u, 0u, 0u); size = (10u, 2u, 1u); pivot = (0u, 0u, 0u); rotate = (0deg, 0deg, ${rotation}deg); surface = skin.paint; }
        ${separate ? '}' : 'bone side {}'}
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use sample : Body { skeleton = R; skin = coat; }
}`),
    },
  ]);

for (const separate of [true, false]) {
  const angle = separate ? 31 : 0;
  const valid = compile(10, separate, angle);
  assert.ok(valid.ok, JSON.stringify(valid.ok ? null : valid.diagnostics));
  const product = valid.products[0]!;
  assert.ok(product.kind === 'model');
  const model = product.model;
  const gate = (scene: SceneGraph) =>
    evaluateAssetQuality({ model: { ...model, scene } }).hardGates.find(
      (g) => g.id === 'no_coplanar_overlap',
    )!;
  assert.ok(gate(model.scene).passed);
  const b = model.scene.nodes[separate ? 'sample/root/side/b' : 'sample/root/b']!;
  assert.ok(b.kind === 'cube' && b.geometryMode === 'axis-box');
  for (const x of [8.6, 7.5, 6.7, 5, 0]) {
    const invalid = compile(x, separate, angle);
    assert.ok(!invalid.ok);
    const diagnostic = invalid.diagnostics.find((d) => d.code === 'asset.invalid-surface-overlap');
    assert.ok(diagnostic, JSON.stringify(invalid.diagnostics));
    assert.match(diagnostic.message, /gap 0\.000u, area/);
    const moved: AxisCubeNode = { ...b, bounds: { from: [x, 0, 0], to: [x + 10, 2, 1] } };
    const direct = gate({ ...model.scene, nodes: { ...model.scene.nodes, [b.id]: moved } });
    assert.equal(direct.passed, false);
    assert.equal(direct.message, diagnostic.message);
  }
}

const box = (id: string, from: Vec3, to: Vec3): AxisCubeNode => ({
  kind: 'cube',
  id,
  name: id,
  parentId: null,
  geometryMode: 'axis-box',
  bounds: { from, to },
  visible: true,
  inflate: 0,
  mirror: false,
  boxUv: false,
  transform: IDENTITY_TRANSFORM,
  faces: mapCubeFaces(() => ({ enabled: true, textureId: null })),
});
const sceneOf = (boxes: AxisCubeNode[]): SceneGraph => ({
  roots: boxes.map((b) => b.id),
  nodes: Object.fromEntries(boxes.map((b) => [b.id, b])),
});
const issue = (...boxes: AxisCubeNode[]) => firstSurfaceIssue(sceneOf(boxes));
const tiny = box('a', [0, 0, 0], [0.2, 0.2, 0.2]);
assert.ok(issue(tiny, box('b', [0.1, 0, 0], [0.3, 0.2, 0.2])));
assert.equal(issue(tiny, box('b', [0.2, 0.2, 0.2], [0.4, 0.4, 0.4])), undefined);
assert.equal(issue(tiny, box('b', [0.2, 0, 0], [0.4, 0.2, 0.2])), undefined);
assert.equal(issue(tiny, box('b', [0.02, 0.02, 0.02], [0.22, 0.22, 0.22])), undefined);
const bar = box('bar', [0, 0, 0], [8, 1, 1]);
bar.transform = { ...IDENTITY_TRANSFORM, rotation: [0, 0, 45] };
assert.equal(
  issue(bar, { ...bar, id: 'other', transform: { ...bar.transform, position: [-1, 1, 0] } }),
  undefined,
);
assert.ok(
  issue(bar, {
    ...bar,
    id: 'other',
    transform: { ...bar.transform, scale: [-1, 1, 1], position: [4, 4, 0] },
  }),
);
assert.ok(issue({ ...bar, transform: { ...bar.transform, scale: [1, 0, 1] } }));

const clean = (parts: readonly LocalBoxSpec[]) => {
  assert.ok(parts.length > 0);
  assert.equal(issue(...parts.map((b, i) => box(String(i), b.from, b.to))), undefined);
};
const directions = ['north', 'south', 'east', 'west'] as const;
for (let mask = 0; mask < 16; mask++) {
  const properties = Object.fromEntries(
    directions.map((dir, i) => [dir, String(Boolean(mask & (1 << i)))]),
  );
  for (const glow of [true, false]) {
    const parts = glassPaneBoxes(
      { name: 'minecraft:glass_pane', properties },
      glow,
      'trim',
      'glass',
      'window_glow',
    );
    clean(parts);
    const glass = parts.filter((piece) => piece.tileOverride !== 'trim');
    assert.equal(parts.length > glass.length, mask !== 0);
    let area = 0;
    for (const piece of glass) {
      assert.equal(piece.tileOverride, glow ? 'window_glow' : 'glass');
      assert.equal(piece.layer, glow ? 'emissive' : 'cutout');
      assert.equal(Boolean(piece.emissive), glow);
      // Each arm has two exposed broad faces, clear of the crossing and rail.
      const span = Math.max(piece.to[0] - piece.from[0], piece.to[2] - piece.from[2]);
      area += 2 * span * (piece.to[1] - piece.from[1]);
    }
    assert.ok(area > 0, 'missing glazing for mask ' + mask);
    if (!mask) {
      assert.equal(area, 64);
      assert.equal(glass.length, 1);
      assert.deepEqual(glass[0]!.from, [7, 0, 7]);
      assert.deepEqual(glass[0]!.to, [9, 16, 9]);
    }
  }
  clean(ironBarsBoxes(properties));
}

const left: LocalBoxSpec = { from: [0, 0, 0], to: [8, 16, 16] };
const right: LocalBoxSpec = { from: [8, 0, 0], to: [16, 16, 16] };
const touching = partitionBoxes([left, right]);
assert.equal(touching[0], left);
assert.equal(touching[1], right);
assert.deepEqual(partitionBoxes([left, { ...left, tileOverride: 'trim' }]), [
  { ...left, tileOverride: 'trim' },
]);

for (const dir of directions) {
  for (const part of ['foot', 'head'])
    clean(
      shapeBoxSpecs(
        cell('red_bed[part=' + part + ']').descriptor,
        { name: 'red_bed', properties: { part } },
        dir,
        false,
        'trim',
      ),
    );
  for (const type of ['iron', 'oak', 'spruce'])
    for (const open of [true, false]) {
      const desc = describeBlockState(cell(`minecraft:${type}_door[open=${open}]`));
      for (const half of ['upper', 'lower'])
        for (const hinge of ['left', 'right']) clean(doorBoxes(desc, { half, hinge }, dir, 'trim'));
    }
}
const dense = Array.from({ length: 1024 }, (_, i) => {
  const x = i % 32,
    y = Math.floor(i / 32);
  return box(String(i), [x, y, 0], [x + 1, y + 1, 1]);
});
const start = performance.now();
assert.equal(issue(...dense), undefined);
console.log('Coplanar check, 1024 adjacent cubes (ms)', performance.now() - start);

const nested = Array.from({ length: 1024 }, (_, i) => {
  const r = i + 1;
  return box('shell' + r, [-r, -r, -r], [r, r, r]);
});
for (const count of [512, 1024]) {
  const shells = nested.slice(0, count);
  const work = { pairs: 0, gaps: 0 };
  assert.equal(firstSurfaceIssue(sceneOf(shells), work), undefined);
  assert.deepEqual(work, { pairs: 0, gaps: 0 });
  const insert = box('insert', [-0.5, -0.5, -0.5], [count, 0.5, 0.5]);
  const expected = issue(insert, shells[count - 1]!);
  assert.ok(expected);
  assert.deepEqual(firstSurfaceIssue(sceneOf([...shells, insert]), work), expected);
  assert.equal(work.pairs, 1);
  assert.ok(work.gaps > 0 && work.gaps <= 6);
}

// Two-box checks use the exhaustive face loop. Compare a single possible
// overlap against the indexed scene for separated, touching and rotated boxes.
for (const rotation of [0, 31, 90]) {
  const rotated = (cube: AxisCubeNode): AxisCubeNode => ({
    ...cube,
    transform: { ...IDENTITY_TRANSFORM, rotation: [rotation, 0, 0] },
  });
  const first = rotated(box('first', [0, 0, 0], [2, 2, 2]));
  const distant = rotated(box('distant', [10, 10, 10], [11, 11, 11]));
  for (const x of [1, 2, 3]) {
    const second = rotated(box('second', [x, 0, 0], [x + 2, 2, 2]));
    const expected = issue(first, second);
    assert.equal(Boolean(expected), x < 2);
    assert.deepEqual(issue(distant, second, first), expected);
  }
}

const mirrorCase = (x: number) =>
  compile(x, false, 0, (s) => s.replace('cube b {', 'cube b { mirror_x = reflected;'));
assert.ok(mirrorCase(10).ok);
const reflected = compile(10, false, 0, (s) =>
  s
    .replace('cube b {', 'cube b { mirror_x = reflected;')
    .replace('at = (10u, 0u, 0u);', 'at = (-10u, 0u, 0u);'),
);
assert.ok(
  !reflected.ok &&
    reflected.diagnostics.some(
      (d) => d.code === 'asset.invalid-surface-overlap' && d.message.includes('reflected'),
    ),
);
const variants = (x: number) =>
  compile(10, true, 0, (s) =>
    s.replace('at = (10u, 0u, 0u);', 'at = (distance, 0u, 0u);').replace(
      'skeleton = S;',
      `skeleton = S;
 variant intact { state = intact; distance = 10u; }
 variant damaged { state = damaged; distance = ${x}u; }`,
    ),
  );
const separateVariants = variants(11);
assert.ok(
  separateVariants.ok && separateVariants.products.length === 2,
  JSON.stringify(separateVariants.ok ? null : separateVariants.diagnostics),
);
const invalidVariant = variants(9);
assert.ok(
  !invalidVariant.ok &&
    invalidVariant.diagnostics.some((d) => d.code === 'asset.invalid-surface-overlap'),
);

const pivotCase = (x: number, angle: number) =>
  compile(x, false, 0, (source) =>
    source
      .replace('cube a { at = (0u,', 'cube a { at = (9u,')
      .replaceAll('size = (10u, 2u, 1u)', 'size = (2u, 2u, 2u)')
      .replace('pivot = (0u, 0u, 0u)', 'pivot = (10u, 0u, 0u)')
      .replace('rotate = (0deg,', `rotate = (${angle}deg,`)
      .replace(`cube b { at = (${x}u, 0u,`, `cube b { at = (${x}u, -1u,`),
  );

const separated = pivotCase(-1, 45);
assert.ok(separated.ok, JSON.stringify(separated.ok ? null : separated.diagnostics));
const pivotProduct = separated.products[0]!;
assert.ok(pivotProduct.kind === 'model');
const pivotModel = pivotProduct.model;
const { scene } = pivotModel;
const a = scene.nodes['sample/root/a']!;
const b = scene.nodes['sample/root/b']!;
assert.ok(a.kind === 'cube' && a.geometryMode === 'axis-box');
assert.ok(b.kind === 'cube' && b.geometryMode === 'axis-box');
// Source cubes store the pivot on the transform. Oriented cubes own it in geometry.
const oriented: CubeNode = {
  ...a,
  geometryMode: 'oriented-box',
  bounds: undefined,
  transform: IDENTITY_TRANSFORM,
  orientedBox: {
    unrotatedFrom: a.bounds.from,
    unrotatedTo: a.bounds.to,
    pivot: a.transform.pivot,
    rotation: { axis: 'x', angle22_5Units: 2 },
    cornerDenominator: 1,
    cornerNumerators: [],
    cornerDigest: '',
    faceChartDigest: '',
    coverProofDigest: '',
  },
};
const orientedModel = {
  ...pivotModel,
  scene: { ...scene, nodes: { ...scene.nodes, [a.id]: oriented } },
};
const measured = measureSceneGeometry(compiledModelToProjectDocument(orientedModel), {
  nodeId: a.id,
  scope: 'node',
  groundY: 0,
  tolerance: 0,
});
assert.ok(measured.ok);
assert.equal(measured.value.bounds.min[0], 9);
assert.equal(measured.value.bounds.max[0], 11);
const overlapGate = (other: AxisCubeNode) =>
  evaluateAssetQuality({
    model: {
      ...orientedModel,
      scene: { ...scene, nodes: { ...orientedModel.scene.nodes, [b.id]: other } },
    },
  }).hardGates.find((gate) => gate.id === 'no_coplanar_overlap')!;
assert.ok(overlapGate(b).passed);
const overlap = overlapGate({ ...b, bounds: { from: [9, -1, 0], to: [11, 1, 2] } });
assert.equal(overlap.passed, false);
for (const angle of [45, 90]) {
  const coincident = pivotCase(9, angle);
  assert.ok(!coincident.ok);
  const diagnostic = coincident.diagnostics.find((d) => d.code === 'asset.invalid-surface-overlap');
  assert.ok(diagnostic, JSON.stringify(coincident.diagnostics));
  if (angle === 45) assert.equal(overlap.message, diagnostic.message);
}

// Shared translation must not tilt the normal of the shorter north face.
for (const y of [0, 4096, -4096, 16384]) {
  const moved = (cube: AxisCubeNode, angle = 45, offset = 0): AxisCubeNode => ({
    ...cube,
    transform: { ...IDENTITY_TRANSFORM, rotation: [angle, 0, 0], position: [0, y, offset] },
  });
  const first = moved(box('first', [0, 0, 0], [2, 1, 1]));
  const second = box('second', [1, 0.5, 0], [3, 4.5, 2]);
  assert.match(
    issue(first, moved(second))?.message ?? '',
    /first\.north and second\.north .*area 0\.5u/,
  );
  assert.equal(issue(first, moved(second, 45.01)), undefined);
  assert.equal(issue(first, moved(second, 45, 0.01)), undefined);
  assert.equal(issue(first, moved(box('second', [1, 1, 0], [3, 4.5, 2]))), undefined);
  assert.equal(issue(first, moved(box('second', [2, 0.5, 0], [3, 4.5, 2]))), undefined);
}

// Preserve the stable root sweep and inherited tie order across median partitions.
for (const count of [128, 256]) {
  const sparse = Array.from({ length: count }, (_, i) => {
    const x = (count - i) * 4;
    return box('s' + i, [x, 0, 0], [x + 1, 1, 1]);
  });
  assert.equal(issue(...sparse), undefined);
  const tied = ['a', 'c', 'b'].map((id) => box(id, [0, 0, 0], [1, 1, 1]));
  const cubes = [...sparse, { ...sparse[0]!, id: 'z' }, ...tied];
  const nodes = Object.freeze(Object.fromEntries(cubes.map((c) => [c.id, c])));
  const roots = cubes.map((c) => c.id);
  const scene = { nodes, roots };
  assert.deepEqual(firstSurfaceIssue(scene), issue(...tied));
  assert.deepEqual(firstSurfaceIssue(scene)?.targets, ['a', 'c']);
  assert.deepEqual(Object.keys(nodes), roots);
}

// Glass pane & iron bars sub-block shape caching, boundary occlusion, and trim override.
const testCoplanarPanesAndTrim = (): void => {
  const structureGrid = (source: string): StructureGrid =>
    compileStructureUnits(
      testStructureCatalog,
      'pane.ashfox',
      new Map([['pane.ashfox', parseStructureSource(source, 'pane.ashfox')]]),
      {},
      (_o, s) => s,
    ).grid;
  const paneGrid = (width: number, state: string): StructureGrid =>
    structureGrid(
      `ashfox 1 structure panes { size = (${width}b, 3b, 3b); box { from = (0b, 1b, 1b); to = (${width - 1}b, 1b, 1b); block = ${state}; } }`,
    );
  const enclosed = (grid: StructureGrid): StructureGrid => ({
    ...grid,
    rooms: [
      {
        name: 'room',
        kind: 'living',
        acousticSpace: 'small_chamber',
        from: [0, 0, 0],
        to: [2, 2, 2],
        enclosed: true,
      },
    ],
  });
  const isolated = paneGrid(1, 'glass_pane');
  for (const grid of [isolated, enclosed(isolated)]) {
    const mesh = buildStructureBakedMesh(
      testSurfaceCatalog,
      grid,
      { size: grid.size, sky: new Uint8Array(9).fill(255) },
      {},
    );
    assert.deepEqual(
      mesh.batches.map((b) => [b.layer, b.indices.length]),
      [[grid === isolated ? 'cutout' : 'emissive', 36]],
    );
    const state = grid.states[grid.voxels[4]!]!;
    assert.deepEqual(blockCollisionBoxes(describeBlockState(state), cacheBlockState(state)), [
      { from: [7, 0, 7], to: [9, 16, 9] },
    ]);
  }
  const wallRecipes = (width: number, state: string) => {
    const grid = enclosed(paneGrid(width, state));
    const descriptors = grid.states.map(describeBlockState);
    let builds = 0;
    const parsedStates = grid.states.map((s) => {
      const cached = cacheBlockState(s);
      return {
        ...cached,
        get parsed() {
          builds++;
          return cached.parsed;
        },
      };
    });
    const boxesAt = createShapeLookup(
      { grid, descriptors, parsedStates },
      resolveStructureTrimProfile(grid),
    );
    const variants = new Set<readonly LocalBoxSpec[]>();
    const east = DIRS6.indexOf('east');
    for (let x = 0; x < width; x++) {
      const v = grid.voxels[4 * width + x]!;
      const pieces = boxesAt(v, x, 1, 1);
      variants.add(pieces);
      for (const piece of pieces) {
        if (piece.to[0] !== 16) continue;
        assert.equal(
          isBoxBoundaryOccluded(grid, descriptors, 3, 'pane', boxesAt, piece, x, 1, 1, east),
          x + 1 < width,
        );
      }
      assert.equal(boxesAt(v, x, 1, 1), pieces);
      assert.equal(
        pieces.some((b) => b.emissive),
        state === 'glass_pane' && x <= 3,
      );
    }
    assert.equal(variants.size, state === 'glass_pane' ? 4 : 3);
    assert.equal(builds, variants.size);
    return boxesAt(grid.voxels[4 * width + 1]!, 1, 1, 1);
  };
  const firstWall = wallRecipes(8, 'glass_pane');
  const secondWall = wallRecipes(16, 'glass_pane');
  assert.notEqual(firstWall, secondWall);
  assert.deepEqual(firstWall, secondWall);
  assert.ok(wallRecipes(8, 'iron_bars').every((b) => !b.tileOverride));

  const room = structureGrid(
    `ashfox 1 structure trim { size = (16b, 6b, 9b); palette { wall = stone_bricks; floor = oak_planks; } floor f0 { at = 0b; height = 5b; room a { from = (1b, 1b); size = (6b, 6b); kind = living; floor = floor; wall = wall; ceiling = floor; interior { dna { arch = rustic; } architecture { trim_tile = "polished_andesite"; } } } } }`,
  );
  const grid = {
    ...room,
    rooms: [],
    states: ['minecraft:air', 'minecraft:glass_pane[east=true,west=true]'].map(cell),
  };
  const boxesAt = createShapeLookup(
    {
      grid,
      descriptors: grid.states.map(describeBlockState),
      parsedStates: grid.states.map(cacheBlockState),
    },
    resolveStructureTrimProfile(grid, { trimTile: 'riveted_iron' }),
  );
  const inside = boxesAt(1, 3, 2, 3);
  const outside = boxesAt(1, 12, 2, 3);
  assert.ok(inside.some((b) => b.tileOverride === 'polished_andesite'));
  assert.ok(outside.some((b) => b.tileOverride === 'riveted_iron'));
  assert.equal(boxesAt(1, 4, 2, 3), inside);
  assert.throws(() => boxesAt(0, 0, 0, 0), /no sub-block box builder/);
  assert.equal(boxesAt(1, 12, 2, 3), outside);
};
testCoplanarPanesAndTrim();
