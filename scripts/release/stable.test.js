'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { readStable, sync } = require('./stable');
const { promote } = require('./promote');
const root = path.resolve(__dirname, '../..');
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-stable-'));
const write = (name, value) => {
  const file = path.join(directory, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value);
};
const read = (name) => fs.readFileSync(path.join(directory, name), 'utf8');
const documents = ['README.md', 'docs/guides/install.md', 'docs/guides/cli.md'];
const verifyPromotionRejections = async (options, release, assets) => {
  for (const [change, error] of [
    [{ isDraft: true }, /not public/],
    [{ isPrerelease: true }, /not public/],
    [{ isDraft: undefined }, /not public/],
    [{ isImmutable: false }, /immutable/],
    [{ tagName: 'v1.0.0' }, /tag/],
    [{ assets: assets.slice(1) }, /Missing/],
    [{ assets: [{ ...assets[0], url: 'https://example.com/cli' }, ...assets.slice(1)] }, /URL/],
  ]) {
    await assert.rejects(promote({ ...options, release: { ...release, ...change } }), error);
  }
  const snapshot = () => ['scripts/release/stable.json', ...documents].map((name) => read(name));
  const before = snapshot();
  for (const url of [
    assets[0].url.replace('https:', 'http:'),
    assets[0].url.replace('github.com', 'github.com.evil.example'),
    assets[0].url.replace('sigee-hub', 'other-owner'),
    assets[0].url.replace('sigee-hub', 'sigee-min'),
    assets[0].url.replace('/ashfox/', '/other-repo/'),
    assets[0].url.replace('v1.1.0', 'v1.0.0'),
    assets[0].url.replace('ashfox-cli.tgz', 'different.tgz'),
    assets[0].url + '?download=1',
  ]) {
    await assert.rejects(
      promote({
        ...options,
        release: { ...release, assets: [{ ...assets[0], url }, ...assets.slice(1)] },
        download: async () => assert.fail('invalid URL must fail before download'),
      }),
      /URL/,
    );
    assert.deepEqual(snapshot(), before);
  }
  await assert.rejects(
    promote({
      ...options,
      download: async () => {
        throw new Error('download interrupted');
      },
    }),
    /download interrupted/,
  );
  assert.deepEqual(snapshot(), before);
  await assert.rejects(
    promote({ ...options, download: async () => Buffer.from('bad') }),
    /differs/,
  );
  assert.deepEqual(snapshot(), before);
  assert.equal(readStable(directory).version, '1.0.0');
  const originalGuide = read('docs/guides/install.md');
  const originalCli = read('docs/guides/cli.md');
  write('docs/guides/cli.md', originalCli.replace('<!-- ashfox:availability -->', ''));
  await assert.rejects(promote(options), /Missing or duplicate/);
  assert.equal(readStable(directory).version, '1.0.0');
  assert.equal(
    read('docs/guides/install.md'),
    originalGuide,
    'invalid document does not partially update earlier documents',
  );
  write('docs/guides/cli.md', originalCli);
};

const verifySyncCycle = () => {
  write('scripts/release/stable.json', '{"version":"1.0.0"}');
  for (const name of documents) write(name, fs.readFileSync(path.join(root, name), 'utf8'));
  sync(false, directory);
  assert.equal(
    readStable(directory).cli,
    'https://github.com/sigee-hub/ashfox/releases/download/v1.0.0/ashfox-cli.tgz',
  );
  assert.equal(
    readStable(directory).starter,
    'https://github.com/sigee-hub/ashfox/releases/download/v1.0.0/starter.zip',
  );
  assert.equal(readStable(directory).onboarding, true);
  assert.match(read('docs/guides/install.md'), /ashfox init assets/);
  write(
    'docs/guides/install.md',
    read('docs/guides/install.md').replaceAll('/v1.0.0/', '/v0.9.0/'),
  );
  assert.throws(() => sync(true, directory), /Stale/);
  sync(false, directory);
  sync(true, directory);
  return read('README.md');
};

const verifyStableVersionValidation = () => {
  for (const version of ['1.0.1', '1.1.0', '2.0.0']) {
    write('scripts/release/stable.json', JSON.stringify({ version }));
    assert.equal(readStable(directory).onboarding, true);
  }
  for (const record of [
    { version: '1.1.0', extra: true },
    { version: '1.1.0-rc.1' },
    { version: '1.1.0+build.1' },
  ]) {
    write('scripts/release/stable.json', JSON.stringify(record));
    assert.throws(() => readStable(directory), /one stable/);
  }
};

const main = async () => {
  const originalReadme = verifySyncCycle();
  const assets = ['ashfox-cli.tgz', 'starter.zip', 'SHA256SUMS'].map((name) => ({
    name,
    url: `https://github.com/sigee-hub/ashfox/releases/download/v1.1.0/${name}`,
  }));
  for (const asset of assets) write(`dist/release/${asset.name}`, asset.name);
  const release = {
    tagName: 'v1.1.0',
    isDraft: false,
    isPrerelease: false,
    isImmutable: true,
    assets,
  };
  const options = {
    directory,
    version: '1.1.0',
    release,
    download: async (url) => Buffer.from(url.split('/').pop()),
  };
  await verifyPromotionRejections(options, release, assets);
  await promote(options);
  assert.equal(readStable(directory).version, '1.1.0');
  assert.equal(readStable(directory).onboarding, true);
  assert.ok(
    read('docs/guides/install.md').includes(
      'https://github.com/sigee-hub/ashfox/releases/download/v1.1.0/ashfox-cli.tgz',
    ),
  );
  assert.doesNotMatch(read('docs/guides/install.md'), /sigee-min/);
  assert.match(read('docs/guides/install.md'), /ashfox --version/);
  assert.match(read('docs/guides/install.md'), /ashfox init assets/);
  assert.match(read('docs/guides/install.md'), /assets\/assets\/sprites\/wayfinder_dial\.ashfox/);
  assert.doesNotMatch(
    read('docs/guides/install.md'),
    /ashfox capabilities|Download and extract|published 1.0.0/,
  );
  assert.equal(
    read('README.md'),
    originalReadme,
    'release promotion leaves the product README unchanged',
  );
  assert.match(read('docs/guides/install.md'), /ashfox doctor/);
  assert.doesNotMatch(read('docs/guides/cli.md'), /published 1.0.0/);
  sync(true, directory);
  await promote(options);
  await assert.rejects(promote({ ...options, version: '1.0.0' }), /backwards/);
  await promote({
    ...options,
    version: '1.2.0-rc.1',
    download: async () => assert.fail('prerelease download'),
  });
  assert.equal(readStable(directory).version, '1.1.0');
  verifyStableVersionValidation();
  console.log(
    'Stable promotion: public immutable bytes, complete first-run docs, retry and failure preservation pass',
  );
};
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(directory, { recursive: true, force: true }));
