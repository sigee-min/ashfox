/**
 * Error budgets for adaptive keyframe decimation. The visual contract is a maximum
 * rotation error of 0.15 degrees per bone; the decimation budget keeps 0.01 degrees
 * in reserve for the normalized SHORT quantization of rotation outputs.
 */
export const ROTATION_ERROR_RADIANS = (0.14 * Math.PI) / 180;
/** Translation error in exported meters (after the unit scale is applied). */
export const TRANSLATION_ERROR = 0.00049;
/** Absolute scale-factor error. */
export const SCALE_ERROR = 0.00049;
/** Longest geodesic arc a single LINEAR rotation segment may span. */
export const MAX_QUAT_CHORD_RADIANS = Math.PI / 3;
