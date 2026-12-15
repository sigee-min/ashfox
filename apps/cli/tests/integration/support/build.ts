import assert from 'node:assert/strict';
import path from 'node:path';
import { mock } from 'node:test';
import { runBuildCommand } from '../../../src/commands/build';
const CLI_DIST = path.join(__dirname, '../../../dist/ashfox.cjs');
export const build = async (entry: string, signal: AbortSignal) => {
  const stdout = mock.method(process.stdout, 'write', () => true);
  try {
    await runBuildCommand(['build', entry], CLI_DIST, signal);
    assert.equal(stdout.mock.callCount(), 1);
    const json = JSON.parse(String(stdout.mock.calls[0]!.arguments[0]));
    assert.equal(json.ok, true);
    return json.result;
  } finally {
    stdout.mock.restore();
  }
};
