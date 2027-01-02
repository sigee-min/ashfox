import { spawn } from 'node:child_process';
import deadline from '../tests/deadline.js';
const { supervise, detached } = deadline;

export const runUnit = (id, args, ms) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      detached,
      env: deadline.nestedEnv(process.env),
      stdio: 'inherit',
    });
    supervise(child, id, ms, reject);
    child.once('error', reject);
    child.once('close', (code, signal) =>
      code === 0 ? resolve() : reject(new Error(id + ' failed: ' + (signal ?? code))),
    );
  });

export const commands = Object.freeze({
  site: 'apps/site/scripts/docsRender.test.mjs',
  docs: 'apps/site/scripts/docsFences.test.mjs',
  oracle: 'scripts/quality/products.test.js',
  products: 'scripts/quality/products.js',
  voxel: 'scripts/quality/ciVoxel.mjs',
});
if (import.meta.main) {
  const id = process.argv[2];
  if (!Object.hasOwn(commands, id)) throw new Error('Unknown command ' + id);
  await runUnit(
    id,
    [commands[id]],
    { site: 9000, docs: 9000, oracle: 120000, products: 153825, voxel: 480000 }[id],
  );
}
