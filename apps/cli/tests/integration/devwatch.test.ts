import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startDevSession } from '../../src/dev/watch';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');

interface State {
  readonly revision: number;
  readonly ok: boolean;
  readonly selected: string;
  readonly png?: string;
}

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

const edit = (file: string, from: string, to: string): void => {
  const source = fs.readFileSync(file, 'utf8');
  assert.ok(source.includes(from), `${file} lacks ${from}`);
  fs.writeFileSync(file, source.replace(from, to));
};

const makePkg = (name: string, rootDir: string, file: string, entry: string) => ({
  name,
  root: rootDir,
  manifest: {
    format: 'ashfox-package',
    version: 1,
    dependencies: [],
    entries: [{ name: entry, path: file }],
    modules: [],
  },
});

const writeWorkspace = (dir: string) => {
  const buildSprite = path.join(dir, 'assets/sprites/build/arcane_ingot.ashfox');
  const distVfx = path.join(dir, 'assets/vfx/dist/arcane_shockwave.ashfox');
  fs.mkdirSync(path.dirname(buildSprite), { recursive: true });
  fs.mkdirSync(path.dirname(distVfx), { recursive: true });
  fs.mkdirSync(path.join(dir, 'build'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'generated/sprites/arcane_ingot'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'scratch'), { recursive: true });
  fs.copyFileSync(path.join(root, 'showcase/assets/sprites/arcane_ingot.ashfox'), buildSprite);
  fs.copyFileSync(path.join(root, 'showcase/assets/vfx/arcane_shockwave.ashfox'), distVfx);
  const config = path.join(dir, '.ashfoxworkspace');
  fs.writeFileSync(
    config,
    JSON.stringify({
      format: 'ashfox-workspace',
      version: 2,
      name: 'devwatch',
      packages: [
        makePkg('sprites', 'assets/sprites', 'build/arcane_ingot.ashfox', 'arcane_ingot'),
        makePkg('vfx', 'assets/vfx', 'dist/arcane_shockwave.ashfox', 'arcane_shockwave'),
      ],
      include: ['assets/**/*.ashfox'],
      ignore: ['scratch/**', '.*', 'assets/sprites/*'],
      build: { directory: 'build' },
      exports: [
        {
          name: 'arcane_ingot',
          entry: { packageName: 'sprites', entryName: 'arcane_ingot' },
          format: 'png',
          directory: 'generated/sprites/arcane_ingot',
        },
      ],
    }),
  );
  return { config, buildSprite, distVfx };
};

const writeGeneratedOutputs = (dir: string): void => {
  fs.writeFileSync(path.join(dir, 'build/manifest.json'), '{"generated":true}\n');
  fs.mkdirSync(path.join(dir, 'build/nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'build/nested/artifact.bin'), 'bytes');
  fs.writeFileSync(path.join(dir, 'generated/sprites/arcane_ingot/out.png'), 'png');
  fs.writeFileSync(path.join(dir, 'scratch/ignored.ashfox'), 'ashfox 1\n');
  fs.writeFileSync(path.join(dir, 'assets/sprites/ignored.txt'), 'ignored file\n');
};

const verifyConfigAndNewDirWatch = async (
  temp: string,
  configPath: string,
  session: Awaited<ReturnType<typeof startDevSession>>,
  afterDistRevision: number,
): Promise<void> => {
  // Finding 1: Editing .ashfoxworkspace when ignore includes ".*" must still reconcile and evaluate.
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
    ignore: string[];
    packages: ReturnType<typeof makePkg>[];
  };
  parsed.ignore.push('extra_ignored/**');
  parsed.packages[0]!.manifest.entries.push({
    name: 'extra_ingot',
    path: 'extra/extra_ingot.ashfox',
  });
  fs.writeFileSync(configPath, JSON.stringify(parsed));

  const afterConfigEdit = await waitForRevision(session.url, afterDistRevision);
  assert.ok(afterConfigEdit.revision > afterDistRevision);

  // Newly added subtree ignore from the edited config must be active immediately.
  fs.mkdirSync(path.join(temp, 'extra_ignored'), { recursive: true });
  fs.writeFileSync(path.join(temp, 'extra_ignored/out.txt'), 'ignored\n');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await readState(session.url)).revision, afterConfigEdit.revision);

  // Finding 2: Creating a directory matching non-subtree ignore must attach a watcher.
  const extraDir = path.join(temp, 'assets/sprites/extra');
  fs.mkdirSync(extraDir);
  const afterDirCreate = await waitForRevision(session.url, afterConfigEdit.revision);

  const extraSprite = path.join(extraDir, 'extra_ingot.ashfox');
  const template = fs.readFileSync(
    path.join(root, 'showcase/assets/sprites/arcane_ingot.ashfox'),
    'utf8',
  );
  const beforeNewFileCompiles = session.stats().bundleCompiles;
  fs.writeFileSync(extraSprite, template.replaceAll('arcane_ingot', 'extra_ingot'));
  const afterNewFile = await waitForRevision(
    session.url,
    afterDirCreate.revision,
    () => session.stats().bundleCompiles > beforeNewFileCompiles,
  );
  assert.equal(afterNewFile.ok, true);
  assert.equal(session.stats().bundleCompiles, beforeNewFileCompiles + 1);

  edit(extraSprite, 'seed = 31;', 'seed = 33;');
  const afterNewFileEdit = await waitForRevision(
    session.url,
    afterNewFile.revision,
    () => session.stats().bundleCompiles > beforeNewFileCompiles + 1,
  );
  assert.equal(afterNewFileEdit.ok, true);
  assert.equal(session.stats().bundleCompiles, beforeNewFileCompiles + 2);
};

const main = async (): Promise<void> => {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-devwatch-'));
  const files = writeWorkspace(temp);
  Object.assign(globalThis, { ASHFOX_DEV_VIEWER_BUNDLE: '' });
  const controller = new AbortController();
  const session = await startDevSession(files.buildSprite, 0, controller.signal, cli);
  try {
    const initial = await readState(session.url);
    assert.equal(initial.ok, true);
    assert.equal(initial.selected, 'sprites/arcane_ingot');
    assert.ok(initial.png);
    assert.deepEqual(session.stats(), { viewCompiles: 1, bundleCompiles: 1 });

    // Changes inside configured generated/ignored paths must not trigger a rebuild.
    writeGeneratedOutputs(temp);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const afterGenerated = await readState(session.url);
    assert.equal(afterGenerated.revision, initial.revision);
    assert.deepEqual(session.stats(), { viewCompiles: 1, bundleCompiles: 1 });

    // Editing the declared source under assets/build must update preview.
    edit(files.buildSprite, 'seed = 31;', 'seed = 32;');
    const afterBuildEdit = await waitForRevision(
      session.url,
      initial.revision,
      () => session.stats().viewCompiles > 1 && session.stats().bundleCompiles > 1,
    );
    assert.equal(afterBuildEdit.ok, true);
    assert.equal(afterBuildEdit.selected, 'sprites/arcane_ingot');
    assert.ok(afterBuildEdit.png);
    assert.notEqual(afterBuildEdit.png, initial.png);
    assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 2 });

    // Editing a valid source under assets/dist must also trigger a bundle rebuild.
    edit(files.distVfx, 'duration = 0.80s;', 'duration = 0.82s;');
    const afterDistEdit = await waitForRevision(
      session.url,
      afterBuildEdit.revision,
      () => session.stats().bundleCompiles > 2,
    );
    assert.equal(afterDistEdit.ok, true);
    assert.deepEqual(session.stats(), { viewCompiles: 2, bundleCompiles: 3 });

    await verifyConfigAndNewDirWatch(temp, files.config, session, afterDistEdit.revision);
  } finally {
    await session.close();
    controller.abort();
    fs.rmSync(temp, { recursive: true, force: true });
  }
  process.stdout.write('devwatch: watches valid assets/build and assets/dist, ignores outputs\n');
};

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
