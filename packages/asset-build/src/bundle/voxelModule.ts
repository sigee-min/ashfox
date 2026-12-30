import { readFileSync } from 'node:fs';
import { join } from 'node:path';

declare const ASHFOX_LOAD_VOXEL_MODULE: (() => Uint8Array) | undefined;

// The packaged host supplies the embedded binary. The source host registers
// this same loader before evaluating compiler modules.
export const loadVoxelModule =
  typeof ASHFOX_LOAD_VOXEL_MODULE === 'function'
    ? ASHFOX_LOAD_VOXEL_MODULE
    : () =>
        readFileSync(
          join(__dirname, '../../../library/sdk/voxel-core/generated/ashfox-voxel.wasm'),
        );
