'use strict';
import assert from 'node:assert/strict';
import path from 'node:path';
import { compileNodeBundle, readSnapshot, type CompiledBundle } from '@ashfox/asset-build';
import * as deliveryContract from '../../../../packages/asset-build/src/bundle/delivery/contract';
import { structureDeliveryStrategy } from '../../../../packages/asset-build/src/bundle/delivery/structure';
import { verifyCatalogAsset } from '../../../../packages/asset-build/src/node/verifyAssets';
import { BEDROCK_ACTOR_SOURCE } from './support/actor';
import {
  exportSpec,
  pkgSpec,
  withTempDir,
  workspaceConfig,
  writeWorkspace,
} from './support/workspace';

process.env.ASHFOX_JOBS = '1';

const HUT_SOURCE = `ashfox 1
structure hut {
  density = 2; seed = 1; size = (3b, 2b, 3b);
  palette { stone = stone; }
  box { from = (0b, 0b, 0b); to = (2b, 0b, 2b); block = stone; }
  anchor entry : std.entry { at = (1b, 1b, 1b); facing = south; }
}`;

const makeWorkspace = (dir: string): string => {
  const entries = [
    { name: 'bedrock_actor', path: 'models/bedrock_actor.ashfox' },
    { name: 'hut', path: 'structures/hut.ashfox' },
  ];
  return writeWorkspace(
    dir,
    workspaceConfig('exportwarn', [pkgSpec('app', 'assets', entries)], {
      exports: entries.map(({ name }) => exportSpec(name, 'app', name, 'glb')),
    }),
    {
      'assets/models/bedrock_actor.ashfox': BEDROCK_ACTOR_SOURCE,
      'assets/structures/hut.ashfox': HUT_SOURCE,
    },
  );
};

const injectExportWarning = () => {
  const mutable = deliveryContract as {
    collectBundleArtifacts: typeof deliveryContract.collectBundleArtifacts;
  };
  const original = mutable.collectBundleArtifacts;
  const structureGate = structureDeliveryStrategy.assertGate;
  let calls = 0;
  mutable.collectBundleArtifacts = (bundle, extractLineage, targetName, hooks) => {
    calls += 1;
    const finding = {
      code: 'cube.fully_occluded',
      severity: 'warning',
      message: 'injected',
      path: 'scene.nodes.core.bounds',
      fix: 'Delete the hidden cube.',
    } as (typeof bundle.findings)[number];
    return original(
      { ...bundle, findings: [...bundle.findings, finding] },
      extractLineage,
      targetName,
      hooks,
    );
  };
  (structureDeliveryStrategy as { assertGate: typeof structureGate }).assertGate = () => undefined;
  return {
    calls: () => calls,
    restore: () => {
      mutable.collectBundleArtifacts = original;
      (structureDeliveryStrategy as { assertGate: typeof structureGate }).assertGate =
        structureGate;
    },
  };
};

const expectedWarnings = ['bedrock_actor', 'hut'].map((name) => ({
  severity: 'warning',
  code: 'cube.fully_occluded',
  message: `Export "${name}" (scene.nodes.core.bounds): injected`,
  hint: 'Delete the hidden cube.',
}));

const assertBundleWarnings = (temp: string, label: string, bundle: CompiledBundle): void => {
  const warnings = bundle.warnings ?? [];
  assert.deepEqual(
    warnings.filter((w) => w.code === 'cube.fully_occluded'),
    expectedWarnings,
    label,
  );
  assert.equal(warnings.filter((w) => w.code === 'quality.performance').length, 0);
  const files = new Map(bundle.receipt.files.map((file) => [file.path, file]));
  for (const asset of bundle.catalog.assets) {
    assert.deepEqual(verifyCatalogAsset(temp, asset, files, new Set(), [], new Map()), asset);
    if (asset.kind === 'structure') {
      assert.ok(asset.metadata.performance);
      assert.equal(asset.metadata.zoneCount, 0);
    }
  }
};

withTempDir('ashfox-exportwarn-', async (temp) => {
  const collected = deliveryContract.collectBundleArtifacts(
    {
      files: [],
      findings: [
        { code: 'cube.fully_occluded', severity: 'warning', message: 'm', path: 'p', fix: 'f' },
        { code: 'format.texture_missing', severity: 'info', message: 'm', path: 'p' },
        { code: 'cube.invalid_bounds', severity: 'error', message: 'm', path: 'p' },
      ],
    } as unknown as Parameters<typeof deliveryContract.collectBundleArtifacts>[0],
    false,
    'crate',
  );
  assert.deepEqual(collected.diagnostics, [
    {
      severity: 'warning',
      code: 'cube.fully_occluded',
      message: 'Export "crate" (p): m',
      hint: 'f',
    },
    { severity: 'warning', code: 'format.texture_missing', message: 'Export "crate" (p): m' },
  ]);
  const snapshot = readSnapshot(makeWorkspace(path.join(temp, 'workspace')));
  const hook = injectExportWarning();
  try {
    const cacheDir = path.join(temp, 'cache');
    const cold = await compileNodeBundle(snapshot, 'exportwarn-e2e', undefined, { cacheDir });
    assertBundleWarnings(temp, 'cold', cold);
    assert.equal(hook.calls(), 2);
    const warm = await compileNodeBundle(snapshot, 'exportwarn-e2e', undefined, { cacheDir });
    assertBundleWarnings(temp, 'warm', warm);
    assert.deepEqual(warm.catalog, cold.catalog);
    assert.equal(hook.calls(), 2, 'warm build served from disk cache');
  } finally {
    hook.restore();
  }
  console.log('exportwarn tests passed');
}).catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
