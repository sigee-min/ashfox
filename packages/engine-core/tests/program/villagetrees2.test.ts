import { district } from '../support/district';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { assertVillageTrees } from '../support/villagetrees';

// Split from villagetrees.test.ts (#345, #506): density gate, planted spaces and chunk GLB
// budget in every remaining fixture world.
const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  for (const id of ['plaza_ring', 'crossroads', 'main_street']) {
    assertVillageTrees(district(id));
  }
  console.log('villagetrees2: fixture world village trees pass density and the GLB budget');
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
