import assert from 'node:assert/strict';
import * as sample from '../../../src/animation/layerSample';
import { lowerAssetRigAndMotions } from '../../../src/compiler/program/asset/canonicalRig';
import { compileAssetWorkspaceEntry } from '../../../src/compiler/program/asset/compile';
import * as plan from '../../../src/compiler/program/asset/instantiate';
import { INSTANTIATION_LIMITS } from '../../../src/compiler/program/asset/instantiatePlan';
import { observe } from '../../audit/namecapture';
import { compileWorkspace, rig, root, workspaceFor } from './parserfixture';

const source = rig.replace(
  'track chest.rotation',
  `
    pose wide {
      root.rotation = (0deg, 5deg, 0deg);
      chest.rotation = (0deg, 0deg, 10deg);
    }
    pose single { root.rotation = (0deg, 0deg, 0deg); }
    pose unused { chest.rotation = (0deg, 0deg, 0deg); }
    at 0s pose wide smooth;
    layer accent {
      mode = additive;
      weight = 0.5;
      at 0s pose wide smooth;
      at 1s pose single smooth;
    }
    track chest.rotation`,
);
const compiled = compileWorkspace(root, { rig: source });
assert.ok(compiled.ok, JSON.stringify(compiled.ok ? [] : compiled.diagnostics));
const { hir } = compiled;
const motion = Object.values(hir.motions)[0]!;
const layer = motion.layers[0]!;
const [wide, single] = layer.poseKeys;
const limit = INSTANTIATION_LIMITS.motionKeys;

// Two direct keys and one base pose leave room for exactly this many layer references.
const repeated = Array.from({ length: (limit - 4) / 2 }, () => wide!);
const fixture = (poseKeys: typeof layer.poseKeys) => ({
  ...hir,
  motions: {
    [motion.symbol.key]: { ...motion, layers: [{ ...layer, poseKeys }] },
  },
});

const small = plan.instantiateAsset(hir);
assert.ok(small.ok);
assert.equal(small.ir.budget.used.motionKeys, 7);
const exact = plan.instantiateAsset(fixture(repeated));
assert.ok(exact.ok);
assert.equal(exact.ir.budget.used.motionKeys, limit);

const excessive = fixture([...repeated, single!]);
const rejected = plan.instantiateAsset(excessive);
assert.ok(!rejected.ok);
assert.equal(rejected.diagnostics[0]?.code, 'asset.instantiation-limit');
assert.match(rejected.diagnostics[0]!.message, /motionKeys/);
assert.equal(rejected.diagnostics[0]?.path, 'dragon/rig.ashfox');
assert.deepEqual(rejected.diagnostics[0]?.span, single!.span);

let allocations = 0;
const observeSamplers = <T>(run: () => T) =>
  observe(
    sample,
    'preparePoseChannels',
    (original) =>
      (...args) => {
        allocations++;
        return original(...args);
      },
    run,
  );
assert.ok(observeSamplers(() => lowerAssetRigAndMotions(small.ir)).ok);
assert.ok(allocations > 0);
allocations = 0;
const result = observeSamplers(() =>
  observe(
    plan,
    'instantiateAsset',
    (original) => () => original(excessive),
    () =>
      compileAssetWorkspaceEntry(workspaceFor(root, { rig: source }), {
        packageName: 'dragon',
        entryName: 'boss',
      }),
  ),
);
assert.ok(!result.ok);
assert.equal(result.diagnostics[0]?.code, 'asset.instantiation-limit');
assert.equal(allocations, 0);
