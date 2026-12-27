'use strict';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  pkgSpec,
  runCliBin,
  withTempDir,
  writeFiles,
  writeWorkspace,
} from './support/observecheck';
import { BuildFailure, readSnapshot } from '@ashfox/asset-build';
import { settingsBuild } from './support/standalone';
import { readObservationFileSnapshot } from '../../src/observe/prepare';

withTempDir('ashfox-standalone-', async (temp) => {
  // 1. Cycle and missing import fail closed on standalone snapshot.
  const diagDir = path.join(temp, 'diag');
  writeFiles(diagDir, {
    'entry.ashfox': 'ashfox 1\nmodel entry { import "./a.ashfox" as a; }\n',
    'a.ashfox': 'ashfox 1\nmodule a { import "./b.ashfox" as b; }\n',
    'b.ashfox': 'ashfox 1\nmodule b { import "./a.ashfox" as a; }\n',
  });
  assert.throws(() => readSnapshot(path.join(diagDir, 'entry.ashfox')), {
    code: 'source.cycle',
  });
  writeFiles(diagDir, { 'b.ashfox': 'ashfox 1\nmodule b { import "./missing.ashfox" as m; }\n' });
  assert.throws(() => readSnapshot(path.join(diagDir, 'entry.ashfox')), {
    code: 'source.import',
  });
  const renderErr = (file: string) => {
    const res = runCliBin(['render', file]);
    assert.equal(res.signal, null, res.stderr);
    return {
      status: res.status,
      error: (JSON.parse(res.stderr) as { error: { code: string; message: string; file?: string } })
        .error,
    };
  };
  const missingLocal = renderErr(path.join(diagDir, 'entry.ashfox'));
  assert.equal(missingLocal.status, 1);
  assert.equal(missingLocal.error.code, 'source.import');
  assert.equal(missingLocal.error.file, 'b.ashfox');

  // Package import resolves against enclosing workspace diagnostics before rendering.
  const pkgErrDir = path.join(temp, 'pkg-err');
  const pkgErrEntry = path.join(pkgErrDir, 'entry.ashfox');
  const pkgErrWs = path.join(pkgErrDir, '.ashfoxworkspace');
  writeFiles(pkgErrDir, {
    'entry.ashfox': 'ashfox 1\nmodel entry { import "other/library" as a; }\n',
    '.ashfoxworkspace': '{broken',
  });
  let expectedWsError: BuildFailure | undefined;
  try {
    readSnapshot(pkgErrEntry);
  } catch (error) {
    assert.ok(error instanceof BuildFailure);
    expectedWsError = error;
  }
  assert.ok(expectedWsError);
  assert.equal(expectedWsError.code, 'workspace.config');
  const brokenRender = renderErr(pkgErrEntry);
  assert.equal(brokenRender.status, expectedWsError.exitCode);
  assert.equal(brokenRender.error.code, expectedWsError.code);
  assert.equal(brokenRender.error.message, expectedWsError.message);
  assert.ok(brokenRender.error.message.startsWith(`${pkgErrWs}: `));

  // Without an enclosing workspace, a package import retains its standalone source.import error.
  fs.rmSync(pkgErrWs);
  const noWsRender = renderErr(pkgErrEntry);
  assert.equal(noWsRender.status, 1);
  assert.equal(noWsRender.error.code, 'source.import');

  // Valid workspace resolution narrows to the selected entry and includes the package module.
  const pkgOkDir = path.join(temp, 'pkg-ok');
  writeFiles(pkgOkDir, {
    'assets/other/library.ashfox': 'ashfox 1\nmodule library {}\n',
    'assets/main/entry.ashfox': 'ashfox 1\nmodel entry { import "other/library" as a; }\n',
  });
  writeWorkspace(pkgOkDir, {
    name: 'pkg-ok',
    packages: [
      pkgSpec({
        name: 'other',
        root: 'assets/other',
        modules: [{ subpath: './library', path: 'library.ashfox' }],
      }),
      pkgSpec({
        name: 'main',
        root: 'assets/main',
        entries: ['entry'],
        dependencies: ['other'],
      }),
    ],
  });
  const pkgOkEntry = path.join(pkgOkDir, 'assets/main/entry.ashfox');
  const selected = readSnapshot(pkgOkEntry);
  assert.deepEqual(
    selected.files.filter((f) => f.path.startsWith('assets/')).map((f) => f.path),
    ['assets/main/entry.ashfox', 'assets/other/library.ashfox'],
  );
  assert.equal(readObservationFileSnapshot(pkgOkEntry).hash, selected.hash);

  // A std pack module that a one-file world imports may export structure files.
  const loneDir = path.join(temp, 'lone');
  writeFiles(loneDir, {
    'assets/worlds/lone.ashfox':
      'ashfox 1 world lone { import "std/world/prop/countryside" as plants; }',
  });
  const lone = path.join(loneDir, 'assets/worlds/lone.ashfox');
  assert.throws(() => readSnapshot(lone), /std\/world\/prop\/countryside.*libraries/);
  writeWorkspace(loneDir, {
    name: 'lone',
    packages: [pkgSpec({ name: 'worlds', root: 'assets/worlds', entries: ['lone'] })],
  });
  readObservationFileSnapshot(lone);

  const { writeWs, cliBuild } = settingsBuild(temp);
  // Layered audit precedence: workspace (fail) < env (pass) < --set (fail).
  writeWs({ audit: { spriteColorLimit: 1 } });
  assert.equal(cliBuild().status, 3);
  const file = path.join(temp, 'cfg/assets/worlds/salt_pan_fixture.ashfox');
  const host = runCliBin(['world', 'host', file], {
    input: '{"op":"open","file":"other.ashfox"}\n{"op":"state"}\n{"op":"close"}\n',
  });
  assert.equal(host.status, 0, host.stderr);
  const replies = host.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    replies.map((r) => r.ok),
    [true, false, true, true],
  );
  assert.equal(replies[0].state.revision.world, 'salt_pan_fixture');
  assert.ok(
    replies.every(
      (r) => !r.bytes && r.state.revision.baseDigest === replies[0].state.revision.baseDigest,
    ),
  );
});
