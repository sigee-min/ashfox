import { registerTest } from '../support/pending';
import { assertDistrictLighting } from '../support/worldlighting';

// Split by district plan: each world compiles and lights its chunks in its own unit.
const run = async (): Promise<void> => {
  await assertDistrictLighting('crossroads');
  console.log('world lighting crossroads tests ok');
};
registerTest(run());
