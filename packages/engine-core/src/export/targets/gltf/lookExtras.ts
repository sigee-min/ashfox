import type { ResolvedLook } from '../../../../../../packages/library/sdk/spec/look';
import { readResolvedLook } from '../../../../../../packages/library/sdk/spec/lookWire';
import type { GltfDocument } from './contract';

/** Writes the compiler-owned look record without replacing other Ashfox extras. */
export const withLookExtras = (
  document: GltfDocument,
  look: ResolvedLook | undefined,
): GltfDocument =>
  look === undefined
    ? document
    : {
        ...document,
        extras: {
          ...document.extras,
          ashfox: { ...document.extras?.ashfox, look: readResolvedLook(look) },
        },
      };
