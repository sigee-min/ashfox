import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { commandOutput } from './support/observecheck';
import { assertWorldPng } from './support/worldframe';
import { isPngBytes, writeGreenvaleWorkspace } from './support/greenvale';
const render = async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-greenvale-'));
  try {
    const world = writeGreenvaleWorkspace(temp);
    const frame = async (view: string, width: number, height: number) => {
      const out = path.join(temp, view + '.png');
      const res = await commandOutput(['render', world, '--view', view, '--output', out]);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const bytes = fs.readFileSync(out);
      assertWorldPng(bytes, width, height, view);
      assert.ok(isPngBytes(bytes));
      assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height], view);
      return bytes;
    };
    for (const [a, b, w, h] of [
      ['perspective', 'rear', 320, 200],
      ['front_view', 'back_view', 160, 100],
    ] as const) {
      const [left, right] = await Promise.all([frame(a, w, h), frame(b, w, h)]);
      assert.ok(!left.equals(right), a + ' and ' + b + ' must render distinct frames');
    }
    await frame('trans_view', 160, 100);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
};
render().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
