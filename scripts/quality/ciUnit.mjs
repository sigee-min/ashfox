import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readPlan } from './ciContract.mjs';
import deadline from '../tests/deadline.js';
const { supervise, detached } = deadline;

export const runUnit = (id, args, ms) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      detached,
      env: { ...process.env, ...deadline.groupEnv },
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
});
if (import.meta.main) {
  const plan = readPlan(process.env.ASHFOX_CI_PLAN);
  const id = process.argv[2];
  if (!Object.hasOwn(commands, id) || !plan.scope.flags[id === 'oracle' ? 'products' : id])
    throw new Error('Unplanned command ' + id);
  const { delivery, block, products } = plan.budgets;
  const ms = { site: delivery, docs: delivery, oracle: block, products }[id];
  const started = Date.now();
  await runUnit(id, [commands[id]], ms);
  const wallMs = Date.now() - started;
  console.log(JSON.stringify({ id, wallMs, budgetMs: ms }));
  if (process.env.RUNNER_TEMP && ['site', 'docs'].includes(id)) {
    const dir = path.join(process.env.RUNNER_TEMP, 'ashfox-timings');
    mkdirSync(dir, { recursive: true });
    const key = '.github/actions/ci-delivery/action.yml#' + id;
    writeFileSync(
      path.join(dir, id + '.json'),
      JSON.stringify({
        suite: 'delivery',
        slot: 'tests-' + process.env.SHARD + '-' + id,
        wallMs,
        units: { [key]: wallMs },
      }),
    );
  }
}
