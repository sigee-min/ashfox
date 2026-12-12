import {
  readResolvedCamera,
  type ResolvedCamera,
} from '../../../../../../packages/library/sdk/spec/camera';
import type { GltfDocument } from './contract';

/** Writes the compiler-owned record without replacing other Ashfox extras. */
export const withCameraExtras = (
  document: GltfDocument,
  camera: ResolvedCamera | undefined,
): GltfDocument =>
  camera === undefined
    ? document
    : {
        ...document,
        extras: {
          ...document.extras,
          ashfox: { ...document.extras?.ashfox, camera: readResolvedCamera(camera) },
        },
      };
