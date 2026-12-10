import { assertShowcaseWorldLighting } from '../support/worldlighting';

// Split by showcase world: each world compiles and lights its chunks in its own unit.
const run = async (): Promise<void> => {
  await assertShowcaseWorldLighting('aethelgard_openworld');
  console.log('world lighting aethelgard tests ok');
};
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
const pending = run();
if (Array.isArray(bucket)) bucket.push(pending);
else
  pending.catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
