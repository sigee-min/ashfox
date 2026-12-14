// Water surface kernels: thickness-scaled refraction, sun-driven cellular caustics, and procedural foam.
// Requires noise and waterOptics.

// Screen-space refraction offset in pixels: grows with water thickness, clamped to maxPx, zero at contact.
vec2 ashfoxWaterRefractOffset(vec3 normalTS, float thicknessM, float strength, float maxPx) {
  float t = max(thicknessM, 0.0);
  float s = max(strength, 0.0);
  float cap = max(maxPx, 0.0);
  if (t <= 0.0 || s <= 0.0 || cap <= 0.0) {
    return vec2(0.0, 0.0);
  }
  float depthScale = 1.0 - exp(-t * 0.85);
  vec2 raw = normalTS.xz * (depthScale * s * cap);
  float len = sqrt(dot(raw, raw));
  if (len > cap) {
    return raw * (cap / len);
  }
  return raw;
}

// Single-octave cellular Voronoi ridge pattern for sun-driven caustics.
float ashfoxWaterCausticCell(vec2 p, float time) {
  vec2 cellBase = floor(p);
  vec2 fracP = fract(p);
  float minDistSq = 4.0;
  for (int iy = 0; iy < 3; iy++) {
    for (int ix = 0; ix < 3; ix++) {
      vec2 offset = vec2(float(ix) - 1.0, float(iy) - 1.0);
      vec2 cell = cellBase + offset;
      float h1 = ashfoxHash21(cell);
      float h2 = ashfoxHash21(cell + vec2(37.2, 17.9));
      vec2 jitter = vec2(sin(time * 0.9 + h1 * 6.2831853), cos(time * 0.8 + h2 * 6.2831853)) * 0.38;
      vec2 delta = offset + vec2(0.5, 0.5) + jitter - fracP;
      minDistSq = min(minDistSq, dot(delta, delta));
    }
  }
  return pow(saturate(sqrt(minDistSq) * 1.15), 3.2);
}

// Animated pattern in water-surface coordinates, also visible from below.
float ashfoxWaterCausticPattern(vec2 surfXZ, float time, float octaves) {
  float c0 = ashfoxWaterCausticCell(surfXZ * 0.85 + vec2(time * 0.08, -time * 0.06), time);
  float pattern = c0;
  if (octaves >= 1.5) {
    float c1 = ashfoxWaterCausticCell(surfXZ * 1.65 + vec2(-time * 0.11, time * 0.09) + vec2(11.3, 7.1), time * 1.25);
    pattern = c0 * 0.62 + c1 * 0.38;
  }
  return pattern;
}

// Sun-driven bed caustics: Snell-projects bedWorld to surfaceY along refracted sunDir (n = 1.333),
// evaluates 1 or 2 cellular octaves, and scales by sun N.L, daylight, and sun-path Beer-Lambert.
vec3 ashfoxWaterSunCausticsOctaves(vec3 bedWorld, float surfaceY, vec3 sunDir, float time, float strength, vec3 rgbExtinction, float octaves) {
  float depthM = surfaceY - bedWorld.y;
  if (depthM <= 0.0 || strength <= 0.0 || sunDir.y <= 0.0) {
    return ashfoxVec3(0.0);
  }
  float sunNdotL = saturate(sunDir.y);
  float daylight = smoothstep(0.0, 0.22, sunDir.y);
  vec2 refrHoriz = sunDir.xz * 0.7501875;
  float refrY = sqrt(max(1.0 - dot(refrHoriz, refrHoriz), 0.06));
  float sunPathM = depthM / refrY;
  vec2 surfXZ = bedWorld.xz + refrHoriz * sunPathM;
  float pattern = ashfoxWaterCausticPattern(surfXZ, time, octaves);
  float shoreFade = smoothstep(0.0, 0.06, depthM);
  vec3 sunTransmit = ashfoxBeerLambert(max(rgbExtinction, ashfoxVec3(0.0)), sunPathM);
  return sunTransmit * (pattern * strength * sunNdotL * daylight * shoreFade);
}

vec3 ashfoxWaterSunCaustics(vec3 bedWorld, float surfaceY, vec3 sunDir, float time, float strength, vec3 rgbExtinction) {
  return ashfoxWaterSunCausticsOctaves(bedWorld, surfaceY, sunDir, time, strength, rgbExtinction, 2.0);
}

// Procedural contact, flow-advected trail, and wave-crest foam; zero in open deep water away from crests.
float ashfoxWaterFoam(float depthDiffM, vec2 flowUv, float time, float crest, float style, float strength, float bandM, float persistenceS) {
  if (style < 0.5 || strength <= 0.0) {
    return 0.0;
  }
  float depth = max(depthDiffM, 0.0);
  float band = max(bandM, 0.02);
  float persist = clamp(persistenceS / 1.8, 0.25, 2.5);
  float drift = 1.0 / persist;
  float isSurf = smoothstep(1.0, 2.0, style) * (1.0 - smoothstep(2.0, 3.0, style));
  float isRapids = smoothstep(2.0, 3.0, style);
  float contactMask = 1.0 - smoothstep(0.0, band, depth);
  float trailMaxM = band * (1.0 + 0.65 * persist);
  float trailEnv = (1.0 - smoothstep(band * 0.2, trailMaxM, depth)) * smoothstep(0.0, band * 0.15, depth);
  float crestThresh = 0.48 - isSurf * 0.12 - isRapids * 0.16;
  float crestEnv = smoothstep(crestThresh, 0.92, saturate(crest));
  if (contactMask <= 0.0 && trailEnv <= 0.0 && crestEnv <= 0.0) {
    return 0.0;
  }
  float contactFoam = 0.0;
  float crestFoam = 0.0;
  if (contactMask > 0.0 || crestEnv > 0.0) {
    float n1 = ashfoxValueNoise(flowUv * 4.5 + vec2(time * 0.26, -time * 0.19) * drift);
    if (contactMask > 0.0) {
      float n2 = ashfoxValueNoise(flowUv * 11.0 - vec2(time * 0.17, time * 0.14) * drift);
      float innerEdge = 1.0 - smoothstep(0.0, band * 0.32, depth);
      contactFoam = contactMask * smoothstep(0.38, 0.80, n1 * 0.55 + n2 * 0.45 + innerEdge * 0.42);
    }
    crestFoam = crestEnv * smoothstep(0.42, 0.78, n1) * (0.45 + isSurf * 0.45 + isRapids * 0.55);
  }
  float trailFoam = 0.0;
  if (trailEnv > 0.0) {
    float trailN = ashfoxValueNoise(flowUv * 7.5 - vec2(time * 0.45, time * 0.28));
    float trailThresh = 0.56 - 0.08 * clamp(persist - 1.0, 0.0, 1.5);
    trailFoam = trailEnv * smoothstep(trailThresh, 0.88, trailN) * (0.45 + 0.35 * isRapids + 0.20 * isSurf);
  }
  float combined = max(max(contactFoam * (1.0 + isSurf * 0.30), trailFoam), crestFoam);
  return saturate(combined * strength);
}

float waterUnderwaterRays(vec2 surfaceXZ, float time, float sunY, float clearSkyGate, float strength) {
  float daylight = smoothstep(0.0, 0.22, sunY);
  if (strength <= 0.0 || daylight <= 0.0 || clearSkyGate <= 0.001) {
    return 0.0;
  }
  return ashfoxWaterCausticPattern(surfaceXZ, time, 1.0) * daylight * clearSkyGate * strength;
}
