uniform float uTime;
uniform float uSoftFade;
uniform float uMode;
uniform float uIntensity;
uniform vec3 uVolumeOrigin;
uniform vec3 uVolumeSize;
uniform vec2 uWind;
uniform float uFallSpeed;
uniform float uWindCoupling;
uniform float uCurlStrength;
uniform vec2 uSize;
uniform vec3 uColor;
uniform float uAlpha;
uniform sampler2D uOcclusionMap;
uniform vec4 uOcclusionBounds;
uniform vec2 uOcclusionRange;
uniform vec3 uLampPos[8];
uniform vec3 uLampColor[8];
uniform int uLampCount;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vPhase;

varying vec3 vWaterView;
#include <fog_pars_vertex>

// @ashfox:generated-start particleSurface
// @ashfox:generated-end particleSurface
// @ashfox:generated-start noise
// @ashfox:generated-end noise
// @ashfox:generated-start weather
// @ashfox:generated-end weather

void collapseWeatherVertex() {
  vCorner = vec2(0.0);
  vColor = vec3(0.0);
  vAlpha = 0.0;
  vPhase = 0.0;
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}

bool isWeatherQuadOutsideFrustum(vec3 worldCenter, vec3 halfAxisX, vec3 halfAxisY) {
  mat4 vp = projectionMatrix * viewMatrix;
  vec4 c = vp * vec4(worldCenter, 1.0);
  vec4 du = vp * vec4(halfAxisX, 0.0);
  vec4 dv = vp * vec4(halfAxisY, 0.0);
  if (c.x + c.w + abs(du.x + du.w) + abs(dv.x + dv.w) < 0.0) return true;
  if (c.w - c.x + abs(du.w - du.x) + abs(dv.w - dv.x) < 0.0) return true;
  if (c.y + c.w + abs(du.y + du.w) + abs(dv.y + dv.w) < 0.0) return true;
  if (c.w - c.y + abs(du.w - du.y) + abs(dv.w - dv.y) < 0.0) return true;
  if (c.z + c.w + abs(du.z + du.w) + abs(dv.z + dv.w) < 0.0) return true;
  if (c.w - c.z + abs(du.w - du.z) + abs(dv.w - dv.z) < 0.0) return true;
  return false;
}

void main() {
  if (uIntensity <= 0.001) {
    collapseWeatherVertex();
    return;
  }

  vec4 seed = ashfoxWeatherSeed(uint(gl_InstanceID));
  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec2 corner = position.xy;

  // Fine ground micro-splashes (uMode >= 1.5): exposed up-facing surfaces only.
  if (uMode >= 1.5) {
    vec3 samp = ashfoxSplashSample(seed, uTime);
    vec2 occUv = samp.xy;
    vec4 occ = texture2D(uOcclusionMap, occUv);
    if (occ.a <= 0.5 || occ.b <= 0.5) {
      collapseWeatherVertex();
      return;
    }
    float span = 1.0 / max(uOcclusionBounds.z, 0.0001);
    float groundY = ashfoxWeatherHeight(occ, uOcclusionRange);
    vec3 localCenter = ashfoxSplashCenter(samp, uOcclusionBounds.xy, span, groundY);
    localCenter.y = groundY + 0.04;
    vec3 worldCenter = (modelMatrix * vec4(localCenter, 1.0)).xyz;
    vec2 env = ashfoxSplashEnvelope(samp.z, occ);
    float rootScale = length(modelMatrix[1].xyz);
    // Orient micro-splash rings flat on the horizontal ground plane (never floating billboards on walls).
    float sR = uSize.x * (0.45 + samp.z * 0.95) * ashfoxWeatherScale(seed.w) * rootScale;
    vec3 halfX = vec3(sR, 0.0, 0.0);
    vec3 halfY = vec3(0.0, 0.0, sR);
    if (isWeatherQuadOutsideFrustum(worldCenter, halfX, halfY)) {
      collapseWeatherVertex();
      return;
    }
    vec3 worldPos = worldCenter + halfX * corner.x + halfY * corner.y;
    vec4 mvPosition = viewMatrix * vec4(worldPos, 1.0);
    float camFade = ashfoxDepthFade(-mvPosition.z - 0.5, 1.2);
    vCorner = corner;
    vColor = uColor;
    vAlpha = uAlpha * env.y * camFade * clamp(uIntensity, 0.0, 1.0) * 0.72;
    vPhase = samp.z;
    gl_Position = projectionMatrix * mvPosition;
    vWaterView = mvPosition.xyz;
  #include <fog_vertex>
    return;
  }

  vec3 vel = vec3(uWind.x * uWindCoupling, uFallSpeed, uWind.y * uWindCoupling);
  vec3 rel = ashfoxWeatherOffset(seed, uVolumeSize, uVolumeOrigin, vel, uTime, uMode >= 0.5 ? uCurlStrength : 0.0);
  vec3 localCenter = uVolumeOrigin + rel;
  vec3 worldCenter = (modelMatrix * vec4(localCenter, 1.0)).xyz;
  vec3 axisX = camRight;
  vec3 axisY = camUp;
  float rootScale = length(modelMatrix[1].xyz);
  float sizeScale = ashfoxWeatherScale(seed.w) * rootScale;
  float halfW = uSize.x * sizeScale;
  float halfH = uSize.y * sizeScale;
  if (uMode < 0.5) {
    vec3 worldStreak = mat3(modelMatrix) * (-vel);
    float streakLen = length(worldStreak);
    vec3 streakDir = streakLen > 0.0001 ? worldStreak / streakLen : vec3(0.0, 1.0, 0.0);
    vec3 toCam = cameraPosition - worldCenter;
    float viewDist = max(length(toCam), 0.25);
    vec3 viewDir = toCam / viewDist;
    vec3 side = cross(streakDir, viewDir);
    float sideLen = length(side);
    if (sideLen > 0.001) {
      axisX = side / sideLen;
      axisY = streakDir;
    }
    // Keep rain hairlines smooth & continuous (never dotted/aliased bars).
    halfW = clamp(max(halfW, viewDist * 0.0019 * rootScale), 0.006 * rootScale, 0.044 * rootScale);
    halfH *= clamp(0.75 + seed.x * 0.50, 0.75, 1.25);
  }
  vec3 halfX = axisX * halfW;
  vec3 halfY = axisY * halfH;
  if (isWeatherQuadOutsideFrustum(worldCenter, halfX, halfY)) {
    collapseWeatherVertex();
    return;
  }

  vec2 occUv = (localCenter.xz - uOcclusionBounds.xy) * uOcclusionBounds.z;
  vec4 occ = vec4(0.0);
  if (occUv.x >= 0.0 && occUv.x <= 1.0 && occUv.y >= 0.0 && occUv.y <= 1.0) {
    occ = texture2D(uOcclusionMap, occUv);
  }
  float edgeFade = ashfoxWeatherFade(rel, uVolumeSize, occ, uOcclusionRange, localCenter.y);
  if (occ.a > 0.5) {
    edgeFade *= ashfoxDepthFade(localCenter.y - ashfoxWeatherHeight(occ, uOcclusionRange), uSoftFade);
  }
  if (edgeFade <= 0.0) {
    collapseWeatherVertex();
    return;
  }

  vec3 worldPos = worldCenter + halfX * corner.x + halfY * corner.y;

  // Local lantern scattering along nearby rain streaks (warm amber halos around lamps).
  vec3 litColor = uColor;
  float lampBoost = 0.0;
  if (uMode < 0.5 && uLampCount > 0) {
    vec3 lampLight = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      if (i >= uLampCount) break;
      vec3 dL = worldCenter - uLampPos[i];
      float d2 = dot(dL, dL);
      // Tight local lamp-volume scatter so streaks glow intimately around lanterns (ref1)
      // while high sky streaks remain delicate cool silver.
      float att = 1.0 / (1.0 + d2 * 0.28);
      lampLight += uLampColor[i] * (att * smoothstep(49.0, 1.5, d2));
    }
    float lPeak = max(lampLight.r, max(lampLight.g, lampLight.b));
    if (lPeak > 0.001) {
      litColor = mix(litColor, lampLight / lPeak, clamp(lPeak * 0.58, 0.0, 0.72));
      lampBoost = clamp(lPeak * 0.52, 0.0, 0.65);
    }
  }

  vec4 mvPosition = viewMatrix * vec4(worldPos, 1.0);
  float camMin = uMode < 0.5 ? 1.8 : 0.35;
  float camSoft = uMode < 0.5 ? max(uSoftFade * 2.5, 2.2) : max(uSoftFade * 2.0, 0.4);
  float camFade = ashfoxDepthFade(-mvPosition.z - camMin, camSoft);
  vCorner = corner;
  vColor = litColor;
  float baseAlpha = uMode < 0.5 ? uAlpha * (0.58 + lampBoost * 0.55) : uAlpha;
  vAlpha = clamp(baseAlpha, 0.0, 0.92) * edgeFade * camFade * clamp(uIntensity, 0.0, 1.0);
  vPhase = seed.w;
  gl_Position = projectionMatrix * mvPosition;
  vWaterView = mvPosition.xyz;
  #include <fog_vertex>
}
