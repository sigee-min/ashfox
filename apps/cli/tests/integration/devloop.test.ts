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
  exportSpec,
  pkgSpec,
  showcaseSource,
  withTempDir,
  writeWorkspace,
} from './support/observecheck';

const writeLoopWorkspace = (dir: string) => {
  const spriteRel = 'assets/sprites/seed_pouch.ashfox';
  const vfxRel = 'assets/vfx/prismatic_ripple.ashfox';
  const config = writeWorkspace(dir, {
    name: 'devloop',
    packages: [
      pkgSpec({
        name: 'sprites',
        root: 'assets/sprites',
        entries: ['seed_pouch'],
      }),
      pkgSpec({
        name: 'vfx',
        root: 'assets/vfx',
        entries: ['prismatic_ripple'],
      }),
    ],
    exports: [exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'dist/sprites/seed_pouch')],
    files: {
      [spriteRel]: showcaseSource('sprites/seed_pouch.ashfox')
        .replace('sprite seed_pouch {', '$&\n  import "std/sprite/item/resource" as resource;')
        .replace('material = tint_c;', 'material = resource.gold_ingot;'),
      [vfxRel]: showcaseSource('vfx/prismatic_ripple.ashfox')
        .replace('vfx prismatic_ripple {', '$&\n  import "std/vfx/element/arcane" as arcane;')
        .replace(/palette \{.*\}/, 'palette = arcane.RuneCyan;'),
    },
  });
  return {
    config,
    sprite: path.join(dir, spriteRel),
    vfx: path.join(dir, vfxRel),
  };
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

const verifyWatchFaultsAndStartupCleanup = async (
  session: DevSession,
  sprite: string,
  config: string,
): Promise<void> => {
  const parent = path.dirname(sprite);
  const readDir = fs.readdirSync;

  // 1. Disappearing directory & directory-replaced-with-file races during watch scan.
  const ephemeral = path.join(parent, 'ephemeral');
  const replaced = path.join(parent, 'replaced');
  let removed = false;
  let swapped = false;
  const readSpy = mock.method(
    fs,
    'readdirSync',
    (dir: fs.PathLike, options: { withFileTypes: true }) => {
      const entries = readDir(dir, options);
      if (dir === parent && !removed && entries.some((e) => e.name === 'ephemeral')) {
        fs.rmdirSync(ephemeral);
        removed = true;
      } else if (dir === parent && !swapped && entries.some((e) => e.name === 'replaced')) {
        fs.rmdirSync(replaced);
        fs.writeFileSync(replaced, 'file');
        swapped = true;
      }
      return entries;
    },
  );
  let rev = await readDevState(session.url);
  try {
    fs.mkdirSync(ephemeral);
    rev = await waitForRevision(session.url, rev.revision);
    assert.ok(removed && rev.ok);
    fs.mkdirSync(replaced);
    rev = await waitForRevision(session.url, rev.revision, () => swapped);
    assert.ok(swapped && rev.ok);
  } finally {
    readSpy.mock.restore();
    fs.rmSync(replaced, { recursive: true, force: true });
  }
  await verifyRebuild(session, sprite, rev);
  rev = await readDevState(session.url);

  // 2. Transient EMFILE watch limit retries on next reconciliation.
  const transient = path.join(parent, 'transient');
  const watchDir = fs.watch;
  let attempts = 0;
  const watchSpy = mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
    if (args[0] === transient && ++attempts === 1)
      throw Object.assign(new Error('watch limit reached'), {
        code: 'EMFILE',
      });
    return watchDir(...args);
  });
  try {
    fs.mkdirSync(transient);
    const afterLimit = await waitForRevision(session.url, rev.revision);
    assert.equal(attempts, 1);
    assert.equal(afterLimit.ok, true);
    await verifyRebuild(session, sprite, afterLimit);
    assert.ok(attempts >= 2);
  } finally {
    watchSpy.mock.restore();
    fs.rmSync(transient, { recursive: true, force: true });
  }

  // 3. Startup EMFILE closes acquired watchers and HTTP server cleanly.
  const controller = new AbortController();
  const failure = Object.assign(new Error('watch limit reached'), {
    code: 'EMFILE',
  });
  const listen = mock.method(http.Server.prototype, 'listen');
  const watchers: fs.FSWatcher[] = [];
  const closed = new Set<fs.FSWatcher>();
  const startupWatch = mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
    if (args[0] === path.join(path.dirname(config), 'assets', 'vfx')) throw failure;
    const w = watchDir(...args);
    watchers.push(w);
    w.once('close', () => closed.add(w));
    return w;
  });
  try {
    await assert.rejects(
      async () => (await startDevSession(config, 0, controller.signal, CLI_BIN)).close(),
      (err) => err === failure,
    );
    assert.ok(watchers.length >= 2 && closed.size === watchers.length);
    const server = listen.mock.calls[0]?.this;
    assert.ok(server instanceof http.Server && !server.listening);
  } finally {
    startupWatch.mock.restore();
    listen.mock.restore();
    controller.abort();
    for (const w of watchers) w.close();
  }
};

const verifyEvaluatorCacheAndErrors = (): Promise<void> =>
  withTempDir('ashfox-devmeta-', async (temp) => {
    const files = writeLoopWorkspace(temp);
    const controller = new AbortController();
    const engine =
      require('@ashfox/engine-core/exports/nonWorld') as typeof import('@ashfox/engine-core/exports/nonWorld');
    const inspect = mock.fn(engine.inspectNativeSource);
    const getter = mock.getter(engine, 'inspectNativeSource', () => inspect);
    const assertParses = (paths: readonly string[]) => {
      assert.deepEqual(inspect.mock.calls.map((c) => c.arguments[1]).sort(), [...paths].sort());
      inspect.mock.resetCalls();
    };
    try {
      const allPaths = readSnapshot(files.config).files.map((f) => f.path);
      const evaluator = createDevEvaluator(files.config, CLI_BIN, controller.signal);
      let good = await evaluator.evaluate();
      assert.equal(good.state.ok, true);
      assert.ok(good.assetUpdate && [...good.distFiles.keys()].some((f) => f.endsWith('.png')));
      assertParses(allPaths);

      // Switching entries reuses cached metadata without re-inspecting sources.
      for (const nextId of ['vfx/prismatic_ripple', 'sprites/seed_pouch']) {
        assert.equal(evaluator.select(nextId), true);
        assert.equal((await evaluator.evaluate()).state.ok, true);
        assertParses([]);
      }
      assert.deepEqual(evaluator.stats(), {
        viewCompiles: 2,
        bundleCompiles: 1,
      });

      // Unknown entry throws dev.entry on narrowToDevEntry and returns false on select().
      const snap = readSnapshot(files.config);
      assert.throws(
        () => narrowToDevEntry(snap, listDevEntries(snap), 'vfx/missing'),
        (e: unknown) => e instanceof BuildFailure && e.code === 'dev.entry' && e.exitCode === 2,
      );
      assert.equal(evaluator.select('vfx/missing'), false);

      // Missing import, missing entry, non-asset entry, and syntax error preserve distFiles and recover cleanly.
      const cases = [
        [
          'sprites/seed_pouch',
          files.sprite,
          'std/sprite/item/resource',
          './missing.ashfox',
          'source.import',
        ],
        ['sprites/seed_pouch', files.sprite, null, null, 'source.missing'],
        [
          'sprites/seed_pouch',
          files.sprite,
          null,
          'ashfox 1\nmodule not_an_asset {}\n',
          'source.entry',
        ],
        ['sprites/seed_pouch', files.sprite, 'profile = item;', 'profile = ;', null],
      ] as const;
      for (const [id, file, from, to, code] of cases) {
        const original = fs.readFileSync(file, 'utf8');
        if (to === null) fs.unlinkSync(file);
        else if (from === null) fs.writeFileSync(file, to);
        else replaceText(file, from, to);
        assert.equal(evaluator.select(id), true);
        const failed = await evaluator.evaluate();
        assert.equal(failed.state.ok, false);
        assert.strictEqual(failed.distFiles, good.distFiles);
        assert.equal(failed.assetUpdate, undefined);
        if (code) assert.equal(failed.state.diagnostics[0]?.code, code);
        fs.writeFileSync(file, original);
        good = await evaluator.evaluate();
        assert.equal(good.state.ok, true);
      }

      // Local std override triggers targeted re-inspection and recompile.
      inspect.mock.resetCalls();
      const modRel = 'library/std/sprite/item/resource.ashfox';
      const modFile = path.join(temp, modRel);
      fs.mkdirSync(path.dirname(modFile), { recursive: true });
      fs.writeFileSync(
        modFile,
        fs.readFileSync(path.join(REPO_ROOT, 'packages', modRel), 'utf8') + '\n',
      );
      assert.equal((await evaluator.evaluate()).state.ok, true);
      assertParses([modRel]);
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
    const config = writeWorkspace(temp, {
      name: 'devwatch',
      packages: [
        pkgSpec({
          name: 'sprites',
          root: 'assets/sprites',
          entries: [{ name: 'seed_pouch', path: 'build/seed_pouch.ashfox' }],
        }),
      ],
      ignore: ['scratch/**', '.*', 'assets/sprites/*'],
      build: { directory: 'build' },
      exports: [
        exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'generated/sprites/seed_pouch'),
      ],
      showcaseCopies: [['sprites/seed_pouch.ashfox', buildSpriteRel]],
    });
    for (const rel of ['build', 'generated/sprites/seed_pouch', 'scratch']) {
      fs.mkdirSync(path.join(temp, rel), { recursive: true });
    }
    const buildSprite = path.join(temp, buildSpriteRel);
    await withDevSession(buildSprite, async (session) => {
      const initial = await readDevState(session.url);
      assert.equal(initial.ok, true);
      assert.equal(initial.selected, 'sprites/seed_pouch');
      assert.deepEqual(session.stats(), { viewCompiles: 1, bundleCompiles: 1 });

      // Writes to build/, export dir, scratch/, and ignored files do not trigger rebuilds.
      fs.writeFileSync(path.join(temp, 'build/manifest.json'), '{"generated":true}\n');
      fs.writeFileSync(path.join(temp, 'generated/sprites/seed_pouch/out.png'), 'png');
      fs.writeFileSync(path.join(temp, 'scratch/ignored.ashfox'), 'ashfox 1\n');
      fs.writeFileSync(path.join(temp, 'assets/sprites/ignored.txt'), 'ignored\n');
      await new Promise((r) => setTimeout(r, 400));
      assert.equal((await readDevState(session.url)).revision, initial.revision);

      // Editing a source under a directory named `build/` inside assets/ still rebuilds.
      editSource(buildSprite, bumpHexColor);
      const afterEdit = await waitForRevision(
        session.url,
        initial.revision,
        () => session.stats().bundleCompiles > 1,
      );
      assert.ok(afterEdit.ok && afterEdit.png && afterEdit.png !== initial.png);

      // Updating workspace config reloads ignore rules and watches newly added subdirectories.
      const parsed = JSON.parse(fs.readFileSync(config, 'utf8'));
      parsed.ignore.push('extra_ignored/**');
      parsed.packages[0].manifest.entries.push({
        name: 'shell_badge',
        path: 'extra/shell_badge.ashfox',
      });
      fs.writeFileSync(config, JSON.stringify(parsed));
      const afterCfg = await waitForRevision(session.url, afterEdit.revision);
      const extraDir = path.join(temp, 'assets/sprites/extra');
      fs.mkdirSync(extraDir);
      const afterDir = await waitForRevision(session.url, afterCfg.revision);
      const before = session.stats().bundleCompiles;
      fs.writeFileSync(
        path.join(extraDir, 'shell_badge.ashfox'),
        showcaseSource('sprites/shell_badge.ashfox'),
      );
      const afterNew = await waitForRevision(
        session.url,
        afterDir.revision,
        () => session.stats().bundleCompiles > before,
      );
      assert.equal(afterNew.ok, true);
    });
  });

const verifyLiveDevSession = (): Promise<void> =>
  withTempDir('ashfox-devloop-', async (temp) => {
    const files = writeLoopWorkspace(temp);
    await withDevSession(files.config, async (session) => {
      const stats = () => JSON.stringify(session.stats());
      const waitResponsive = async (after: number, before: string) => {
        let inFlight = 0;
        let slowest = 0;
        for (const deadline = Date.now() + 180_000; Date.now() < deadline;) {
          const t = performance.now();
          const state = await readDevState(session.url);
          const elapsed = performance.now() - t;
          if (state.revision > after) return { state, inFlight, slowest };
          if (stats() !== before) {
            inFlight += 1;
            slowest = Math.max(slowest, elapsed);
          }
          await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error(`dev revision did not advance past ${after}`);
      };

      let state = await readDevState(session.url);
      assert.deepEqual(
        state.products.map((p) => p.id),
        ['sprites/seed_pouch', 'vfx/prismatic_ripple'],
      );
      const select = (id: string) =>
        fetch(`${session.url}/api/select?entry=${encodeURIComponent(id)}`, {
          method: 'POST',
        });
      assert.equal((await select('vfx/prismatic_ripple')).status, 202);
      state = await waitForRevision(session.url, state.revision);
      assert.equal(state.kind, 'vfx');
      assert.equal(await latestUrl(session.url), '/api/state');
      assert.equal((await select('vfx/missing')).status, 404);
      assert.equal((await select('sprites/seed_pouch')).status, 202);
      state = await waitForRevision(session.url, state.revision);
      assert.match(await latestUrl(session.url), /^\/dist\/sprites\/seed_pouch\/.+\.png$/);

      // Incremental cache reuse + non-blocking /api/state (< 250ms) during rebuild.
      const cacheDir = path.join(temp, '.ashfox-cache');
      const recordsBefore = entryRecords(cacheDir);
      assert.ok(recordsBefore.size > 0);
      const before = stats();
      replaceText(files.vfx, 'duration = 1.2s;', 'duration = 1.22s;');
      const waited = await waitResponsive(state.revision, before);
      state = waited.state;
      assert.equal(state.ok, true);
      const recordsAfter = entryRecords(cacheDir);
      for (const [name, ino] of recordsBefore) assert.equal(recordsAfter.get(name), ino);
      assert.ok(
        waited.inFlight > 0 && waited.slowest < 250,
        `slowest=${waited.slowest.toFixed(0)}ms`,
      );

      // Multi-tab entry intent converges after one selection.
      const tabs = [
        createEntryIntent('sprites/seed_pouch'),
        createEntryIntent('vfx/prismatic_ripple'),
      ];
      let selects = 0;
      for (let r = 0; r < 2; r += 1) {
        for (const tab of tabs) {
          const cur = await readDevState(session.url);
          const req = tab(cur.selected);
          if (!req) continue;
          selects += 1;
          assert.equal((await select(req)).status, 202);
          state = await waitForRevision(session.url, cur.revision);
        }
      }
      assert.equal(selects, 1);
      assert.equal(state.selected, 'vfx/prismatic_ripple');

      await verifyWatchFaultsAndStartupCleanup(session, files.sprite, files.config);
    });
  });

void (async () => {
  await verifyEvaluatorCacheAndErrors();
  await verifyWatchPathsAndIgnores();
  await verifyLiveDevSession();
  process.stdout.write('devloop: watch, metadata reuse, incremental closure & error recovery ok\n');
})().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
