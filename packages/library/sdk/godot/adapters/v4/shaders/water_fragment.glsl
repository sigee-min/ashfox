uniform vec3 uWaterAbsorbCoeff = vec3(ASHFOX_WATER_EXTINCTION);
uniform vec3 uWaterShoreAbsorbCoeff = vec3(ASHFOX_WATER_EXTINCTION);
uniform vec3 uWaterShallowCol = vec3(ASHFOX_WATER_SHALLOW_SCATTER);
uniform float fresnel_f0 = ASHFOX_WATER_FRESNEL_F0;
uniform float fresnel_max = ASHFOX_WATER_FRESNEL_MAX;
uniform float min_alpha = ASHFOX_WATER_MIN_ALPHA;
uniform float ggx_roughness = ASHFOX_WATER_ROUGHNESS;
uniform float toksvig_m = ASHFOX_WATER_TOKSVIG_DIST_M;
uniform float toksvig_gain = ASHFOX_WATER_TOKSVIG_ROUGHNESS_GAIN;
uniform float uHasRippleMap = 0.0;
uniform float uFoamStyle = 1.0;
uniform float uFoamPersistenceS = 1.8;
uniform float uFoamBandWidthM = ASHFOX_WATER_CONTACT_FOAM_DEPTH_M;
uniform float uChoppiness = ASHFOX_WATER_CHOPPINESS;
uniform float uWaterCausticOctaves;
uniform float uCloudCoverage;
uniform float uDaylight = 1.0;
uniform vec3 uSkyIrradiance;
uniform float uHasExternalSsr = 0.0;
uniform float uSsrWeight = 1.0;
uniform sampler2D uSsrColorMap : hint_default_black, filter_linear;

// @ashfox:ripple-start
vec3 sampleRipple(vec2 uv, float gain) {
  if (uHasRippleMap > 0.5) {
    vec3 m = texture(ripple_map, uv).xyz * 2.0 - 1.0;
    return normalize(vec3(m.x * gain, 1.0, m.y * gain));
  }
  vec2 p = uv * 8.0;
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);
  float a = ashfoxHash21(i);
  float b = ashfoxHash21(i + vec2(1.0, 0.0));
  float c = ashfoxHash21(i + vec2(0.0, 1.0));
  float d = ashfoxHash21(i + vec2(1.0, 1.0));
  vec2 grad = du * vec2(mix(b - a, d - c, u.y), mix(c - a, d - b, u.x));
  float k = -gain * 0.44;
  return normalize(vec3(grad.x * k, 1.0, grad.y * k));
}

// @ashfox:ripple-end
vec3 sceneViewPosition(vec2 uv, mat4 invProjection) {
  vec4 view = invProjection * vec4(uv * 2.0 - 1.0, texture(depth_texture, uv).r, 1.0);
  return view.xyz / view.w;
}

bool waterUvInside(vec2 uv, float margin) {
  return uv.x > margin && uv.x < 1.0 - margin && uv.y > margin && uv.y < 1.0 - margin;
}

bool waterRawDepthValid(float rawDepth) {
  return rawDepth > 0.000001 && rawDepth <= 1.0;
}

void fragment() {
  float vViewZ = max(-VERTEX.z, 0.001);
  float centerRawDepth = texture(depth_texture, SCREEN_UV).r;
  bool centerDepthOk = waterRawDepthValid(centerRawDepth);
  vec3 centerView = centerDepthOk ? sceneViewPosition(SCREEN_UV, INV_PROJECTION_MATRIX) : vec3(0.0, 0.0, -10000.0);
  float centerSceneZ = -centerView.z;
  if (centerDepthOk && centerSceneZ + 0.025 < vViewZ) discard;
  vec3 toCam = CAMERA_POSITION_WORLD - v_world_pos;
  float dist = length(toCam);
  vec3 V = dist > 0.001 ? toCam / dist : vec3(0.0, 1.0, 0.0);
  vec3 L = normalize(sun_dir);
// @ashfox:surface-start
  vec3 surfN = normalize(v_world_norm);
  float isVert = 1.0 - abs(surfN.y);

  float crestMask = clamp(vCascade.x, 0.0, 1.0);
  float fallMask = clamp(max(vCascade.y, smoothstep(ASHFOX_WATER_FALL_VERT_MIN, ASHFOX_WATER_FALL_VERT_MAX, isVert)), 0.0, 1.0);
  float impactMask = clamp(vCascade.z, 0.0, 1.0);

  float flowSpd = length(vFlow);
  float t = water_time * max(flow_speed, 0.0);
  float phaseRate = ASHFOX_WATER_FLOW_PHASE_RATE;
  float p0 = fract(t * phaseRate);
  float p1 = fract(p0 + 0.5);
  float pBlend = abs(p0 * 2.0 - 1.0);

  float toksvig = max(toksvig_m, 0.001);
  float distNormFade = 1.0 - smoothstep(toksvig, toksvig * 5.0, dist);
  vec2 worldXZ = v_world_pos.xz;
  float fallUvY = UV.y * ASHFOX_WATER_UV_METRES;
  float gravStretch = sqrt(max(1.0 + 19.6 * max(fallUvY, 0.0), 1.0));
  vec2 fallFlowUv = vec2(UV.x, (fallUvY / (0.85 + 0.22 * gravStretch)) / ASHFOX_WATER_UV_METRES);
  vec2 baseUv = mix(worldXZ / ASHFOX_WATER_UV_METRES, fallFlowUv, step(0.35, isVert));
  vec2 flowOffset0 = vFlow * (p0 * 0.55);
  vec2 flowOffset1 = vFlow * (p1 * 0.55);
  float waveAmp = max(wave_height, 0.0) * (1.0 - fallMask * 0.35);
  float chopGain = clamp(uChoppiness / 0.35, 0.25, 2.5);
  float gain = (0.36 + 0.64 * distNormFade) * waveAmp * chopGain;
  vec3 tangN = vec3(0.0, 1.0, 0.0);
  if (gain > 0.002) {
    if (flowSpd < 0.04) {
      tangN = sampleRipple(baseUv * 1.45 + vec2(t * 0.015, -t * 0.011), gain);
    } else {
      vec3 nA = sampleRipple(baseUv * 1.45 - flowOffset0 + vec2(t * 0.015, -t * 0.011), gain);
      vec3 nB = sampleRipple(baseUv * 1.85 - flowOffset1 + vec2(-t * 0.013, t * 0.018) + vec2(0.37, 0.61), gain);
      tangN = normalize(mix(nA, nB, pBlend));
    }
  }

  vec3 N = surfN;
  if (isVert < 0.35) {
    vec3 upRef = abs(surfN.z) < 0.95 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
    vec3 Tvec = normalize(cross(upRef, surfN));
    vec3 Bvec = cross(surfN, Tvec);
    N = normalize(Tvec * tangN.x + surfN * tangN.y + Bvec * tangN.z);
  } else {
    vec3 rightVec = normalize(cross(vec3(0.0, 1.0, 0.0), surfN));
    vec3 downVec = cross(surfN, rightVec);
    N = normalize(surfN * tangN.y + rightVec * tangN.x * 0.55 + downVec * tangN.z * 0.55);
  }

  float rainMask = ashfoxWetSkyMask(v_sky_exposure, uAshfoxRainIntensity, ASHFOX_WET_DRY_CUTOFF) * (1.0 - fallMask) * (1.0 - isVert);
  if (rainMask > 0.001) {
    float ripT = uAshfoxRippleTime > 0.0 ? uAshfoxRippleTime : water_time;
    vec3 rainRipN = ashfoxWetRippleNormal(worldXZ * 0.85, ripT, uAshfoxRainIntensity, vec2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
    N = normalize(mix(N, rainRipN, clamp(rainMask * 0.48, 0.0, 0.48)));
  }

// @ashfox:surface-end
  float contactDepthM = centerDepthOk ? max(centerSceneZ - vViewZ, 0.0) : 0.0;
  float thickness = PROJECTION_MATRIX[3][3] == 1.0 ? contactDepthM : contactDepthM * dist / vViewZ;
  vec3 waveDelta = N - surfN;
  vec3 refrNormal = isVert < 0.35
    ? normalize(vec3(waveDelta.x, max(abs(N.y), 0.15), waveDelta.z))
    : tangN;
  vec2 offset = ashfoxWaterRefractOffset(refrNormal, thickness, refraction * mix(1.0, 0.75, fallMask), 24.0);
  vec2 refrUvRaw = SCREEN_UV + offset / VIEWPORT_SIZE;
  bool validRefr = false;
  vec2 safeRefrUv = SCREEN_UV;
  vec3 bedView = centerView;
  if (dot(offset, offset) > 0.0 && waterUvInside(refrUvRaw, 0.002)) {
    float rawRefrDepth = texture(depth_texture, refrUvRaw).r;
    if (waterRawDepthValid(rawRefrDepth)) {
      vec3 refrView = sceneViewPosition(refrUvRaw, INV_PROJECTION_MATRIX);
      float refrViewZ = -refrView.z;
      if (refrViewZ > 0.0 && refrViewZ < 1000000.0 && refrViewZ >= vViewZ - 0.015) {
        validRefr = true;
        safeRefrUv = refrUvRaw;
        bedView = refrView;
      }
    }
  }
  vec3 bedWorldPos = (INV_VIEW_MATRIX * vec4(bedView, 1.0)).xyz;
  vec2 opticalDepths = waterOpticalDepths(v_world_pos, bedWorldPos);
  float viewPathM = opticalDepths.x;
  float vertDepthM = opticalDepths.y;
  float clarityValue = clamp(clarity, 0.05, 0.99);

  float marine = clamp(v_marine, 0.0, 1.0);
  float skyAccess = clamp(v_sky_access, 0.03, 1.0);
  vec3 sunIrrad = ashfoxSunIrradiance(sun_color, L.y) * skyAccess;
  float rainOvercast = clamp(uAshfoxRainIntensity * 0.55 + uAshfoxSurfaceWetness * 0.15, 0.0, 0.65);
  float daylightScale = mix(0.35, 1.0, clamp(uDaylight, 0.0, 1.0));
  vec3 skyIrradBase = length(uSkyIrradiance) > 0.001 ? uSkyIrradiance : mix(horizon_color, sky_color, 0.5);
  vec3 ambientIrrad = skyIrradBase * skyAccess * daylightScale * (1.0 - rainOvercast * 0.35);
  vec3 directSunIrrad = sunIrrad * (1.0 - rainOvercast * 0.65);
  vec3 extinction = mix(uWaterShoreAbsorbCoeff, uWaterAbsorbCoeff, marine);
  float sinSunSq = max(1.0 - max(L.y, 0.0) * max(L.y, 0.0), 0.0);
  float cosSunWater = sqrt(max(1.0 - sinSunSq * 0.5627813, 0.06));
  float sunPathM = vertDepthM / cosSunWater;
  vec3 transmit = ashfoxWaterTransmittance(extinction, viewPathM, sunPathM);
  vec3 inScatter = ashfoxWaterSingleScatter(uWaterShallowCol, directSunIrrad * clamp(L.y, 0.0, 1.0), ambientIrrad);
  vec3 body = ashfoxBeerLambertBody(texture(screen_texture, safeRefrUv).rgb, inScatter, transmit);

  float reflAccess = ashfoxWaterReflectionAccess(v_sky_access);
  float fresnel = ashfoxSchlickFresnel(dot(N, V), fresnel_f0, fresnel_max);
  float reflWeight = fresnel * reflAccess;

  float clearSkyGate = (1.0 - smoothstep(0.55, 0.80, clamp(uCloudCoverage, 0.0, 1.0))) * (1.0 - rainOvercast * 0.85);
  float causticDistFade = ashfoxWaterCausticDistanceFade(dist);
  float causticGain = max(caustics_strength, 0.0) / ASHFOX_WATER_DEFAULT_CAUSTICS;
  if (uDaylight > 0.002 && vertDepthM > 0.0 && L.y > 0.0 && causticDistFade > 0.0 && clearSkyGate > 0.002 && fallMask < 0.999 && reflWeight < 0.92) {
    vec3 causticRgb = transmit * sunIrrad;
    float causticVis = max(causticRgb.r, max(causticRgb.g, causticRgb.b)) * (1.0 - reflWeight) * clearSkyGate * (1.0 - fallMask) * causticGain * clamp(L.y, 0.0, 1.0) * causticDistFade;
    if (causticVis > 0.002) {
      float causticOct = dist > 8.0 ? min(uWaterCausticOctaves, 1.0) : uWaterCausticOctaves;
      vec3 rawCaustics = ashfoxWaterSunCaustics(bedWorldPos, v_world_pos.y, L, t, causticGain, extinction, causticOct);
      body += waterBedCausticLight(rawCaustics, sunIrrad, extinction, viewPathM) * (clearSkyGate * (1.0 - fallMask) * causticDistFade * smoothstep(0.002, 0.012, causticVis));
    }
  }

  float sssWeight = clamp(v_wave_crest * 0.75 + crestMask * 0.95 + fallMask * 0.45, 0.0, 1.2);
  body += ashfoxWaterSss(V, L, sunIrrad, vec3(ASHFOX_WATER_SSS_TINT), sssWeight * (0.35 + 0.65 * clarityValue));

  vec3 R = reflect(-V, N);
  R.y = max(R.y, 0.03);
  // Pure sky horizon-to-zenith env miss (no duplicate sun lobe; GGX sun specular added once below).
  vec3 envMiss = mix(horizon_color, sky_color, pow(clamp(R.y, 0.0, 1.0), 0.55));
  if (uHasExternalSsr > 0.5) {
    vec4 ssrSample = texture(uSsrColorMap, SCREEN_UV);
    envMiss = mix(envMiss, ssrSample.rgb, clamp(ssrSample.a * uSsrWeight, 0.0, 1.0));
  }
  vec3 refl = envMiss * reflAccess;

  float surfaceAlpha = ashfoxWaterSurfaceAlpha(transmit, reflWeight, min_alpha);
  vec3 col = ashfoxWaterComposite(body, refl, transmit, reflWeight, surfaceAlpha, ASHFOX_WATER_HAS_SCENE_COLOR);

  float spec = ashfoxGgxToksvigSpec(N, V, L, ggx_roughness, dist, vec2(toksvig_m, toksvig_gain));
  col += sunIrrad * spec * fresnel;

  float foamBandM = max(uFoamBandWidthM > 0.001 ? uFoamBandWidthM : ASHFOX_WATER_CONTACT_FOAM_DEPTH_M, 0.02);
  vec2 flowUv = mix(
    worldXZ - vFlow * (t * 0.55),
    vec2(UV.x * ASHFOX_WATER_UV_METRES * 1.35, fallUvY / (0.85 + 0.25 * gravStretch) - t * 2.15),
    fallMask
  );
  float foamCrest = clamp(max(crestMask, max(fallMask * 0.75, impactMask)), 0.0, 1.0);
  float foam = ashfoxWaterFoam(vertDepthM, flowUv, t, foamCrest, uFoamStyle, foam_strength, foamBandM, uFoamPersistenceS) * (0.35 + 0.65 * distNormFade);
  float foamMix = clamp(foam * 0.68, 0.0, 0.68);
  vec3 foamCol = vec3(ASHFOX_WATER_FOAM_COLOR) * ashfoxWaterIrradiance(ambientIrrad, directSunIrrad, max(dot(surfN, L), L.y * fallMask));
  col = mix(col, foamCol, foamMix);
  float cascadeSheetAlpha = clamp(mix(ASHFOX_WATER_CASCADE_ALPHA_MIN, ASHFOX_WATER_CASCADE_ALPHA_MAX, foam), ASHFOX_WATER_CASCADE_ALPHA_MIN, ASHFOX_WATER_CASCADE_ALPHA_MAX);
  float alpha = ashfoxWaterCompositeAlpha(mix(max(surfaceAlpha, foam * 0.52), cascadeSheetAlpha, fallMask), ASHFOX_WATER_HAS_SCENE_COLOR);

  col = mix(col, vAshfoxAerial.rgb, vAshfoxAerial.a);
  if (underwater_factor > 0.0) {
    float cosThetaI = max(0.0, dot(-V, N));
    float winMask = smoothstep(ASHFOX_WATER_SNELL_CRIT_LO, ASHFOX_WATER_SNELL_CRIT_HI, cosThetaI);
    vec3 refrAirDir = dot(-V, -N) < -ASHFOX_WATER_SNELL_CRIT_COS ? normalize(refract(-V, -N, 1.333)) : normalize(vec3(-V.x, 0.05, -V.z));
    vec3 winSky = ashfoxWaterSkyFallback(refrAirDir, L, horizon_color, sky_color, sun_color);
    vec3 tirCol = vec3(ASHFOX_WATER_UW_TINT) * 0.62 + body * 0.45;
    float godRayGain = god_ray_strength / ASHFOX_WATER_DEFAULT_GOD_RAYS;
    float uwRays = uDaylight > 0.002 ? waterUnderwaterRays(worldXZ, t, L.y, clearSkyGate * (1.0 - fallMask), godRayGain) : 0.0;
    vec3 uwSurfCol = mix(tirCol, winSky, winMask) + vec3(ASHFOX_WATER_UW_TINT) * sunIrrad * uwRays * (0.35 + 0.65 * winMask);
    vec3 uwAtten = exp(-dist * vec3(ASHFOX_WATER_UW_EXT) * mix(1.4, 0.6, clamp(underwater_clarity, 0.05, 0.99)));
    vec3 uwFinal = mix(vec3(ASHFOX_WATER_UW_TINT), uwSurfCol, uwAtten);
    col = mix(col, uwFinal, underwater_factor);
    alpha = mix(alpha, mix(0.94, 0.52, winMask), underwater_factor);
  }

  col = softShoulderCap(col, ASHFOX_WATER_BLOOM_SAFE_MAX_LUM);
  if (alpha < 0.999) {
    col = ashfoxWaterSceneComposite(col, textureLod(screen_texture, SCREEN_UV, 0.0).rgb, alpha);
  }
  ALBEDO = col;
  NORMAL = normalize((VIEW_MATRIX * vec4(N, 0.0)).xyz);
  ROUGHNESS = clamp(ggx_roughness, 0.04, 0.08);
  SPECULAR = clamp(reflWeight, 0.0, 1.0);
}
