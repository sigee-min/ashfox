'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { MAX_PUBLIC_ASSET_BYTES, checkPublicAssetSizes } = require('./build');
const root = path.resolve(__dirname, '../..');
const output = path.join(root, 'dist/public');
for (const name of ['agent.md', 'skills']) assert.ok(!fs.existsSync(path.join(output, name)));
for (const prefix of ['', 'ko/']) {
  assert.match(
    fs.readFileSync(path.join(output, prefix + 'docs/skills/ashfox/index.html'), 'utf8'),
    /ashfox docs schema/,
  );
  assert.match(
    fs.readFileSync(path.join(output, prefix + 'docs/guides/install/index.html'), 'utf8'),
    /ashfox skills install ashfox/,
  );
}
const sizeReport = checkPublicAssetSizes(output, MAX_PUBLIC_ASSET_BYTES);
assert.ok(sizeReport.largest.size <= MAX_PUBLIC_ASSET_BYTES);
const tmpSizeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-public-cap-'));
try {
  const nested = path.join(tmpSizeDir, 'nested/deep');
  fs.mkdirSync(nested, { recursive: true });
  const exact = path.join(nested, 'exact.bin');
  fs.writeFileSync(exact, Buffer.alloc(MAX_PUBLIC_ASSET_BYTES));
  assert.equal(checkPublicAssetSizes(tmpSizeDir).largest.size, MAX_PUBLIC_ASSET_BYTES);
  fs.writeFileSync(path.join(nested, 'over.bin'), Buffer.alloc(MAX_PUBLIC_ASSET_BYTES + 1));
  assert.throws(() => checkPublicAssetSizes(tmpSizeDir), /nested\/deep\/over\.bin.*25165825 B/u);
} finally {
  fs.rmSync(tmpSizeDir, { recursive: true, force: true });
}
const server = spawn(process.execPath, [path.join(__dirname, 'serve.js')], {
  cwd: root,
  env: { ...process.env, PORT: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const main = async () => {
  try {
    const origin = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Preview server did not start')), 10_000);
      let text = '';
      server.stdout.on('data', (chunk) => {
        text += chunk;
        const match = text.match(/http:\/\/127\.0\.0\.1:\d+/);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      server.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      server.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Preview exited: ${code}`));
      });
    });
    const agentResponse = await fetch(origin + '/docs/agent/');
    assert.equal(agentResponse.status, 200);
    assert.match(agentResponse.headers.get('content-type'), /text\/html/);
    const guide = await agentResponse.text();
    const stable = require('../release/stable').readStable(root);
    assert.ok(guide.includes(stable.cli));
    assert.doesNotMatch(guide, /\{\{stable/);
    const guideDocPaths = [...guide.matchAll(/https:\/\/ashfox\.io(\/docs\/[^"\s]+)/g)];
    await Promise.all([
      ...guideDocPaths.map(async (match) => {
        assert.equal((await fetch(origin + match[1])).status, 200, match[0]);
      }),
      ...['/', '/ko/', '/docs/', '/ko/docs/'].map(async (route) => {
        const response = await fetch(origin + route);
        assert.equal(response.status, 200, route);
      }),
    ]);
    const missing = await fetch(origin + '/missing-page');
    assert.equal(missing.status, 404);
    assert.match(await missing.text(), /Page not found/);
    console.log('Public deployment: localized guides served');
  } finally {
    server.kill('SIGTERM');
  }
};
void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
