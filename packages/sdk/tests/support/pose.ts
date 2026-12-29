import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import { installPoseModule } from '../../../library/sdk/three/core/pose';
export const installTestPoseModule = () =>
  installPoseModule(new WebAssembly.Module(new Uint8Array(loadVoxelModule())));
