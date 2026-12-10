import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import { compileShowcaseWorld } from '../support/showworld';
import { assertShowcaseVillageTrees } from '../support/villagetrees';

// Split from villagetrees.test.ts (#345, #506): density gate, planted spaces and chunk GLB
// budget in every remaining showcase world.
const run = async (): Promise<void> => {
  await waitForMeshoptEncoder();
  for (const id of ['aethelgard_openworld', 'frostspire_basin', 'thornhold_basin']) {
    assertShowcaseVillageTrees(compileShowcaseWorld(id));
  }
  console.log('villagetrees2: showcase world village trees pass density and the GLB budget');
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
