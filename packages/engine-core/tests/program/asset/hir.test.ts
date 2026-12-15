import assert from 'node:assert/strict';

import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import type { AssetHirResult } from '../../../src/compiler/program/asset/contract';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import { type AuthoredAssetWorkspace } from '../../../src/project/workspace';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { workspaceFixture } from '../../project/workspace/fixtures';

const frame = 'frame { x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }';
const socketFrame = frame;

const rig = `ashfox 1
module rig {
  export resource WingMount : socket_contract { handedness = right; ${socketFrame} }
  export resource DragonRig : rig_contract {
    handedness = right; ${frame}
    joint root { parent = none; role = root; ${frame} channels = (rotation, scale); mirror = none; }
    joint chest { parent = root; role = chest; ${frame} channels = rotation; mirror = none; }
    socket wing: WingMount { joint = chest; capacity = many; ${frame} }
  }
  export skeleton Adult : DragonRig {
    bind root { parent_origin = (0u, 0u, 0u); ${frame} }
    bind chest { parent_origin = (0u, 20u, 0u); ${frame} }
  }
  export motion idle : DragonRig {
    duration = 1s; fps = 24; loop = loop; rest_relative = true;
    track chest.rotation {
      key 0s = (0deg, 0deg, 0deg) linear;
      key 1s = (10deg, 0deg, 0deg) step;
    }
  }
}`;

const surface = `ashfox 1
module surface {
  export resource Skin : surface_contract {
    chart body { layout = box; size = (16px, 16px); coverage = opaque; }
    material = cutout;
  }
  export surface scales: Skin {
    material = cutout;
    texture atlas { chart body { layout = box; at = (0px, 0px); } }
  }
}`;

const body = `ashfox 1
module body {
  import "./rig.ashfox" as r; import "./surface.ashfox" as s;
  export component Body {
    param length: unit;
    requires rig skeleton: r.DragonRig;
    requires surface skin: s.Skin;
    provides socket child: r.WingMount capacity = many;
    bind bone root to skeleton.root;
    bind socket child to bone root { ${frame} }
    geometry { bone root {
      cube body { at = (0u, 0u, 0u); size = (12u, 12u, 12u); surface = skin.body; }
      bone private { cube detail { at = (1u, 1u, 1u); size = (2u, 2u, 2u); surface = skin.body; } }
    } }
  }
}`;

const mount = `ashfox 1
module mount {
  import "./rig.ashfox" as r; import "./surface.ashfox" as s;
  export component Mount {
    requires surface skin: s.Skin; requires socket wing: r.WingMount;
    bind socket wing to bone anchor { frame { at = (2u, 0u, 0u); x_axis = (0, 1, 0); y_axis = (-1, 0, 0); z_axis = (0, 0, 1); } }
    geometry { bone anchor { cube plate { at = (0u, 0u, 0u); size = (4u, 4u, 4u); surface = skin.body; } } }
  }
}`;

const root = `ashfox 1
model package {
  import "./rig.ashfox" as r; import "./surface.ashfox" as s;
  import "./body.ashfox" as b; import "./mount.ashfox" as m;
  settings { density = 16; forward = north; }
    skeleton = r.Adult; motions = [r.idle];
use body : b.Body { length = 4u; skeleton = r.DragonRig; skin = s.scales; }
    use mount : m.Mount { skin = s.scales; }
    connect skeleton.wing -> mount.wing;
}`;

const modulePaths = [
  { subpath: './rig', path: 'rig.ashfox' },
  { subpath: './surface', path: 'surface.ashfox' },
  { subpath: './body', path: 'body.ashfox' },
  { subpath: './mount', path: 'mount.ashfox' },
] as const;

const workspaceFor = (
  rootSource: string,
  overrides: Readonly<Record<string, string>> = {},
): AuthoredAssetWorkspace => {
  return workspaceFixture(
    [
      { path: 'dragon/main.ashfox', source: rootSource.replace('model package {', 'model boss {') },
      { path: 'dragon/rig.ashfox', source: overrides.rig ?? rig },
      { path: 'dragon/surface.ashfox', source: overrides.surface ?? surface },
      { path: 'dragon/body.ashfox', source: overrides.body ?? body },
      { path: 'dragon/mount.ashfox', source: overrides.mount ?? mount },
    ],
    {
      root: 'dragon',
      packageName: 'dragon',
      entries: [{ name: 'boss', path: 'main.ashfox' }],
      modules: modulePaths,
    },
  );
};

const compileWorkspace = (workspace: AuthoredAssetWorkspace): AssetHirResult => {
  const resolved = resolveWorkspaceEntryCompilation(workspace, {
    packageName: 'dragon',
    entryName: 'boss',
  });
  if (!resolved.ok) throw new Error(resolved.diagnostics.map((item) => item.code).join(', '));
  return buildAssetHir(resolved.value.closure);
};

const expectCode = (result: AssetHirResult, code: string): void => {
  assert.equal(result.ok, false);
  if (!result.ok)
    assert.ok(
      result.diagnostics.some((item) => item.code === code),
      `${code}: ${result.diagnostics.map((item) => item.code).join(', ')}`,
    );
};

const parserCode = (source: string, code: string): void => {
  assert.ok(
    parseAssetSource(source).diagnostics.some((item) => item.code === code),
    code,
  );
};

const baseline = compileWorkspace(workspaceFor(root));
assert.equal(
  baseline.ok,
  true,
  baseline.ok ? '' : baseline.diagnostics.map((item) => item.code).join(', '),
);
if (baseline.ok) {
  const texture = Object.values(baseline.hir.surfaces)[0]!.textureSource!;
  assert.ok(Object.isFrozen(baseline.hir));
  assert.ok(Object.isFrozen(texture));
  assert.ok(Object.isFrozen(texture.payload));
  assert.ok(Object.isFrozen(texture.payload.statements));
  assert.ok(Object.isFrozen(texture.payload.statements[0]!));
  const reversed = { ...workspaceFor(root), files: [...workspaceFor(root).files].reverse() };
  const reordered = compileWorkspace(reversed);
  assert.equal(reordered.ok, true);
  if (reordered.ok) {
    assert.deepEqual(Object.keys(reordered.hir.symbols), Object.keys(baseline.hir.symbols));
    assert.deepEqual(Object.keys(reordered.hir.modules), Object.keys(baseline.hir.modules));
    assert.deepEqual(
      Object.values(reordered.hir.modules).map((item) => item.declarations),
      Object.values(baseline.hir.modules).map((item) => item.declarations),
    );
  }
}

parserCode(root.replace('density = 16;', 'density = 16; extra = 1;'), 'asset.invalid-property');
parserCode(
  surface.replace('material = cutout;', 'material = cutout; material = cutout;'),
  'asset.duplicate-material',
);
parserCode(
  rig.replace(
    'handedness = right; ' + socketFrame,
    'handedness = right; handedness = left; ' + socketFrame,
  ),
  'asset.duplicate-property',
);

const twoRigs = rig.replace(
  'export skeleton Adult',
  `export resource OtherRig : rig_contract {
    handedness = right; ${frame}
    joint root { parent = none; role = root; ${frame} channels = (rotation, scale); mirror = none; }
  }
  export skeleton Adult`,
);
const otherBody = body.replace('r.DragonRig', 'r.OtherRig');
const otherTarget = root.replace('r.DragonRig', 'r.OtherRig');
assert.equal(compileWorkspace(workspaceFor(root, { rig: twoRigs })).ok, true);
expectCode(
  compileWorkspace(workspaceFor(root, { rig: twoRigs, body: otherBody })),
  'asset.port-binding-mismatch',
);
expectCode(
  compileWorkspace(workspaceFor(otherTarget, { rig: twoRigs, body: otherBody })),
  'asset.port-binding-mismatch',
);
expectCode(
  compileWorkspace(workspaceFor(otherTarget, { rig: twoRigs })),
  'asset.port-binding-mismatch',
);

const nonzeroSocketContract = rig.replace(
  socketFrame,
  'frame { at = (1u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); }',
);
expectCode(
  compileWorkspace(workspaceFor(root, { rig: nonzeroSocketContract })),
  'asset.socket-contract-origin',
);

const conflictingBind = rig.replace(
  `bind root { parent_origin = (0u, 0u, 0u); ${frame} }`,
  'bind root { parent_origin = (0u, 0u, 0u); frame { at = (1u, 0u, 0u); x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1); } }',
);
expectCode(
  compileWorkspace(workspaceFor(root, { rig: conflictingBind })),
  'asset.duplicate-frame-origin',
);

const withRootBind = (basis: string): string =>
  rig.replace(`parent_origin = (0u, 0u, 0u); ${frame}`, `parent_origin = (0u, 0u, 0u); ${basis}`);

const expectInvalidFrame = (source: string, basis: string): void => {
  const result = compileWorkspace(workspaceFor(root, { rig: source }));
  assert.equal(result.ok, false);
  const diagnostics = result.diagnostics.filter((item) => item.code === 'asset.invalid-frame');
  assert.equal(diagnostics.length, 1);
  const { path, span } = diagnostics[0]!;
  assert.equal(path, 'dragon/rig.ashfox');
  assert.equal(source.slice(span.start.offset, span.end.offset), basis);
};

const shear = frame.replace('(1, 0, 0)', '(1, 1, 0)');
expectInvalidFrame(withRootBind(shear), shear);
const shearedLeaf = twoRigs.replace(
  'export resource OtherRig : rig_contract {',
  `export resource OtherRig : rig_contract {
    joint leaf { parent = root; role=prop;attachment=leaf; ${shear} channels = rotation; mirror = none; }`,
);
expectInvalidFrame(shearedLeaf, shear);
const reflected = frame.replace('(0, 0, 1)', '(0, 0, -1)');
expectInvalidFrame(withRootBind(reflected), reflected);

const rotated = 'frame { x_axis = (0, 1, 0); y_axis = (-1, 0, 0); z_axis = (0, 0, 1); }';
const rotatedResult = compileWorkspace(workspaceFor(root, { rig: withRootBind(rotated) }));
assert.equal(rotatedResult.ok, true);
assert.equal(baseline.ok, true);
assert.deepEqual(Object.values(rotatedResult.hir.skeletons)[0]!.binds.root, {
  ...Object.values(baseline.hir.skeletons)[0]!.binds.root,
  xAxis: [0, 1, 0],
  yAxis: [-1, 0, 0],
});

const mirrored = rig
  .replace('mirror = none; }\n    joint chest', 'mirror = chest; }\n    joint chest')
  .replace('channels = rotation; mirror = none;', 'channels = rotation; mirror = root;');
expectCode(
  compileWorkspace(workspaceFor(root, { rig: mirrored })),
  'asset.mirror-channel-mismatch',
);

const longMotion = rig
  .replace('duration = 1s;', 'duration = 1000s;')
  .replace('fps = 24;', 'fps = 240;');
expectCode(compileWorkspace(workspaceFor(root, { rig: longMotion })), 'asset.motion-frame-limit');

const scaleMotion = rig
  .replace('channels = rotation;', 'channels = scale;')
  .replace('track chest.rotation', 'track chest.scale')
  .replace('(0deg, 0deg, 0deg)', '(1, 1, 1)')
  .replace('(10deg, 0deg, 0deg)', '(0, 1, 1)');
expectCode(
  compileWorkspace(workspaceFor(root, { rig: scaleMotion })),
  'asset.invalid-motion-scale',
);

const privateEndpoint = body.replace(
  'bind socket child to bone root',
  'bind socket child to bone private',
);
expectCode(
  compileWorkspace(workspaceFor(root, { body: privateEndpoint })),
  'asset.socket-placement-authority',
);

const transformedAnchor = mount.replace(
  'bone anchor { cube plate',
  'bone anchor { at = (1u, 0u, 0u); cube plate',
);
expectCode(
  compileWorkspace(workspaceFor(root, { mount: transformedAnchor })),
  'asset.bound-bone-transform',
);

const cubeOffset = body.replace('cube body { at', 'cube body { translation = (1u, 1u); at');
parserCode(cubeOffset, 'asset.invalid-geometry-property');

const nestedCube = body.replace(
  'cube body { at',
  'cube body { cube hidden { at = (0u, 0u, 0u); size = (1u, 1u, 1u); surface = skin.body; } at',
);
expectCode(
  compileWorkspace(workspaceFor(root, { body: nestedCube })),
  'asset.invalid-geometry-scope',
);

const duplicateFace = body.replace(
  'surface = skin.body; }',
  'surface = skin.body; face north {} face north {} }',
);
expectCode(
  compileWorkspace(workspaceFor(root, { body: duplicateFace })),
  'asset.duplicate-geometry-face',
);

const extraRootAsset = root.replace(
  'connect skeleton.wing -> mount.wing;\n}',
  'connect skeleton.wing -> mount.wing;\n  asset private {}\n}',
);
parserCode(extraRootAsset, 'asset.invalid-scope');
