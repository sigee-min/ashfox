import { eyeFace, eyePalette, wideEyeStamp } from '../support/eyes';
import assert from 'node:assert/strict';
import { computeModelColliders, generateAllRuntimeSdks } from '../../src';
import { compileDirectoryWorkspace } from '../support/camera';

const wsConfig = JSON.stringify({
  format: 'ashfox-workspace',
  version: 1,
  name: 'collider_demo',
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

const modelSource = (profile: 'creature' | 'prop' | 'block', cubes: string): string => `ashfox 1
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
    chart body { layout = box; coverage = opaque; }
    material = opaque;
  }
  surface coat: Skin {
    material = opaque;
    texture tex {
      background = bg; background_alpha = 255;
      palette { ${profile === 'creature' ? eyePalette : ''} bg = #333333; stone = (#666666, #888888, #aaaaaa); }
      ${profile === 'creature' ? wideEyeStamp : ''}
      chart body { layout = box; fill = stone; ${profile === 'creature' ? eyeFace(0, 10) : ''} }
    }
  }
  component Body {
    requires rig skeleton: R;
    requires surface skin: Skin;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        ${cubes}
      }
    }
  }
  settings { density = 16; forward = north; profile = ${profile}; }
  skeleton = S;
  use body : Body { skeleton = R; skin = coat; }
}`;

// 1. Creature profile emits a capsule collider + root AABB and hooks document attaches it.
const creatureRes = compileDirectoryWorkspace(wsConfig, [
  {
    path: 'assets/models/main.ashfox',
    source: modelSource(
      'creature',
      'cube torso { at = (-4u, 0u, -4u); size = (8u, 24u, 8u); surface = skin.body; }',
    ),
  },
]);
assert.equal(creatureRes.ok, true, creatureRes.ok ? '' : JSON.stringify(creatureRes.diagnostics));
if (creatureRes.ok) {
  const prod = creatureRes.products[0]!;
  assert.equal(prod.kind, 'model');
  if (prod.kind === 'model') {
    const col = computeModelColliders(prod.model);
    assert.equal(col.profile, 'creature');
    assert.deepEqual(col.aabb.min, [-0.25, 0, -0.25]);
    assert.deepEqual(col.aabb.max, [0.25, 1.5, 0.25]);
    assert.equal(col.colliders.length, 1);
    const cap = col.colliders[0]!;
    assert.equal(cap.shape, 'capsule');
    if (cap.shape === 'capsule') {
      assert.equal(cap.axis, 'y');
      assert.equal(cap.radius, 0.25);
      assert.equal(cap.height, 1.5);
      assert.deepEqual(cap.center, [0, 0.75, 0]);
    }
    assert.deepEqual(prod.hooks?.colliders, col);
  }
}

// 2. Prop profile with separated geometry parts emits distinct tight box colliders + root AABB.
const propRes = compileDirectoryWorkspace(wsConfig, [
  {
    path: 'assets/models/main.ashfox',
    source: modelSource(
      'prop',
      `cube leg_l { at = (-8u, 0u, -2u); size = (2u, 12u, 4u); surface = skin.body; }
       cube leg_r { at = (6u, 0u, -2u); size = (2u, 12u, 4u); surface = skin.body; }`,
    ),
  },
]);
assert.equal(propRes.ok, true, propRes.ok ? '' : JSON.stringify(propRes.diagnostics));
if (propRes.ok) {
  const prod = propRes.products[0]!;
  if (prod.kind === 'model') {
    const col = computeModelColliders(prod.model);
    assert.equal(col.profile, 'prop');
    assert.equal(col.colliders.length, 2);
    assert.ok(col.colliders.every((c) => c.shape === 'box'));
    assert.deepEqual(col.aabb.min, [-0.5, 0, -0.125]);
    assert.deepEqual(col.aabb.max, [0.5, 0.75, 0.125]);
  }
}

// 3. TS / C# / GDScript SDKs include collider schema definitions.
const sdks = generateAllRuntimeSdks();
assert.match(sdks.three[0]!.content, /export interface AshfoxColliderSet/);
assert.match(sdks.three[0]!.content, /export type AshfoxCollider/);
assert.match(
  sdks.unity.find((f) => f.fileName === 'AshfoxRuntime.cs')!.content,
  /public sealed class AshfoxColliderSet/,
);
assert.match(
  sdks.godot.find((f) => f.fileName === 'ashfox_runtime.gd')!.content,
  /hooks_doc\.get\("colliders"/,
);

console.log('automatic model physics collider tests ok');
