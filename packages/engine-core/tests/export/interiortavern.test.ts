import { testInteriorLayoutsInGlb } from '../support/interiorglb';

const pending = testInteriorLayoutsInGlb()
  .then((layouts) => console.log(`interior GLB ok (${layouts} room layouts)`))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
