import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './support/clispawn';
import { isPngBytes, writeGreenvaleWorkspace } from './support/greenvale';

// World CLI front/back renders; split from world.test.ts by case.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-worldviews-cli-'));
try {
  const worldPath = writeGreenvaleWorkspace(temp);
  const render = (view: string): Buffer => {
    const out = path.join(temp, `${view}.png`);
    const res = runCli('render', worldPath, '--view', view, '--output', out);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const png = fs.readFileSync(out);
    assert.ok(isPngBytes(png), `${view} renders a PNG`);
    return png;
  };
  assert.notEqual(render('front_view').equals(render('back_view')), true);
  console.log('world views cli tests ok');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
