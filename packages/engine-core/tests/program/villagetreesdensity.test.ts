import { registerTest } from '../support/pending';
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
  console.log('villagetreesdensity: fixture world village trees pass density and the GLB budget');
};
registerTest(run());
