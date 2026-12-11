import assert from 'node:assert/strict';

import { buildPrimitivePolygons, evalPolygonFaceUvs } from '../../../src';
import { compileDirectoryWorkspace } from '../../support/camera';
import type { PlaneNode, SceneNode, TaperNode, Vec3, WedgeNode } from '../../../src/model';

const workspaceConfig = (): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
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
  rig contract R {
    handedness = right;
    frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); }
    joint root {
      parent = none; role = root;
      frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); }
      channels = rotation; mirror = none;
    }
  }
  skeleton S implements R {
    bind root { parent_origin = (0u, 0u, 0u); frame { x = (1, 0, 0); y = (0, 1, 0); z = (0, 0, 1); } }
  }
  surface contract Skin {
    chart horn box { coverage = opaque; }
    chart fin box { coverage = opaque; }
    chart cap box { coverage = opaque; }
    chart tuft flat { coverage = opaque; }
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
      chart horn box { fill = coat; }
      chart fin box { fill = coat; }
      chart cap box { fill = coat; }
      chart tuft flat { fill = coat; }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        taper horn_left {
          origin = (-7u, 2u, -1u); size = (3u, 2u, 2u); top_scale = (0.5, 0.25); axis = x;
          mirror_x = horn_right; surface = skin.horn;
        }
        wedge fin_left {
          origin = (-5u, 0u, -2u); size = (2u, 3u, 4u); slope = east;
          mirror_x = fin_right; surface = skin.fin;
        }
        taper cap_mirrored {
          origin = (-1u, 8u, -1u); size = (2u, 2u, 2u); top_scale = (0.5, 0.5); axis = y;
          mirror = true; surface = skin.cap;
        }
        plane tuft_left {
          origin = (-3u, 4u, -3u); size = (3u, 2u);
          u_axis = (0u, 0u, 1u); v_axis = (0u, 1u, 0u);
          mirror_x = tuft_right; surface = skin.tuft;
        }
      }
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  use Body as body {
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
for (const direction of ['north', 'south', 'up', 'down', 'east', 'west'] as const) {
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
