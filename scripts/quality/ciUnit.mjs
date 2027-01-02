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
    { site: 20000, docs: 20000, oracle: 240000, products: 300000, voxel: 900000 }[id],
  );
}
