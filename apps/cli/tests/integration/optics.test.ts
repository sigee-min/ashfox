import assert from 'node:assert/strict';
import path from 'node:path';
import { optics } from './support/optics';

const files = require('./captureGroups.json') as Readonly<Record<string, string>>;
const groups = Object.keys(files).filter((key) => files[key] === path.basename(__filename));
const checks = new Map(Object.entries(optics).map(([name, check]) => ['optics-' + name, check]));

async function main() {
  assert.deepEqual(groups.sort(), [...checks.keys()].sort(), 'captureGroups.json');
  const selected = process.env.ASHFOX_CAPTURE_GROUP;
  for (const group of selected ? [selected] : groups) {
    const check = checks.get(group);
    assert.ok(check, group);
    await check();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
