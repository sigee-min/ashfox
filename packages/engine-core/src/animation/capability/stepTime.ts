/** Maximum pre-step ramp duration (seconds) when lowering mixed STEP/LINEAR channels to glTF LINEAR. */
const GLTF_MIXED_STEP_MAX_RAMP_SECONDS = 0.0001;
const GLTF_MIXED_STEP_RAMP_TOL = 1e-7;

const F32_BITS = new Float32Array(1);
const U32_BITS = new Uint32Array(F32_BITS.buffer);

/** Smallest Float32 strictly greater than the non-negative Float32 `value`. */
const nextFloat32Up = (value: number): number => {
  F32_BITS[0] = value;
  U32_BITS[0] = U32_BITS[0]! + 1;
  return F32_BITS[0]!;
};

/**
 * Computes the serialized (Float32) pre-step timestamp strictly inside the serialized
 * `(fround(startTime), fround(endTime))` interval such that the serialized ramp
 * `fround(endTime) - preTime` stays within `GLTF_MIXED_STEP_MAX_RAMP_SECONDS`, or `null`
 * when Float32 precision cannot represent that bounded hold transition.
 */
export const gltfMixedStepPreTime = (startTime: number, endTime: number): number | null => {
  if (!(endTime > startTime) || startTime < 0) return null;
  const fStart = Math.fround(startTime);
  const fEnd = Math.fround(endTime);
  if (!(fEnd > fStart)) return null;
  const maxRamp = GLTF_MIXED_STEP_MAX_RAMP_SECONDS + GLTF_MIXED_STEP_RAMP_TOL;
  let candidate = Math.fround(Math.max(fStart, fEnd - GLTF_MIXED_STEP_MAX_RAMP_SECONDS));
  if (fEnd - candidate > maxRamp || candidate <= fStart) candidate = nextFloat32Up(candidate);
  return candidate > fStart && candidate < fEnd && fEnd - candidate <= maxRamp ? candidate : null;
};
