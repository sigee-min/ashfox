import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  checkNodeSnapshot,
  compileNodeBundle,
  readSnapshot,
  type CompiledBundle,
} from '@ashfox/asset-build';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxSettingsOverride,
} from '@ashfox/engine-core/exports/nonWorld';
import { compileDirectoryWorkspace } from '@ashfox/engine-core/exports/world';
import { planWorkspaceExecution } from '../../src/node/entryPlan';
import { digest, json } from '../../src/shared/digest';
import { fixture } from './support/cachefixture';
import {
  exportSpec,
  pkgSpec,
  showcaseSource,
  withTempDir,
  workspaceConfig,
  writeWorkspace,
} from './support/workspace';

const TOOLCHAIN = 'cache-metadata-test:1';

const assertBundleParity = (actual: CompiledBundle, expected: CompiledBundle): void => {
  assert.equal(actual.bundleHash, expected.bundleHash);
  assert.equal(actual.artifacts.length, expected.artifacts.length);
  for (let i = 0; i < expected.artifacts.length; i += 1) {
    assert.equal(actual.artifacts[i]!.path, expected.artifacts[i]!.path);
    assert.equal(Buffer.compare(actual.artifacts[i]!.bytes, expected.artifacts[i]!.bytes), 0);
  }
};

const cacheFiles = (dir: string): string[] =>
  fs
    .readdirSync(dir)
    .filter((n) => /\.(bin|json)$/u.test(n))
    .sort()
    .map((n) => path.join(dir, n));

withTempDir('ashfox-cache-meta-', async (temp) => {
  const snapshot = fixture(path.join(temp, 'workspace'), 'build');
  const buildDir = path.join(temp, 'build-cache');
  const options = {
    cacheDir: buildDir,
    sdk: ['three'] as const,
    settings: { blocks: { tilePx: 16 as const } },
  };

  // 1. Cold build populates cache; warm build hits cache with identical bytes.
  const baseline = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  const files = cacheFiles(buildDir);
  assert.ok(files.length >= 6, `expected populated cache, got ${files.length}`);
  const warm = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  assertBundleParity(warm, baseline);

  // 2. Corrupted cache files fail closed and rebuild cleanly with full parity.
  for (const file of files)
    fs.writeFileSync(file, file.endsWith('.json') ? '{"corrupt":1}' : 'BAD');
  const recovered = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  assertBundleParity(recovered, baseline);

  // 3. Check snapshot cold/warm parity and corruption recovery.
  const checkSnap = fixture(path.join(temp, 'check'), 'check');
  const checkDir = path.join(temp, 'check-cache');
  const checkBase = await checkNodeSnapshot(checkSnap, undefined, { cacheDir: checkDir });
  assert.deepEqual(
    await checkNodeSnapshot(checkSnap, undefined, { cacheDir: checkDir }),
    checkBase,
  );
  for (const file of cacheFiles(checkDir)) fs.writeFileSync(file, '{"corrupt":1}');
  assert.deepEqual(
    await checkNodeSnapshot(checkSnap, undefined, { cacheDir: checkDir }),
    checkBase,
  );

  // 4. Cached planner tracks effective output-affecting overrides without stale hits or purging.
  const makeSnap = (
    sub: string,
    pkg: string,
    entry: string,
    source: string,
    wsSettings?: AshfoxSettingsOverride,
  ) =>
    readSnapshot(
      writeWorkspace(
        path.join(temp, sub),
        workspaceConfig(`id_${sub}`, [pkgSpec(pkg, `assets/${pkg}`, [entry])], {
          exports: [exportSpec(entry, pkg, entry, 'glb')],
          ...(wsSettings ? { settings: wsSettings } : {}),
        }),
        { [`assets/${pkg}/${entry}.ashfox`]: source },
      ),
    );
  const kilnSrc = showcaseSource('structures/kiln_hall.ashfox').replace(
    /  (?:import .* as quay;|place quay\.QuayBeacon .*})\n/g,
    '',
  );
  const structSnap = makeSnap('struct-id', 'structures', 'kiln_hall', kilnSrc);
  const planDir = path.join(temp, 'plan-cache');
  const fixedCache = { enabled: true, directory: planDir, fingerprint: 'fixed-fp' };
  const filesDigest = digest(
    json(structSnap.files.map((f) => [f.path, digest(f.source)] as const)),
  );
  // Seed an unrelated entry and a legacy config-only buildid entry; neither may be purged or hit.
  fs.mkdirSync(planDir, { recursive: true });
  const unrelatedPath = path.join(planDir, 'unrelated-keep.json');
  const legacyKey = `buildid-${digest(structSnap.configuration)}-${filesDigest}-${fixedCache.fingerprint}`;
  fs.writeFileSync(unrelatedPath, JSON.stringify({ keep: true }));
  fs.writeFileSync(
    path.join(planDir, `${legacyKey}.json`),
    JSON.stringify({
      sourceHash: `sha256:${'0'.repeat(64)}`,
      buildKey: `sha256:${'1'.repeat(64)}`,
    }),
  );
  const directStruct = (override?: AshfoxSettingsOverride) => {
    const res = compileDirectoryWorkspace(
      structSnap.configuration,
      structSnap.files,
      undefined,
      override,
    );
    assert.equal(res.ok, true);
    if (!res.ok) throw new Error('unreachable');
    return { sourceHash: res.sourceHash, buildKey: res.buildKey };
  };
  const planA1 = planWorkspaceExecution(structSnap, fixedCache, []);
  const planB = planWorkspaceExecution(structSnap, fixedCache, [], { blocks: { tilePx: 32 } });
  const planA2 = planWorkspaceExecution(structSnap, fixedCache, [], { blocks: { tilePx: 128 } });
  const planBEquiv = planWorkspaceExecution(structSnap, fixedCache, [], {
    blocks: { tilePx: 32, maxColors: DEFAULT_ASHFOX_SETTINGS.blocks.maxColors },
  });
  const dirA = directStruct();
  const dirB = directStruct({ blocks: { tilePx: 32 } });
  assert.deepEqual({ sourceHash: planA1.sourceHash, buildKey: planA1.buildKey }, dirA);
  assert.deepEqual({ sourceHash: planA2.sourceHash, buildKey: planA2.buildKey }, dirA);
  assert.deepEqual({ sourceHash: planB.sourceHash, buildKey: planB.buildKey }, dirB);
  assert.deepEqual({ sourceHash: planBEquiv.sourceHash, buildKey: planBEquiv.buildKey }, dirB);
  assert.notEqual(planB.buildKey, planA1.buildKey);
  assert.equal(planB.sourceHash, planA1.sourceHash);
  assert.deepEqual(JSON.parse(fs.readFileSync(unrelatedPath, 'utf8')), { keep: true });

  // Workspace vs caller precedence in the planner.
  const wsSnap = makeSnap('struct-ws', 'structures', 'kiln_hall', kilnSrc, {
    blocks: { tilePx: 32 },
  });
  const wsPlan = planWorkspaceExecution(wsSnap, fixedCache, []);
  const wsPlan64 = planWorkspaceExecution(wsSnap, fixedCache, [], { blocks: { tilePx: 64 } });
  const wsPlan128 = planWorkspaceExecution(wsSnap, fixedCache, [], { blocks: { tilePx: 128 } });
  assert.equal(wsPlan64.sourceHash, wsPlan.sourceHash);
  assert.equal(wsPlan128.sourceHash, wsPlan.sourceHash);
  assert.equal(new Set([wsPlan.buildKey, wsPlan64.buildKey, wsPlan128.buildKey]).size, 3);

  // Full bundle output differs for tilePx=128 vs 32 while sourceHash and structure lineage stay stable.
  const bundle128 = await compileNodeBundle(structSnap, TOOLCHAIN, undefined, {
    cacheDir: path.join(temp, 'struct-bundle-cache'),
    settings: { blocks: { tilePx: 128 } },
  });
  const bundle32 = await compileNodeBundle(structSnap, TOOLCHAIN, undefined, {
    cacheDir: path.join(temp, 'struct-bundle-cache'),
    settings: { blocks: { tilePx: 32 } },
  });
  assert.equal(bundle32.receipt.sourceHash, bundle128.receipt.sourceHash);
  assert.notEqual(bundle32.receipt.requestKey, bundle128.receipt.requestKey);
  assert.notEqual(bundle32.bundleHash, bundle128.bundleHash);
  const glb128 = bundle128.artifacts.find((a) => a.path.endsWith('.glb'))!;
  const glb32 = bundle32.artifacts.find((a) => a.path.endsWith('.glb'))!;
  assert.notEqual(Buffer.compare(glb32.bytes, glb128.bytes), 0);
  const lin128 = bundle128.artifacts.find((a) => a.path.endsWith('ashfox-lineage.json'))!;
  const lin32 = bundle32.artifacts.find((a) => a.path.endsWith('ashfox-lineage.json'))!;
  assert.ok(lin128 && lin32);
  assert.equal(JSON.parse(Buffer.from(lin128.bytes).toString('utf8')).revision, 'structure-1');
  assert.equal(JSON.parse(Buffer.from(lin32.bytes).toString('utf8')).revision, 'structure-1');

  // World with visible water: direct vs planned agreement across water, blocks, and audit overrides.
  const wetSnap = makeSnap(
    'world-id',
    'worlds',
    'wet_probe',
    `ashfox 1
world wet_probe {
  terrain { size = 64u; chunk_size = 64u; seed = 7; edge = ocean; hydrology { rivers = 1; lakes = true; } }
  region peak { landform = ridged_spire; at = (0, 0); radius = 24; elevation = 48; climate = tundra; blend = 6; }
  region basin { landform = continent; at = (0, 0); radius = 44; elevation = 4; climate = temperate; blend = 0; }
}`,
  );
  const directWet = (override?: AshfoxSettingsOverride) => {
    const res = compileDirectoryWorkspace(
      wetSnap.configuration,
      wetSnap.files,
      undefined,
      override,
    );
    assert.equal(res.ok, true);
    if (!res.ok) throw new Error('unreachable');
    return { sourceHash: res.sourceHash, buildKey: res.buildKey };
  };
  const wetCases: readonly (AshfoxSettingsOverride | undefined)[] = [
    undefined,
    { water: { clarity: 0.2 } },
    { water: { flowSpeed: 2 } },
    { blocks: { tilePx: 32 } },
    { audit: { maxConfettiRatio: 0 } },
  ];
  const wetKeys = wetCases.map((ov) => {
    const planned = planWorkspaceExecution(wetSnap, fixedCache, [], ov);
    const direct = directWet(ov);
    assert.deepEqual({ sourceHash: planned.sourceHash, buildKey: planned.buildKey }, direct);
    return planned.buildKey;
  });
  assert.equal(wetKeys[4], wetKeys[0]);
  assert.equal(new Set(wetKeys.slice(0, 4)).size, 4);

  console.log('disk-cache metadata: cold/warm parity, recovery and build identity ok');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
