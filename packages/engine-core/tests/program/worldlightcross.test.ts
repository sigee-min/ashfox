import { assertDistrictLighting } from '../support/worldlighting';

// Split by district plan: each world compiles and lights its chunks in its own unit.
const run = async (): Promise<void> => {
  await assertDistrictLighting('crossroads');
  console.log('world lighting crossroads tests ok');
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
