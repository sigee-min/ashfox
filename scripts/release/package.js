'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  isStrictSemVer,
  cli,
  entry,
  packageManifest,
} = require('../../apps/cli/src/upgrade/contract.ts');
const { readJson } = require('../shared');

const packageCli = (root, out) => {
  const { version, engines } = readJson(path.join(root, 'package.json'));
  if (!isStrictSemVer(version)) throw new Error('Invalid product version');
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-package-'));
  try {
    const cliDist = path.join(root, 'apps/cli/' + entry);
    if (process.env.ASHFOX_CLI_PREBUILT !== '1' || !fs.existsSync(cliDist)) {
      execFileSync(process.execPath, [path.join(root, 'apps/cli/build.js')], {
        cwd: root,
        stdio: 'inherit',
      });
    }
    fs.mkdirSync(path.join(stage, 'dist'));
    for (const [source, target] of [
      ['apps/cli/' + entry, entry],
      ['packages/internal-contracts/src/language.d.ts', 'language.d.ts'],
      ['apps/cli/README.md', 'README.md'],
      ['LICENSE', 'LICENSE'],
    ])
      fs.copyFileSync(path.join(root, source), path.join(stage, target));
    fs.chmodSync(path.join(stage, entry), 0o755);
    fs.writeFileSync(path.join(stage, 'package.json'), packageManifest(version, engines));
    fs.mkdirSync(out, { recursive: true });
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const result = JSON.parse(
      execFileSync(npm, ['pack', '--ignore-scripts', '--json'], {
        cwd: stage,
        encoding: 'utf8',
        shell: process.platform === 'win32',
      }),
    );
    fs.copyFileSync(path.join(stage, result[0].filename), path.join(out, cli));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
};
module.exports = { packageCli };
