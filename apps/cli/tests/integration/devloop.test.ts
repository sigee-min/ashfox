import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { mock } from 'node:test';
import { BuildFailure, readSnapshot } from '@ashfox/asset-build';
import { createEntryIntent } from '@ashfox/render-core';
import { createDevEvaluator } from '../../src/dev/evaluate';
import { listDevEntries, narrowToDevEntry } from '../../src/dev/select';
import { startDevSession } from '../../src/dev/watch';
import {
  bumpHexColor,
  editSource,
  readDevState,
  replaceText,
  waitForRevision,
  withDevSession,
  type DevSession,
  type DevState,
} from './support/dev';
import {
  CLI_BIN,
  REPO_ROOT,
  pkgSpec,
  showcaseSource,
  withTempDir,
  writeWorkspace,
} from './support/observecheck';

const writeLoopWorkspace = (dir: string): { config: string; sprite: string; vfx: string } => {
  const spriteRel = 'assets/sprites/seed_pouch.ashfox';
  const vfxRel = 'assets/vfx/prismatic_ripple.ashfox';
  const config = writeWorkspace(dir, {
    name: 'devloop',
    packages: [
      pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['seed_pouch'] }),
      pkgSpec({ name: 'vfx', root: 'assets/vfx', entries: ['prismatic_ripple'] }),
    ],
    exports: [
      {
        name: 'seed_pouch',
        entry: { packageName: 'sprites', entryName: 'seed_pouch' },
        format: 'png',
        directory: 'dist/sprites/seed_pouch',
      },
    ],
    files: {
      [spriteRel]: showcaseSource('sprites/seed_pouch.ashfox')
        .replace('sprite seed_pouch {', '$&\n  import "std/sprite/item/resource" as resource;')
        .replace('material = tint_c;', 'material = resource.gold_ingot;'),
      [vfxRel]: showcaseSource('vfx/prismatic_ripple.ashfox')
        .replace('vfx prismatic_ripple {', '$&\n  import "std/vfx/element/arcane" as arcane;')
        .replace(/palette \{.*\}/, 'palette = arcane.RuneCyan;'),
    },
  });
  return { config, sprite: path.join(dir, spriteRel), vfx: path.join(dir, vfxRel) };
};

const latestUrl = async (url: string): Promise<string> =>
  ((await (await fetch(`${url}/events/latest.json`)).json()) as { url: string }).url;

const entryRecords = (dir: string): Map<string, number> =>
  new Map(
    fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.bin'))
      .map((name) => [name, fs.statSync(path.join(dir, name)).ino]),
  );

const verifyRebuild = async ({ url, stats }: DevSession, sprite: string, state: DevState) => {
  const count = stats().bundleCompiles;
  editSource(sprite, bumpHexColor);
  const rebuilt = await waitForRevision(url, state.revision, () => stats().bundleCompiles > count);
  assert.equal(rebuilt.ok, true);
};

const verifyDirectoryRemoval = async (session: DevSession, sprite: string): Promise<void> => {
  const { url } = session;
  const parent = path.dirname(sprite);
  const ephemeral = path.join(parent, 'ephemeral');
  const state = await readDevState(url);
  const readDir = fs.readdirSync;
  let removed = false;
  const read = mock.method(
    fs,
    'readdirSync',
    (dir: fs.PathLike, options: { withFileTypes: true }) => {
      const entries = readDir(dir, options);
      if (dir === parent && !removed) {
        assert.ok(entries.some((entry) => entry.name === 'ephemeral'));
        fs.rmdirSync(ephemeral);
        removed = true;
      }
      return entries;
    },
  );
  let revision: DevState;
  try {
    fs.mkdirSync(ephemeral);
    revision = await waitForRevision(url, state.revision);
    assert.ok(removed, 'the scan must enumerate the child before it disappears');
    assert.equal(revision.ok, true);
  } finally {
    read.mock.restore();
  }
  await verifyRebuild(session, sprite, revision);
};

const verifyDirectoryReplacedWithFile = async (
  session: DevSession,
  sprite: string,
): Promise<void> => {
  const { url } = session;
  const parent = path.dirname(sprite);
  const replaced = path.join(parent, 'replaced');
  const child = path.join(replaced, 'child');
  const state = await readDevState(url);
  const readDir = fs.readdirSync;
  let swappedOnRead = false;
  let swappedOnAttach = false;
  const read = mock.method(
    fs,
    'readdirSync',
    (dir: fs.PathLike, options: { withFileTypes: true }) => {
      const entries = readDir(dir, options);
      if (dir === parent && !swappedOnRead && entries.some((entry) => entry.name === 'replaced')) {
        fs.rmdirSync(replaced);
        fs.writeFileSync(replaced, 'file');
        swappedOnRead = true;
      } else if (dir === child && !swappedOnAttach) {
        fs.rmSync(replaced, { recursive: true, force: true });
        fs.writeFileSync(replaced, 'file');
        swappedOnAttach = true;
      }
      return entries;
    },
  );
  try {
    fs.mkdirSync(replaced);
    const first = await waitForRevision(url, state.revision, () => swappedOnRead);
    assert.ok(swappedOnRead, 'the scan must enumerate the directory before it becomes a file');
    assert.equal(first.ok, true);
    fs.rmSync(replaced, { force: true });
    fs.mkdirSync(child, { recursive: true });
    const second = await waitForRevision(url, first.revision, () => swappedOnAttach);
    assert.ok(swappedOnAttach, 'the scan must read the child before its ancestor becomes a file');
    assert.equal(second.ok, true);
    await verifyRebuild(session, sprite, second);
  } finally {
    read.mock.restore();
    fs.rmSync(replaced, { recursive: true, force: true });
  }
};

const verifyTransientWatchLimit = async (session: DevSession, sprite: string): Promise<void> => {
  const { url } = session;
  const transient = path.join(path.dirname(sprite), 'transient');
  const state = await readDevState(url);
  const watchDir = fs.watch;
  let attempts = 0;
  const watch = mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
    if (args[0] === transient) {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error('watch limit reached'), { code: 'EMFILE' });
    }
    return watchDir(...args);
  });
  try {
    fs.mkdirSync(transient);
    const afterLimit = await waitForRevision(url, state.revision);
    assert.equal(attempts, 1);
    assert.equal(afterLimit.ok, true);
    await verifyRebuild(session, sprite, afterLimit);
    assert.ok(attempts >= 2, 'live reconciliation must retry attaching the watcher');
  } finally {
    watch.mock.restore();
    fs.rmSync(transient, { recursive: true, force: true });
  }
};

const verifyFailedStartup = async (config: string): Promise<void> => {
  const controller = new AbortController();
  const failure = Object.assign(new Error('watch limit reached'), { code: 'EMFILE' });
  const listen = mock.method(http.Server.prototype, 'listen');
  const watchDir = fs.watch;
  const watchers: fs.FSWatcher[] = [];
  const closed = new Set<fs.FSWatcher>();
  const watch = mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
    if (args[0] === path.join(path.dirname(config), 'assets', 'vfx')) throw failure;
    const watcher = watchDir(...args);
    watchers.push(watcher);
    watcher.once('close', () => closed.add(watcher));
    return watcher;
  });
  try {
    await assert.rejects(
      async () => {
        const session = await startDevSession(config, 0, controller.signal, CLI_BIN);
        await session.close();
      },
      (error) => error === failure,
    );
    assert.ok(watchers.length >= 2, 'startup must acquire multiple watchers before failing');
    assert.equal(closed.size, watchers.length);
    assert.equal(listen.mock.callCount(), 1);
    const server = listen.mock.calls[0]?.this;
    assert.ok(server instanceof http.Server);
    assert.equal(server.listening, false);
  } finally {
    watch.mock.restore();
    listen.mock.restore();
    controller.abort();
    for (const watcher of watchers) watcher.close();
    for (const call of listen.mock.calls) {
      if (call.this instanceof http.Server && call.this.listening) call.this.close();
    }
  }
};

const verifyDeclaredImportFailures = (): Promise<void> =>
  withTempDir('ashfox-devimports-', async (temp) => {
    const files = writeLoopWorkspace(temp);
    const controller = new AbortController();
    try {
      const resourcePath = 'library/std/sprite/item/resource.ashfox';
      const moduleFile = path.join(temp, resourcePath);
      fs.mkdirSync(path.dirname(moduleFile), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, 'packages', resourcePath), moduleFile);
      const evaluator = createDevEvaluator(files.config, CLI_BIN, controller.signal);
      let good = await evaluator.evaluate();
      assert.equal(good.state.ok, true);
      assert.ok(good.assetUpdate);
      assert.ok([...good.distFiles.keys()].some((file) => file.endsWith('.png')));

      const snapshot = readSnapshot(files.config);
      assert.throws(
        () => narrowToDevEntry(snapshot, listDevEntries(snapshot), 'vfx/missing'),
        (error: unknown) =>
          error instanceof BuildFailure &&
          error.code === 'dev.entry' &&
          error.exitCode === 2 &&
          error.message === `Unknown dev entry "vfx/missing"` &&
          error.hint === 'Declared entries: sprites/seed_pouch, vfx/prismatic_ripple',
      );

      const cases = [
        ['vfx/prismatic_ripple', files.vfx, 'std/vfx/element/arcane', './missing.ashfox'],
        [
          'sprites/seed_pouch',
          files.sprite,
          'std/sprite/item/resource',
          'std/sprite/item/missing_import',
        ],
        [
          'sprites/seed_pouch',
          moduleFile,
          'module resource {',
          'module resource {\n  import "./missing.ashfox" as missing;',
          './missing.ashfox',
        ],
        ['sprites/seed_pouch', files.sprite, null, null],
        ['sprites/seed_pouch', files.sprite, null, fs.readFileSync(moduleFile, 'utf8')],
      ] as const;
      for (const [id, file, from, to, specifier = to] of cases) {
        const source = fs.readFileSync(file, 'utf8');
        if (to === null) fs.unlinkSync(file);
        else if (from === null) fs.writeFileSync(file, to);
        else replaceText(file, from, to);
        assert.equal(evaluator.select(id), true);
        const failed = await evaluator.evaluate();
        const rel = path.relative(temp, file).split(path.sep).join('/');
        const [code, message] =
          to === null
            ? ['source.missing', `Missing source: ${rel}`]
            : from === null
              ? ['source.entry', `Entry "${rel}" must declare a compiled asset`]
              : ['source.import', `Unresolved import "${specifier}" from "${rel}"`];
        assert.equal(failed.state.ok, false);
        assert.equal(failed.state.selected, id);
        assert.ok(failed.state.products.some((entry) => entry.id === id));
        assert.deepEqual(failed.state.diagnostics, [
          { severity: 'error', code, file: rel, message },
        ]);
        assert.strictEqual(failed.distFiles, good.distFiles);
        assert.equal(failed.assetUpdate, undefined);
        assert.equal(evaluator.select('vfx/missing'), false);
        const stillFailed = await evaluator.evaluate();
        assert.equal(stillFailed.state.selected, id);
        assert.deepEqual(stillFailed.state.diagnostics, failed.state.diagnostics);
        assert.strictEqual(stillFailed.distFiles, good.distFiles);
        assert.equal(stillFailed.assetUpdate, undefined);
        fs.writeFileSync(file, source);
        good = await evaluator.evaluate();
        assert.equal(good.state.ok, true);
        assert.equal(good.state.selected, id);
        assert.ok(good.assetUpdate);
      }
    } finally {
      controller.abort();
    }
  });

const verifyMetadataReuse = (): Promise<void> =>
  withTempDir('ashfox-devmeta-', async (directory) => {
    const ingot = 'assets/sprites/items/seed_pouch.ashfox';
    const cobble = 'assets/sprites/tiles/moss_brick.ashfox';
    const ingotId = 'items/seed_pouch';
    const cobbleId = 'tiles/moss_brick';
    const controller = new AbortController();
    const engine =
      require('@ashfox/engine-core/exports/nonWorld') as typeof import('@ashfox/engine-core/exports/nonWorld');
    const inspect = mock.fn(engine.inspectNativeSource);
    const getter = mock.getter(engine, 'inspectNativeSource', () => inspect);
    const assertParses = (paths: readonly string[]): void => {
      assert.deepEqual(
        inspect.mock.calls.map((call) => call.arguments[1]).sort(),
        [...paths].sort(),
        'only metadata cache misses should inspect source',
      );
      inspect.mock.resetCalls();
    };
    try {
      const config = writeWorkspace(directory, {
        name: 'devmetadata',
        packages: [
          pkgSpec({ name: 'items', root: 'assets/sprites/items', entries: ['seed_pouch'] }),
          pkgSpec({ name: 'tiles', root: 'assets/sprites/tiles', entries: ['moss_brick'] }),
        ],
        settings: { audit: { maxTileNoiseRate: 0.55 } },
        exports: [
          {
            name: 'seed_pouch',
            entry: { packageName: 'items', entryName: 'seed_pouch' },
            format: 'png',
            directory: 'dist/seed_pouch',
          },
          {
            name: 'moss_brick',
            entry: { packageName: 'tiles', entryName: 'moss_brick' },
            format: 'png',
            directory: 'dist/moss_brick',
          },
        ],
        files: {
          [ingot]: showcaseSource('sprites/seed_pouch.ashfox'),
          [cobble]: showcaseSource('sprites/moss_brick.ashfox')
            .replace(
              'sprite moss_brick {',
              'sprite moss_brick {\n  import "std/sprite/tile/stone" as stone;',
            )
            .replace('material = tint_a; shade', 'material = stone.mortar_dark; shade'),
        },
      });
      const allPaths = readSnapshot(config).files.map((file) => file.path);
      assert.ok(allPaths.length > 2, 'fixture must include imported standard library modules');
      const evaluator = createDevEvaluator(config, CLI_BIN, controller.signal);
      const cold = await evaluator.evaluate();
      assert.equal(cold.state.ok, true, JSON.stringify(cold.state.diagnostics));
      assert.equal(cold.state.selected, ingotId);
      assertParses(allPaths);

      for (const nextId of [cobbleId, ingotId]) {
        assert.equal(evaluator.select(nextId), true);
        assert.equal((await evaluator.evaluate()).state.ok, true);
        assertParses([]);
      }
      assert.deepEqual(evaluator.stats(), { viewCompiles: 2, bundleCompiles: 1 });

      const cobbleFile = path.join(directory, cobble);
      const original = fs.readFileSync(cobbleFile, 'utf8');
      const changed = original.replace('seed = 54;', 'seed = 55;');
      assert.notEqual(changed, original);
      fs.writeFileSync(cobbleFile, changed);
      assert.equal((await evaluator.evaluate()).state.ok, true);
      assertParses([cobble]);
      assert.deepEqual(evaluator.stats(), { viewCompiles: 2, bundleCompiles: 2 });
      assert.equal(evaluator.select(cobbleId), true);
      const good = await evaluator.evaluate();
      assert.equal(good.state.ok, true);
      assertParses([]);
      assert.deepEqual(evaluator.stats(), { viewCompiles: 3, bundleCompiles: 2 });

      fs.writeFileSync(cobbleFile, changed.replace('profile = tile;', 'profile = ;'));
      const malformed = await evaluator.evaluate();
      assert.equal(malformed.state.ok, false);
      assert.strictEqual(malformed.distFiles, good.distFiles);
      assert.equal(malformed.assetUpdate, undefined);
      assertParses([cobble]);
      assert.deepEqual((await evaluator.evaluate()).state.diagnostics, malformed.state.diagnostics);
      assertParses([cobble]);
      fs.writeFileSync(cobbleFile, changed);
      assert.equal((await evaluator.evaluate()).state.ok, true);
      assertParses([]);

      fs.writeFileSync(
        cobbleFile,
        changed.replace(
          'sprite moss_brick {',
          'sprite moss_brick {\n  import "./missing.ashfox" as missing;',
        ),
      );
      const failed = await evaluator.evaluate();
      assert.equal(failed.state.ok, false);
      assert.deepEqual(failed.state.diagnostics, [
        {
          severity: 'error',
          code: 'source.import',
          file: cobble,
          message: `Unresolved import "./missing.ashfox" from "${cobble}"`,
        },
      ]);
      assert.equal(failed.assetUpdate, undefined);
      assert.strictEqual(failed.distFiles, good.distFiles);
      assertParses([cobble]);
      assert.deepEqual((await evaluator.evaluate()).state.diagnostics, failed.state.diagnostics);
      assertParses([]);

      fs.unlinkSync(cobbleFile);
      const missing = await evaluator.evaluate();
      assert.equal(missing.state.ok, false);
      assert.equal(missing.state.diagnostics[0]?.code, 'source.missing');
      assertParses([]);
      const remainingPaths = new Set(readSnapshot(config).files.map((file) => file.path));
      fs.writeFileSync(cobbleFile, changed);
      assert.equal((await evaluator.evaluate()).state.ok, true);
      assertParses(allPaths.filter((file) => !remainingPaths.has(file)));
      assert.deepEqual(evaluator.stats(), { viewCompiles: 3, bundleCompiles: 2 });
      assert.equal((await evaluator.evaluate()).state.ok, true);
      assertParses([]);

      const modulePath = 'library/std/sprite/tile/stone.ashfox';
      const moduleFile = path.join(directory, modulePath);
      const module = readSnapshot(config).files.find((file) => file.path === modulePath);
      assert.ok(module);
      fs.mkdirSync(path.dirname(moduleFile), { recursive: true });
      fs.writeFileSync(moduleFile, module.source + '\n');
      assert.equal((await evaluator.evaluate()).state.ok, true);
      assertParses([modulePath]);
      assert.deepEqual(evaluator.stats(), { viewCompiles: 4, bundleCompiles: 3 });
      assert.equal((await evaluator.evaluate()).state.ok, true);
      assertParses([]);
    } finally {
      getter.mock.restore();
      controller.abort();
    }
  });

const verifyWatchPathsAndIgnores = (): Promise<void> =>
  withTempDir('ashfox-devwatch-', async (temp) => {
    const buildSpriteRel = 'assets/sprites/build/seed_pouch.ashfox';
    const distVfxRel = 'assets/vfx/dist/prismatic_ripple.ashfox';
    const config = writeWorkspace(temp, {
      name: 'devwatch',
      packages: [
        pkgSpec({
          name: 'sprites',
          root: 'assets/sprites',
          entries: [{ name: 'seed_pouch', path: 'build/seed_pouch.ashfox' }],
        }),
        pkgSpec({
          name: 'vfx',
          root: 'assets/vfx',
          entries: [{ name: 'prismatic_ripple', path: 'dist/prismatic_ripple.ashfox' }],
        }),
      ],
      ignore: ['scratch/**', '.*', 'assets/sprites/*'],
      build: { directory: 'build' },
      exports: [
        {
          name: 'seed_pouch',
          entry: { packageName: 'sprites', entryName: 'seed_pouch' },
          format: 'png',
          directory: 'generated/sprites/seed_pouch',
        },
      ],
      showcaseCopies: [
        ['sprites/seed_pouch.ashfox', buildSpriteRel],
        ['vfx/prismatic_ripple.ashfox', distVfxRel],
      ],
    });
    for (const rel of ['build', 'generated/sprites/seed_pouch', 'scratch']) {
      fs.mkdirSync(path.join(temp, rel), { recursive: true });
    }
    const buildSprite = path.join(temp, buildSpriteRel);
    const distVfx = path.join(temp, distVfxRel);

    await withDevSession(buildSprite, async (session) => {
      const initial = await readDevState(session.url);
      assert.equal(initial.ok, true);
      assert.equal(initial.selected, 'sprites/seed_pouch');
      assert.ok(initial.png);
      assert.deepEqual(session.stats(), { viewCompiles: 1, bundleCompiles: 1 });

      fs.writeFileSync(path.join(temp, 'build/manifest.json'), '{"generated":true}\n');
      fs.mkdirSync(path.join(temp, 'build/nested'), { recursive: true });
      fs.writeFileSync(path.join(temp, 'build/nested/artifact.bin'), 'bytes');
      fs.writeFileSync(path.join(temp, 'generated/sprites/seed_pouch/out.png'), 'png');
      fs.writeFileSync(path.join(temp, 'scratch/ignored.ashfox'), 'ashfox 1\n');
      fs.writeFileSync(path.join(temp, 'assets/sprites/ignored.txt'), 'ignored file\n');
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal((await readDevState(session.url)).revision, initial.revision);
      assert.deepEqual(session.stats(), { viewCompiles: 1, bundleCompiles: 1 });

      editSource(buildSprite, bumpHexColor);
      const afterBuildEdit = await waitForRevision(
        session.url,
        initial.revision,
        () => session.stats().viewCompiles > 1 && session.stats().bundleCompiles > 1,
      );
      assert.equal(afterBuildEdit.ok, true);
      assert.equal(afterBuildEdit.selected, 'sprites/seed_pouch');
      assert.ok(afterBuildEdit.png && afterBuildEdit.png !== initial.png);
      assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 2 });

      replaceText(distVfx, 'duration = 1.2s;', 'duration = 1.22s;');
      const afterDistEdit = await waitForRevision(
        session.url,
        afterBuildEdit.revision,
        () => session.stats().bundleCompiles > 2,
      );
      assert.equal(afterDistEdit.ok, true);
      assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 3 });

      const parsed = JSON.parse(fs.readFileSync(config, 'utf8')) as {
        ignore: string[];
        packages: ReturnType<typeof pkgSpec>[];
      };
      parsed.ignore.push('extra_ignored/**');
      parsed.packages[0]!.manifest.entries.push({
        name: 'shell_badge',
        path: 'extra/shell_badge.ashfox',
      });
      fs.writeFileSync(config, JSON.stringify(parsed));
      const afterConfigEdit = await waitForRevision(session.url, afterDistEdit.revision);
      assert.ok(afterConfigEdit.revision > afterDistEdit.revision);

      fs.mkdirSync(path.join(temp, 'extra_ignored'), { recursive: true });
      fs.writeFileSync(path.join(temp, 'extra_ignored/out.txt'), 'ignored\n');
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal((await readDevState(session.url)).revision, afterConfigEdit.revision);

      const extraDir = path.join(temp, 'assets/sprites/extra');
      fs.mkdirSync(extraDir);
      const afterDirCreate = await waitForRevision(session.url, afterConfigEdit.revision);
      const extraSprite = path.join(extraDir, 'shell_badge.ashfox');
      const beforeCompiles = session.stats().bundleCompiles;
      fs.writeFileSync(extraSprite, showcaseSource('sprites/shell_badge.ashfox'));
      const afterNewFile = await waitForRevision(
        session.url,
        afterDirCreate.revision,
        () => session.stats().bundleCompiles > beforeCompiles,
      );
      assert.equal(afterNewFile.ok, true);
      assert.equal(session.stats().bundleCompiles, beforeCompiles + 1);

      editSource(extraSprite, bumpHexColor);
      const afterNewFileEdit = await waitForRevision(
        session.url,
        afterNewFile.revision,
        () => session.stats().bundleCompiles > beforeCompiles + 1,
      );
      assert.equal(afterNewFileEdit.ok, true);
      assert.equal(session.stats().bundleCompiles, beforeCompiles + 2);
    });
  });

const verifyLiveDevSession = (): Promise<void> =>
  withTempDir('ashfox-devloop-', async (temp) => {
    const files = writeLoopWorkspace(temp);
    await withDevSession(files.config, async (session) => {
      const stats = (): string => JSON.stringify(session.stats());
      const waitResponsive = async (after: number, statsBefore: string) => {
        let inFlight = 0;
        let slowest = 0;
        for (const deadline = Date.now() + 180_000; Date.now() < deadline;) {
          const t = performance.now();
          const state = await readDevState(session.url);
          const elapsed = performance.now() - t;
          if (state.revision > after) return { state, inFlight, slowest };
          if (stats() !== statsBefore) {
            inFlight += 1;
            slowest = Math.max(slowest, elapsed);
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`dev revision did not advance past ${after}`);
      };

      let state = await readDevState(session.url);
      assert.deepEqual(
        state.products.map((p) => p.id),
        ['sprites/seed_pouch', 'vfx/prismatic_ripple'],
      );
      assert.equal(state.selected, 'sprites/seed_pouch');
      assert.equal(state.kind, 'sprite');
      assert.ok(state.png);
      assert.deepEqual(session.stats(), { viewCompiles: 1, bundleCompiles: 1 });

      const select = (id: string) =>
        fetch(`${session.url}/api/select?entry=${encodeURIComponent(id)}`, { method: 'POST' });
      assert.equal((await select('vfx/prismatic_ripple')).status, 202);
      state = await waitForRevision(session.url, state.revision);
      assert.equal(state.selected, 'vfx/prismatic_ripple');
      assert.equal(state.kind, 'vfx');
      assert.ok(state.vfx);
      assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 1 });
      assert.equal(await latestUrl(session.url), '/api/state');

      const unknown = await select('vfx/missing');
      assert.equal(unknown.status, 404);
      assert.deepEqual(await unknown.json(), {
        ok: false,
        message: 'Unknown entry: vfx/missing',
      });
      assert.equal((await select('sprites/seed_pouch')).status, 202);
      state = await waitForRevision(session.url, state.revision);
      assert.equal(state.kind, 'sprite');
      assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 1 });
      assert.match(await latestUrl(session.url), /^\/dist\/sprites\/seed_pouch\/.+\.png$/);

      const cacheDir = path.join(temp, '.ashfox-cache');
      const recordsBefore = entryRecords(cacheDir);
      assert.ok(recordsBefore.size > 0, 'cold bundle wrote no per-entry cache records');
      let before = stats();
      replaceText(files.vfx, 'duration = 1.2s;', 'duration = 1.22s;');
      let waited = await waitResponsive(state.revision, before);
      state = waited.state;
      assert.equal(state.ok, true);
      assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 2 });
      const recordsAfter = entryRecords(cacheDir);
      for (const [name, ino] of recordsBefore) {
        assert.equal(recordsAfter.get(name), ino, `unchanged entry record ${name} was recompiled`);
      }
      assert.ok(waited.inFlight > 0, 'no /api/state request landed during the rebuild');
      assert.ok(waited.slowest < 250, `/api/state took ${waited.slowest.toFixed(0)}ms mid-rebuild`);

      before = stats();
      editSource(files.sprite, bumpHexColor);
      waited = await waitResponsive(state.revision, before);
      state = waited.state;
      assert.equal(state.ok, true);
      assert.equal(state.selected, 'sprites/seed_pouch');
      assert.deepEqual(session.stats(), { viewCompiles: 3, bundleCompiles: 3 });
      assert.ok(
        entryRecords(cacheDir).size > recordsAfter.size,
        'edited sprite wrote no new cache record',
      );
      assert.ok(waited.inFlight > 0, 'no /api/state request landed during the rebuild');
      assert.ok(waited.slowest < 250, `/api/state took ${waited.slowest.toFixed(0)}ms mid-rebuild`);

      const tabs = [
        createEntryIntent('sprites/seed_pouch'),
        createEntryIntent('vfx/prismatic_ripple'),
      ];
      let selects = 0;
      for (let round = 0; round < 3; round += 1) {
        for (const tab of tabs) {
          const current = await readDevState(session.url);
          const requested = tab(current.selected);
          if (!requested) continue;
          selects += 1;
          assert.equal((await select(requested)).status, 202);
          state = await waitForRevision(session.url, current.revision);
        }
      }
      assert.equal(selects, 1);
      assert.equal(state.selected, 'vfx/prismatic_ripple');
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal((await readDevState(session.url)).revision, state.revision);

      await verifyDirectoryRemoval(session, files.sprite);
      await verifyDirectoryReplacedWithFile(session, files.sprite);
      await verifyTransientWatchLimit(session, files.sprite);
      await verifyFailedStartup(files.config);
    });
  });

const main = async (): Promise<void> => {
  await verifyDeclaredImportFailures();
  await verifyMetadataReuse();
  await verifyWatchPathsAndIgnores();
  await verifyLiveDevSession();
  process.stdout.write('devloop: watch, metadata reuse, incremental closure & error recovery ok\n');
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
