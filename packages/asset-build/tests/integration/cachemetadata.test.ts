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
  type BuildFailure,
  type CompiledBundle,
} from '@ashfox/asset-build';
import { executeWorkerTask as executeModel } from '@ashfox/asset-build/entries/model';
import type { AshfoxSettingsOverride } from '@ashfox/engine-core/exports/nonWorld';
import { compileDirectoryWorkspace } from '@ashfox/engine-core/exports/workspace';
import {
  createDiskCache,
  pruneDiskCache,
  readCacheBinary,
  readCacheJson,
  writeCacheBinary,
  writeCacheJson,
} from '../../src/node/diskCache';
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
    .filter((n) => /\.ashfox-(bin|json)$/u.test(n))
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
  // The warm build is another checkout that names the same directory: paths are in no key.
  const bytes = () => files.map((file) => digest(fs.readFileSync(file)));
  const written = bytes();
  const other = fixture(path.join(temp, 'elsewhere', 'checkout'), 'build');
  process.env.ASHFOX_CACHE_DIR = buildDir;
  const env = { sdk: options.sdk, settings: options.settings };
  assertBundleParity(await compileNodeBundle(other, TOOLCHAIN, undefined, env), baseline);
  delete process.env.ASHFOX_CACHE_DIR;
  assert.deepEqual(cacheFiles(buildDir), files, 'a warm build in any checkout writes no entry');
  assert.deepEqual(bytes(), written);
  assert.equal(fs.existsSync(path.join(other.root, '.ashfox-cache')), false);
  // A workspace with other content, planned into the same directory, replaces no entry.
  const diverged = fixture(path.join(temp, 'diverged'), 'check');
  const divergedCache = createDiskCache(diverged.root, TOOLCHAIN, options);
  planWorkspaceExecution(diverged, divergedCache, [], options.settings);
  assert.deepEqual(bytes(), written, 'another workspace replaces no entry');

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

  // A second writer finishes the same entry while the first still holds its temporary file.
  {
    const shared = createDiskCache(temp, TOOLCHAIN, { cacheDir: path.join(temp, 'writers') });
    const blob = Buffer.alloc(8, 7);
    const read = () =>
      readCacheBinary(shared, 'entry', (meta): meta is string => typeof meta === 'string')?.meta;
    let between: string | undefined;
    const interrupted = {
      path: 'blob',
      byteLength: blob.byteLength,
      get bytes() {
        writeCacheBinary(shared, 'entry', 'second writer', [blob]);
        between = read();
        return blob;
      },
    };
    writeCacheBinary(shared, 'entry', 'first', [interrupted]);
    assert.deepEqual([between, read()], ['second writer', 'first']);

    // With a budget of nothing, of the entries from before this build only the two it hits stay.
    writeCacheJson(shared, 'facts', {});
    writeCacheJson(shared, 'idle', {});
    writeCacheBinary(shared, 'unused', '', [blob]);
    const earlier = new Date(shared.since - 10_000);
    for (const name of fs.readdirSync(shared.directory))
      fs.utimesSync(path.join(shared.directory, name), earlier, earlier);
    read();
    readCacheJson(shared, 'facts', (value): value is object => !!value);
    const [notes, live, dead] = ['notes.json', '.ashfox-tmp-1-a.part', '.ashfox-tmp-1-b.part'];
    for (const name of [notes, live, dead])
      fs.writeFileSync(path.join(shared.directory, name!), '{}');
    fs.utimesSync(path.join(shared.directory, dead!), 0, 0);
    process.env.ASHFOX_CACHE_BUDGET_MB = '0';
    const { write } = process.stderr;
    let told = '';
    process.stderr.write = (chunk) => !!(told += chunk);
    try {
      pruneDiskCache(shared);
    } finally {
      process.stderr.write = write;
      delete process.env.ASHFOX_CACHE_BUDGET_MB;
    }
    assert.match(told, /^ashfox: .*over the budget of 0 MB;.*\n$/u);
    assert.deepEqual(fs.readdirSync(shared.directory).sort(), [
      live,
      'entry.ashfox-bin',
      'facts.ashfox-json',
      notes,
    ]);

    process.env.ASHFOX_CACHE_DIR = 'relative';
    assert.throws(() => createDiskCache(temp, TOOLCHAIN), { code: 'cache.directory' });
    assert.equal(createDiskCache(temp, TOOLCHAIN, { noCache: true }).enabled, false);
    delete process.env.ASHFOX_CACHE_DIR;
  }

  // 2. Corrupted cache files fail closed and rebuild cleanly with full parity.
  for (const file of files)
    fs.writeFileSync(file, file.endsWith('.ashfox-json') ? '{"corrupt":1}' : 'BAD');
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
  const fixedCache = { enabled: true, directory: planDir, since: 0, fingerprint: 'fixed-fp' };
  const filesDigest = digest(
    json(structSnap.files.map((f) => [f.path, digest(f.source)] as const)),
  );
  // Seed an unrelated entry and a legacy config-only buildid entry; neither may be purged or hit.
  fs.mkdirSync(planDir, { recursive: true });
  const unrelatedPath = path.join(planDir, 'unrelated-keep.json');
  const legacyKey = `buildid-${digest(structSnap.configuration)}-${filesDigest}-${fixedCache.fingerprint}`;
  fs.writeFileSync(unrelatedPath, JSON.stringify({ keep: true }));
  fs.writeFileSync(
    path.join(planDir, `${legacyKey}.ashfox-json`),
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

  // One guard decides: no cache, cold, warm, damaged and earlier entries give the same answer.
  const lone = (id: string) => `volume ${id} : std.hitbox { from = (0u,0u,0u); to = (1u,1u,1u); }`;
  const owned = `component Hull { ${lone('a')} } room hall { ${lone('b')} }`;
  const unbound = 'hooks.unbound-volume';
  const schema = 'schema Idle : anchor { field label : string; }';
  for (const [own, parts, codes] of [
    [schema, lone('b') + lone('a'), ['hooks.inline-schema-forbidden', unbound, unbound]],
    ['', owned + schema, []],
    ['', lone('a'), [unbound]],
    ['', owned, []],
  ] as const) {
    const pkg = pkgSpec(
      'worlds',
      'assets/worlds',
      ['mist'],
      [{ subpath: './parts', path: 'parts.ashfox' }],
    );
    const config = writeWorkspace(path.join(temp, 'verdict'), workspaceConfig('verdict', [pkg]), {
      'assets/worlds/mist.ashfox': `ashfox 1 world mist { import "./parts.ashfox" as parts; ${own}
        seed = 5; block = 1m; eye_above = 32m; travel = (64m, 64m); projection_scale = 107;
        terrain ground { preset = parts.land; size = (64m, 64m); }
        preview gate { at = (20m, 20m, 20m); target = (0m, 8m, 0m); } }`,
      'assets/worlds/parts.ashfox': `ashfox 1 module parts {
        import "std/world/surface/terrain" as ground; ${parts}
        export terrain land { base = 7m; relief = 2m; sea = 0m; top = ground.GrassTopSurface; } }`,
    });
    const snap = readSnapshot(config);
    const verdict = async (run: () => unknown) => {
      try {
        await run();
        return [];
      } catch (error) {
        return (error as BuildFailure).diagnostics ?? [];
      }
    };
    const expected = await verdict(() => checkNodeSnapshot(snap, undefined, { noCache: true }));
    assert.deepEqual(
      expected.map((d) => d.code),
      codes,
    );
    assert.ok(expected.every((d) => d.location?.span));
    const cached = { cacheDir: path.join(temp, 'verdict-cache') };
    for (let run = 0; run < 2; run += 1)
      assert.deepEqual(await verdict(() => checkNodeSnapshot(snap, undefined, cached)), expected);
    const set = digest(json(snap.files.map((f) => [f.path, digest(f.source)] as const)));
    for (const [version, entry] of [
      ['mod-v4', '{"ok":true}'],
      ['mod-v5', '{"ok":false}'],
      ['mod-v5', 'BAD'],
    ]) {
      fs.writeFileSync(path.join(planDir, `${version}-${set}-fixed-fp.ashfox-json`), entry!);
      assert.deepEqual(await verdict(() => planWorkspaceExecution(snap, fixedCache)), expected);
    }
  }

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
