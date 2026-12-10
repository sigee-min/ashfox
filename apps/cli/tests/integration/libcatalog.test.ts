'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(__dirname, '../../../..');
const cli = path.join(root, 'apps/cli/dist/ashfox.cjs');

const runCli = (args: string[], cwd = root) =>
  spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
  });

const singleEntryWorkspaceJson = (name: string, ignore: readonly string[] = []): string =>
  JSON.stringify({
    format: 'ashfox-workspace',
    version: 2,
    name,
    packages: [
      {
        name: 'models',
        root: 'assets/models',
        manifest: {
          format: 'ashfox-package',
          version: 1,
          entries: [{ name: 'probe', path: 'probe.ashfox' }],
          modules: [],
          dependencies: [],
        },
      },
    ],
    include: ['assets/**/*.ashfox'],
    ignore,
    build: { directory: 'dist/build' },
    exports: [],
  });

const assertGraphMismatch = (wsPath: string, cwd: string, code: string, file: string): void => {
  for (const args of [
    ['check', wsPath],
    ['library', 'std', 'catalog', '--workspace', wsPath, '--json'],
  ]) {
    const res = runCli(args, cwd);
    assert.equal(
      res.status,
      1,
      `Expected exit 1 for ${args.join(' ')}: ${res.stdout}${res.stderr}`,
    );
    const report = JSON.parse(res.stdout) as {
      ok: boolean;
      diagnostics: readonly { code: string; file?: string }[];
    };
    assert.equal(report.ok, false);
    assert.equal(report.diagnostics[0]?.code, code);
    assert.equal(report.diagnostics[0]?.file, file);
  }
};

const testCatalogGraphValidation = (temp: string): void => {
  const dir = path.join(temp, 'graph-invalid');
  fs.mkdirSync(path.join(dir, 'assets/models'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'assets/ignored'), { recursive: true });
  const wsPath = path.join(dir, '.ashfoxworkspace');
  const write = (rel: string, body: string) => fs.writeFileSync(path.join(dir, rel), body);
  // 1. Missing declared entry matches check with source.missing.
  fs.writeFileSync(wsPath, singleEntryWorkspaceJson('graph-invalid'));
  assertGraphMismatch(wsPath, temp, 'source.missing', 'assets/models/probe.ashfox');
  // 2. Included undeclared import matches check with source.invalid.
  write(
    'assets/models/probe.ashfox',
    'ashfox 1\nmodel probe {\n  import "./extra.ashfox" as h;\n}\n',
  );
  write(
    'assets/models/extra.ashfox',
    'ashfox 1\nmodule extra {\n  import "std/model/rig/biped" as b;\n}\n',
  );
  assertGraphMismatch(wsPath, temp, 'source.invalid', 'assets/models/extra.ashfox');
  // 3. Ignored undeclared import matches check with source.import.
  fs.unlinkSync(path.join(dir, 'assets/models/extra.ashfox'));
  fs.writeFileSync(wsPath, singleEntryWorkspaceJson('graph-invalid', ['assets/ignored/**']));
  write(
    'assets/models/probe.ashfox',
    'ashfox 1\nmodel probe {\n  import "../ignored/secret.ashfox" as h;\n}\n',
  );
  write(
    'assets/ignored/secret.ashfox',
    'ashfox 1\nmodule secret {\n  import "std/model/rig/biped" as b;\n}\n',
  );
  assertGraphMismatch(wsPath, temp, 'source.import', 'assets/models/probe.ashfox');
};

const main = (): void => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-libcatalog-'));
  try {
    testCatalogGraphValidation(temp);
    process.stdout.write('libcatalog: catalog and check diagnostics match\n');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};

main();
