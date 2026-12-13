import assert from 'node:assert/strict';
import { evaluateAssetQuality } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';
import { firstSurfaceIssue } from '../../src/model/measurement/coplanar';
import {
  IDENTITY_TRANSFORM,
  mapCubeFaces,
  type AxisCubeNode,
  type SceneGraph,
} from '../../src/model/scene';
import type { Vec3 } from '../../src/model/identity';
import { bedBoxes, doorBoxes, glassPaneBoxes } from '../../src/compiler/structure/mesh/subvoxel';
import { ironBarsBoxes } from '../../src/compiler/structure/mesh/shapes';
import type { LocalBoxSpec } from '../../src/compiler/structure/mesh/subvoxelBox';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';

const config = JSON.stringify({
  format: 'ashfox-workspace',
  version: 2,
  name: 'surface-test',
  packages: [
    {
      name: 'surface-test',
      root: 'assets/models',
      manifest: {
        format: 'ashfox-package',
        version: 1,
        dependencies: [],
        entries: [{ name: 'main', path: 'main.ashfox' }],
        modules: [],
      },
    },
  ],
  include: ['assets/**/*.ashfox'],
  ignore: [],
  build: { directory: 'dist/build' },
  exports: [],
});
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
  rig contract R {
    joint root { parent = none; role = root; channels = rotation; }
    joint side { parent = root; role = body; channels = rotation; }
  }
  skeleton S implements R {
    bind root { parent_origin = (0u, 0u, 0u); }
    bind side { parent_origin = (0u, 0u, 0u); }
  }
  surface contract Skin {
    chart paint box { coverage = opaque; }
    material = opaque;
  }
  surface coat: Skin {
    material = opaque;
    texture t {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #121418; tone = ramp(#485260, cool); }
      chart paint box { fill = tone; }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    bind bone side to skeleton.side;
    geometry {
      bone root {
        cube a { origin = (0u, 0u, 0u); size = (10u, 2u, 1u); pivot = (0u, 0u, 0u); rotation = (0deg, 0deg, ${rotation}deg); surface = skin.paint; }
        ${separate ? 'bone side {' : ''}
        cube b { origin = (${x}u, 0u, 0u); size = (10u, 2u, 1u); pivot = (0u, 0u, 0u); rotation = (0deg, 0deg, ${rotation}deg); surface = skin.paint; }
        ${separate ? '}' : 'bone side {}'}
      }
    }
  }
  settings { density = 16; forward = north; profile = prop; }
  skeleton = S;
  use Body as sample { skeleton = R; skin = coat; }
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
const issue = (...boxes: AxisCubeNode[]) =>
  firstSurfaceIssue({
    roots: boxes.map((b) => b.id),
    nodes: Object.fromEntries(boxes.map((b) => [b.id, b])),
  });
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
  for (const glow of [true, false])
    clean(glassPaneBoxes({ name: 'minecraft:glass_pane', properties }, glow, 'trim'));
  clean(ironBarsBoxes(properties));
}
for (const dir of directions) {
  for (const part of ['foot', 'head']) clean(bedBoxes({ part }, dir, 'trim'));
  for (const type of ['iron', 'oak', 'spruce'])
    for (const open of [true, false]) {
      const desc = describeBlockState(`minecraft:${type}_door[open=${open}]`);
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

const mirrorCase = (x: number) =>
  compile(x, false, 0, (s) => s.replace('cube b {', 'cube b { mirror_x = reflected;'));
assert.ok(mirrorCase(10).ok);
const reflected = compile(10, false, 0, (s) =>
  s
    .replace('cube b {', 'cube b { mirror_x = reflected;')
    .replace('origin = (10u, 0u, 0u);', 'origin = (-10u, 0u, 0u);'),
);
assert.ok(
  !reflected.ok &&
    reflected.diagnostics.some(
      (d) => d.code === 'asset.invalid-surface-overlap' && d.message.includes('reflected'),
    ),
);
const variants = (x: number) =>
  compile(10, true, 0, (s) =>
    s.replace('origin = (10u, 0u, 0u);', 'origin = (distance, 0u, 0u);').replace(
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
