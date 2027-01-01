// Canonical world-space 3D cloud density, wind advection, shell geometry, and optical depth
// transport shared across sky dome, terrain CSM shadows, water direct lighting, and light shafts.
// Pure kernels are generated from packages/library/sdk/shader-core/cloudDensity.core.glsl.

// @ashfox:generated-start cloudDensity
// @ashfox:generated-end cloudDensity

// Samples the bounded, texel-snapped world-space cloud transmittance field along sunDir.
// Falls back to the exact same 3D volume march when no cached field texture is bound.
float ashfoxSampleCloudTransmittanceField(
  sampler2D fieldTex,
  vec4 fieldWindow,
  float fieldReady,
  vec3 worldPos,
  vec3 sunDir,
  float altitude,
  float coverage,
  float density,
  float contrast,
  float storm,
  float time,
  vec2 windDir,
  float windSpeed
) {
  if (sunDir.y <= 0.004 || coverage <= 0.001 || density <= 0.001) {
    return 1.0;
  }
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, storm);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  if (worldPos.y >= baseAlt + layer.w) {
    return 1.0;
  }
  if (fieldReady > 0.5 && fieldWindow.z > 0.00001) {
    float sy = max(sunDir.y, 0.08);
    float tBase = max(0.0, (baseAlt - worldPos.y) / sy);
    vec2 hitXZ = worldPos.xz + sunDir.xz * tBase;
    vec2 uv = (hitXZ - fieldWindow.xy) * fieldWindow.z + 0.5;
    float edgeDist = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    if (edgeDist > 0.0) {
#if defined(__VERSION__) && __VERSION__ >= 300
      float fieldT = texture(fieldTex, clamp(uv, vec2(0.002), vec2(0.998))).r;
#else
      float fieldT = texture2D(fieldTex, clamp(uv, vec2(0.002), vec2(0.998))).r;
#endif
      float edgeFade = smoothstep(0.0, 0.06, edgeDist);
      return mix(1.0, fieldT, edgeFade);
    }
    return 1.0;
  }
#ifdef ASHFOX_CSM_PCSS
  // The sun pass bakes the field before opaque draws whenever clouds attenuate sunlight.
  return 1.0;
#else
  return ashfoxCloudTransmittance(
    worldPos,
    sunDir,
    altitude,
    coverage,
    density,
    contrast,
    storm,
    time,
    windDir,
    windSpeed,
    4
  );
#endif
}
