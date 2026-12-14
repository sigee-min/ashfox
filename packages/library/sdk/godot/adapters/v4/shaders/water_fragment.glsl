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

vec2 waterOpticalDepths(vec3 surfaceWorld, vec3 bedWorld) {
  vec3 waterPath = bedWorld - surfaceWorld;
  return vec2(sqrt(dot(waterPath, waterPath)), max(-waterPath.y, 0.0));
}

vec3 waterBedCausticLight(vec3 caustics, vec3 sunIrrad, vec3 extinction, float viewPathM) {
  return caustics * sunIrrad * ashfoxBeerLambert(extinction, viewPathM);
}

float waterUnderwaterRays(vec2 surfaceXZ, float time, float sunY, float clearSkyGate, float strength) {
  float daylight = smoothstep(0.0, 0.22, sunY);
  if (strength <= 0.0 || daylight <= 0.0 || clearSkyGate <= 0.001) {
    return 0.0;
  }
  return ashfoxWaterCausticPattern(surfaceXZ, time, 1.0) * daylight * clearSkyGate * strength;
}

// @ashfox:ripple-start
vec3 sampleRipple(vec2 uv, float gain) {
  if (uHasRippleMap > 0.5) {
    vec3 m = texture(ripple_map, uv).xyz * 2.0 - 1.0;
    return normalize(vec3(m.x * gain, 1.0, m.y * gain));
  }
  float hL = ashfoxValueNoise(uv * 8.0 + vec2(-0.08, 0.0));
  float hR = ashfoxValueNoise(uv * 8.0 + vec2(0.08, 0.0));
  float hD = ashfoxValueNoise(uv * 8.0 + vec2(0.0, -0.08));
  float hU = ashfoxValueNoise(uv * 8.0 + vec2(0.0, 0.08));
  return normalize(vec3((hL - hR) * gain * 0.55, 1.0, (hD - hU) * gain * 0.55));
}

// @ashfox:ripple-end
vec3 sampleSkyFallback(vec3 dir, vec3 sunDir) {
  float h = clamp(dir.y, 0.0, 1.0);
  vec3 skyCol = mix(horizon_color, sky_color, pow(h, 0.55));
  float sunDot = max(dot(normalize(dir), sunDir), 0.0);
  return skyCol + sun_color * (pow(sunDot, 220.0) * 1.45 + pow(sunDot, 16.0) * 0.16);
}

vec3 softShoulderCap(vec3 col) {
  float lum = max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  float knee = 0.78;
  float cap = ASHFOX_WATER_BLOOM_SAFE_MAX_LUM;
  if (lum <= knee) return col;
  float excess = lum - knee;
  float span = cap - knee;
  float compressed = knee + span * (excess / (excess + span));
  return col * (compressed / lum);
}

float sceneZ(vec2 uv, mat4 invProjection) {
  vec4 view = invProjection * vec4(uv * 2.0 - 1.0, texture(depth_texture, uv).r, 1.0);
  return view.z / view.w;
}

void fragment() {
  float vViewZ = max(-VERTEX.z, 0.001);
  float centerSceneZ = -sceneZ(SCREEN_UV, INV_PROJECTION_MATRIX);
  if (centerSceneZ + 0.025 < vViewZ) discard;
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
  vec3 tangN;
  if (flowSpd < 0.04) {
    tangN = sampleRipple(baseUv * 1.45 + vec2(t * 0.015, -t * 0.011), gain);
  } else {
    vec3 nA = sampleRipple(baseUv * 1.45 - flowOffset0 + vec2(t * 0.015, -t * 0.011), gain);
    vec3 nB = sampleRipple(baseUv * 1.85 - flowOffset1 + vec2(-t * 0.013, t * 0.018) + vec2(0.37, 0.61), gain);
    tangN = normalize(mix(nA, nB, pBlend));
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
  float contactDepthM = max(centerSceneZ - vViewZ, 0.0);
  float thickness = PROJECTION_MATRIX[3][3] == 1.0 ? contactDepthM : contactDepthM * dist / vViewZ;
  vec2 offset = ashfoxWaterRefractOffset(tangN, thickness, refraction * mix(1.0, 0.75, fallMask), 24.0);
  vec2 refrUv = clamp(SCREEN_UV + offset / VIEWPORT_SIZE, vec2(0.002), vec2(0.998));
  vec2 safeRefrUv = -sceneZ(refrUv, INV_PROJECTION_MATRIX) >= vViewZ - 0.015 ? refrUv : SCREEN_UV;
  float depth = texture(depth_texture, safeRefrUv).r;
  vec4 bed = INV_PROJECTION_MATRIX * vec4(safeRefrUv * 2.0 - 1.0, depth, 1.0);
  vec3 bedWorldPos = (INV_VIEW_MATRIX * vec4(bed.xyz / bed.w, 1.0)).xyz;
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

  float clearSkyGate = (1.0 - smoothstep(0.55, 0.80, clamp(uCloudCoverage, 0.0, 1.0))) * (1.0 - rainOvercast * 0.85);
  if (vertDepthM > 0.0 && vertDepthM <= 12.0 && distNormFade >= 0.05 && clearSkyGate > 0.001) {
    float causticGain = max(caustics_strength, 0.0) / ASHFOX_WATER_DEFAULT_CAUSTICS;
    vec3 rawCaustics = uWaterCausticOctaves >= 1.5
      ? ashfoxWaterSunCaustics(bedWorldPos, v_world_pos.y, L, t, causticGain, extinction)
      : ashfoxWaterSunCausticsOctaves(bedWorldPos, v_world_pos.y, L, t, causticGain, extinction, 1.0);
    body += waterBedCausticLight(rawCaustics, sunIrrad, extinction, viewPathM) * clearSkyGate * (1.0 - fallMask);
  }

  float sssWeight = clamp(v_wave_crest * 0.75 + crestMask * 0.95 + fallMask * 0.45, 0.0, 1.2);
  body += ashfoxWaterSss(V, L, sunIrrad, vec3(ASHFOX_WATER_SSS_TINT), sssWeight * (0.35 + 0.65 * clarityValue));

  float reflAccess = smoothstep(0.18, 0.35, v_sky_access) * step(0.25, v_sky_access);
  vec3 R = reflect(-V, N);
  R.y = max(R.y, 0.03);
  vec3 envRefl = sampleSkyFallback(R, L);
  vec3 refl = envRefl * reflAccess;

  float fresnel = ashfoxSchlickFresnel(dot(N, V), fresnel_f0, fresnel_max);
  float reflWeight = fresnel * reflAccess;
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
  float foamCrest = clamp(max(v_wave_crest * max(marine, step(1.5, uFoamStyle) * 0.65), max(crestMask, max(fallMask * 0.75, impactMask))), 0.0, 1.0);
  float foam = ashfoxWaterFoam(contactDepthM, flowUv, t, foamCrest, uFoamStyle, foam_strength, foamBandM, uFoamPersistenceS) * (0.35 + 0.65 * distNormFade);
  float foamMix = clamp(foam * 0.68, 0.0, 0.68);
  col = mix(col, vec3(ASHFOX_WATER_FOAM_COLOR), foamMix);
  float cascadeSheetAlpha = clamp(mix(ASHFOX_WATER_CASCADE_ALPHA_MIN, ASHFOX_WATER_CASCADE_ALPHA_MAX, foam), ASHFOX_WATER_CASCADE_ALPHA_MIN, ASHFOX_WATER_CASCADE_ALPHA_MAX);
  float alpha = ashfoxWaterCompositeAlpha(mix(max(surfaceAlpha, foam * 0.52), cascadeSheetAlpha, fallMask), ASHFOX_WATER_HAS_SCENE_COLOR);

  if (underwater_factor > 0.001) {
    float cosThetaI = max(0.0, dot(-V, N));
    float winMask = smoothstep(ASHFOX_WATER_SNELL_CRIT_LO, ASHFOX_WATER_SNELL_CRIT_HI, cosThetaI);
    vec3 refrAirDir = dot(-V, -N) < -ASHFOX_WATER_SNELL_CRIT_COS ? normalize(refract(-V, -N, 1.333)) : normalize(vec3(-V.x, 0.05, -V.z));
    vec3 winSky = sampleSkyFallback(refrAirDir, L);
    vec3 tirCol = vec3(ASHFOX_WATER_UW_TINT) * 0.62 + body * 0.45;
    float godRayGain = god_ray_strength / ASHFOX_WATER_DEFAULT_GOD_RAYS;
    float uwRays = waterUnderwaterRays(worldXZ, t, L.y, clearSkyGate * (1.0 - fallMask), godRayGain);
    vec3 uwSurfCol = mix(tirCol, winSky, winMask) + vec3(ASHFOX_WATER_UW_TINT) * sunIrrad * uwRays * (0.35 + 0.65 * winMask);
    vec3 uwAtten = exp(-dist * vec3(ASHFOX_WATER_UW_EXT) * mix(1.4, 0.6, clamp(underwater_clarity, 0.05, 0.99)));
    col = mix(col, mix(vec3(ASHFOX_WATER_UW_TINT), uwSurfCol, uwAtten), underwater_factor);
    alpha = mix(alpha, mix(0.94, 0.52, winMask), underwater_factor);
  } else {
    col = mix(col, vAshfoxAerial.rgb, vAshfoxAerial.a);
  }

  col = softShoulderCap(col);
  ALBEDO = ashfoxWaterSceneComposite(col, texture(screen_texture, SCREEN_UV).rgb, alpha);
}
