import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import { installSimulationModule } from '../../../library/sdk/spec/simulation';
export const installTestPoseModule = () =>
  installSimulationModule(new WebAssembly.Module(new Uint8Array(loadVoxelModule())));
