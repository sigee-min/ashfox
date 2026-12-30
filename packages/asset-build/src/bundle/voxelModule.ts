import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The CLI embeds the loader. Source builds read the same shipped module on demand.
export const loadVoxelModule =
  typeof ASHFOX_LOAD_VOXEL_MODULE === 'function'
    ? ASHFOX_LOAD_VOXEL_MODULE
    : () =>
        readFileSync(
          join(__dirname, '../../../library/sdk/voxel-core/generated/ashfox-voxel.wasm'),
        );

// Each worker evaluates its own bundle and has its own global scope.
globalThis.ASHFOX_LOAD_VOXEL_MODULE = loadVoxelModule;
