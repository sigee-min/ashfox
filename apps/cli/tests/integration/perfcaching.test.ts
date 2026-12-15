import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkCache } from './support/cache';
async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashfox-cache-'));
  try {
    await checkCache(temp, false);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
