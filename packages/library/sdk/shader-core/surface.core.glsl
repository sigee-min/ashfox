// Pure world surface kernels. Tuning arguments are projected from the spec by the emitter.
uint ashfoxBlockHash(ivec3 cell) {
  uint h = uint(ashfoxHash21(vec2(float(cell.x), float(cell.z))) * 65536.0);
  h = h ^ (uint(cell.x) * 73856093u);
  h = h ^ (uint(cell.y) * 19349663u);
  h = h ^ (uint(cell.z) * 83492791u);
  h = (h ^ (h >> 16u)) * 2146121005u;
  h = (h ^ (h >> 15u)) * 2221713035u;
  return h ^ (h >> 16u);
}

// Mask bits: 1 = quarter turns, 2 = mirror, 4 = offset. Pivot is zero for derivatives.
vec2 ashfoxUvLinear(vec2 uv, uint hash, uint mask, float pivot) {
  uint turn = hash & 3u;
  vec2 result = uv;
  if ((mask & 1u) != 0u) {
    if (turn == 1u) { result = vec2(pivot - uv.y, uv.x); }
    if (turn == 2u) { result = vec2(pivot - uv.x, pivot - uv.y); }
    if (turn == 3u) { result = vec2(uv.y, pivot - uv.x); }
  }
  if ((mask & 2u) != 0u && (hash & 4u) != 0u) {
    result.x = pivot - result.x;
  }
  return result;
}

vec2 ashfoxStochasticUv(vec2 uv, uint hash, uint mask) {
  vec2 result = ashfoxUvLinear(uv, hash, mask, 1.0);
  if ((mask & 4u) != 0u) {
    result += vec2(float((hash >> 8u) & 255u), float((hash >> 16u) & 255u)) / 256.0;
  }
  return result;
}

// Return the transformed UV and the two transformed, unwrapped texture gradients.
vec2 ashfoxStochasticUvGrad(vec2 uv, vec2 dx, vec2 dy, uint hash, uint mask, out vec2 gradX, out vec2 gradY) {
  gradX = ashfoxUvLinear(dx, hash, mask, 0.0);
  gradY = ashfoxUvLinear(dy, hash, mask, 0.0);
  return ashfoxStochasticUv(uv, hash, mask);
}

float ashfoxSurfaceMacroSignal(vec3 worldPos, vec2 macroScales) {
  float nearNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
  float farNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
  return clamp(0.65 * nearNoise + 0.35 * farNoise, -1.0, 1.0);
}

// Components: relative albedo value, hue shift, relative roughness.
vec3 ashfoxMacroVariation(vec3 worldPos) {
  float signal = ashfoxSurfaceMacroSignal(worldPos, vec2(ashfoxSurfaceTuning(macroNearM), ashfoxSurfaceTuning(macroFarM)));
  return signal * vec3(ashfoxSurfaceTuning(macroAlbedoAmp), ashfoxSurfaceTuning(macroHueAmp), -ashfoxSurfaceTuning(macroRoughnessAmp));
}

float ashfoxEdgeBand(float distanceM, float widthM) {
  return 1.0 - smoothstep(0.0, widthM, max(0.0, distanceM));
}

// Edges ordered -U, +U, -V, +V; kinds 0=none, 1=exposed, 2=contact, 3=ground.
// Only exposed edges bevel. Return tangent-plane tilt XY and highlight weight Z.
vec3 ashfoxEdgeBevel(vec4 edgeDist, uvec4 edgeKind) {
  float widthM = ashfoxSurfaceTuning(bevelWidthM);
  vec4 band = vec4(
    edgeKind.x == 1u ? ashfoxEdgeBand(edgeDist.x, widthM) : 0.0,
    edgeKind.y == 1u ? ashfoxEdgeBand(edgeDist.y, widthM) : 0.0,
    edgeKind.z == 1u ? ashfoxEdgeBand(edgeDist.z, widthM) : 0.0,
    edgeKind.w == 1u ? ashfoxEdgeBand(edgeDist.w, widthM) : 0.0);
  vec2 tilt = vec2(band.y - band.x, band.w - band.z);
  return vec3(tilt, max(max(band.x, band.y), max(band.z, band.w)) * ashfoxSurfaceTuning(bevelHighlightGain));
}

float ashfoxContactBand(float distanceM, uint kind) {
  return kind >= 2u ? ashfoxEdgeBand(distanceM, ashfoxSurfaceTuning(borderWidthM)) : 0.0;
}

float ashfoxWeatherGradient(float heightM, float extentM, float falloff) {
  return exp(-max(0.0, heightM) * falloff / extentM);
}

// Weights in moss, grime, damp, dust order. Contact and ground height are independent.
vec4 ashfoxWeatherMask(vec4 edgeDist, uvec4 edgeKind, float heightAboveGround, float skyExposure) {
  float contact = max(max(ashfoxContactBand(edgeDist.x, edgeKind.x), ashfoxContactBand(edgeDist.y, edgeKind.y)),
    max(ashfoxContactBand(edgeDist.z, edgeKind.z), ashfoxContactBand(edgeDist.w, edgeKind.w)));
  float sky = clamp(skyExposure, 0.0, 1.0);
  float moss = ashfoxWeatherGradient(heightAboveGround, ashfoxSurfaceTuning(mossHeightM), ashfoxSurfaceTuning(mossFalloff));
  float grime = ashfoxWeatherGradient(heightAboveGround, ashfoxSurfaceTuning(grimeHeightM), ashfoxSurfaceTuning(grimeFalloff));
  float damp = ashfoxWeatherGradient(heightAboveGround, ashfoxSurfaceTuning(dampHeightM), ashfoxSurfaceTuning(dampFalloff));
  float dust = ashfoxWeatherGradient(heightAboveGround, ashfoxSurfaceTuning(dustHeightM), ashfoxSurfaceTuning(dustFalloff));
  return vec4(max(contact, moss) * (1.0 - sky), max(contact, grime), max(contact, damp) * (1.0 - sky), dust * sky);
}

// Tangent-plane detail in xy, micro-roughness in z. Both come from the same value-noise cell.
vec3 ashfoxDetailSurface(vec3 worldPos, float classAmp, float detailScale) {
  vec2 p = (worldPos.xz + worldPos.y * vec2(0.37, 0.61)) / detailScale;
  vec2 cell = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  // Convert the cubic derivative to a slope over one fifth of a noise cell.
  vec2 slope = 1.2 * f * (1.0 - f);
  float a = ashfoxHash21(cell);
  float b = ashfoxHash21(cell + vec2(1.0, 0.0));
  float c = ashfoxHash21(cell + vec2(0.0, 1.0));
  float d = ashfoxHash21(cell + vec2(1.0, 1.0));
  vec2 gradient = slope * vec2(mix(b - a, d - c, u.y), mix(c - a, d - b, u.x));
  float value = mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  return vec3(gradient * clamp(classAmp, 0.0, 0.12), (value * 2.0 - 1.0) * classAmp);
}
