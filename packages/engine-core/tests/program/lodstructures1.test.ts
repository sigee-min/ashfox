import { assertShowcaseStructureLods } from '../support/structurelod';

// Split from lod.test.ts: showcase structure LODs in round-robin part 1 of 2, one unit each.
const pending = assertShowcaseStructureLods(1, 2).then(() => {
  console.log('showcase structure lod part 1/2 tests ok');
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
