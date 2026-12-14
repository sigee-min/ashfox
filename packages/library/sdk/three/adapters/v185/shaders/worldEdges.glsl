#if ASHFOX_FACE_DATA
// Distances use the original metre UVs, before projection, randomisation or relief.
float ashfoxNearest(vec4 distances, uvec4 kinds, uint kind) {
  vec4 d = mix(vec4(1e4), distances, equal(kinds, uvec4(kind)));
  return min(min(d.x, d.y), min(d.z, d.w));
}

#if ASHFOX_BEVEL
// Recover the signed UV axes even on quarter-turned tops and flipped walls.
vec3 ashfoxTilt(vec2 tilt) {
  vec2 dx = dFdx(vAshfoxTerrainUv), dy = dFdy(vAshfoxTerrainUv);
  vec3 px = dFdx(vAshfoxWorldPos), py = dFdy(vAshfoxWorldPos);
  float det = dx.x * dy.y - dx.y * dy.x;
  vec3 u = px * dy.y - py * dx.y;
  vec3 v = py * dx.x - px * dy.x;
  if (all(equal(tilt, vec2(0.0))) || det == 0.0) return vec3(0.0);
  return mat3(viewMatrix) * (normalize(u) * tilt.x + normalize(v) * tilt.y) * sign(det);
}
#endif

#if ASHFOX_WEATHERING
vec4 ashfoxWeatherResponse(vec4 d, uvec4 kinds, float cavity, int surfaceId) {
  const int ids[ASHFOX_SURFACE_CLASS_COUNT] = ASHFOX_WEATHER_IDS;
  const vec4 response[5] = ASHFOX_WEATHER_RESPONSE;
  int id = ids[surfaceId];
  float sky = vAshfoxFace.w;
  if (id == ASHFOX_GRIME_ID) return response[id] * max(cavity, 1.0 - smoothstep(0.0, ASHFOX_GRIME_SKY, sky));
  if (id == ASHFOX_UNWEATHERED_ID || vAshfoxFace.z < 1.5) return vec4(0.0);
  float ground = ashfoxNearest(d, kinds, ASHFOX_GROUND);
  float contact = id == ASHFOX_DUST_ID ? ground : min(ground, ashfoxNearest(d, kinds, ASHFOX_WATER));
  if (contact >= ASHFOX_HEIGHTS[id]) return vec4(0.0);
  // The shared kernel's generic contact override would wet every recess.
  // Supply the classified distance instead and bound its exponential tails.
  vec4 weights = ashfoxWeatherMask(d, uvec4(0u), contact, sky);
  weights.w *= step(0.5, vAshfoxWorldNormal.y);
  return response[id] * (weights[id] * ashfoxEdgeBand(contact, ASHFOX_HEIGHTS[id]));
}
#endif
#endif
