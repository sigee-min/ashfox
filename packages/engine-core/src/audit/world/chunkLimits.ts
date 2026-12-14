/**
 * GLB cap for nominal chunks up to 64 m. Raised from 1536 KiB for the #688 light bake, then a final time to 2048 KiB:
 * merging only along exact affine `_LIGHT_ST` corner fields adds vertices on lamp-lit facades.
 */
export const MAX_CHUNK_GLB_BYTES = 2048 * 1024;
