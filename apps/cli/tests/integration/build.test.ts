import assert from 'node:assert/strict';
import { publishSoundPreview } from '@ashfox/asset-build';
import { decodeCanonicalPcm16Samples } from '@ashfox/audio-core';
import { spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLI_BIN,
  REPO_ROOT,
  commandOutput,
  exportSpec,
  pkgSpec,
  spawnCli,
  runCliBin,
  withTempDir,
  writeAssetFixture,
  writeWorkspace,
} from './support/observecheck';

const parallelJobs = String(os.availableParallelism());
process.env.ASHFOX_JOBS = parallelJobs;

withTempDir('ashfox-cli-', async (temp) => {
  const project = path.join(temp, 'project');
  const config = writeWorkspace(project, {
    name: 'pipeline-test',
    packages: [
      pkgSpec({ name: 'models', root: 'assets/models', entries: ['tideline_heron'] }),
      pkgSpec({ name: 'sprites', root: 'assets/sprites', entries: ['seed_pouch'] }),
      pkgSpec({ name: 'sounds', root: 'assets/sounds', entries: ['leaf_steps'] }),
    ],
    ignore: ['assets/drafts/**'],
    exports: [
      exportSpec('tideline_heron', 'models', 'tideline_heron', 'glb', 'dist/models'),
      exportSpec('seed_pouch', 'sprites', 'seed_pouch', 'png', 'dist/sprites'),
      exportSpec('leaf_steps', 'sounds', 'leaf_steps', 'wav', 'dist/sounds'),
    ],
    showcaseCopies: [
      'models/tideline_heron.ashfox',
      'sprites/seed_pouch.ashfox',
      'sounds/leaf_steps.ashfox',
    ],
  });
  const run = async (command: string, input = config, executable?: string, ...args: string[]) => {
    const child = executable
      ? spawnSync(process.execPath, [executable, command, input, ...args, '--json'], {
          encoding: 'utf8',
          timeout: 120000,
        })
      : await commandOutput([command, input, '--json'], { executable: CLI_BIN });
    const reply = JSON.parse(String(child.stdout));
    assert.equal(reply.format, 'ashfox-cli-result');
    assert.equal(reply.version, 1);
    return { code: child.status, ...reply };
  };
  const success = (value: Awaited<ReturnType<typeof run>>) => {
    assert.equal(value.code, 0, JSON.stringify(value));
    assert.equal(value.ok, true);
    assert.doesNotMatch(JSON.stringify(value.diagnostics), /build\.noTargets/);
    return value.result;
  };
  const hinge = fs.readFileSync(
    path.join(REPO_ROOT, 'packages/library/std/asset/furniture/hinge_creak.ashfox'),
    'utf8',
  );
  const entries = Array.from({ length: 65 }, (_, i) => 'door_' + i);
  const bank = writeWorkspace(path.join(temp, 'bank'), {
    name: 'bank',
    packages: [pkgSpec({ name: 'sounds', root: 'assets/sounds', entries })],
    files: Object.fromEntries(
      entries.map((name, i) => [
        `assets/sounds/${name}.ashfox`,
        hinge.replace('sound hinge_creak', 'sound ' + name).replace('490ms', `${490 + i}ms`),
      ]),
    ),
    exports: [exportSpec('last', 'sounds', entries.at(-1)!, 'wav', 'dist/last')],
  });
  assert.equal(success(await run('check', bank)).products.length, entries.length);
  const delivered = success(await run('build', bank));
  assert.equal(success(await run('build', bank)).bundleHash, delivered.bundleHash);

  const lock = path.join(project, 'dist/build/.writer');
  const interrupt = async (change: (child: ChildProcess) => void, jobs = parallelJobs) => {
    const child = spawnCli(['build', config, '--no-cache', '--json'], {
      env: { ...process.env, ASHFOX_JOBS: jobs },
    });
    let output = '';
    child.stdout!.on('data', (d) => (output += d));
    const finished = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) =>
      child.on('close', (code, signal) => r({ code, signal })),
    );
    for (let i = 0; i < 1000 && !fs.existsSync(lock); i++)
      await new Promise((r) => setTimeout(r, 5));
    assert.ok(fs.existsSync(lock), 'worker acquired writer lock');
    change(child);
    const exit = await finished;
    assert.equal(exit.signal, null);
    return { code: exit.code, ...JSON.parse(output) };
  };

  // 1. Check, cold build, warm build, and absolute-path-independent reproducibility.
  const checked = success(await run('check'));
  assert.deepEqual(checked.products.map((p: { kind: string }) => p.kind).sort(), [
    'model',
    'sound',
    'sprite',
  ]);
  const first = success(await run('build'));
  const current = path.join(project, 'dist/build/current.json');
  const pointer = fs.readFileSync(current);
  const verified = success(await run('check', path.join(project, 'dist/build')));
  assert.equal(verified.bundleHash, first.bundleHash);
  assert.equal(success(await run('build')).bundleHash, first.bundleHash);

  const copyProject = (name: string) => {
    const dest = path.join(temp, name);
    fs.cpSync(project, dest, {
      recursive: true,
      filter: (s) => !s.split(path.sep).includes('dist'),
    });
    return dest;
  };
  assert.equal(
    success(await run('build', path.join(copyProject('second'), '.ashfoxworkspace'))).bundleHash,
    first.bundleHash,
  );

  // 2. Validate GLB, PNG, and WAV outputs.
  const allFiles = verified.catalog.assets.flatMap(
    (a: { files: { path: string; sha256: string }[] }) => a.files,
  );
  const glb = allFiles.find((f: { path: string }) => f.path.endsWith('.glb'));
  const report = await require('gltf-validator').validateBytes(
    new Uint8Array(fs.readFileSync(path.join(first.bundlePath, glb.path))),
  );
  assert.equal(report.issues.numErrors, 0, JSON.stringify(report.issues));
  const png = allFiles.find((f: { path: string }) => f.path.endsWith('.png'));
  const pngBytes = fs.readFileSync(path.join(first.bundlePath, png.path));
  assert.deepEqual([pngBytes.readUInt32BE(16), pngBytes.readUInt32BE(20)], [128, 128]);
  const sized = path.join(temp, 'sized');
  const pouch = fs.readFileSync(path.join(project, 'assets/sprites/seed_pouch.ashfox'), 'utf8');
  for (const [width, height] of [
    [160, 128],
    [128, 160],
  ]) {
    const file = writeAssetFixture(
      sized,
      'sprites',
      'seed_pouch',
      pouch.replace('128px, 128px', `${width}px, ${height}px`),
    );
    success(await run('build', file));
    const [sprite] = success(
      await run('check', path.join(sized, 'assets', 'dist', 'seed_pouch', 'build')),
    ).catalog.assets;
    assert.deepEqual([sprite.metadata.width, sprite.metadata.height], [width, height]);
  }
  const waves = allFiles.filter((f: { path: string }) => f.path.endsWith('.wav'));
  assert.equal(waves.length, 2);
  assert.notEqual(waves[0].sha256, waves[1].sha256);

  const kit =
    'ashfox 1 module kit { export voice tap : noise { color = pink; gain { env = ad; attack = 0ms; peak = 0.2; } } }';
  const strike = writeAssetFixture(
    path.join(temp, 'layers'),
    'sounds',
    'strike',
    `ashfox 1
sound strike {
  import "./kit.ashfox" as kit;
  profile = foley; seed = 123; duration = 400ms; outputs = [wav];
  sfx { whoosh { duration = 350ms; sweetener = kit.tap; } transient { at = 10ms; duration = 80ms; sweetener = kit.tap; } }
  master { gain = -6db; peak = -1db; limit = true; }
}`,
    kit,
  );
  const out = path.join(temp, 'preview');
  const preview = (variant = 'base') =>
    runCliBin(['sound', 'preview', strike, '--variant', variant, '--seed', '123', '--out', out]);
  const read = (file: string) => fs.readFileSync(path.join(out, file));
  const [delivery] = success(await run('build', strike)).exports;
  for (const variant of ['base', 'alternate']) {
    const result = preview(variant);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      read('mix.wav'),
      fs.readFileSync(path.join(delivery.directory, 'strike', variant + '.wav')),
    );
  }
  const receipt = () => JSON.parse(read('manifest.json').toString());
  const before = receipt();
  assert.equal(before.taps[1].startFrame, 480);
  assert.ok(before.maxSumError <= 1e-10);
  assert.equal(read('body.wav').length, read('mix.wav').length);
  assert.ok(decodeCanonicalPcm16Samples(read('body.wav')).pcm.every((v) => v === 0));
  const stop = new AbortController();
  const writing = publishSoundPreview(strike, 'base', 123, out, stop.signal);
  stop.abort();
  await assert.rejects(writing, /cancelled/);
  assert.ok(!fs.existsSync(out));
  fs.writeFileSync(path.join(path.dirname(strike), 'kit.ashfox'), kit.replace('pink', 'white'));
  assert.equal(preview('alternate').status, 0);
  assert.notDeepEqual(receipt().inputs, before.inputs);
  assert.notEqual(preview('missing').status, 0);
  assert.ok(!fs.existsSync(out));
  assert.equal(preview().status, 0);
  fs.writeFileSync(strike, 'invalid');
  assert.notEqual(preview().status, 0);
  assert.ok(!fs.existsSync(out));

  // 3. Fail-closed durability: bad source, active lock, SIGINT cancellation, corrupt output, symlink, unowned dir.
  const soundPath = path.join(project, 'assets/sounds/leaf_steps.ashfox');
  const original = fs.readFileSync(soundPath, 'utf8');
  fs.writeFileSync(
    soundPath,
    original.replace('seed = 361;', 'sample_rate = 44100hz; seed = 361;'),
  );
  assert.equal((await run('build')).code, 1);
  assert.deepEqual(fs.readFileSync(current), pointer);
  fs.writeFileSync(soundPath, original);

  fs.mkdirSync(lock);
  assert.equal((await run('build')).code, 4);
  fs.rmdirSync(lock);

  const cancelled = await interrupt((child) => child.kill('SIGINT'), parallelJobs);
  assert.equal(cancelled.code, 130);
  assert.deepEqual(fs.readFileSync(current), pointer);
  assert.ok(!fs.existsSync(lock), 'cancel releases lock');

  const pngPath = path.join(first.bundlePath, png.path);
  fs.writeFileSync(pngPath, Buffer.from('corrupt'));
  assert.equal((await run('check', path.join(project, 'dist/build'))).code, 3);
  fs.writeFileSync(pngPath, pngBytes);

  const link = path.join(project, 'assets/linked.ashfox');
  fs.symlinkSync(soundPath, link);
  assert.equal((await run('check')).code, 1);
  fs.unlinkSync(link);

  const clean = copyProject('unowned');
  fs.mkdirSync(path.join(clean, 'dist/sprites'), { recursive: true });
  fs.writeFileSync(path.join(clean, 'dist/sprites/user.txt'), 'preserve');
  assert.equal((await run('build', path.join(clean, '.ashfoxworkspace'))).code, 3);
  assert.equal(fs.readFileSync(path.join(clean, 'dist/sprites/user.txt'), 'utf8'), 'preserve');

  // 4. Isolated npm pack + install parity.
  const packed = spawnSync(
    'npm',
    ['pack', '--ignore-scripts', '--json', '--pack-destination', temp],
    {
      cwd: path.resolve(__dirname, '../..'),
      encoding: 'utf8',
    },
  );
  assert.equal(packed.status, 0, packed.stderr);
  const consumer = path.join(temp, 'consumer');
  fs.mkdirSync(consumer);
  const installed = spawnSync(
    'npm',
    [
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      path.join(temp, JSON.parse(String(packed.stdout))[0].filename),
    ],
    { cwd: consumer, encoding: 'utf8' },
  );
  assert.equal(installed.status, 0, installed.stderr);
  const cli = path.join(consumer, 'node_modules/@ashfox/cli/dist/ashfox.cjs');
  assert.equal(success(await run('build', config, cli)).bundleHash, first.bundleHash);
  const workspace = JSON.parse(fs.readFileSync(config, 'utf8'));
  fs.writeFileSync(config, JSON.stringify({ ...workspace, exports: [], packs: [] }));
  success(await run('check'));
  const refused = await run('build', config, cli, '--strict');
  assert.equal(refused.code, 3);
  assert.equal(refused.diagnostics[0].code, 'build.noTargets');
  assert.deepEqual(fs.readFileSync(current), pointer);
  assert.deepEqual(fs.readFileSync(pngPath), pngBytes);
  for (const flags of [['--no-cache'], [], []]) {
    const built = await run('build', config, cli, ...flags);
    assert.equal(built.code, 0);
    assert.equal(built.diagnostics.length, 1);
    const [warning] = built.diagnostics;
    assert.equal(warning.severity, 'warning');
    assert.equal(warning.code, 'build.noTargets');
    assert.match(warning.hint, /exports.*packs.*build.*check/);
  }
  success(await run('build', config, cli, '--sdk', 'three'));
  assert.deepEqual(
    fs.readFileSync(path.join(project, 'dist/build/sdk/ashfox-voxel.wasm')),
    fs.readFileSync(
      path.join(REPO_ROOT, 'packages/library/sdk/voxel-core/generated/ashfox-voxel.wasm'),
    ),
  );
  process.stdout.write(
    'CLI mixed assets, cold reproducibility, validator, durability and npm install passed\n',
  );
}).catch((error) => {
  process.stderr.write(String(error.stack) + '\n');
  process.exitCode = 1;
});
