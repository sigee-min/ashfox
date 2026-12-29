'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const executeFile = require('node:util').promisify(require('node:child_process').execFile);
const { unzipSync } = require('fflate');
const { verify, hash } = require('./artifacts');
const contract = require('../../apps/cli/src/upgrade/contract.ts');
const { repositoryUrl, repository, assetUrl, assets, checksums, cli, manifest } = contract;
const { gzipSync, gunzipSync } = require('node:zlib');
const { version, engines } = require('../../package.json');
const older = '1.0.' + '1'.padEnd(version.length - 4, '0');
// Preload only in isolated fixture children. Neither the release URL nor the user's profile is contacted.
if (require.main !== module) {
  const [dir, fault] = process.argv.splice(2, 2);
  os.userInfo = () => ({ homedir: dir });
  require('node:net').Socket.prototype.connect = () => assert.fail('external network');
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (fault === 'interrupt' && to.endsWith('active')) process.exit(19);
    if (fault === 'locked' && to.endsWith('active')) throw Error('EBUSY');
    if (fault === 'activation' && from.endsWith('next')) {
      const read = fs.readFileSync;
      fs.readFileSync = () => {
        fs.readFileSync = read;
        throw Error('Activation read failed');
      };
    }
    return rename(from, to);
  };
  const write = fs.writeFileSync;
  fs.writeFileSync = (file, ...args) => {
    if (['ENOSPC', 'EACCES'].includes(fault)) throw Object.assign(Error(fault), { code: fault });
    if (fault === 'stage' && file.includes('stage')) process.exit(20);
    return write(file, ...args);
  };
  require('node:https').get = (url, options, reply) => {
    const tag = 'v' + (url.pathname.includes('v' + older) || fault === 'ahead' ? older : version);
    const base = 'https://api.github.com/repos/' + repository + '/releases';
    const fixture = path.join(dir, (tag === 'v' + older ? 'old' : fault) + '.tgz');
    const data = { [cli]: fs.readFileSync(fs.existsSync(fixture) ? fixture : path.join(dir, cli)) };
    data[manifest] = Buffer.from(
      checksums((name) => hash(name === cli && fault !== 'checksum' ? data[cli] : 'starter')),
    );
    if (fault === 'malformed') data[manifest][0] = 65;
    const metadata = {
      id: 1,
      url: base + '/1',
      html_url: repositoryUrl + '/releases/tag/' + tag,
      tag_name: fault === 'tag' ? 'v0.0.0' : tag,
      draft: fault === 'draft',
      immutable: fault !== 'mutable',
      published_at: new Date(),
      prerelease: tag.includes('-'),
      assets: assets.map((name, i) => ({
        name,
        id: i + 1,
        state: 'uploaded',
        digest: fault === 'digest' && name === contract.starter ? 'sha256:' + hash('wrong') : null,
        url: base + '/assets/' + (i + 1),
        browser_download_url: assetUrl(tag, name),
        size: data[name]?.length ?? 1,
      })),
    };
    const api = url.host === 'api.github.com';
    const body = api ? Buffer.from(JSON.stringify(metadata)) : data[path.basename(url.pathname)];
    if (process.argv.includes('--check')) assert.ok(api);
    if (fault === 'network' || !body) throw Error('Unexpected download');
    reply(
      Object.assign(require('node:stream').Readable.from([body]), {
        complete: fault !== 'truncated',
        statusCode:
          fault === 'rate' ? 403 : fault === 'redirect' && url.host === 'github.com' ? 302 : 200,
        headers: { location: 'http://example.org' },
      }),
    );
    return new (require('node:events').EventEmitter)();
  };
  return;
}
const pkg = (folder, file) => path.join(folder, 'node_modules/@ashfox/cli', file);
const installed = (folder) => pkg(folder, contract.entry);
const root = path.resolve(__dirname, '../..');
const directory = path.resolve(process.argv[2] || path.join(root, 'dist/release'));
const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ashfox-release-smoke-'));
const run = async (exe, args, cwd) =>
  (
    await executeFile(exe, args, {
      cwd,
      encoding: 'buffer',
      shell: process.platform === 'win32' && ['npm', 'npx'].includes(exe),
      env: { ...process.env, npm_config_cache: path.join(temp, 'cache') },
      timeout: 120000,
    })
  ).stdout;
const startTgzServer = async (dir) => {
  const server = http.createServer((request, response) => {
    if (request.url !== '/' + cli) return response.writeHead(404).end();
    response.setHeader('Content-Type', 'application/octet-stream');
    response.end(fs.readFileSync(path.join(dir, cli)));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
};

const extractStarterZip = (dir, folder) => {
  fs.mkdirSync(folder);
  const archive = unzipSync(fs.readFileSync(path.join(dir, contract.starter)));
  for (const [name, bytes] of Object.entries(archive)) {
    assert.ok(!name.split('/').includes('..') && !path.isAbsolute(name));
    const file = path.join(folder, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
};

const verifyInstalledCliMetadata = (folder) => {
  const metadata = require('../shared').readJson(pkg(folder, 'package.json'));
  assert.equal(metadata.version, version);
  assert.deepEqual(metadata.repository, { type: 'git', url: repositoryUrl + '.git' });
  assert.deepEqual(metadata.engines, engines);
  assert.equal(metadata.scripts, undefined);
  assert.equal(metadata.dependencies, undefined);
  for (const file of contract.files) assert.ok(fs.existsSync(pkg(folder, file)));
  require('./sound').verifySoundCli(installed(folder));
  return metadata;
};

const verifyCreatedProject = async (execute, folder) => {
  await execute('init', 'created', '--json');
  for (const [name, source] of Object.entries(require('./project').projectFiles(root))) {
    const actual = fs.readFileSync(path.join(folder, 'created', name), 'utf8');
    assert.equal(actual, source, 'offline init matches the grouped project template');
  }
  const built = JSON.parse(await execute('build', 'created/.ashfoxworkspace.mjs', '--json')).result;
  const verified = JSON.parse(
    await execute('check', 'created/build/assets/compiler', '--json'),
  ).result;
  assert.equal(built.bundleHash, verified.bundleHash);
  assert.equal(verified.catalog.assets.length, 5);
  const args = ['created/assets.mjs', installed(folder)];
  const adapted = JSON.parse(await run(process.execPath, args, folder));
  assert.equal(adapted.bundleHash, built.bundleHash);
  const dial = 'created/assets/sprites/wayfinder_dial.ashfox';
  const builtDial = JSON.parse(await execute('build', dial, '--json')).result;
  const dialExport = builtDial.exports.find((item) => item.id === 'items_wayfinder_dial');
  assert.ok(dialExport);
  const png = fs.readFileSync(path.join(dialExport.directory, 'items_wayfinder_dial.png'));
  assert.equal(png.subarray(1, 4).toString(), 'PNG');
  await assert.rejects(execute('export', dial));
  assert.equal(JSON.parse(await execute('check', dial, '--json')).ok, true);
  assert.equal(JSON.parse(await execute('doctor', '--json')).ok, true);
};

const verifyStandaloneBuilds = async (execute) => {
  const cases = [
    ['assets/models/tideline_heron.ashfox', 'tideline_heron.glb', 'glTF'],
    ['assets/sprites/wayfinder_dial.ashfox', 'wayfinder_dial.png', '\x89PNG'],
    ['assets/sounds/glass_chime.ashfox', 'glass_chime/base.wav', 'RIFF'],
  ];
  for (const [source, artifact, magic] of cases) {
    const { exports } = JSON.parse(await execute('build', source, '--json')).result;
    const file = path.join(exports[0].directory, artifact);
    assert.equal(fs.readFileSync(file).subarray(0, 4).toString('latin1'), magic);
  }
};

const verifyInstallationMode = async (dir, server, mode) => {
  const folder = path.join(temp, mode);
  extractStarterZip(dir, folder);
  fs.copyFileSync(path.join(dir, cli), path.join(folder, cli));
  const prefix = mode === 'url' ? `http://127.0.0.1:${server.address().port}` : '.';
  const target = prefix + '/' + cli;
  const install = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--save-dev'];
  if (mode === 'offline') install.push('--offline');
  await run('npm', [...install, target], folder);
  const metadata = verifyInstalledCliMetadata(folder);
  const execute = (...args) => run('npx', ['--no-install', '--offline', 'ashfox', ...args], folder);
  assert.equal((await execute('--version')).toString().trim(), metadata.version);
  assert.match((await execute('--help')).toString(), /init <new-folder>/);
  assert.equal(JSON.parse(await execute('doctor', '--json')).ok, true);
  if (mode === 'offline') await direct(folder);
  await verifyCreatedProject(execute, folder);
  await verifyStandaloneBuilds(execute);
  fs.rmSync(path.join(folder, 'node_modules'), { recursive: true });
  await run('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], folder);
  assert.equal(JSON.parse(await execute('doctor', '--json')).ok, true);
};

async function direct(folder) {
  const bin = installed(folder);
  const root = path.join(folder, '.ashfox-direct'),
    launcher = path.join(root, 'ashfox.cjs');
  const call = (file, args, fault = 'ok') =>
    run(process.execPath, ['-r', __filename, file, folder, fault, ...args.split(' ')], folder);
  const check = 'upgrade --check',
    pin = '--version v' + older;
  const tar = gunzipSync(fs.readFileSync(path.join(folder, cli))).toString('latin1');
  const json = contract.packageManifest(version, engines);
  const change = (fields) =>
    tar.replace(json, JSON.stringify({ ...JSON.parse(json), ...fields }).padEnd(json.length));
  // Equal byte sums preserve header checksums for the extra document and escape.
  const start = (name) => tar.lastIndexOf('package/' + name + '\0');
  const readme = tar.slice(start('README.md'), start('language.d.ts'));
  const doc = readme.replace('README.md', 'NEWS.log\0');
  assert.ok(doc.startsWith('package/NEWS.log'));
  const packages = {
    old: (doc + change({ description: 'New', note: 'Text' })).replaceAll(version, older),
    probe: tar.replace('#!/usr/bin/env node', 'throw Error("bad");'),
    archive: 'bad',
    escape: tar.replace('package/LICENSE', 'package/../badQ'),
    wrong: change({ version: older }),
    scripts: change({ scripts: { install: 'exit 1' } }),
    dependency: change({ dependencies: { extra: '*' } }),
    node: change({ engines: { node: '>=999' } }),
    bin: change({ bin: { ashfox: 'other' } }),
  };
  for (const [name, text] of Object.entries(packages))
    fs.writeFileSync(path.join(folder, name + '.tgz'), gzipSync(Buffer.from(text, 'latin1')));
  const snapshot = () =>
    require('../shared')
      .collectDirectoryFiles(folder, { ignoredDirs: [] })
      .map(({ fullPath }) => hash(fs.readFileSync(fullPath)));
  const before = snapshot();
  await assert.rejects(call(bin, 'upgrade'), /upgrade.refused/);
  assert.match(String(await call(bin, check)), /equal/);
  assert.deepEqual(snapshot(), before);
  await call(bin, 'install-direct ' + pin);
  const launch = (args, fault) => call(launcher, args, fault);
  const skill = 'skills install ashfox --client codex --scope project';
  const next = path.join(root, 'next');
  fs.linkSync(bin, next);
  await assert.rejects(launch('upgrade'), /upgrade.refused/);
  fs.unlinkSync(next);
  const old = JSON.parse(fs.readFileSync(path.join(root, 'active'))).generation;
  await launch(skill);
  assert.match(String(await launch(check)), /behind/);
  const bad = 'digest malformed checksum escape archive wrong scripts dependency bin'.split(' ');
  const faults =
    'network rate redirect truncated tag draft mutable probe ENOSPC EACCES locked stage interrupt activation';
  for (const fault of [...faults.split(' '), ...bad, 'node']) {
    const error = bad.includes(fault) ? /upgrade.verification/ : undefined;
    const expected = fault === 'node' ? /Node.js >=999/ : error;
    await assert.rejects(launch('upgrade', fault), expected, fault);
    assert.equal(String(await launch('--version')).trim(), older);
  }
  const race = [launch('upgrade'), launch('upgrade')];
  const results = await Promise.all([Promise.allSettled(race), launch('--help')]);
  assert.ok(results[0].some((result) => result.status === 'fulfilled'));
  assert.equal(JSON.parse(await launch('doctor --json')).result.version, version);
  assert.match(String(await launch('upgrade')), /equal/);
  assert.match(String(await launch('upgrade', 'ahead')), /ahead/);
  await assert.rejects(call(path.join(root, old, 'ashfox.cjs'), 'upgrade'), /upgrade.refused/);
  await launch(skill + ' --replace');
  await launch('upgrade ' + pin);
  assert.equal(String(await launch('--version')).trim(), older);
}
const main = async () => {
  verify(directory);
  const server = await startTgzServer(directory);
  try {
    for (const mode of ['url', 'offline']) await verifyInstallationMode(directory, server, mode);
    console.log('Release URL/offline installation, version, exports and lockfile restoration pass');
  } finally {
    server.close();
  }
};
main().finally(() => fs.rmSync(temp, { recursive: true, force: true }));
