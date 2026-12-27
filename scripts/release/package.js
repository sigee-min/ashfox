'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
const { repositoryUrl } = require('./repository');
const { readJson } = require('../shared');
const { isStrictSemVer } = require('./validate');

const packageCli = (root, out) => {
  const { version, engines } = readJson(path.join(root, 'package.json'));
  if (!isStrictSemVer(version)) throw new Error('Invalid product version');
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-package-'));
  try {
    const cliDist = path.join(root, 'apps/cli/dist/ashfox.cjs');
    if (process.env.ASHFOX_CLI_PREBUILT !== '1' || !fs.existsSync(cliDist)) {
      execFileSync(process.execPath, [path.join(root, 'apps/cli/build.js')], {
        cwd: root,
        stdio: 'inherit',
      });
    }
    fs.mkdirSync(path.join(stage, 'dist'));
    for (const [source, target] of [
      ['apps/cli/dist/ashfox.cjs', 'dist/ashfox.cjs'],
      ['packages/internal-contracts/src/language.d.ts', 'language.d.ts'],
      ['apps/cli/README.md', 'README.md'],
      ['LICENSE', 'LICENSE'],
    ])
      fs.copyFileSync(path.join(root, source), path.join(stage, target));
    const types = ts.createProgram(
      [path.join(root, 'packages/engine-core/src/exports/blockHost.ts')],
      {
        declaration: true,
        emitDeclarationOnly: true,
        allowImportingTsExtensions: true,
        skipLibCheck: true,
        strict: true,
        types: [],
        target: ts.ScriptTarget.ES2022,
        rootDir: path.join(root, 'packages'),
        outDir: path.join(stage, 'types'),
      },
    );
    if (types.emit().emitSkipped) throw new Error('Cannot emit block host declarations');
    fs.appendFileSync(
      path.join(stage, 'language.d.ts'),
      "export * from './types/engine-core/src/exports/blockHost';\n",
    );
    fs.chmodSync(path.join(stage, 'dist/ashfox.cjs'), 0o755);
    fs.writeFileSync(
      path.join(stage, 'package.json'),
      JSON.stringify(
        {
          name: '@ashfox/cli',
          version,
          description: 'Assets as Code for voxel games',
          license: 'MIT',
          engines,
          main: 'dist/ashfox.cjs',
          types: 'language.d.ts',
          bin: { ashfox: 'dist/ashfox.cjs' },
          files: ['dist/ashfox.cjs', 'language.d.ts', 'types', 'README.md', 'LICENSE'],
          repository: { type: 'git', url: `${repositoryUrl}.git` },
        },
        null,
        2,
      ) + '\n',
    );
    fs.mkdirSync(out, { recursive: true });
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const result = JSON.parse(
      execFileSync(npm, ['pack', '--ignore-scripts', '--json'], {
        cwd: stage,
        encoding: 'utf8',
        shell: process.platform === 'win32',
      }),
    );
    fs.copyFileSync(path.join(stage, result[0].filename), path.join(out, 'ashfox-cli.tgz'));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
};
module.exports = { packageCli };
