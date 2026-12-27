'use strict';
import { CLI_BIN, commandOutput } from './support/observecheck';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
const cli = CLI_BIN;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-config-'));
const folder = "Mira's Game – Jo’s Edition";
const root = path.join(temp, folder);
const run = async (...args: string[]) => {
  const result = await commandOutput([...args, '--json'], { timeout: 60000, executable: cli });
  return { status: result.status, report: JSON.parse(String(result.stdout)) };
};
void (async () => {
  try {
    const created = await commandOutput(['init', folder], { cwd: temp });
    assert.equal(created.status, 0, created.stderr);
    // Supply the same project-local CLI that the installed starter adapter looks up.
    const scope = path.join(root, 'node_modules/@ashfox');
    fs.mkdirSync(scope, { recursive: true });
    fs.symlinkSync(path.resolve(__dirname, '../..'), path.join(scope, 'cli'), 'junction');
    const runHint = (label: string) => {
      const line = created.stdout.split('\n').find((entry) => entry.startsWith(label));
      assert.ok(line, created.stdout);
      const command = line.slice(label.length);
      const windows = process.platform === 'win32';
      const args = windows
        ? [
            '-NoProfile',
            '-Command',
            '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ' +
              `function ashfox { node $env:ASHFOX_TEST_CLI @args }; ${command}; exit $LASTEXITCODE`,
          ]
        : ['-c', `ashfox() { node "$ASHFOX_TEST_CLI" "$@"; }; ${command}`];
      const result = spawnSync(windows ? 'powershell.exe' : '/bin/sh', args, {
        cwd: temp,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, ASHFOX_TEST_CLI: cli },
      });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
      return JSON.parse(result.stdout);
    };
    const file = path.join(root, '.ashfoxworkspace.mjs');
    const initial = fs.readFileSync(file, 'utf8');
    const first = runHint('Build: ');
    assert.equal(first.result.exports.length, 5);
    assert.ok(
      first.result.exports.every((item: { directory: string }) =>
        item.directory.startsWith(path.join(fs.realpathSync(root), 'build')),
      ),
    );
    const second = await run('build', file);
    assert.equal(second.report.result.bundleHash, first.result.bundleHash);
    assert.equal(
      (await run('check', path.join(root, 'assets/sprites/wayfinder_dial.ashfox'))).status,
      0,
    );
    const adapted = runHint('Integration: ');
    assert.equal(adapted.bundleHash, first.result.bundleHash);
    const consumer = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { pathToFileURL } from 'node:url';
    import fs from 'node:fs';
    const { buildAssets } = await import(pathToFileURL(process.argv[1]).href);
    const built = buildAssets(process.argv[2]);
    const item = built.catalog.assets.find(asset => asset.id === 'items_wayfinder_dial');
    const file = item.files.find(file => file.path.endsWith('.png'));
    const target = built.file(item.id, file.path.slice(('assets/' + item.id + '/').length));
    if (!fs.existsSync(target)) throw new Error('Missing file');
    let rejected = false;
    try { built.file('missing', '../other.png'); } catch { rejected = true; }
    if (!rejected) throw new Error('Unknown file accepted');
  `,
        path.join(root, 'assets.mjs'),
        cli,
      ],
      { encoding: 'utf8', timeout: 60000 },
    );
    assert.equal(consumer.status, 0, consumer.stderr);
    fs.writeFileSync(file, initial.replace('build/assets/compiler', 'build/custom/compiler'));
    const customized = spawnSync(process.execPath, [path.join(root, 'assets.mjs'), cli], {
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(customized.status, 0, customized.stderr);
    assert.ok(
      JSON.parse(String(customized.stdout)).bundlePath.includes(
        path.join('build', 'custom', 'compiler'),
      ),
    );
    fs.writeFileSync(file, initial);
    const pointer = path.join(root, 'build/assets/compiler/current.json');
    const before = fs.readFileSync(pointer, 'utf8');
    fs.writeFileSync(
      file,
      initial.replace("name: 'game-assets'", "name: 'game-assets', unknown: true"),
    );
    assert.notEqual((await run('build', file)).status, 0);
    assert.equal(fs.readFileSync(pointer, 'utf8'), before);
    fs.writeFileSync(
      file,
      "import fs from 'node:fs'; const count = Number(fs.existsSync('count') ? fs.readFileSync('count', 'utf8') : 0) + 1; fs.writeFileSync('count', String(count));\n" +
        initial.replace("name: 'game-assets'", "name: 'game-' + count"),
    );
    assert.equal((await run('build', file)).report.diagnostics[0].code, 'source.changed');
    assert.equal(fs.readFileSync(pointer, 'utf8'), before);
    fs.unlinkSync(path.join(root, 'count'));
    fs.writeFileSync(file, 'throw new Error("configuration failure");');
    assert.equal((await run('build', file)).report.diagnostics[0].code, 'workspace.evaluate');
    fs.writeFileSync(file, initial);
    fs.writeFileSync(path.join(root, '.ashfoxworkspace'), '{}');
    assert.equal((await run('build', file)).report.diagnostics[0].code, 'workspace.ambiguous');
    fs.unlinkSync(path.join(root, '.ashfoxworkspace'));
    const outside = path.join(temp, 'external.mjs');
    fs.writeFileSync(
      outside,
      "import fs from 'node:fs'; fs.writeFileSync('EXECUTED', 'bad');\n" + initial,
    );
    fs.unlinkSync(file);
    fs.symlinkSync(outside, file);
    assert.equal(
      (await run('check', path.join(root, 'assets/sprites/wayfinder_dial.ashfox'))).report
        .diagnostics[0].code,
      'path.symlink',
    );
    assert.equal(fs.existsSync(path.join(root, 'EXECUTED')), false);
    fs.unlinkSync(file);
    fs.writeFileSync(file, initial);
    fs.rmSync(path.join(root, 'build'), { recursive: true });
    assert.equal((await run('build', file)).report.result.bundleHash, first.result.bundleHash);
    const jsonRoot = path.join(temp, 'json-settings-check');
    fs.mkdirSync(path.join(jsonRoot, 'assets/sprites'), { recursive: true });
    fs.copyFileSync(
      path.join(root, 'assets/sprites/wayfinder_dial.ashfox'),
      path.join(jsonRoot, 'assets/sprites/wayfinder_dial.ashfox'),
    );
    const jsonWorkspace = path.join(jsonRoot, '.ashfoxworkspace');
    const baseJsonConfig = {
      libraries: [{ name: 'std' }],
      format: 'ashfox-workspace',
      version: 1,
      name: 'json_settings_check',
      packages: [
        {
          name: 'sprites',
          root: 'assets/sprites',
          manifest: {
            format: 'ashfox-package',
            version: 1,
            entries: [{ name: 'wayfinder_dial', path: 'wayfinder_dial.ashfox' }],
            modules: [],
            dependencies: [],
          },
        },
      ],
      include: ['assets/**/*.ashfox'],
      ignore: [],
      build: { directory: 'build/compiler' },
      exports: [],
    };
    fs.writeFileSync(
      jsonWorkspace,
      JSON.stringify({
        ...baseJsonConfig,
        settings: { blocks: { maxColors: 4, noiseStrength: 0 }, water: { flowSpeed: 0 } },
      }),
    );
    assert.equal((await run('check', jsonWorkspace)).status, 0);
    for (const [patch, pointer] of [
      [{ settings: { blocks: { maxColors: { toString: 0 } } } }, '/settings/blocks/maxColors'],
      [{ name: { toString: 0 } }, '/name'],
    ] as const) {
      fs.writeFileSync(jsonWorkspace, JSON.stringify({ ...baseJsonConfig, ...patch }));
      const checked = await run('check', jsonWorkspace);
      assert.notEqual(checked.status, 0);
      assert.equal(checked.report.diagnostics[0].code, 'workspace.config');
      assert.ok(checked.report.diagnostics[0].message.includes(pointer));
      assert.ok(!checked.report.diagnostics[0].message.includes('TypeError'));
      assert.ok(!checked.report.diagnostics[0].message.includes('primitive'));
    }
    console.log(
      'Executable workspace: grouped starter, adapter, clean rebuild, invalid config and ambiguity pass',
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
