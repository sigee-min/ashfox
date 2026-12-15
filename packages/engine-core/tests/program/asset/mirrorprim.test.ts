import assert from 'node:assert/strict';

import { CUBE_FACE_DIRECTIONS } from '../../../src/model/scene';
import { buildPrimitivePolygons, evalPolygonFaceUvs } from '../../../src';
import { compileDirectoryWorkspace } from '../../support/camera';
import type { PlaneNode, SceneNode, TaperNode, Vec3, WedgeNode } from '../../../src/model';

const workspaceConfig = (): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 1,
    name: 'demo',
    packages: [
      {
        name: 'demo',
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

const source = `ashfox 1
model main {
  resource R : rig_contract {
    handedness = right;
    frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
    joint root {
      parent = none; role = root;
      frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }
      channels = rotation; mirror = none;
    }
  }
  skeleton S : R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }
  }
  resource Skin : surface_contract {
    chart post { layout = box; coverage = opaque; }
    chart panel { layout = box; coverage = opaque; }
    chart horn { layout = box; coverage = opaque; }
    chart fin { layout = box; coverage = opaque; }
    chart cap { layout = box; coverage = opaque; }
    chart tuft { layout = flat; coverage = opaque; }
    material = opaque;
  }
  surface red: Skin {
    material = opaque;
    texture tex {
      background = bg; background_alpha = 255;
      palette {
        bg = #101010;
        coat = (#402010, #804020, #c06030);
      }
      chart post { layout = box; fill = coat; }
      chart panel { layout = box; fill = coat; }
      chart horn { layout = box; fill = coat; }
      chart fin { layout = box; fill = coat; }
      chart cap { layout = box; fill = coat; }
      chart tuft { layout = flat; fill = coat; }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cylinder post {
          at = (0u, 0u, 0u); radius = 1u; radius_top = 1u; height = 4u;
          sides = 8; axis = y; surface = skin.post;
        }
        cube panel_left {
          at = (-5u, 6u, -2u); size = (2u, 3u, 4u);
          mirror_x = panel_right; surface = skin.panel;
          face north { rotate = 90; }
          face south { rotate = 270; }
          face up { rotate = 180; }
          face down { enabled = false; }
        }
        taper horn_left {
          at = (-7u, 2u, -1u); size = (3u, 2u, 2u); top_scale = (0.5, 0.25); axis = x;
          mirror_x = horn_right; surface = skin.horn;
        }
        wedge fin_left {
          at = (-5u, 0u, -2u); size = (2u, 3u, 4u); slope = east;
          mirror_x = fin_right; surface = skin.fin;
        }
        taper cap_mirrored {
          at = (-1u, 8u, -1u); size = (2u, 2u, 2u); top_scale = (0.5, 0.5); axis = y;
          mirror = true; surface = skin.cap;
        }
        plane tuft_left {
          at = (-3u, 4u, -3u); size = (3u, 2u);
          u_axis = (0u, 0u, 1u); v_axis = (0u, 1u, 0u);
          mirror_x = tuft_right; surface = skin.tuft;
        }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use body : Body {
    skeleton = R;
    skin = red;
  }
}`;

const compiled = compileDirectoryWorkspace(workspaceConfig(), [
  { path: 'assets/models/main.ashfox', source },
]);
assert.equal(compiled.ok, true, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
if (!compiled.ok) throw new Error('compile failed');
const product = compiled.products[0]!;
if (product.kind !== 'model') throw new Error('expected a model product');
const nodes = product.model.scene.nodes as Readonly<Record<string, SceneNode>>;
const textures = product.model.textures;

for (const name of [
  'post',
  'panel_left',
  'panel_right',
  'horn_left',
  'horn_right',
  'fin_left',
  'fin_right',
]) {
  const node = nodes[`body/root/${name}`];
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
const leftPanel = nodes['body/root/panel_left'];
const rightPanel = nodes['body/root/panel_right'];
assert.ok(leftPanel?.kind === 'cube' && rightPanel?.kind === 'cube');
assert.equal(leftPanel.faces.north.rotation, 90);
assert.equal(rightPanel.faces.north.rotation, 270);
assert.equal(rightPanel.faces.south.rotation, 90);
assert.equal(rightPanel.faces.up.rotation, 180);
assert.equal(rightPanel.faces.down.enabled, false);
assert.equal(rightPanel.faces.east.rotation, 0);
const [u0, v0, u1, v1] = leftPanel.faces.west.uv!;
assert.deepEqual(rightPanel.faces.east.uv, [u1, v0, u0, v1]);

const invalid = compileDirectoryWorkspace(workspaceConfig(), [
  {
    path: 'assets/models/main.ashfox',
    source: source.replace('rotate = 90;', 'rotate = 45;'),
  },
]);
assert.ok(!invalid.ok);
assert.ok(
  invalid.diagnostics.some((issue) => issue.code === 'asset.geometry-face'),
  JSON.stringify(invalid.diagnostics),
);

const key = (point: readonly number[]): string => point.map((value) => value.toFixed(6)).join(',');
const mirrored = (point: Vec3): Vec3 => [-point[0] || 0, point[1], point[2]];
const swap = (direction: string): string =>
  direction === 'east' ? 'west' : direction === 'west' ? 'east' : direction;

/** Every (direction, position) -> uv sample of a taper/wedge's exported surface. */
const uvSamples = (node: TaperNode | WedgeNode, reflect: boolean): Map<string, string> => {
  const out = new Map<string, string>();
  for (const polygon of buildPrimitivePolygons(node)) {
    const face = node.faces[polygon.direction];
    const texture = textures[face.textureId!]!;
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

// R3-4: taper and wedge mirror_x copies are true mirrors: same texel at every reflected vertex.
for (const [left, right] of [
  ['horn_left', 'horn_right'],
  ['fin_left', 'fin_right'],
] as const) {
  const a = nodes[`body/root/${left}`];
  const b = nodes[`body/root/${right}`];
  assert.ok(a && b && (a.kind === 'taper' || a.kind === 'wedge') && b.kind === a.kind);
  if (!(a.kind === 'taper' || a.kind === 'wedge') || b.kind !== a.kind) continue;
  assert.equal(b.mirror, false);
  assert.deepEqual(uvSamples(b as TaperNode | WedgeNode, false), uvSamples(a, true), right);
}
const hornRight = nodes['body/root/horn_right'] as TaperNode;
assert.equal(hornRight.reversed, true);
assert.equal((nodes['body/root/horn_left'] as TaperNode).reversed, undefined);

// R3-4: `mirror = true` on a taper is baked into mirrored face UVs, never dropped.
const capMirrored = nodes['body/root/cap_mirrored'] as TaperNode;
assert.equal(capMirrored.mirror, false);
for (const direction of CUBE_FACE_DIRECTIONS) {
  const uv = capMirrored.faces[direction].uv!;
  assert.ok(uv[0] > uv[2], `${direction} rect is flipped in u`);
}

// R3-4: a mirrored single-sided plane faces the reflected normal and carries reflected texels.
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
    const point: Vec3 = [0, 1, 2].map(
      (axis) => plane.transform.position[axis]! + basis.uAxis[axis]! * s + basis.vAxis[axis]! * t,
    ) as unknown as Vec3;
    const texelS = basis.orientation === 'mirror-u' ? w - s : s;
    out.set(key(reflect ? mirrored(point) : point), key([texelS, t]));
  }
  return out;
};
const tuftLeft = nodes['body/root/tuft_left'] as PlaneNode;
const tuftRight = nodes['body/root/tuft_right'] as PlaneNode;
assert.equal(tuftRight.sidedness, 'front');
assert.deepEqual(
  tuftRight.basis!.normal.map((value) => value + 0),
  mirrored(tuftLeft.basis!.normal).map((value) => value + 0),
);
assert.deepEqual(planeSamples(tuftRight, false), planeSamples(tuftLeft, true));
