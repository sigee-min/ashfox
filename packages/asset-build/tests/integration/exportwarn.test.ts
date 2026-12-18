'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compileNodeBundle, readSnapshot, type CompiledBundle } from '@ashfox/asset-build';
import * as deliveryContract from '../../../../packages/asset-build/src/bundle/delivery/contract';
import { structureDeliveryStrategy } from '../../../../packages/asset-build/src/bundle/delivery/structure';
import { verifyCatalogAsset } from '../../../../packages/asset-build/src/node/verifyAssets';
import { BEDROCK_ACTOR_SOURCE } from './support/actor';

process.env.ASHFOX_JOBS = '1';
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-exportwarn-')));

const HUT_SOURCE = `ashfox 1
structure hut {
  density = 2; seed = 1; size = (3b, 2b, 3b);
  palette { stone = stone; }
  box { from = (0b, 0b, 0b); to = (2b, 0b, 2b); block = stone; }
  anchor entry : std.entry { at = (1b, 1b, 1b); facing = south; }
}`;

const writeWorkspace = (dir: string): string => {
  fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets/structures'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets/models/bedrock_actor.ashfox'), BEDROCK_ACTOR_SOURCE);
  fs.writeFileSync(path.join(dir, 'assets/structures/hut.ashfox'), HUT_SOURCE);
  const entries = [
    { name: 'bedrock_actor', path: 'models/bedrock_actor.ashfox' },
    { name: 'hut', path: 'structures/hut.ashfox' },
  ];
  const cfg = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 1,
      name: 'exportwarn',
      packages: [
        {
          name: 'app',
          root: 'assets',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries,
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: entries.map(({ name }) => ({
        name,
        entry: { packageName: 'app', entryName: name },
        format: 'glb',
        directory: `dist/${name}`,
      })),
    }),
  );
  return cfg;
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

const assertBundleWarnings = (label: string, bundle: CompiledBundle): void => {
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

const run = async (): Promise<void> => {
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
  const snapshot = readSnapshot(writeWorkspace(path.join(temp, 'workspace')));
  const hook = injectExportWarning();
  try {
    const cacheDir = path.join(temp, 'cache');
    const cold = await compileNodeBundle(snapshot, 'exportwarn-e2e', undefined, { cacheDir });
    assertBundleWarnings('cold', cold);
    assert.equal(hook.calls(), 2);
    const warm = await compileNodeBundle(snapshot, 'exportwarn-e2e', undefined, { cacheDir });
    assertBundleWarnings('warm', warm);
    assert.deepEqual(warm.catalog, cold.catalog);
    assert.equal(hook.calls(), 2, 'warm build served from disk cache');
  } finally {
    hook.restore();
  }
  console.log('exportwarn tests passed');
};

run()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
