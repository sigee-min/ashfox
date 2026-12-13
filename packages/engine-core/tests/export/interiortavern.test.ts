import { showcaseEntryNames } from '../support/showcasecache';
import { testShowcaseInteriorsInGlb } from '../support/interiorglb';
const pending = testShowcaseInteriorsInGlb(showcaseEntryNames('structures').slice(0, 1)).catch(
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
