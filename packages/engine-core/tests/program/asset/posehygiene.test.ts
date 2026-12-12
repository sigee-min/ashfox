import assert from 'node:assert/strict';
import { buildAssetHir } from '../../../src/compiler/program/asset/hir';
import { checkAssetHygiene } from '../../../src/compiler/program/asset/hygiene';
import { resolveWorkspaceEntryCompilation } from '../../../src/project/workspace/graph';
import { rig, root, workspaceFor } from './parserfixture';

const checkPose = (layered: boolean, curve: string) => {
  const keys = `at 0s pose kestrel ${curve}; at 1s pose kestrel step;`;
  const source = rig
    .replace(
      'module rig {',
      `module rig {
      import "./glide.ashfox" as glide;
      design Drift { bend: ratio = 0.2; }`,
    )
    .replace(
      '    track chest.rotation',
      `
    pose kestrel { root.rotation = (0deg, 0deg, 2deg); }
    ${layered ? `layer wind : additive { ${keys} }` : keys}
    track chest.rotation`,
    );
  const workspace = workspaceFor(root, { rig: source }, [
    {
      path: 'dragon/glide.ashfox',
      source: 'ashfox 1\nmodule glide { export design Sweep { rise: ratio = 0.8; } }',
    },
  ]);
  const resolved = resolveWorkspaceEntryCompilation(workspace, {
    packageName: 'dragon',
    entryName: 'boss',
  });
  assert.ok(resolved.ok, resolved.ok ? undefined : JSON.stringify(resolved.diagnostics));
  const { closure } = resolved.value;
  const hir = buildAssetHir(closure);
  assert.ok(hir.ok, hir.ok ? undefined : JSON.stringify(hir.diagnostics));
  return checkAssetHygiene(closure, hir.hir).map((d) => d.code);
};

for (const layered of [false, true]) {
  assert.deepEqual(checkPose(layered, 'cubic(Drift.bend, 0, 1, glide.Sweep.rise)'), []);
  assert.deepEqual(checkPose(layered, 'cubic(0.2, 0, 1, glide.Sweep.rise)'), [
    'asset.unused-declaration',
  ]);
  assert.deepEqual(checkPose(layered, 'cubic(Drift.bend, 0, 1, 0.8)'), ['asset.unused-import']);
}
