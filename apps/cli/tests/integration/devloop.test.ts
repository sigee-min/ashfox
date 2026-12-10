import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { BuildFailure, readSnapshot } from '@ashfox/asset-build';
import { createEntryIntent } from '@ashfox/render-core';
import { createDevEvaluator } from '../../src/dev/evaluate';
import { listDevEntries, narrowToDevEntry } from '../../src/dev/select';
import { startDevSession } from '../../src/dev/watch';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');

interface State {
  readonly revision: number;
  readonly ok: boolean;
  readonly kind: string;
  readonly selected: string;
  readonly products: readonly { readonly id: string }[];
  readonly png?: string;
  readonly vfx?: unknown;
}

const writeWorkspace = (dir: string): { config: string; sprite: string; vfx: string } => {
  const sprite = path.join(dir, 'assets/sprites/arcane_ingot.ashfox');
  const vfx = path.join(dir, 'assets/vfx/arcane_shockwave.ashfox');
  fs.mkdirSync(path.dirname(sprite), { recursive: true });
  fs.mkdirSync(path.dirname(vfx), { recursive: true });
  fs.copyFileSync(path.join(root, 'showcase/assets/sprites/arcane_ingot.ashfox'), sprite);
  fs.copyFileSync(path.join(root, 'showcase/assets/vfx/arcane_shockwave.ashfox'), vfx);
  const pkg = (name: string, file: string, entry: string) => ({
    name,
    root: `assets/${name}`,
    manifest: {
      format: 'ashfox-package',
      version: 1,
      dependencies: [],
      entries: [{ name: entry, path: file }],
      modules: [],
    },
  });
  const config = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(
    config,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'devloop',
      packages: [
        pkg('sprites', 'arcane_ingot.ashfox', 'arcane_ingot'),
        pkg('vfx', 'arcane_shockwave.ashfox', 'arcane_shockwave'),
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      exports: [
        {
          name: 'arcane_ingot',
          entry: { packageName: 'sprites', entryName: 'arcane_ingot' },
          format: 'png',
          directory: 'dist/sprites/arcane_ingot',
        },
      ],
    }),
  );
  return { config, sprite, vfx };
};

const readState = async (url: string): Promise<State> =>
  (await (await fetch(`${url}/api/state`)).json()) as State;

const waitForRevision = async (
  url: string,
  after: number,
  ready: () => boolean = () => true,
): Promise<State> => {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const state = await readState(url);
    if (state.revision > after && ready()) return state;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`dev revision did not advance past ${after}`);
};

const latestUrl = async (url: string): Promise<string> =>
  ((await (await fetch(`${url}/events/latest.json`)).json()) as { url: string }).url;

/** Inode per compiled-entry record; the disk cache rewrites (renames) a record only on a miss. */
const entryRecords = (dir: string): Map<string, number> =>
  new Map(
    fs
      .readdirSync(dir)
      .filter((name) => name.endsWith('.bin'))
      .map((name) => [name, fs.statSync(path.join(dir, name)).ino]),
  );

const edit = (file: string, from: string, to: string): void => {
  const source = fs.readFileSync(file, 'utf8');
  assert.ok(source.includes(from), `${file} lacks ${from}`);
  fs.writeFileSync(file, source.replace(from, to));
};

const verifyDirectoryRemoval = async (
  session: Awaited<ReturnType<typeof startDevSession>>,
  sprite: string,
): Promise<void> => {
  const { url, stats } = session;
  const parent = path.dirname(sprite);
  const ephemeral = path.join(parent, 'ephemeral');
  const state = await readState(url);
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
  let revision: State;
  try {
    fs.mkdirSync(ephemeral);
    revision = await waitForRevision(url, state.revision);
    assert.ok(removed, 'the scan must enumerate the child before it disappears');
    assert.equal(revision.ok, true);
  } finally {
    read.mock.restore();
  }
  const bundleCompiles = stats().bundleCompiles;
  edit(sprite, 'seed = 32;', 'seed = 33;');
  const rebuilt = await waitForRevision(
    url,
    revision.revision,
    () => stats().bundleCompiles > bundleCompiles,
  );
  assert.equal(rebuilt.ok, true);
};

const verifyDirectoryReplacedWithFile = async (
  session: Awaited<ReturnType<typeof startDevSession>>,
  sprite: string,
): Promise<void> => {
  const { url, stats } = session;
  const parent = path.dirname(sprite);
  const replaced = path.join(parent, 'replaced');
  const child = path.join(replaced, 'child');
  const state = await readState(url);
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
    const first = await waitForRevision(url, state.revision);
    assert.ok(swappedOnRead, 'the scan must enumerate the directory before it becomes a file');
    assert.equal(first.ok, true);

    fs.rmSync(replaced, { force: true });
    fs.mkdirSync(child, { recursive: true });
    const second = await waitForRevision(url, first.revision);
    assert.ok(swappedOnAttach, 'the scan must read the child before its ancestor becomes a file');
    assert.equal(second.ok, true);

    const bundleCompiles = stats().bundleCompiles;
    edit(sprite, 'seed = 33;', 'seed = 34;');
    const rebuilt = await waitForRevision(
      url,
      second.revision,
      () => stats().bundleCompiles > bundleCompiles,
    );
    assert.equal(rebuilt.ok, true);
  } finally {
    read.mock.restore();
    fs.rmSync(replaced, { recursive: true, force: true });
  }
};

const verifyTransientWatchLimit = async (
  session: Awaited<ReturnType<typeof startDevSession>>,
  sprite: string,
): Promise<void> => {
  const { url, stats } = session;
  const transient = path.join(path.dirname(sprite), 'transient');
  const state = await readState(url);
  const watchDir = fs.watch;
  let attempts = 0;
  const watch = mock.method(fs, 'watch', (...args: Parameters<typeof fs.watch>) => {
    if (args[0] === transient) {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('watch limit reached'), { code: 'EMFILE' });
      }
    }
    return watchDir(...args);
  });
  try {
    fs.mkdirSync(transient);
    const afterLimit = await waitForRevision(url, state.revision);
    assert.equal(attempts, 1);
    assert.equal(afterLimit.ok, true);

    const bundleCompiles = stats().bundleCompiles;
    edit(sprite, 'seed = 34;', 'seed = 35;');
    const rebuilt = await waitForRevision(
      url,
      afterLimit.revision,
      () => stats().bundleCompiles > bundleCompiles,
    );
    assert.equal(rebuilt.ok, true);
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
        const session = await startDevSession(config, 0, controller.signal, cli);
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

const verifyUnknownEntry = (config: string): void => {
  const snapshot = readSnapshot(config);
  const entries = listDevEntries(snapshot);
  assert.throws(
    () => narrowToDevEntry(snapshot, entries, 'vfx/missing'),
    (error: unknown) =>
      error instanceof BuildFailure &&
      error.code === 'dev.entry' &&
      error.exitCode === 2 &&
      error.message === `Unknown dev entry "vfx/missing"` &&
      error.hint === 'Declared entries: sprites/arcane_ingot, vfx/arcane_shockwave',
  );
};

const verifyDeclaredImportFailures = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-devimports-'));
  const files = writeWorkspace(temp);
  const controller = new AbortController();
  try {
    const resourcePath = 'library/std/sprite/item/resource.ashfox';
    const moduleFile = path.join(temp, resourcePath);
    fs.mkdirSync(path.dirname(moduleFile), { recursive: true });
    fs.copyFileSync(path.join(root, resourcePath), moduleFile);
    const evaluator = createDevEvaluator(files.config, cli, controller.signal);
    let good = await evaluator.evaluate();
    assert.equal(good.state.ok, true);
    assert.ok(good.assetUpdate);
    assert.ok([...good.distFiles.keys()].some((file) => file.endsWith('.png')));
    verifyUnknownEntry(files.config);
    const spriteId = 'sprites/arcane_ingot';
    const vfxId = 'vfx/arcane_shockwave';
    const cases = [
      [vfxId, files.vfx, 'std/vfx/element/arcane', './missing.ashfox'],
      [spriteId, files.sprite, 'std/sprite/item/resource', 'std/sprite/item/missing_import'],
      [
        spriteId,
        moduleFile,
        'module resource {',
        'module resource {\n  import "./missing.ashfox" as missing;',
        './missing.ashfox',
      ],
      [spriteId, files.sprite, null, null],
      [spriteId, files.sprite, null, fs.readFileSync(moduleFile, 'utf8')],
    ] as const;
    for (const [id, file, from, to, specifier = to] of cases) {
      const source = fs.readFileSync(file, 'utf8');
      if (to === null) fs.unlinkSync(file);
      else if (from === null) fs.writeFileSync(file, to);
      else edit(file, from, to);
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
        {
          severity: 'error',
          code,
          file: rel,
          message,
        },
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
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

const main = async (): Promise<void> => {
  await verifyDeclaredImportFailures();
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-devloop-'));
  const files = writeWorkspace(temp);
  // The viewer bundle is a build-time constant of the CLI; the session under test serves no page.
  Object.assign(globalThis, { ASHFOX_DEV_VIEWER_BUNDLE: '' });
  const controller = new AbortController();
  const session = await startDevSession(files.config, 0, controller.signal, cli);
  const stats = (): string => JSON.stringify(session.stats());
  /** Waits for the next revision, timing /api/state while that revision's compile is in flight. */
  const waitResponsive = async (after: number, statsBefore: string) => {
    let inFlight = 0;
    let slowest = 0;
    for (const deadline = Date.now() + 180_000; Date.now() < deadline;) {
      const t = performance.now();
      const state = await readState(session.url);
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
  try {
    // Every declared entry is listed; the workspace previews its first entry by default.
    let state = await readState(session.url);
    assert.deepEqual(
      state.products.map((p) => p.id),
      ['sprites/arcane_ingot', 'vfx/arcane_shockwave'],
    );
    assert.equal(state.selected, 'sprites/arcane_ingot');
    assert.equal(state.kind, 'sprite');
    assert.ok(state.png);
    assert.deepEqual(session.stats(), { viewCompiles: 1, bundleCompiles: 1 });

    // Selecting another entry previews it; the unchanged workspace bundle is not rebuilt.
    const select = (id: string) =>
      fetch(`${session.url}/api/select?entry=${encodeURIComponent(id)}`, { method: 'POST' });
    assert.equal((await select('vfx/arcane_shockwave')).status, 202);
    state = await waitForRevision(session.url, state.revision);
    assert.equal(state.selected, 'vfx/arcane_shockwave');
    assert.equal(state.kind, 'vfx');
    assert.ok(state.vfx);
    assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 1 });
    // The hot-reload event names the selection and never points at another asset's artifact.
    assert.equal(await latestUrl(session.url), '/api/state');

    // Unknown entries fail closed instead of previewing something else.
    const unknown = await select('vfx/missing');
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { ok: false, message: 'Unknown entry: vfx/missing' });
    assert.equal((await select('sprites/arcane_ingot')).status, 202);
    state = await waitForRevision(session.url, state.revision);
    assert.equal(state.kind, 'sprite');
    assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 1 });
    assert.match(await latestUrl(session.url), /^\/dist\/sprites\/arcane_ingot\/.+\.png$/);

    // Saving an entry outside the selected closure recompiles only the bundle, and inside that
    // bundle job the unchanged sprite entry is a disk-cache hit (its record is not rewritten).
    const cacheDir = path.join(temp, '.ashfox-cache');
    const recordsBefore = entryRecords(cacheDir);
    assert.ok(recordsBefore.size > 0, 'cold bundle wrote no per-entry cache records');
    let before = stats();
    edit(files.vfx, 'duration = 0.80s;', 'duration = 0.82s;');
    let waited = await waitResponsive(state.revision, before);
    state = waited.state;
    assert.equal(state.ok, true);
    assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 2 });
    const recordsAfter = entryRecords(cacheDir);
    for (const [name, ino] of recordsBefore) {
      assert.equal(recordsAfter.get(name), ino, `unchanged entry record ${name} was recompiled`);
    }
    // Compilation runs in workers: the server keeps answering while the rebuild is in flight.
    assert.ok(waited.inFlight > 0, 'no /api/state request landed during the rebuild');
    assert.ok(waited.slowest < 250, `/api/state took ${waited.slowest.toFixed(0)}ms mid-rebuild`);

    // Saving the selected entry compiles its closure once for the view and once for the bundle.
    before = stats();
    edit(files.sprite, 'seed = 31;', 'seed = 32;');
    waited = await waitResponsive(state.revision, before);
    state = waited.state;
    assert.equal(state.ok, true);
    assert.equal(state.selected, 'sprites/arcane_ingot');
    assert.deepEqual(session.stats(), { viewCompiles: 3, bundleCompiles: 3 });
    const recordsEdited = entryRecords(cacheDir);
    assert.ok(recordsEdited.size > recordsAfter.size, 'edited sprite wrote no new cache record');
    assert.ok(waited.inFlight > 0, 'no /api/state request landed during the rebuild');
    assert.ok(waited.slowest < 250, `/api/state took ${waited.slowest.toFixed(0)}ms mid-rebuild`);

    // Two viewers opened on different `?entry=` values: each asserts its request once, then
    // adopts the session's selection, so refreshes settle instead of re-selecting forever.
    const tabs = [
      createEntryIntent('sprites/arcane_ingot'),
      createEntryIntent('vfx/arcane_shockwave'),
    ];
    let selects = 0;
    for (let round = 0; round < 3; round += 1) {
      for (const tab of tabs) {
        const current = await readState(session.url);
        const requested = tab(current.selected);
        if (!requested) continue;
        selects += 1;
        assert.equal((await select(requested)).status, 202);
        state = await waitForRevision(session.url, current.revision);
      }
    }
    assert.equal(selects, 1);
    assert.equal(state.selected, 'vfx/arcane_shockwave');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal((await readState(session.url)).revision, state.revision);

    await verifyDirectoryRemoval(session, files.sprite);
    await verifyDirectoryReplacedWithFile(session, files.sprite);
    await verifyTransientWatchLimit(session, files.sprite);
    await verifyFailedStartup(files.config);
  } finally {
    await session.close();
    controller.abort();
    fs.rmSync(temp, { recursive: true, force: true });
  }
  process.stdout.write('devloop: one compile per changed closure, every entry selectable\n');
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
