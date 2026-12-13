import assert from 'node:assert/strict';
import { evaluateAssetQuality } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';

const config = JSON.stringify({
  format: 'ashfox-workspace',
  version: 2,
  name: 'eyes',
  packages: [
    {
      name: 'eyes',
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
const compile = (source: string) =>
  compileDirectoryWorkspace(config, [{ path: 'assets/models/main.ashfox', source }]);
const source = `ashfox 1
model main {
  rig contract R { joint a { parent = none; role = root; channels = rotation; } }
  skeleton S implements R { bind a { parent_origin = (0u,0u,0u); } }
  surface contract Skin {
    material = opaque;
    chart stone box { coverage = opaque; }
    chart bead box { coverage = opaque; }
  }
  surface coat: Skin {
    material = opaque;
    texture atlas {
      density = 2; background = bg; background_alpha = 255;
      palette { bg = #151921; pale = ramp(#cebc98, warm); dark = ramp(#233140, cool); }
      stamp marks {
        size = (8px,4px);
        rect ring { x = 0px; y = 0px; width = 3px; height = 4px; mirror = x; fill = dark; }
        rect core { x = 1px; y = 1px; width = 1px; height = 2px; mirror = x; fill = pale; }
      }
      chart stone box { fill = pale; face north { stamp marks { at = (2px,4px); face_role = eye; protect = true; } } }
      chart bead box { fill = dark; }
    }
  }
  component C {
    requires rig sk: R;
    requires surface paint: Skin;
    bind bone a to sk.a;
    geometry { bone a {
      cube alpha { origin = (-3u,0u,-3u); size = (6u,6u,6u); surface = paint.stone; }
      cube beta { origin = (-2u,1u,-4u); size = (1u,1u,1u); mirror_x = gamma; surface = paint.bead; }
    } }
  }
  settings { density = 16; forward = north; profile = creature; }
  skeleton = S;
  use C as c { sk = R; paint = coat; }
}`;
const valid = compile(source);
assert.ok(valid.ok, JSON.stringify(valid.ok ? null : valid.diagnostics));
const product = valid.products[0]!;
assert.ok(product.kind === 'model');
const { model } = product;
const gate = (m: typeof model) =>
  evaluateAssetQuality({ model: m }).hardGates.find((g) => g.id === 'visible_texture_eyes')!;
assert.ok(gate(model).passed);
const unrelated = source.replace('face_role = eye;', '');
for (const invalid of [
  unrelated,
  source.replace('at = (2px,4px)', 'at = (2px,0px)'),
  source.replace(
    'face_role = eye; protect = true;',
    'face_role = eye; protect = false; } stamp marks { at = (2px,4px);',
  ),
  source.replace('fill = pale; }\n      }', 'fill = dark; }\n      }'),
  source.replace('dark = ramp(#233140, cool)', 'dark = ramp(#00ff00, cool)'),
  source.replace(
    'cube beta { origin = (-2u,1u,-4u); size = (1u,1u,1u); mirror_x = gamma;',
    'cube cover { origin = (-3u,1u,-5u); size = (6u,4u,2u);',
  ),
  source.replace(
    'cube beta { origin = (-2u,1u,-4u); size = (1u,1u,1u);',
    'cube beta { origin = (-2u,2u,-5u); size = (2u,2u,2u);',
  ),
  unrelated.replace('beta', 'magic_eye').replace('gamma', 'neon_eye'),
  source.replace('face north', 'face south'),
  source.replace('cube alpha {', 'cube alpha { visible = false;'),
]) {
  const result = compile(invalid);
  assert.ok(!result.ok);
  assert.ok(
    result.diagnostics.some((d) => d.code === 'asset.missing-visible-eyes'),
    JSON.stringify(result.diagnostics),
  );
}
assert.ok(compile(unrelated.replace('profile = creature', 'profile = prop')).ok);
assert.equal(gate({ ...model, faceRig: undefined }).passed, false);
assert.equal(
  gate({
    ...model,
    faceRig: {
      ...model.faceRig!,
      eyes: model.faceRig!.eyes.map((e) => ({ ...e, pixels: e.pixels.slice(0, 1) })),
    },
  }).passed,
  false,
);

const nonCreature = unrelated.replace('profile = creature', 'profile = prop');
assert.ok(compile(nonCreature.replace('profile = prop', 'profile = block')).ok);
const character = nonCreature.replace('role = root', 'role = head');
const noFace = compile(character);
assert.ok(
  !noFace.ok && noFace.diagnostics.some((d) => d.code === 'asset.missing-visible-eyes'),
  JSON.stringify(noFace.ok ? null : noFace.diagnostics),
);
const invalidRole = compile(source.replace('face_role = eye', 'face_role = marking'));
assert.ok(
  !invalidRole.ok &&
    invalidRole.diagnostics.some((d) => d.code === 'asset.texture.invalid-face-role'),
);
const texture = Object.values(model.textures)[0]!;
const { width, height } = texture;
const erased = {
  ...texture,
  raster: {
    ...texture.raster!,
    alphaMasks: [{ id: 'erase', x: 0, y: 0, width, height, bits: '0'.repeat(width * height) }],
  },
};
assert.equal(gate({ ...model, textures: { [texture.id]: erased } }).passed, false);

// A quarter turn moves the left iris out of the readable height band.

const head = Object.values(model.scene.nodes).find(
  (n) => n.kind === 'cube' && n.id.endsWith('/alpha'),
);
assert.ok(head?.kind === 'cube');
for (const rotation of [0, 90, 180, 270] as const) {
  const north = { ...head.faces.north, rotation };
  const rotated = { ...head, faces: { ...head.faces, north } };
  const shifted: typeof model = {
    ...model,
    faceRig: {
      ...model.faceRig!,
      eyes: model.faceRig!.eyes.map((e) => ({
        ...e,
        pixels: e.pixels.filter((i) => i % width < head.faces.north.uv![0] + 6),
      })),
    },
    scene: { ...model.scene, nodes: { ...model.scene.nodes, [head.id]: rotated } },
  };
  assert.equal(gate(shifted).passed, rotation === 0 || rotation === 180);
}
