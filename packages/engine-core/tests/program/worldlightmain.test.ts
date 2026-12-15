import { registerTest } from '../support/pending';
import { assertDistrictLighting } from '../support/worldlighting';

// Split by district plan: each world compiles and lights its chunks in its own unit.
const run = async (): Promise<void> => {
  await assertDistrictLighting('main_street');
  console.log('world lighting main street tests ok');
};
registerTest(run());
