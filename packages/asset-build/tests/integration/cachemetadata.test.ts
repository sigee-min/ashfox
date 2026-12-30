import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  checkNodeSnapshot,
  compileNodeBundle,
  executeWorkerTask,
  readSnapshot,
  publishBundle,
  verifyCurrent,
  withOutputLocks,
  type CompiledBundle,
} from '@ashfox/asset-build';
import { executeWorkerTask as executeModel } from '@ashfox/asset-build/entries/model';
import type { AshfoxSettingsOverride } from '@ashfox/engine-core/exports/nonWorld';
import { compileDirectoryWorkspace } from '@ashfox/engine-core/exports/workspace';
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
  for (const payload of ['null', '{}', '{"kind":"constructor"}', '{"kind":"unknown"}']) {
    await assert.rejects(executeWorkerTask(JSON.parse(payload)), { code: 'build.worker' });
  }
  await assert.rejects(
    executeModel({
      kind: 'build-sound',
      entryPath: 'ignored',
      auditTarget: null,
      resolvedRecipe: {},
    }),
    { code: 'build.worker' },
  );
  const snapshot = fixture(path.join(temp, 'workspace'), 'build');
  const buildDir = path.join(temp, 'build-cache');
  const options = {
    cacheDir: buildDir,
    sdk: ['three'] as const,
    settings: { blocks: { maxColors: 2 } },
  };

  // 1. Cold build populates cache; warm build hits cache with identical bytes.
  const baseline = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  const files = cacheFiles(buildDir);
  assert.ok(files.length >= 6, `expected populated cache, got ${files.length}`);
  const warm = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, options);
  assertBundleParity(warm, baseline);

  const output = path.join(snapshot.root, snapshot.config.build.directory);
  await withOutputLocks(snapshot, async () => {
    let tile: CompiledBundle['artifacts'][number] | undefined;
    const publish = (fault?: string) =>
      publishBundle(snapshot, async (stage) => {
        const bundle = await compileNodeBundle(snapshot, TOOLCHAIN, undefined, {
          ...options,
          stage,
        });
        tile = bundle.artifacts.find((file) => file.path.includes('/regions/'));
        assert.ok(tile?.bytes.length);
        if (fault === 'read') fs.renameSync(stage.root, stage.root + '-gone');
        if (fault === 'install')
          fs.writeFileSync(path.join(output, `.current-${process.pid}.json`), '');
        return bundle;
      });
    assert.equal((await publish()).bundleHash, baseline.bundleHash);
    assert.throws(() => tile!.bytes, { code: 'ENOENT' });
    const before = fs.readdirSync(output);
    for (const [fault, code] of [
      ['read', 'ENOENT'],
      ['install', 'EEXIST'],
    ] as const) {
      await assert.rejects(publish(fault), { code });
      assert.deepEqual(fs.readdirSync(output), before);
      assert.equal(verifyCurrent(output).bundleHash, baseline.bundleHash);
    }
  });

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

  const pair = workspaceConfig('pair', [pkgSpec('homes', 'assets/structures', ['a', 'b'])]);
  const house = (id: string, x: number) => `ashfox 1 structure ${id} {
    size = (8b,5b,3b); enclosure = open;
    box { from = (0b,0b,0b); to = (7b,0b,2b); block = oak_planks; }
    anchor ${id}_gate : std.entry { at = (0b,1b,1b); normal = west; }
    anchor ${id}_road : std.road { at = (${x}b,1b,1b); normal = east; } }`;
  for (const x of [6, 7, 5]) {
    const config = writeWorkspace(path.join(temp, 'pair'), pair, {
      'assets/structures/a.ashfox': house('a', 7),
      'assets/structures/b.ashfox': house('b', x),
    });
    const snap = readSnapshot(config);
    for (const opts of [{ noCache: true }, { cacheDir: checkDir }, { cacheDir: checkDir }]) {
      const check = checkNodeSnapshot(snap, undefined, opts);
      if (x === 7) await assert.rejects(check, { code: 'modular.duplicate-boilerplate' });
      else assert.equal((await check).products.length, 2);
    }
  }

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
  const planB = planWorkspaceExecution(structSnap, fixedCache, [], { blocks: { maxColors: 4 } });
  const planA2 = planWorkspaceExecution(structSnap, fixedCache, [], { blocks: { maxColors: 6 } });
  const dirA = directStruct();
  const dirB = directStruct({ blocks: { maxColors: 4 } });
  assert.deepEqual({ sourceHash: planA1.sourceHash, buildKey: planA1.buildKey }, dirA);
  assert.deepEqual({ sourceHash: planA2.sourceHash, buildKey: planA2.buildKey }, dirA);
  assert.deepEqual({ sourceHash: planB.sourceHash, buildKey: planB.buildKey }, dirB);
  assert.notEqual(planB.buildKey, planA1.buildKey);
  assert.equal(planB.sourceHash, planA1.sourceHash);
  assert.deepEqual(JSON.parse(fs.readFileSync(unrelatedPath, 'utf8')), { keep: true });

  // Workspace vs caller precedence in the planner.
  const wsSnap = makeSnap('struct-ws', 'structures', 'kiln_hall', kilnSrc, {
    blocks: { maxColors: 4 },
  });
  const wsPlan = planWorkspaceExecution(wsSnap, fixedCache, []);
  const wsPlan3 = planWorkspaceExecution(wsSnap, fixedCache, [], { blocks: { maxColors: 3 } });
  const wsPlan6 = planWorkspaceExecution(wsSnap, fixedCache, [], { blocks: { maxColors: 6 } });
  assert.equal(wsPlan3.sourceHash, wsPlan.sourceHash);
  assert.equal(wsPlan6.sourceHash, wsPlan.sourceHash);
  assert.equal(new Set([wsPlan.buildKey, wsPlan3.buildKey, wsPlan6.buildKey]).size, 3);

  // Full bundle output differs for maxColors=6 vs 4 on one shared cache while sourceHash and structure lineage stay stable.
  const bundle6 = await compileNodeBundle(structSnap, TOOLCHAIN, undefined, {
    cacheDir: path.join(temp, 'struct-bundle-cache'),
    settings: { blocks: { maxColors: 6 } },
  });
  const bundle4 = await compileNodeBundle(structSnap, TOOLCHAIN, undefined, {
    cacheDir: path.join(temp, 'struct-bundle-cache'),
    settings: { blocks: { maxColors: 4 } },
  });
  assert.equal(bundle4.receipt.sourceHash, bundle6.receipt.sourceHash);
  assert.notEqual(bundle4.receipt.requestKey, bundle6.receipt.requestKey);
  assert.notEqual(bundle4.bundleHash, bundle6.bundleHash);
  const glb6 = bundle6.artifacts.find((a) => a.path.endsWith('.glb'))!;
  const glb4 = bundle4.artifacts.find((a) => a.path.endsWith('.glb'))!;
  assert.notEqual(Buffer.compare(glb4.bytes, glb6.bytes), 0);
  const lin6 = bundle6.artifacts.find((a) => a.path.endsWith('ashfox-lineage.json'))!;
  const lin4 = bundle4.artifacts.find((a) => a.path.endsWith('ashfox-lineage.json'))!;
  assert.ok(lin6 && lin4);
  assert.equal(JSON.parse(Buffer.from(lin6.bytes).toString('utf8')).revision, 'structure-1');
  assert.equal(JSON.parse(Buffer.from(lin4.bytes).toString('utf8')).revision, 'structure-1');

  // Equal imports resolve beside their owner. Editing one leaf must only change its own GLB.
  const ids = ['firefly_spiral', 'sand_eddy'];
  const root = path.join(temp, 'effects');
  const sources: Record<string, string> = {};
  for (const id of ids) {
    sources[`assets/vfx/${id}.ashfox`] = showcaseSource(`vfx/${id}.ashfox`)
      .replace(`vfx ${id} {`, `$& import "studio/${id}/style" as kit;`)
      .replace(/texture \w+ \{[^}]*\}/, 'texture kit.paint {}');
    sources[`library/paint/${id}/style.ashfox`] =
      'ashfox 1 module style { import "./leaf.ashfox" as m; export resource paint : m.ink {} }';
    sources[`library/paint/${id}/leaf.ashfox`] =
      `ashfox 1 module leaf { export resource ink : texture { color = ${id === ids[0] ? 'core' : 'mid'}; alpha = 1; } }`;
  }
  const exports = ids.map((id) => exportSpec(id, 'vfx', id, 'glb'));
  const paint = pkgSpec(
    'paint',
    'library/paint',
    [],
    ids.flatMap((id) =>
      ['style', 'leaf'].map((file) => ({
        subpath: './' + id + '/' + file,
        path: id + '/' + file + '.ashfox',
      })),
    ),
  );
  const cfg = workspaceConfig('effects', [pkgSpec('vfx', 'assets/vfx', ids), paint], {
    exports,
    include: ['**/*.ashfox'],
    libraries: [{ name: 'std' }, { name: 'paint', as: 'studio' }],
  });
  const config = writeWorkspace(root, cfg, sources);
  const build = () => compileNodeBundle(readSnapshot(config), TOOLCHAIN);
  const before = await build();
  assertBundleParity(await build(), before);
  const leaf = 'library/paint/sand_eddy/leaf.ashfox';
  fs.writeFileSync(path.join(root, leaf), sources[leaf]!.replace('mid', 'core'));
  const after = await build();
  for (const id of ids) {
    const bytes = (bundle: CompiledBundle) =>
      bundle.artifacts.find((a) => a.path.endsWith('/' + id + '.glb'))!.bytes;
    assert.equal(Buffer.compare(bytes(before), bytes(after)) === 0, id === ids[0]);
  }

  console.log('disk-cache metadata: cold/warm parity, recovery and build identity ok');
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
