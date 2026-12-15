import { commandOutput } from './support/observecheck';
import { assertWorldPng } from './support/worldframe';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPngBytes, writeGreenvaleWorkspace } from './support/greenvale';

// World CLI default top render; split from world.test.ts by view, one render per file.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-greenvale-top-'));
void (async () => {
  try {
    const worldPath = writeGreenvaleWorkspace(temp);
    const topPng = path.join(temp, 'top.png');
    const res = await commandOutput(['render', worldPath, '--output', topPng], { timeout: 300000 });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const bytes = fs.readFileSync(topPng);
    assert.ok(isPngBytes(bytes));
    assertWorldPng(bytes, bytes.readUInt32BE(16), bytes.readUInt32BE(20), 'top');
    console.log('world top render cli test ok');
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
})();
