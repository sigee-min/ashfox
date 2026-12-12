import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { readSnapshot } from '@ashfox/asset-build';
import { createDevEvaluator } from '../../src/dev/evaluate';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');
const ingot = 'assets/sprites/items/seed_pouch.ashfox';
const cobble = 'assets/sprites/tiles/moss_brick.ashfox';
const ingotId = 'items/seed_pouch';
const cobbleId = 'tiles/moss_brick';

const writeWorkspace = (dir: string): string => {
  const packages = [
    { name: 'items', entry: 'seed_pouch', file: ingot },
    { name: 'tiles', entry: 'moss_brick', file: cobble },
  ];
  for (const { entry, file } of packages) {
    const destination = path.join(dir, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const source = fs.readFileSync(
      path.join(root, 'docs/showcase/assets/sprites', entry + '.ashfox'),
      'utf8',
    );
    fs.writeFileSync(
      destination,
      file === ingot
        ? source
        : source
            .replace(
              'sprite moss_brick {',
              'sprite moss_brick {\n  import "std/sprite/tile/stone" as stone;',
            )
            .replace('material = tint_a; shade', 'material = stone.mortar_dark; shade'),
    );
  }
  const config = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(
    config,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'devmetadata',
      packages: packages.map(({ name, entry, file }) => ({
        name,
        root: path.posix.dirname(file),
        manifest: {
          format: 'ashfox-package',
          version: 1,
          dependencies: [],
          entries: [{ name: entry, path: path.posix.basename(file) }],
          modules: [],
        },
      })),
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'dist/build' },
      settings: { audit: { maxTileNoiseRate: 0.55 } },
      exports: packages.map(({ name, entry }) => ({
        name: entry,
        entry: { packageName: name, entryName: entry },
        format: 'png',
        directory: 'dist/' + entry,
      })),
    }),
  );
  return config;
};

const main = async (): Promise<void> => {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-devmeta-'));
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
    const config = writeWorkspace(directory);
    const allPaths = readSnapshot(config).files.map((file) => file.path);
    assert.ok(allPaths.length > 2, 'fixture must include imported standard library modules');
    const evaluator = createDevEvaluator(config, cli, controller.signal);
    const cold = await evaluator.evaluate();
    assert.equal(cold.state.ok, true, JSON.stringify(cold.state.diagnostics));
    assert.equal(cold.state.selected, ingotId);
    // Narrowing and bundle planning share the same content index, even with a settings override.
    assertParses(allPaths);

    assert.equal(evaluator.select(cobbleId), true);
    assert.equal((await evaluator.evaluate()).state.ok, true);
    assertParses([]);
    assert.equal(evaluator.select(ingotId), true);
    assert.equal((await evaluator.evaluate()).state.ok, true);
    assertParses([]);
    assert.deepEqual(evaluator.stats(), { viewCompiles: 2, bundleCompiles: 1 });

    // An edit outside the selected closure invalidates just that file's metadata.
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

    // A failed parse must not discard the last complete index or cache stale metadata.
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

    // A syntactically valid but unresolved import must not reuse the former closure.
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
    const repeated = await evaluator.evaluate();
    assert.deepEqual(repeated.state.diagnostics, failed.state.diagnostics);
    assertParses([]);

    // Metadata for deleted/old content is not retained across revisions.
    fs.unlinkSync(cobbleFile);
    const missing = await evaluator.evaluate();
    assert.equal(missing.state.ok, false);
    assert.equal(missing.state.diagnostics[0]?.code, 'source.missing');
    assertParses([]);
    const remainingPaths = new Set(readSnapshot(config).files.map((file) => file.path));
    fs.writeFileSync(cobbleFile, changed);
    assert.equal((await evaluator.evaluate()).state.ok, true);
    // The removed sprite and its now-needed standard library closure are cache misses.
    assertParses(allPaths.filter((file) => !remainingPaths.has(file)));
    assert.deepEqual(evaluator.stats(), { viewCompiles: 3, bundleCompiles: 2 });
    assert.equal((await evaluator.evaluate()).state.ok, true);
    assertParses([]);

    // An edited module invalidates the selected closure without reparsing its importers.
    const modulePath = 'packages/library/std/sprite/tile/stone.ashfox';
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
    fs.rmSync(directory, { recursive: true, force: true });
  }
  process.stdout.write('devmetadata: warm selection and edits reuse source metadata\n');
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
