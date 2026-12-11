'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BuildFailure,
  compileNodeBundle,
  readSnapshot,
  type CompiledBundle,
} from '@ashfox/asset-build';
import {
  canonicalJsonString,
  exportStructureGltfResolved,
  type ExportBundle,
} from '@ashfox/engine-core';
import { compileDirectoryWorkspace } from '../../../../packages/engine-core/tests/support/camera';
import * as deliveryContract from '../../../../packages/asset-build/src/bundle/delivery/contract';
import { structureDeliveryStrategy } from '../../../../packages/asset-build/src/bundle/delivery/structure';
import {
  readCachedBuildEntry,
  writeCachedBuildEntry,
  type ResolvedBuildEntry,
} from '../../../../packages/asset-build/src/node/bundleCache';
import { loadDomainBuildExecutor } from '../../../../packages/asset-build/src/node/domainEntries';
import { createDiskCache } from '../../../../packages/asset-build/src/node/diskCache';
import { planWorkspaceExecution } from '../../../../packages/asset-build/src/node/entryPlan';
import { resolveUncachedOtherBuilds } from '../../../../packages/asset-build/src/node/entryBuild';
import { entrySelectorKey } from '../../../../packages/asset-build/src/node/planLayout';
import { createWorkerPool } from '../../../../packages/asset-build/src/node/workerPool';
import { verifyCatalogAsset } from '../../../../packages/asset-build/src/node/verifyAssets';
import { executeWorkerTask } from '../../../../packages/asset-build/src/node/workerTask';

// Regression (#R2-21): export validation findings become build warnings and survive the disk cache.
// Sequential builds keep the planned path in-process, so the delivery hook below reaches it.
process.env.ASHFOX_JOBS = '1';
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-exportwarn-')));

const CRATE_SOURCE = `ashfox 1
model crate {
  settings { density = 16; forward = north; profile = prop; }
  rig contract R {
    joint root { parent = none; role = root; channels = rotation; }
    anchor weapon_tip { joint = root; offset = (0u, 8u, 0u); }
  }
  skeleton S implements R { bind root { parent_origin = (0u, 0u, 0u); } }
  skeleton = S;
  motions = [];
  surface contract SC {
    chart blade box { coverage = opaque; }
    chart guard box { coverage = opaque; }
    chart grip box { coverage = opaque; }
    material = opaque;
  }
  surface surf: SC {
    material = opaque;
    texture atlas {
      density = 2; background = void; background_alpha = 255;
      palette { void = #282c34; tone = (#3c4252, #6f7991, #abb6cf); trim = (#7d6535, #bfa15a, #e8cc84); }
      chart blade box { fill = tone; grain = brushed; pattern gradient { to = trim; axis = y; space = model; soft = 0.4; } pattern border { paint = trim; width = 1px; edges = bottom; } pattern ao { strength = 0.22; radius = 0.5u; } }
      chart guard box { fill = trim; grain = brushed; pattern border { paint = tone; width = 1px; edges = bottom; } pattern ao { strength = 0.22; radius = 0.5u; } }
      chart grip box { fill = tone; grain = brushed; pattern border { paint = trim; width = 1px; edges = bottom; } pattern ao { strength = 0.22; radius = 0.5u; } }
      grain soft { seed = 11; }
      tone painterly;
    }
  }
  component Body {
    requires rig s: R; requires surface u: SC;
    bind bone root to s.root;
    geometry {
      bone root {
        cube blade { origin = (-2u, 4u, -2u); size = (4u, 8u, 4u); surface = u.blade; }
        cube guard { origin = (-4u, 3u, -2u); size = (8u, 1u, 4u); rotation = (0deg, 22.5deg, 0deg); surface = u.guard; }
        cube grip { origin = (-1u, 0u, -1u); size = (2u, 3u, 2u); surface = u.grip; }
      }
    }
  }
  use Body as main { s = R; u = surf; }
}`;

const HUT_SOURCE = `ashfox 1
structure hut {
  density = 2; seed = 1; size = (3b, 2b, 3b); data_version = 3955;
  palette { stone = "minecraft:stone"; }
  box { from = (0b, 0b, 0b); to = (2b, 0b, 2b); block = stone; }
  anchor entry : std.entry { at = (1b, 1b, 1b); facing = south; }
}`;

const writeWorkspace = (dir: string): string => {
  fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets/structures'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'assets/models/crate.ashfox'), CRATE_SOURCE);
  fs.writeFileSync(path.join(dir, 'assets/structures/hut.ashfox'), HUT_SOURCE);
  const entries = [
    { name: 'crate', path: 'models/crate.ashfox' },
    { name: 'hut', path: 'structures/hut.ashfox' },
  ];
  const cfg = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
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

// Real sources cannot pass the quality gates while carrying a non-error export finding, so the
// delivery seam injects one into every export bundle; everything above it runs unmodified.
const injectExportWarning = (): { readonly calls: () => number; readonly restore: () => void } => {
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
  // The minimal structure fixture is below the structure quality floor; this test is about warnings.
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

const expectedWarnings = ['crate', 'hut'].map((name) => ({
  severity: 'warning',
  code: 'cube.fully_occluded',
  message: `Export "${name}" (scene.nodes.core.bounds): injected`,
  hint: 'Delete the hidden cube.',
}));

const assertWarnings = (label: string, bundle: CompiledBundle): void => {
  const warnings = bundle.warnings ?? [];
  assert.deepEqual(
    warnings.filter((w) => w.code === 'cube.fully_occluded'),
    expectedWarnings,
    label,
  );
  assert.equal(
    warnings.filter((w) => w.code === 'quality.performance').length,
    0,
    `${label}: quality.performance warning downgrade is retired`,
  );
};

const assertDeliveredBundle = (
  bundle: ExportBundle,
  actual: deliveryContract.DeliveryArtifacts,
  name: string,
  extractLineage: boolean,
  hooksBytes: Uint8Array,
): void => {
  const expectedPaths: string[] = [];
  for (const file of bundle.files) {
    if (file.kind === 'blob-copy') assert.fail(`Unresolved export: ${file.path}`);
    if (extractLineage && file.path === 'ashfox-lineage.json') {
      assert.equal(file.kind, 'json');
      assert.deepEqual(actual.lineageTemplate, JSON.parse(file.text));
      continue;
    }
    expectedPaths.push(file.path);
    const bytes = file.kind === 'binary' ? file.data : Buffer.from(file.text + '\n');
    const artifact = actual.files.find((f) => f.path === file.path);
    assert.ok(artifact, file.path);
    assert.equal(Buffer.compare(artifact.bytes, bytes), 0, file.path);
  }
  assert.ok(expectedPaths.includes(`${name}.structure.json`), 'engine supplies the sidecar');
  const hooksPath = `${name}.hooks.json`;
  const hooks = actual.files.find((f) => f.path === hooksPath);
  assert.ok(hooks);
  assert.equal(Buffer.compare(hooks.bytes, hooksBytes), 0);
  assert.deepEqual(
    actual.files.map((f) => f.path),
    [...expectedPaths, hooksPath],
  );
  if (!extractLineage) assert.equal(actual.lineageTemplate, undefined);
};

const assertMissingSidecar = async (
  product: deliveryContract.NonWorldProductByKind['structure'],
  name: string,
  context: deliveryContract.DeliveryCompileContext,
): Promise<void> => {
  const metaPath = `${name}.structure.json`;
  // Simulate an exporter omitting the required sidecar before collection.
  const mutable = deliveryContract as {
    collectBundleArtifacts: typeof deliveryContract.collectBundleArtifacts;
  };
  const collect = mutable.collectBundleArtifacts;
  let calls = 0;
  mutable.collectBundleArtifacts = (bundle, ...args) => {
    calls += 1;
    const files = bundle.files.flatMap((file) =>
      file.path !== metaPath
        ? [file]
        : context.extractLineage
          ? [{ ...file, path: 'other.structure.json' }]
          : [],
    );
    return collect({ ...bundle, files }, ...args);
  };
  try {
    await assert.rejects(
      async () =>
        structureDeliveryStrategy.compileArtifacts({ name, format: 'glb' }, product, context),
      (error: unknown) =>
        error instanceof BuildFailure &&
        error.code === 'export.missing' &&
        error.message.includes(metaPath),
    );
    assert.equal(calls, 1);
  } finally {
    mutable.collectBundleArtifacts = collect;
  }
};

const assertStructureDelivery = async (
  snapshot: ReturnType<typeof readSnapshot>,
): Promise<void> => {
  const compiled = compileDirectoryWorkspace(snapshot.configuration, snapshot.files);
  if (!compiled.ok) assert.fail(JSON.stringify(compiled.diagnostics));
  const product = compiled.products.find((p) => p.kind === 'structure');
  assert.ok(product?.kind === 'structure');
  assert.ok(product.structure.hooks?.anchors.length);
  const hooksBytes = Buffer.from(canonicalJsonString(product.structure.hooks) + '\n');
  for (const [name, extractLineage] of [
    ['hut', false],
    ['renamed_hut', true],
  ] as const) {
    const context = { buildKey: 'structure-sidecar-test', extractLineage };
    const bundle = await exportStructureGltfResolved(
      product.structure,
      name,
      {
        packageName: product.entry.packageName,
        entryName: product.entry.entryName,
        path: product.sourcePath,
        closureHash: product.closureHash,
      },
      { camera: product.camera },
    );
    const glb = await structureDeliveryStrategy.compileArtifacts(
      { name, format: 'glb' },
      product,
      context,
    );
    assertDeliveredBundle(bundle, glb, name, extractLineage, hooksBytes);
    await assertMissingSidecar(product, name, context);

    // Java NBT does not require a GLB manifest and keeps its hooks sidecar.
    const nbt = await structureDeliveryStrategy.compileArtifacts(
      { name, format: 'java_structure' },
      product,
      context,
    );
    assert.deepEqual(
      nbt.files.map((f) => f.path),
      [`${name}.nbt`, `${name}.hooks.json`],
    );
    assert.equal(Buffer.compare(nbt.files[0]!.bytes, product.structure.nbt), 0);
    assert.equal(Buffer.compare(nbt.files[1]!.bytes, hooksBytes), 0);
    assert.equal(nbt.lineageTemplate, undefined);
  }
};

const assertCatalogRoundTrip = (bundle: CompiledBundle): void => {
  const assets = bundle.catalog.assets;
  assert.deepEqual(assets.map((asset) => asset.kind).sort(), ['model', 'structure']);
  const files = new Map(bundle.receipt.files.map((file) => [file.path, file]));
  for (const asset of assets) {
    const verified = verifyCatalogAsset(temp, asset, files, new Set(), [], new Map());
    assert.deepEqual(verified, asset);
    if (asset.kind === 'structure') {
      assert.ok(asset.metadata.performance, 'GLB catalog metadata carries target performance');
      assert.equal(asset.metadata.zoneCount, 0);
      assert.equal(asset.metadata.lightCount, 0);
      assert.equal(asset.metadata.interactableCount, 0);
    }
  }
};

const runEndToEnd = async (snapshot: ReturnType<typeof readSnapshot>): Promise<void> => {
  await assertStructureDelivery(snapshot);
  const hook = injectExportWarning();
  try {
    // Planned path, cold: model and structure worker tasks carry diagnostics into the cache.
    const cacheDir = path.join(temp, 'cache');
    const cold = await compileNodeBundle(snapshot, 'exportwarn-e2e', undefined, { cacheDir });
    assertWarnings('cold compileNodeBundle', cold);
    assertCatalogRoundTrip(cold);
    assert.equal(hook.calls(), 2, 'cold build must deliver both targets');

    // Planned path, warm: no delivery runs, warnings come back from the disk cache.
    const warm = await compileNodeBundle(snapshot, 'exportwarn-e2e', undefined, { cacheDir });
    assertWarnings('warm compileNodeBundle', warm);
    assertCatalogRoundTrip(warm);
    assert.deepEqual(warm.catalog, cold.catalog);
    assert.equal(hook.calls(), 2, 'warm build must be served from the cache');
  } finally {
    hook.restore();
  }
};

// Use the real model worker record: model caches require package interfaces, cue
// summaries and export lineage in addition to the target diagnostics under test.
const assertWarningCacheRoundTrip = async (
  snapshot: ReturnType<typeof readSnapshot>,
  diagnostics: deliveryContract.DeliveryArtifacts['diagnostics'],
): Promise<void> => {
  const cache = createDiskCache(temp, 'exportwarn-test');
  const plan = planWorkspaceExecution(snapshot, cache);
  const entry = plan.entries.find((item) => item.kind === 'model');
  assert.ok(entry);
  const targets = [{ name: 'crate', format: 'glb' as const, directory: 'dist/crate' }];
  const reply = await executeWorkerTask({
    kind: 'build-model',
    configuration: entry.subConfigJson,
    files: entry.files,
    targets,
  });
  assert.ok(reply.kind === 'build-entry' && reply.productKind === 'model');
  const resolved: ResolvedBuildEntry = {
    entry,
    state: 'built',
    productKind: reply.productKind,
    metadata: reply.metadata,
    pkgInterfaces: reply.pkgInterfaces,
    cueSummary: reply.cueSummary,
    targets: reply.targets.map((target) => ({ ...target, diagnostics })),
  };
  // A warm cache hit must report the same warnings as the cold build that wrote it.
  writeCachedBuildEntry(resolved, targets, cache);
  const hit = readCachedBuildEntry(entry, targets, cache);
  assert.ok(hit?.state === 'built', 'cache hit expected');
  assert.deepEqual(hit.targets[0]!.diagnostics, diagnostics);
};

const assertCheckOnlyRoundTrip = async (
  snapshot: ReturnType<typeof readSnapshot>,
): Promise<void> => {
  const cache = createDiskCache(path.join(temp, 'check-only'), 'catalog-meta');
  const plan = planWorkspaceExecution(snapshot, cache);
  const resolved = new Map<string, ResolvedBuildEntry>();
  const executor = loadDomainBuildExecutor(plan.entries.map((entry) => entry.kind));
  const pool = createWorkerPool(executor.workerModulePath, plan.entries.length);
  try {
    await resolveUncachedOtherBuilds(plan.entries, new Map(), cache, resolved, pool, executor);
    assert.deepEqual(plan.entries.map((entry) => entry.kind).sort(), ['model', 'structure']);
    for (const entry of plan.entries) {
      const cold = resolved.get(entrySelectorKey(entry.entry));
      const warm = readCachedBuildEntry(entry, [], cache);
      for (const result of [cold, warm]) {
        assert.ok(result?.state === 'checked');
        assert.equal(result.productKind, entry.kind);
        assert.equal(Object.hasOwn(result, 'metadata'), false);
        assert.equal(Object.hasOwn(result, 'targets'), false);
      }
      assert.deepEqual(warm?.pkgInterfaces, cold?.pkgInterfaces);
      assert.deepEqual(warm?.cueSummary, cold?.cueSummary);
    }
  } finally {
    await pool.close();
  }
};

const run = async (): Promise<void> => {
  const finding = (severity: 'error' | 'warning' | 'info', code: string, fix?: string) => ({
    code,
    severity,
    message: `${code} message`,
    path: 'scene.nodes.core.bounds',
    ...(fix ? { fix } : {}),
  });
  const collected = deliveryContract.collectBundleArtifacts(
    {
      files: [],
      findings: [
        finding('warning', 'cube.fully_occluded', 'Delete the hidden cube.'),
        finding('info', 'format.texture_missing'),
        finding('error', 'cube.invalid_bounds'),
      ],
    } as unknown as Parameters<typeof deliveryContract.collectBundleArtifacts>[0],
    false,
    'crate',
  );
  assert.deepEqual(collected.diagnostics, [
    {
      severity: 'warning',
      code: 'cube.fully_occluded',
      message: 'Export "crate" (scene.nodes.core.bounds): cube.fully_occluded message',
      hint: 'Delete the hidden cube.',
    },
    {
      severity: 'warning',
      code: 'format.texture_missing',
      message: 'Export "crate" (scene.nodes.core.bounds): format.texture_missing message',
    },
  ]);
  const clean = deliveryContract.collectBundleArtifacts(
    { files: [], findings: [] } as unknown as Parameters<
      typeof deliveryContract.collectBundleArtifacts
    >[0],
    false,
    'crate',
  );
  assert.equal(clean.diagnostics, undefined);

  const snapshot = readSnapshot(writeWorkspace(path.join(temp, 'workspace')));
  await assertWarningCacheRoundTrip(snapshot, collected.diagnostics);
  await assertCheckOnlyRoundTrip(snapshot);
  await runEndToEnd(snapshot);
  console.log('exportwarn tests passed');
};

run()
  .finally(() => fs.rmSync(temp, { recursive: true, force: true }))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
