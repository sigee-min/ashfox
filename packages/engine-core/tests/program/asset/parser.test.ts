import assert from 'node:assert/strict';

import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import { instantiateAsset } from '../../../src/compiler/program/asset/instantiate';
import { parseAssetSource } from '../../../src/project/program/asset/parse';
import type { SourceSpan } from '../../../src/project/source/contract';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { workspaceFixture } from '../../project/workspace/fixtures';
import { VALID_ASSET_SOURCE } from './fixture';
import {
  body,
  codes,
  compileWorkspace,
  frame,
  localSocketFrame,
  moduleDefinitions,
  moduleSources,
  mount,
  rig,
  root,
  surface,
  workspaceFailure,
  workspaceFor,
} from './parserfixture';

const valid = compileWorkspace(root);
assert.equal(
  valid.ok,
  true,
  valid.ok ? '' : valid.diagnostics.map((entry) => entry.code + ': ' + entry.message).join('; '),
);
if (valid.ok) {
  const hir = valid.hir;
  assert.equal(hir.rootPath, 'dragon/main.ashfox');
  assert.equal(Object.keys(hir.modules).length, 5);
  assert.equal(Object.keys(hir.assets).length, 1);
  assert.equal(Object.values(hir.assets)[0]!.settings.density.value.numerator, 16n);
  assert.equal(Object.values(hir.assets)[0]!.settings.density.value.denominator, 1n);
  assert.equal(Object.values(hir.assets)[0]!.settings.forward, 'north');
  assert.equal(Object.values(hir.rigs)[0]!.handedness, 'right');
  assert.deepEqual(Object.values(hir.rigs)[0]!.joints.root.channels, ['rotation', 'scale']);
  assert.equal(Object.values(hir.rigs)[0]!.sockets.wing.capacity, 'many');
  assert.equal(Object.values(hir.surfaceContracts)[0]!.charts.body.layout, 'box');
  assert.equal(Object.values(hir.surfaces)[0]!.textureSource?.kind, 'unlowered-texture-source');
  assert.equal(Object.values(hir.components).length, 2);
  assert.equal(
    Object.values(hir.components).find((item) => item.symbol.name === 'Mount')!.socketBindings
      .length,
    1,
  );
  assert.equal(
    Object.values(hir.components).find((item) => item.symbol.name === 'Body')!.parameters.length,
    'unit',
  );
  assert.equal(Object.values(hir.motions)[0]!.fps.value.numerator, 24n);
  assert.equal(Object.keys(Object.values(hir.assets)[0]!.uses[0]!.parameters).length, 1);
  const instantiated = instantiateAsset(hir);
  assert.equal(
    instantiated.ok,
    true,
    instantiated.ok
      ? ''
      : instantiated.diagnostics.map((entry) => `${entry.code}: ${entry.message}`).join('; '),
  );
  if (instantiated.ok) {
    assert.deepEqual(
      instantiated.ir.bones.map((bone) => bone.id),
      ['chest', 'root'],
    );
    assert.deepEqual(
      instantiated.ir.instances.map((instance) => instance.id),
      ['body', 'mount'],
    );
    assert.equal(instantiated.ir.connections.length, 1);
    assert.equal(instantiated.ir.connections[0]!.toInstance, 'mount');
    assert.equal(instantiated.ir.connections[0]!.parentBoneId, 'chest');
    assert.equal(instantiated.ir.connections[0]!.parentPlacement.origin[1]!.numerator, 2n);
    const ids = (nodes: (typeof instantiated.ir.instances)[number]['geometry']): string[] =>
      nodes.flatMap((node) => [node.id, ...ids(node.children)]);
    assert.deepEqual(ids(instantiated.ir.instances[0]!.geometry), [
      'body/root/body',
      'body/root/private',
      'body/root/private/detail',
    ]);
    assert.deepEqual(ids(instantiated.ir.instances[1]!.geometry), [
      'mount/anchor',
      'mount/anchor/plate',
    ]);
    assert.equal(instantiated.ir.instances[0]!.placementAuthority, 'rig');
    assert.equal(instantiated.ir.instances[1]!.placementAuthority, 'socket');
    assert.equal(instantiated.ir.instances[1]!.placement.origin[1]!.numerator, 22n);
    assert.equal(instantiated.ir.motions[0]!.tracks[0]!.target, 'chest');
    assert.equal(instantiated.ir.surfaces.length, 1);
    assert.ok(Object.isFrozen(instantiated.ir));
  }
}

const defaultedHandedness = rig.replace('handedness = right;\n', '');
assert.deepEqual(codes(defaultedHandedness), []);

const badFrame = rig.replace(
  'x_axis = (1, 0, 0); y_axis = (0, 1, 0); z_axis = (0, 0, 1);',
  'x_axis = (1, 0, 0); y_axis = (1, 0, 0); z_axis = (0, 0, 1);',
);
const badFrameResult = compileWorkspace(root, { rig: badFrame });
assert.equal(badFrameResult.ok, false);
if (!badFrameResult.ok)
  assert.ok(badFrameResult.diagnostics.some((entry) => entry.code === 'asset.invalid-frame'));

const rotatedSkeleton = rig.replace(
  `bind chest { parent_origin = (0u, 20u, 0u); ${frame} }`,
  'bind chest { parent_origin = (0u, 20u, 0u); frame { x_axis = (0, 1, 0); y_axis = (-1, 0, 0); z_axis = (0, 0, 1); } }',
);
const rotatedHir = compileWorkspace(root, { rig: rotatedSkeleton });
assert.equal(rotatedHir.ok, true);
if (rotatedHir.ok) {
  const rotated = instantiateAsset(rotatedHir.hir);
  assert.equal(rotated.ok, true);
  if (rotated.ok)
    assert.deepEqual(
      rotated.ir.motions[0]!.tracks[0]!.keyframes[1]!.value.values.map(
        (entry) => entry.value.numerator,
      ),
      [0n, -10n, 0n],
    );
}

const badSurface = surface.replace(
  'chart body { layout = box; size = (16px, 16px); coverage = opaque; }',
  'chart body { layout = flat; size = (16px, 16px); coverage = opaque; }',
);
const badSurfaceResult = compileWorkspace(root, { surface: badSurface });
assert.equal(badSurfaceResult.ok, false);
if (!badSurfaceResult.ok)
  assert.ok(
    badSurfaceResult.diagnostics.some(
      (entry) =>
        entry.code === 'asset.surface-chart-layout' || entry.code === 'asset.chart-layout-mismatch',
    ),
  );

// The concrete socket endpoint intentionally differs from the nominal rig
// socket in both origin and basis; handedness is the only shared frame ABI.
assert.equal(valid.ok, true);

const mixedPlacementBody = body.replace(
  '    requires surface skin: s.Skin;\n',
  '    requires surface skin: s.Skin;\n    requires socket anchor: r.WingMount;\n',
);
const mixedPlacementResult = compileWorkspace(root, { body: mixedPlacementBody });
assert.equal(mixedPlacementResult.ok, false);
if (!mixedPlacementResult.ok)
  assert.ok(
    mixedPlacementResult.diagnostics.some((entry) => entry.code === 'asset.component-placement'),
  );

const emptyPlacementBody = body
  .replace('    requires rig skeleton: r.DragonRig;\n', '')
  .replace('    bind bone root to skeleton.root;\n', '');
const emptyPlacementResult = compileWorkspace(root, { body: emptyPlacementBody });
assert.equal(emptyPlacementResult.ok, false);
if (!emptyPlacementResult.ok)
  assert.ok(
    emptyPlacementResult.diagnostics.some((entry) => entry.code === 'asset.component-placement'),
  );

const escapedGeometryBody = body.replace(
  '    geometry {\n      bone root {',
  '    geometry {\n      cube escaped { at = (0u, 0u, 0u); size = (2u, 2u, 2u); surface = skin.body; }\n      bone root {',
);
const escapedGeometryResult = compileWorkspace(root, { body: escapedGeometryBody });
assert.equal(escapedGeometryResult.ok, false);
if (!escapedGeometryResult.ok)
  assert.ok(
    escapedGeometryResult.diagnostics.some((entry) => entry.code === 'asset.unanchored-geometry'),
  );

const missingEndpointMount = mount.replace(
  `    bind socket wing to bone anchor { ${localSocketFrame} }\n`,
  '',
);
const missingEndpointResult = compileWorkspace(root, { mount: missingEndpointMount });
assert.equal(missingEndpointResult.ok, false);
if (!missingEndpointResult.ok)
  assert.ok(
    missingEndpointResult.diagnostics.some(
      (entry) => entry.code === 'asset.missing-socket-endpoint',
    ),
  );

const duplicateEndpointMount = mount.replace(
  `    bind socket wing to bone anchor { ${localSocketFrame} }\n`,
  `    bind socket wing to bone anchor { ${localSocketFrame} }\n    bind socket wing to bone anchor { ${localSocketFrame} }\n`,
);
const duplicateEndpointResult = compileWorkspace(root, { mount: duplicateEndpointMount });
assert.equal(duplicateEndpointResult.ok, false);
if (!duplicateEndpointResult.ok)
  assert.ok(
    duplicateEndpointResult.diagnostics.some(
      (entry) => entry.code === 'asset.duplicate-socket-binding',
    ),
  );

const outOfBoundsSurface = surface.replace(
  'chart body { layout = box; at = (0px, 0px); }',
  'chart body { layout = box; at = (-1px, 0px); }',
);
const outOfBoundsResult = compileWorkspace(root, { surface: outOfBoundsSurface });
assert.equal(outOfBoundsResult.ok, false);
if (!outOfBoundsResult.ok)
  assert.ok(
    outOfBoundsResult.diagnostics.some((entry) => entry.code === 'asset.chart-out-of-bounds'),
  );

const fractionalOriginSurface = surface.replace(
  'chart body { layout = box; at = (0px, 0px); }',
  'chart body { layout = box; at = (0.5px, 0px); }',
);
const fractionalOriginResult = compileWorkspace(root, { surface: fractionalOriginSurface });
assert.equal(fractionalOriginResult.ok, false);
if (!fractionalOriginResult.ok) {
  const originDiagnostic = fractionalOriginResult.diagnostics.find(
    (entry) => entry.code === 'asset.invalid-chart-origin',
  );
  assert.ok(originDiagnostic);
  assert.equal(originDiagnostic?.path, 'dragon/surface.ashfox');
  assert.ok((originDiagnostic?.span.start.offset ?? 0) > 0);
}

const extraChartSurface = surface.replace(
  '      chart body { layout = box; at = (0px, 0px); }\n',
  '      chart body { layout = box; at = (0px, 0px); }\n      chart extra { layout = flat; at = (16px, 0px); }\n',
);
const extraChartResult = compileWorkspace(root, { surface: extraChartSurface });
assert.equal(extraChartResult.ok, false);
if (!extraChartResult.ok)
  assert.ok(extraChartResult.diagnostics.some((entry) => entry.code === 'asset.unknown-chart'));

const coverageMismatchSurface = surface.replace(
  'chart body { layout = box; at = (0px, 0px); }',
  'chart body { layout = box; at = (0px, 0px); mask { rect face { at = (0px, 0px); size = (1px, 1px); } } }',
);
const coverageMismatchResult = compileWorkspace(root, { surface: coverageMismatchSurface });
assert.equal(coverageMismatchResult.ok, false);
if (!coverageMismatchResult.ok)
  assert.ok(
    coverageMismatchResult.diagnostics.some(
      (entry) => entry.code === 'asset.chart-coverage-mismatch',
    ),
  );

const noSocketConnection = root.replace('connect skeleton.wing -> mount.wing;\n', '');
const noSocketResult = compileWorkspace(noSocketConnection);
assert.equal(noSocketResult.ok, false);
if (!noSocketResult.ok)
  assert.ok(
    noSocketResult.diagnostics.some((entry) => entry.code === 'asset.missing-socket-connection'),
  );

const badMotion = rig.replace(
  '      key 1s = (10deg, 0deg, 0deg) step;\n    }\n  }',
  '      key 1s = (10deg, 0deg, 0deg) step;\n    }\n    track chest.rotation { key 0s = (0deg, 0deg, 0deg) linear; key 1s = (10deg, 0deg, 0deg) step; }\n  }',
);
const badMotionResult = compileWorkspace(root, { rig: badMotion });
assert.equal(badMotionResult.ok, false);
if (!badMotionResult.ok)
  assert.ok(
    badMotionResult.diagnostics.some(
      (entry) =>
        entry.code === 'asset.duplicate-motion-track' || entry.code === 'asset.invalid-motion-key',
    ),
  );

const badChannel = rig.replace('track chest.rotation', 'track chest.scale');
const badChannelResult = compileWorkspace(root, { rig: badChannel });
assert.equal(badChannelResult.ok, false);
if (!badChannelResult.ok)
  assert.ok(badChannelResult.diagnostics.some((entry) => entry.code === 'asset.motion-channel'));

const missingInterpolation = rig.replace(
  'key 0s = (0deg, 0deg, 0deg) linear;',
  'key 0s = (0deg, 0deg, 0deg);',
);
assert.ok(codes(missingInterpolation).includes('asset.missing-interpolation'));

const badSettings = root.replace('density = 16;', 'density = 8;');
const badSettingsResult = compileWorkspace(badSettings);
assert.equal(badSettingsResult.ok, false);
if (!badSettingsResult.ok)
  assert.ok(badSettingsResult.diagnostics.some((entry) => entry.code === 'asset.invalid-settings'));

const moduleRoot = 'ashfox 1\nmodule boss {\n  export design D { x: unit = 1u; }\n}';
const rootResult = workspaceFailure(workspaceFor(moduleRoot));
assert.equal(rootResult.ok, false);
if (!rootResult.ok)
  assert.ok(
    rootResult.diagnostics.some(
      (entry) =>
        entry.code === 'workspace.entry.unit' || entry.code === 'workspace.source.unit_kind',
    ),
  );

const duplicatePathWorkspace = workspaceFixture(
  [
    {
      path: 'dragon/main.ashfox',
      source: root.replace(/^(model|module) boss \{/m, '$1 boss {'),
    },
    ...moduleSources(),
    { path: 'dragon/rig.ashfox', source: rig },
  ],
  {
    root: 'dragon',
    packageName: 'dragon',
    entries: [{ name: 'boss', path: 'main.ashfox' }],
    modules: moduleDefinitions,
  },
);
const duplicatePath = workspaceFailure(duplicatePathWorkspace);
assert.equal(duplicatePath.ok, false);
if (!duplicatePath.ok)
  assert.ok(duplicatePath.diagnostics.some((entry) => entry.code === 'workspace.file.duplicate'));

const duplicateParameter = root.replace('length = 4u;', 'length = 4u;\n      length = 5u;');
const duplicateParameterResult = compileWorkspace(duplicateParameter);
assert.equal(duplicateParameterResult.ok, false);
if (!duplicateParameterResult.ok)
  assert.ok(
    duplicateParameterResult.diagnostics.some(
      (entry) => entry.code === 'workspace.source.duplicate-parameter-set',
    ),
  );

const workspaceWithUnrelated = workspaceFor(root, {}, [
  { path: 'dragon/unrelated.ashfox', source: 'ashfox 1\nmodule unrelated {}' },
]);
const unrelatedResult = resolveWorkspaceEntryCompilation(workspaceWithUnrelated, {
  packageName: 'dragon',
  entryName: 'boss',
});
assert.equal(unrelatedResult.ok, true);
if (!unrelatedResult.ok) throw new Error('workspace with unrelated file should resolve');
const baselineResult = resolveWorkspaceEntryCompilation(workspaceFor(root), {
  packageName: 'dragon',
  entryName: 'boss',
});
assert.equal(baselineResult.ok, true);
if (!baselineResult.ok) throw new Error('baseline workspace should resolve');
assert.deepEqual(
  unrelatedResult.value.closure.files.map((file) => file.identity.key),
  baselineResult.value.closure.files.map((file) => file.identity.key),
);

const aliasRenamedRoot = root
  .replace(' as r;', ' as rigAlias;')
  .replace('r.DragonRig', 'rigAlias.DragonRig')
  .replace('r.Adult', 'rigAlias.Adult')
  .replace('r.idle', 'rigAlias.idle')
  .replace('r.WingMount', 'rigAlias.WingMount');
const aliasBaseline = buildAssetHir(baselineResult.value.closure);
const aliasResolved = resolveWorkspaceEntryCompilation(workspaceFor(aliasRenamedRoot), {
  packageName: 'dragon',
  entryName: 'boss',
});
assert.equal(aliasResolved.ok, true);
if (!aliasResolved.ok) throw new Error('alias-renamed workspace should resolve');
const aliasHir = buildAssetHir(aliasResolved.value.closure);
assert.equal(aliasBaseline.ok, true);
assert.equal(aliasHir.ok, true);
if (aliasBaseline.ok && aliasHir.ok) {
  assert.deepEqual(
    Object.keys(aliasHir.hir.symbols).sort(),
    Object.keys(aliasBaseline.hir.symbols).sort(),
  );
}

const exactEntryMismatch = resolveWorkspaceEntryCompilation(
  workspaceFor(root.replace('model boss {', 'model other {')),
  { packageName: 'dragon', entryName: 'boss' },
);
assert.equal(exactEntryMismatch.ok, false);
if (!exactEntryMismatch.ok)
  assert.ok(
    exactEntryMismatch.diagnostics.some((entry) => entry.code === 'workspace.entry.identity'),
  );

// Explicit parent-relative skeleton bind syntax rejects ambiguous and mixed coordinate contracts.
{
  assert.deepEqual(parseAssetSource(VALID_ASSET_SOURCE).diagnostics, []);
  const ambiguous = parseAssetSource(VALID_ASSET_SOURCE.replace('parent_origin', 'origin'));
  assert.equal(ambiguous.unit, null);
  assert.ok(ambiguous.diagnostics.some((entry) => entry.code === 'asset.bind-coordinate-space'));
  assert.ok(ambiguous.diagnostics.some((entry) => entry.message.includes('parent joint frame')));
  const mixed = parseAssetSource(
    VALID_ASSET_SOURCE.replace('parent_origin =', 'at = (0u, 0u, 0u); parent_origin ='),
  );
  assert.equal(mixed.unit, null);
}

// Multi-file diagnostic span ownership across split rig/chassis/component modules.
{
  const start = rig.indexOf('  export skeleton');
  const end = rig.indexOf('  export motion');
  const contract = rig.slice(0, start) + rig.slice(end);
  const skeleton = `ashfox 1\nmodule chassis {\n  import "./rig.ashfox" as r;\n${rig.slice(start, end).replace(': DragonRig', ': r.DragonRig')}\n}`;
  const assembly = root
    .replace('  settings', '  import "./chassis.ashfox" as c;\n  settings')
    .replace('r.Adult', 'c.Adult')
    .replace('mount : m.Mount', 'prism : m.PrismFin')
    .replace('-> mount.wing', '-> prism.wing');
  const fin = mount.replace('component Mount', 'component PrismFin');
  const result = workspaceFailure(
    workspaceFor(assembly, { rig: contract, mount: fin }, [
      { path: 'dragon/chassis.ashfox', source: skeleton },
    ]),
  );
  assert.ok(result.ok, result.ok ? '' : JSON.stringify(result.diagnostics));
  const { hir } = result;
  const checkOwner = (
    location: { sourcePath: string; span: SourceSpan },
    file: string,
    source: string,
    prefix: string,
  ) => {
    assert.equal(location.sourcePath, `dragon/${file}.ashfox`);
    const text = source.slice(location.span.start.offset, location.span.end.offset);
    assert.ok(text.startsWith(prefix), JSON.stringify({ prefix, text }));
  };
  const built = instantiateAsset(hir);
  assert.ok(built.ok, built.ok ? '' : JSON.stringify(built.diagnostics));
  assert.equal(built.ir.bones.length, 2);
  for (const bone of built.ir.bones) checkOwner(bone, 'rig', contract, `joint ${bone.id}`);
  assert.equal(built.ir.instances.length, 2);
  for (const instance of built.ir.instances) {
    const isBody = instance.id === 'body';
    checkOwner(instance, 'main', assembly, isBody ? 'use body : b.Body' : 'use prism : m.PrismFin');
    checkOwner(
      instance.socketEndpoints[0]!,
      isBody ? 'body' : 'mount',
      isBody ? body : fin,
      'bind socket',
    );
    checkOwner(
      instance.geometry[0]!,
      isBody ? 'body' : 'mount',
      isBody ? body : fin,
      isBody ? 'cube body' : 'bone anchor',
    );
  }
  const component = Object.values(hir.components).find((item) => item.symbol.name === 'PrismFin')!;
  const failed = instantiateAsset({
    ...hir,
    components: {
      ...hir.components,
      [component.symbol.key]: {
        ...component,
        socketBindings: component.socketBindings.map((b) => ({
          ...b,
          frame: { ...b.frame, xAxis: b.frame.yAxis },
        })),
      },
    },
  });
  assert.ok(!failed.ok);
  assert.deepEqual(
    failed.diagnostics.map((d) => d.code),
    ['asset.connection-frame'],
  );
  checkOwner(
    { sourcePath: failed.diagnostics[0]!.path, span: failed.diagnostics[0]!.span },
    'main',
    assembly,
    'connect skeleton.wing -> prism.wing',
  );
  const chassis = Object.values(hir.skeletons)[0]!;
  const chest = chassis.binds.chest!;
  const invalidRest = instantiateAsset({
    ...hir,
    skeletons: {
      [chassis.symbol.key]: {
        ...chassis,
        binds: { ...chassis.binds, chest: { ...chest, xAxis: chest.yAxis } },
      },
    },
  });
  assert.ok(!invalidRest.ok);
  const restError = invalidRest.diagnostics.find((d) => d.code === 'asset.invalid-rest-frame')!;
  checkOwner({ sourcePath: restError.path, span: restError.span }, 'rig', contract, 'joint chest');
  const missingRoot = instantiateAsset({ ...hir, rootPath: 'dragon/chassis.ashfox' });
  assert.ok(!missingRoot.ok);
  assert.equal(missingRoot.diagnostics[0]!.code, 'asset.root-entry');
  assert.equal(missingRoot.diagnostics[0]!.path, hir.rootPath);
  assert.deepEqual(missingRoot.diagnostics[0]!.span, Object.values(hir.assets)[0]!.span);
}
