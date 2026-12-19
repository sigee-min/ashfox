import assert from 'node:assert/strict';
import { evaluateWave } from '../../../src/animation/wave';
import { compileWorkspaceCandidate } from '../../../src/compiler/program/asset/compile';
import { workspaceFixture } from '../../project/workspace/fixtures';

const F = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';

const compile = (name: string, source: string) =>
  compileWorkspaceCandidate(
    workspaceFixture([{ path: `${name}/main.ashfox`, source }], {
      root: name,
      packageName: name,
      entries: [{ name, path: 'main.ashfox' }],
    }),
  );

// Valid asset exercising forward design field, forward rig parent, and reversed skeleton bind order.
const forwardValid = compile(
  'fwd',
  `ashfox 1
model fwd {
  design dims {
    total: unit = dims.half + dims.half;
    half: unit = 2u;
    check valid_total = dims.total == 4u;
  }
  export resource R : rig_contract {
    handedness = right; ${F}
    joint child { parent = root; role = head; ${F} channels = (rotation); mirror = none; }
    joint root { parent = none; role = root; ${F} channels = (position, rotation, scale); mirror = none; }
  }
  export skeleton S : R {
    bind child { parent_origin = (0u, dims.total, 0u); ${F} }
    bind root { parent_origin = (0u, 0u, 0u); ${F} }
  }
  export resource Surf : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface skin : Surf {
    material = opaque;
    texture atlas {
      atlas = (16px, 8px); background = bg; background_alpha = 255;
      palette { bg = #111111; fur = (#222222, #444444, #666666); }
      chart body { layout = box; at = (0px, 0px); fill = fur; }
      tone voxel;
    }
  }
  export component Body {
    requires rig skeleton: R;
    requires surface s: Surf;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube torso { at = (-dims.half, 0u, -dims.half); size = (dims.total, dims.total, dims.total); surface = s.body; }
      }
    }
  }
  export motion idle : R {
    duration = 1s; fps = 10; loop = loop; rest_relative = true;
    track root.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 1s = (0deg, 10deg, 0deg) smooth;
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  motions = [idle];
  use body : Body { skeleton = R; s = skin; }
}`,
);
assert.equal(forwardValid.ok, true);

const INVALID_CASES: readonly (readonly [string, string, readonly string[]])[] = [
  [
    'design_cycle',
    `ashfox 1
model design_cycle {
  design d { a: unit = d.b + 1u; b: unit = d.a + 1u; }
  export resource R : rig_contract { handedness = right; ${F} joint root { parent = none; role = root; ${F} channels = (rotation); mirror = none; } }
  export skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); ${F} } }
  settings { density = 16; forward = north; }
  skeleton = S;
}`,
    ['asset.design-cycle', 'asset.value.unknown-name', 'asset.value.unknown-name'],
  ],
  [
    'dup_missing',
    `ashfox 1
model dup_missing {
  export resource R : rig_contract {
    handedness = right; ${F}
    joint root { parent = missing_parent; role = root; ${F} channels = (rotation, rotation); mirror = root; }
    joint root { parent = none; role = root; ${F} channels = (rotation); mirror = none; }
  }
  export skeleton S : MissingRig { bind root { parent_origin = (0u, 0u, 0u); ${F} } }
  export resource Surf : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface skin : Surf {
    material = cutout;
    texture atlas {
      atlas = (16px, 8px); background = bg; background_alpha = 255;
      palette { bg = #111111; }
      chart extra { layout = box; at = (0px, 0px); fill = bg; }
    }
  }
  settings { density = 8; forward = north; }
  skeleton = MissingSkel;
}`,
    [
      'asset.invalid-settings',
      'asset.missing-skeleton',
      'asset.duplicate-joint-channel',
      'asset.duplicate-joint',
      'asset.unresolved-symbol',
      'asset.duplicate-chart',
      'asset.material-mismatch',
      'asset.missing-chart',
      'asset.unknown-chart',
      'asset.unresolved-symbol',
    ],
  ],
  [
    'diag_order',
    `ashfox 1
model diag_order {
  export resource R : rig_contract {
    handedness = right; ${F}
    joint root { parent = none; role = root; ${F} channels = (rotation); mirror = none; }
    joint a { parent = none; role = head; ${F} channels = (rotation); mirror = b; }
    joint b { parent = root; role = head; ${F} channels = (position, rotation); mirror = a; }
  }
  export skeleton S : R { bind ghost { parent_origin = (0u, 0u, 0u); ${F} } }
  export motion m : R {
    duration = 1s; fps = 10; loop = loop; rest_relative = false;
    track root.position { key 2s = (0u, 0u, 0u) linear; }
    track missing.rotation { key 0s = (0deg, 0deg, 0deg) linear; }
    track root.rotation {
      key 0.5s = (0deg, 0deg, 0deg) linear;
      key 0.2s = (0deg, 0deg, 0deg) linear;
    }
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  motions = [m, m];
}`,
    [
      'asset.rig-root',
      'asset.mirror-channel-mismatch',
      'asset.missing-skeleton-bind',
      'asset.missing-skeleton-bind',
      'asset.missing-skeleton-bind',
      'asset.unknown-skeleton-joint',
      'asset.motion-space',
      'asset.motion-channel',
      'asset.invalid-motion-key',
      'asset.motion-target',
      'asset.invalid-motion-key',
      'asset.duplicate-motion',
    ],
  ],
];

for (const [name, source, expected] of INVALID_CASES) {
  const res = compile(name, source);
  assert.equal(res.ok, false, name);
  assert.deepEqual(
    res.diagnostics.map((d) => d.code),
    expected,
    name,
  );
}

const waveAsset = (name: string, waveLine: string, design = '') => `ashfox 1
model ${name} {
  ${design}
  export resource R : rig_contract {
    handedness = right; ${F}
    joint root { parent = none; role = root; ${F} channels = (position, rotation, scale); mirror = none; }
  }
  export skeleton S : R { bind root { parent_origin = (0u, 0u, 0u); ${F} } }
  export resource Surf : surface_contract {
    chart body { layout = box; size = (16px, 8px); coverage = opaque; }
    material = opaque;
  }
  export surface skin : Surf {
    material = opaque;
    texture atlas {
      atlas = (16px, 8px); background = bg; background_alpha = 255;
      palette { bg = #111111; fur = (#222222, #444444, #666666); }
      chart body { layout = box; at = (0px, 0px); fill = fur; }
      tone voxel;
    }
  }
  export component Body {
    requires rig skeleton: R;
    requires surface s: Surf;
    bind bone root to skeleton.root;
    geometry {
      bone root {
        cube torso { at = (-2u, 0u, -2u); size = (4u, 4u, 4u); surface = s.body; }
      }
    }
  }
  export motion m : R {
    duration = 1s; fps = 10; loop = loop; rest_relative = true;
    ${waveLine}
  }
  settings { density = 16; forward = north; }
  skeleton = S;
  motions = [m];
  use body : Body { skeleton = R; s = skin; }
}`;

const VALID_WAVES: readonly (readonly [string, string, string?])[] = [
  [
    'simplex_scale_ratio',
    'wave root.scale.y = simplex(freq=1.5, amp=dims.pulse, seed=1, period=1s);',
    'design dims { pulse: ratio = 0.25; }',
  ],
  ['breath_scale_ratio', 'wave root.scale.y = breath(period=1s, inhale=0.4) * 0.2;'],
  ['simplex_pos_unit', 'wave root.position.y = simplex(freq=1.5, amp=0.5u, seed=1, period=1s);'],
  ['simplex_rot_deg', 'wave root.rotation.x = simplex(freq=1.5, amp=5deg, seed=1, period=1s);'],
];

for (const [name, waveLine, design] of VALID_WAVES) {
  const res = compile(name, waveAsset(name, waveLine, design));
  assert.equal(res.ok, true, name);
  if (name === 'simplex_scale_ratio') {
    const clip = Object.values(res.products[0]!.model.animations)[0]!;
    const channel = Object.values(clip.channels).find((c) => c.property === 'scale');
    assert.ok(channel && channel.keys.length > 0, 'expected baked scale channel');
    let moved = false;
    for (const key of channel.keys) {
      const expected =
        1 +
        evaluateWave(
          { kind: 'simplex', period: 1, freq: 1.5, amp: 0.25, seed: 1 },
          key.timeSeconds,
          1,
        ).value;
      const actual = key.value[1];
      if (typeof actual !== 'number') assert.fail('expected numeric scale sample');
      assert.ok(
        Math.abs(actual - expected) < 1e-5,
        `t=${key.timeSeconds}: ${actual} vs ${expected}`,
      );
      if (Math.abs(actual - 1) > 1e-4) moved = true;
    }
    assert.ok(moved, 'expected simplex scale wave to vary over the clip');
  }
}

const badSimplexSource = waveAsset(
  'simplex_scale_degree',
  'wave root.scale.y = simplex(freq=1.5, amp=2deg, seed=1, period=1s);',
);
const badSimplexRes = compile('simplex_scale_degree', badSimplexSource);
assert.equal(badSimplexRes.ok, false, 'simplex_scale_degree');
assert.deepEqual(
  badSimplexRes.diagnostics.map((d) => d.code),
  ['asset.value.unit-mismatch'],
);
const badOffset = badSimplexSource.indexOf('2deg');
assert.equal(badSimplexRes.diagnostics[0]!.source?.start.offset, badOffset);
assert.equal(badSimplexRes.diagnostics[0]!.source?.end.offset, badOffset + '2deg'.length);
