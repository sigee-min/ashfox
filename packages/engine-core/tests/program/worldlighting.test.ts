import { assertLightingRuntime, assertShowcaseWorldLighting } from '../support/worldlighting';

// Split by showcase world: each world compiles and lights its chunks in its own unit.
const run = async (): Promise<void> => {
  assertLightingRuntime();
  await assertShowcaseWorldLighting('thornhold_basin');
  console.log('world lighting thornhold tests ok');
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
