// Canonical world-space 3D cloud density, wind advection, shell geometry, and optical depth
// transport shared across sky dome, terrain CSM shadows, water direct lighting, and light shafts.
// Pure functions only (no uniforms or preprocessor directives) so every program shares one path.

// Deterministic 3D hashes for world-anchored gradient Perlin and cellular Worley fields.
vec3 ashfoxHash33(vec3 p) {
  p = vec3(
    dot(p, vec3(127.1, 311.7, 74.7)),
    dot(p, vec3(269.5, 183.3, 246.1)),
    dot(p, vec3(113.5, 271.9, 124.6))
  );
  return fract(sin(p) * 43758.5453123);
}

float ashfoxCloudRemap(float val, float lo, float hi, float newLo, float newHi) {
  return newLo + (val - lo) * (newHi - newLo) / max(hi - lo, 0.0001);
}

// Smooth 3D gradient Perlin noise in [0, 1] (zero 2D slice banding).
float ashfoxPerlin3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float n000 = dot(ashfoxHash33(i + vec3(0.0, 0.0, 0.0)) * 2.0 - 1.0, f - vec3(0.0, 0.0, 0.0));
  float n100 = dot(ashfoxHash33(i + vec3(1.0, 0.0, 0.0)) * 2.0 - 1.0, f - vec3(1.0, 0.0, 0.0));
  float n010 = dot(ashfoxHash33(i + vec3(0.0, 1.0, 0.0)) * 2.0 - 1.0, f - vec3(0.0, 1.0, 0.0));
  float n110 = dot(ashfoxHash33(i + vec3(1.0, 1.0, 0.0)) * 2.0 - 1.0, f - vec3(1.0, 1.0, 0.0));
  float n001 = dot(ashfoxHash33(i + vec3(0.0, 0.0, 1.0)) * 2.0 - 1.0, f - vec3(0.0, 0.0, 1.0));
  float n101 = dot(ashfoxHash33(i + vec3(1.0, 0.0, 1.0)) * 2.0 - 1.0, f - vec3(1.0, 0.0, 1.0));
  float n011 = dot(ashfoxHash33(i + vec3(0.0, 1.0, 1.0)) * 2.0 - 1.0, f - vec3(0.0, 1.0, 1.0));
  float n111 = dot(ashfoxHash33(i + vec3(1.0, 1.0, 1.0)) * 2.0 - 1.0, f - vec3(1.0, 1.0, 1.0));
  float nx00 = mix(n000, n100, u.x);
  float nx10 = mix(n010, n110, u.x);
  float nx01 = mix(n001, n101, u.x);
  float nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z) * 0.5 + 0.5;
}

float ashfoxPerlinFbm3(vec3 p) {
  float s = 0.0;
  vec3 q = p;
  for (int i = 0; i < 3; i++) {
    float w = i == 0 ? 0.54 : (i == 1 ? 0.30 : 0.16);
    s += w * ashfoxPerlin3(q);
    q = i == 0 ? (q * 2.04 + vec3(11.3, 5.7, 17.1)) : (q * 2.07 + vec3(7.1, 13.4, 3.9));
  }
  return s;
}

// Inverted 3D Worley F1 cellular noise in [0, 1] for puffy billowing cloud lobes.
float ashfoxWorley3(vec3 p) {
  vec3 cell = floor(p);
  vec3 f = fract(p);
  float minD2 = 1.73;
  for (int z = -1; z <= 1; z++) {
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec3 off = vec3(float(x), float(y), float(z));
        vec3 pt = off + ashfoxHash33(cell + off) * 0.85 + 0.075 - f;
        minD2 = min(minD2, dot(pt, pt));
      }
    }
  }
  return clamp(1.0 - sqrt(minD2), 0.0, 1.0);
}

// Altitude shaping: flat condensation base, rounded cumulus tops, deeper stratocumulus under storm cover.
float ashfoxCloudHeightProfile(float h01, float coverage, float stormDeck) {
  float baseIn = smoothstep(0.0, mix(0.14, 0.09, stormDeck), h01);
  float cumulusOut = 1.0 - smoothstep(mix(0.42, 0.72, coverage), mix(0.86, 1.0, coverage), h01);
  float anvilOut = 1.0 - smoothstep(0.76, 1.0, h01);
  return baseIn * mix(cumulusOut, anvilOut, stormDeck * 0.68);
}

// World-anchored 3D Perlin-Worley density with open sky gaps and crisp cauliflower erosion.
float ashfoxSampleCloudDensity(
  vec3 p,
  float h01,
  float coverage,
  float optDensity,
  float stormDeck,
  bool highDetail
) {
  float profile = ashfoxCloudHeightProfile(h01, coverage, stormDeck);
  if (profile <= 0.002) return 0.0;
  float perlin = ashfoxPerlinFbm3(p);
  float worleyMacro = ashfoxWorley3(p * 1.15 + vec3(3.1, -1.7, 5.4));
  // Nubis-style Perlin-Worley carving: preserves open clear sky gaps instead of flattening into a sheet.
  float pw = clamp(perlin * 0.68 + worleyMacro * 0.52 - 0.18, 0.0, 1.0);
  float cov = clamp(coverage, 0.0, 1.0);
  float covLo = mix(0.68, 0.28, cov);
  float baseD = clamp((pw * (0.45 + 0.72 * profile) - covLo) / max(1.0 - covLo, 0.12), 0.0, 1.0);
  baseD *= profile;
  if (baseD <= 0.003) return 0.0;
  if (highDetail) {
    float erodeW = 0.70 * ashfoxWorley3(p * 2.85 + vec3(-4.2, 2.6, 8.7)) +
      0.30 * ashfoxPerlin3(p * 4.8 + vec3(9.4, -3.1, 1.8));
    float edgeMask = 1.0 - smoothstep(0.08, 0.72, baseD);
    baseD = clamp((baseD - (1.0 - erodeW) * 0.40 * edgeMask) / max(1.0 - (1.0 - erodeW) * 0.24 * edgeMask, 0.22), 0.0, 1.0);
    // Sharpen outer silhouette slightly so volumetric cumulus puffs read as sculpted lobes, not fog smudges.
    baseD = smoothstep(0.02, 0.46, baseD) * max(baseD, 0.35);
  }
  return baseD * optDensity;
}

float ashfoxCloudRadius(vec3 p) {
  return length(vec3(p.x, p.y + 18000.0, p.z)) - 18000.0;
}

// Analytic concentric spherical-shell intersection [tEnter, tExit] eliminating flat 2D horizon rings.
vec2 ashfoxCloudShellSpan(float dirY, float camY, float baseAlt, float slabThick) {
  float rPlanet = 18000.0;
  float rOrigin = rPlanet + clamp(camY, 0.0, baseAlt * 0.85);
  float rInner = rPlanet + baseAlt;
  float rOuter = rInner + slabThick;
  float mu = clamp(dirY, -1.0, 1.0);
  float tInner = -rOrigin * mu + sqrt(max(rOrigin * rOrigin * (mu * mu - 1.0) + rInner * rInner, 0.0));
  float tOuter = -rOrigin * mu + sqrt(max(rOrigin * rOrigin * (mu * mu - 1.0) + rOuter * rOuter, 0.0));
  float tEnter = max(0.0, tInner);
  float tExit = max(tEnter, min(tOuter, tEnter + 1800.0));
  return vec2(tEnter, tExit);
}

// Shared effective cloud deck parameters: (effCover, effDensity, effContrast, slabThickM).
vec4 ashfoxCloudLayerState(
  float coverage,
  float density,
  float contrast,
  float storm
) {
  float s = clamp(storm, 0.0, 1.0);
  float cov0 = clamp(coverage, 0.0, 1.0);
  float effCover = mix(cov0, max(cov0, 0.92), s);
  float effDensity = max(density, 0.0) * (1.0 + s * 0.85);
  float effContrast = max(contrast, 0.0) * (1.0 + s * 0.40);
  float slabThick = mix(145.0, 290.0, effCover);
  return vec4(effCover, effDensity, effContrast, slabThick);
}

// Shared horizontal cloud-lobe scale so sky puffs and land/water shadows align at world scale.
float ashfoxCloudInvScale(float slabThick) {
  return 1.65 / max(slabThick * 1.05, 160.0);
}

// Shared world-anchored wind advection offset used identically by sky, terrain, water, and shafts.
vec3 ashfoxCloudWindOffset(float time, vec2 windDir, float windSpeed, float slabThick) {
  float invScale = ashfoxCloudInvScale(slabThick);
  vec2 wDir = length(windDir) > 0.001 ? normalize(windDir) : vec2(0.9207, 0.3902);
  return vec3(wDir.x, 0.06, wDir.y) * (time * max(windSpeed, 0.0) * invScale);
}

// Indirect overcast hemisphere blend factor (NOT used for direct sun visibility).
float ashfoxCloudOvercastFactor(float coverage, float density, float contrast) {
  float cov = clamp(coverage, 0.0, 1.0);
  float dens = max(density, 0.0);
  if (cov <= 0.001 || dens <= 0.001) return 0.0;
  float covWeight = smoothstep(0.35, 0.90, cov);
  if (covWeight <= 0.0) return 0.0;
  float beerK = 1.75 + 0.72 * max(contrast, 0.0);
  return clamp(1.0 - exp(-covWeight * dens * beerK), 0.0, 1.0);
}

// Integrates solar optical depth through the exact same world-space 3D cloud volume as the sky.
float ashfoxCloudOpticalDepth(
  vec3 worldPos,
  vec3 sunDir,
  float altitude,
  float coverage,
  float density,
  float contrast,
  float storm,
  float time,
  vec2 windDir,
  float windSpeed,
  int lightSteps
) {
  if (sunDir.y <= 0.004 || coverage <= 0.001 || density <= 0.001 || lightSteps <= 0) {
    return 0.0;
  }
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, storm);
  float effCover = layer.x;
  float effDensity = layer.y;
  float slabThick = layer.w;
  float baseAlt = clamp(altitude, 90.0, 900.0);
  if (worldPos.y >= baseAlt + slabThick) return 0.0;
  float stormDeck = smoothstep(0.66, 0.96, effCover);
  float sy = max(sunDir.y, 0.08);
  vec3 rayDir = vec3(sunDir.x, sy, sunDir.z);
  float dirLen = length(rayDir);
  rayDir = dirLen > 0.0001 ? rayDir / dirLen : vec3(0.0, 1.0, 0.0);
  float tEnter = max(0.0, (baseAlt - worldPos.y) / max(rayDir.y, 0.08));
  float marchLen = min(slabThick / max(rayDir.y, 0.16), 900.0);
  int steps = lightSteps > 6 ? 6 : lightSteps;
  float stepLen = marchLen / float(steps);
  float invScale = ashfoxCloudInvScale(slabThick);
  vec3 windOffset = ashfoxCloudWindOffset(time, windDir, windSpeed, slabThick);
  float sigma = mix(0.048, 0.062, stormDeck);
  float od = 0.0;
  for (int i = 0; i < 6; i++) {
    if (i >= steps) break;
    float t = tEnter + (float(i) + 0.5) * stepLen;
    vec3 wp = worldPos + rayDir * t;
    float h01 = clamp((wp.y - baseAlt) / slabThick, 0.0, 1.0);
    od += ashfoxSampleCloudDensity(wp * invScale + windOffset, h01, effCover, effDensity, stormDeck, false) * (stepLen * sigma);
  }
  return max(od, 0.0);
}

// Converts integrated solar optical depth into bounded direct transmittance using cloud contrast.
float ashfoxCloudTransmittanceFromDepth(float opticalDepth, float contrast, float sunY) {
  if (opticalDepth <= 0.0001 || sunY <= 0.004) return 1.0;
  float k = 0.68 + 0.42 * max(contrast, 0.0);
  float horizonFade = smoothstep(0.004, 0.10, sunY);
  float raw = exp(-opticalDepth * k);
  return mix(1.0, clamp(raw, 0.0, 1.0), horizonFade);
}

// Direct world-space cloud shadow transmittance toward sunDir (no 2D plane approximations).
float ashfoxCloudTransmittance(
  vec3 worldPos,
  vec3 sunDir,
  float altitude,
  float coverage,
  float density,
  float contrast,
  float storm,
  float time,
  vec2 windDir,
  float windSpeed,
  int lightSteps
) {
  if (sunDir.y <= 0.004 || coverage <= 0.001 || density <= 0.001 || lightSteps <= 0) {
    return 1.0;
  }
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, storm);
  float od = ashfoxCloudOpticalDepth(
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
    lightSteps
  );
  return ashfoxCloudTransmittanceFromDepth(od, layer.z, sunDir.y);
}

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
}
