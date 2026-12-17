import assert from 'node:assert/strict';

import { buildPrimitivePolygons, evalPolygonFaceUvs, openAssetProject } from '../../../src';
import { gltfValidationTarget, validateExportTarget } from '../../../src/export/pipeline/validate';
import type { PlaneNode, SceneNode, TaperNode, Vec3, WedgeNode } from '../../../src/model';
import { CUBE_FACE_DIRECTIONS } from '../../../src/model/scene';
import { compileDemoModel, minimalModel } from './fixture';

const mirrorSource = (extraGeometry = ''): string =>
  minimalModel({
    surfaceName: 'red',
    contractCharts: `chart body { layout = box; coverage = opaque; }
    chart ear { layout = box; coverage = opaque; }
    chart tuft { layout = flat; coverage = opaque; }`,
    textureBody: `background = bg; background_alpha = 255;
      palette { bg = #101010; coat = (#402010, #804020, #c06030); }
      chart body { layout = box; fill = coat; }
      chart ear { layout = box; fill = coat; }
      chart tuft { layout = flat; fill = coat; }`,
    geometry: `cube torso { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = skin.body; }
        cube ear_left {
          at = (-4u, 4u, -1u); size = (2u, 3u, 1u); pivot = (-3u, 4u, 0u);
          rotate = (5deg, 10deg, -15deg); mirror_x = ear_right;
          surface = skin.ear; face east { enabled = false; }
        }
        plane tuft_left {
          at = (-4u, 7u, 0u); size = (2u, 2u); u_axis = (1u, 0u, 0u); v_axis = (0u, 1u, 0u);
          mirror_x = tuft_right; surface = skin.tuft;
        }
        ${extraGeometry}`,
  });

const compiled = compileDemoModel(mirrorSource());
assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
if (compiled.ok) {
  const product = compiled.products[0]!;
  assert.equal(product.kind, 'model');
  if (product.kind === 'model') {
    const nodes = product.model.scene.nodes;
    const earLeft = nodes['body/root/ear_left'];
    const earRight = nodes['body/root/ear_right'];
    assert.ok(earLeft && earLeft.kind === 'cube');
    assert.ok(earRight && earRight.kind === 'cube' && earRight.geometryMode === 'axis-box');
    if (
      earLeft?.kind === 'cube' &&
      earRight?.kind === 'cube' &&
      earRight.geometryMode === 'axis-box'
    ) {
      assert.deepEqual(earRight.bounds.from, [2, 4, -1]);
      assert.deepEqual(earRight.bounds.to, [4, 7, 0]);
      assert.deepEqual(earRight.transform.pivot, [3, 4, 0]);
      assert.deepEqual(earRight.transform.rotation, [5, -10, 15]);
      assert.equal(earRight.mirror, false);
      assert.equal(earRight.boxUv, false);
      const ln = earLeft.faces.north.uv!;
      const le = earLeft.faces.east.uv!;
      assert.deepEqual(earRight.faces.north.uv, [ln[2], ln[1], ln[0], ln[3]]);
      assert.deepEqual(earRight.faces.west.uv, [le[2], le[1], le[0], le[3]]);
      assert.equal(earRight.faces.west.enabled, false);
      assert.equal(earRight.faces.east.enabled, true);
    }
    const tuftRight = nodes['body/root/tuft_right'];
    assert.ok(tuftRight && tuftRight.kind === 'plane');
    if (tuftRight?.kind === 'plane') {
      assert.deepEqual(tuftRight.transform.position, [2, 7, 0]);
      assert.deepEqual(tuftRight.basis?.uAxis, [1, 0, 0]);
      assert.deepEqual(tuftRight.basis?.vAxis, [0, 1, 0]);
      assert.deepEqual(tuftRight.basis?.normal, [0, 0, 1]);
      assert.equal(tuftRight.basis?.orientation, 'mirror-u');
    }
    const opened = openAssetProject({
      workspace: product.workspace,
      entry: product.entry,
      identity: { id: 'mirror', revision: 'r1', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    assert.equal(opened.ok, true);
    if (opened.ok) {
      validateExportTarget(
        opened.project.document,
        { target: 'glb', modelPath: 'mirror' },
        gltfValidationTarget,
      );
    }
  }
}

// Rejected mirror_x scenarios: self mirror, duplicate sibling id, mirror on bone.
for (const invalidExtra of [
  'cube bad { at = (0u, 0u, 0u); size = (1u, 1u, 1u); mirror_x = bad; surface = skin.ear; }',
  'cube ear_right { at = (2u, 4u, -1u); size = (2u, 3u, 1u); surface = skin.ear; }',
  'bone extra { mirror_x = other; }',
]) {
  assert.equal(compileDemoModel(mirrorSource(invalidExtra)).ok, false, invalidExtra);
}

// Each operand fits independently. The denominator product first exceeds 512 bits at 2^512.
const fraction = (power: bigint) => `1u / ${1n << power}`;
const overflowSource = mirrorSource(`
  cube agate { at = (-${fraction(511n)}, 0u, 0u); size = (2u, 3u, 1u); mirror_x = agate_copy; surface = skin.ear; }
  cube opaline { at = (${fraction(256n)}, 0u, 0u); size = (${fraction(256n)}, 1u, 1u); mirror_x = opaline_copy; surface = skin.ear; }
  plane vellum { at = (0u, ${fraction(170n)}, 0u); size = (${fraction(171n)}, 1u); u_axis = (0u, ${fraction(171n)}, 0u); v_axis = (0u, 0u, 1u); mirror_x = vellum_copy; surface = skin.tuft; }`);
const overflow = compileDemoModel(overflowSource);
assert.equal(overflow.ok, false);
if (!overflow.ok) {
  assert.deepEqual(
    overflow.diagnostics.map(({ code, location }) => [
      code,
      location?.file,
      location?.span?.start.offset,
    ]),
    ['opaline_copy', 'vellum_copy'].map((name) => [
      'asset.value.rational-limit',
      'assets/models/main.ashfox',
      overflowSource.indexOf(`mirror_x = ${name}`),
    ]),
  );
}

const customMirror = compileDemoModel(
  mirrorSource(
    'cube jasper { at = (-4.5u, 0u, 0u); size = (2u, 3u, 1u); mirror_x = jasper_copy; surface = skin.ear; }',
  ),
);
assert.equal(
  customMirror.ok,
  true,
  customMirror.ok ? '' : JSON.stringify(customMirror.diagnostics),
);
if (customMirror.ok) {
  const product = customMirror.products[0]!;
  assert.ok(product.kind === 'model' && product.model.scene.nodes['body/root/jasper_copy']);
}

// Primitive mirroring: cylinder, rotated cube faces, taper, wedge, mirror=true, single-sided plane.
const primCharts = ['post', 'panel', 'horn', 'fin', 'cap'] as const;
const primSource = minimalModel({
  surfaceName: 'red',
  contractCharts: [
    ...primCharts.map((c) => `chart ${c} { layout = box; coverage = opaque; }`),
    'chart tuft { layout = flat; coverage = opaque; }',
  ].join('\n    '),
  textureBody: `background = bg; background_alpha = 255;
      palette { bg = #101010; coat = (#402010, #804020, #c06030); }
      ${primCharts.map((c) => `chart ${c} { layout = box; fill = coat; }`).join('\n      ')}
      chart tuft { layout = flat; fill = coat; }`,
  geometry: `cylinder post { at = (0u, 0u, 0u); radius = 1u; radius_top = 1u; height = 4u; sides = 8; axis = y; surface = skin.post; }
        cube panel_left {
          at = (-5u, 6u, -2u); size = (2u, 3u, 4u); mirror_x = panel_right; surface = skin.panel;
          face north { rotate = 90; } face south { rotate = 270; } face up { rotate = 180; } face down { enabled = false; }
        }
        taper horn_left { at = (-7u, 2u, -1u); size = (3u, 2u, 2u); top_scale = (0.5, 0.25); axis = x; mirror_x = horn_right; surface = skin.horn; }
        wedge fin_left { at = (-5u, 0u, -2u); size = (2u, 3u, 4u); slope = east; mirror_x = fin_right; surface = skin.fin; }
        taper cap_mirrored { at = (-1u, 8u, -1u); size = (2u, 2u, 2u); top_scale = (0.5, 0.5); axis = y; mirror = true; surface = skin.cap; }
        plane tuft_left { at = (-3u, 4u, -3u); size = (3u, 2u); u_axis = (0u, 0u, 1u); v_axis = (0u, 1u, 0u); mirror_x = tuft_right; surface = skin.tuft; }`,
});

const primCompiled = compileDemoModel(primSource);
assert.equal(
  primCompiled.ok,
  true,
  primCompiled.ok ? '' : JSON.stringify(primCompiled.diagnostics),
);
if (!primCompiled.ok) throw new Error('compile failed');
const primProduct = primCompiled.products[0]!;
if (primProduct.kind !== 'model') throw new Error('expected a model product');
const primNodes = primProduct.model.scene.nodes as Readonly<Record<string, SceneNode>>;
const primTextures = primProduct.model.textures;

for (const name of [
  'post',
  'panel_left',
  'panel_right',
  'horn_left',
  'horn_right',
  'fin_left',
  'fin_right',
]) {
  const node = primNodes[`body/root/${name}`];
  assert.ok(
    node &&
      (node.kind === 'cylinder' ||
        node.kind === 'cube' ||
        node.kind === 'taper' ||
        node.kind === 'wedge'),
  );
  assert.deepEqual(Object.keys(node.faces), CUBE_FACE_DIRECTIONS, name);
  assert.ok(Object.isFrozen(node.faces));
}
const leftPanel = primNodes['body/root/panel_left'];
const rightPanel = primNodes['body/root/panel_right'];
assert.ok(leftPanel?.kind === 'cube' && rightPanel?.kind === 'cube');
assert.equal(leftPanel.faces.north.rotation, 90);
assert.equal(rightPanel.faces.north.rotation, 270);
assert.equal(rightPanel.faces.south.rotation, 90);
assert.equal(rightPanel.faces.up.rotation, 180);
assert.equal(rightPanel.faces.down.enabled, false);
assert.equal(rightPanel.faces.east.rotation, 0);
const [u0, v0, u1, v1] = leftPanel.faces.west.uv!;
assert.deepEqual(rightPanel.faces.east.uv, [u1, v0, u0, v1]);

const invalidRot = compileDemoModel(primSource.replace('rotate = 90;', 'rotate = 45;'));
assert.ok(!invalidRot.ok);
assert.ok(
  invalidRot.diagnostics.some((issue) => issue.code === 'asset.geometry-face'),
  JSON.stringify(invalidRot.diagnostics),
);

const key = (point: readonly number[]): string => point.map((value) => value.toFixed(6)).join(',');
const mirrored = (point: Vec3): Vec3 => [-point[0] || 0, point[1], point[2]];
const swap = (direction: string): string =>
  direction === 'east' ? 'west' : direction === 'west' ? 'east' : direction;

const uvSamples = (node: TaperNode | WedgeNode, reflect: boolean): Map<string, string> => {
  const out = new Map<string, string>();
  for (const polygon of buildPrimitivePolygons(node)) {
    const face = node.faces[polygon.direction];
    const texture = primTextures[face.textureId!]!;
    const uvs = evalPolygonFaceUvs(
      polygon.uvWeights,
      face.uv!,
      face.rotation ?? 0,
      texture.width,
      texture.height,
    );
    polygon.vertices.forEach((vertex, index) => {
      const direction = reflect ? swap(polygon.direction) : polygon.direction;
      const position = reflect ? mirrored(vertex) : vertex;
      out.set(`${direction}@${key(position)}`, key(uvs[index]!));
    });
  }
  return out;
};

for (const [left, right] of [
  ['horn_left', 'horn_right'],
  ['fin_left', 'fin_right'],
] as const) {
  const a = primNodes[`body/root/${left}`];
  const b = primNodes[`body/root/${right}`];
  assert.ok(a && b && (a.kind === 'taper' || a.kind === 'wedge') && b.kind === a.kind);
  if (!(a.kind === 'taper' || a.kind === 'wedge') || b.kind !== a.kind) continue;
  assert.equal(b.mirror, false);
  assert.deepEqual(uvSamples(b as TaperNode | WedgeNode, false), uvSamples(a, true), right);
}
const hornRight = primNodes['body/root/horn_right'] as TaperNode;
assert.equal(hornRight.reversed, true);
assert.equal((primNodes['body/root/horn_left'] as TaperNode).reversed, undefined);

const capMirrored = primNodes['body/root/cap_mirrored'] as TaperNode;
assert.equal(capMirrored.mirror, false);
for (const direction of CUBE_FACE_DIRECTIONS) {
  const uv = capMirrored.faces[direction].uv!;
  assert.ok(uv[0] > uv[2], `${direction} rect is flipped in u`);
}

const planeSamples = (plane: PlaneNode, reflect: boolean): Map<string, string> => {
  const out = new Map<string, string>();
  const basis = plane.basis!;
  const [w, h] = plane.size;
  for (const [s, t] of [
    [0, 0],
    [w, 0],
    [w, h],
    [0, h],
  ] as const) {
    const point: Vec3 = [
      plane.transform.position[0] + basis.uAxis[0] * s + basis.vAxis[0] * t,
      plane.transform.position[1] + basis.uAxis[1] * s + basis.vAxis[1] * t,
      plane.transform.position[2] + basis.uAxis[2] * s + basis.vAxis[2] * t,
    ];
    const texelS = basis.orientation === 'mirror-u' ? w - s : s;
    out.set(key(reflect ? mirrored(point) : point), key([texelS, t]));
  }
  return out;
};
const tuftLeft = primNodes['body/root/tuft_left'] as PlaneNode;
const tuftRight = primNodes['body/root/tuft_right'] as PlaneNode;
assert.equal(tuftRight.sidedness, 'front');
assert.deepEqual(
  tuftRight.basis!.normal.map((value) => value + 0),
  mirrored(tuftLeft.basis!.normal).map((value) => value + 0),
);
assert.deepEqual(planeSamples(tuftRight, false), planeSamples(tuftLeft, true));
