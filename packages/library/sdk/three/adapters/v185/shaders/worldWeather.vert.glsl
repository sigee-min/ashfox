attribute vec4 aSeed;

uniform float uTime;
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

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vPhase;

#include <fog_pars_vertex>

float weatherHash21(vec2 p) {
  vec3 p3 = fract(p.xyx * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void collapseWeatherVertex() {
  vCorner = vec2(0.0);
  vColor = vec3(0.0);
  vAlpha = 0.0;
  vPhase = 0.0;
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}

float decodeOcclusionHeight(vec4 occ) {
  float normH = (occ.r * 65280.0 + occ.g * 255.0) / 65535.0;
  return uOcclusionRange.x + normH * uOcclusionRange.y;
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

  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec2 corner = position.xy;

  if (uMode >= 1.5) {
    float lifetime = 0.36;
    float rawCycle = uTime / lifetime + aSeed.w;
    float cycle = floor(rawCycle);
    float phase = fract(rawCycle);
    float hx = weatherHash21(vec2(aSeed.x * 131.7 + cycle * 7.13, aSeed.y * 59.3 + 1.7));
    float hz = weatherHash21(vec2(aSeed.z * 97.1 + cycle * 11.37, aSeed.w * 43.9 + 3.1));
    float span = 1.0 / max(uOcclusionBounds.z, 1e-4);
    float wx = uOcclusionBounds.x + (0.04 + hx * 0.92) * span;
    float wz = uOcclusionBounds.y + (0.04 + hz * 0.92) * span;
    vec2 occUv = (vec2(wx, wz) - uOcclusionBounds.xy) * uOcclusionBounds.z;
    vec4 occ = texture2D(uOcclusionMap, occUv);
    if (occ.a < 0.5 || occ.b < 0.5) {
      collapseWeatherVertex();
      return;
    }
    float occY = decodeOcclusionHeight(occ);
    float hop = phase * (1.0 - phase) * 0.24;
    vec3 localCenter = vec3(wx, occY + 0.04 + hop, wz);
    vec3 worldCenter = (modelMatrix * vec4(localCenter, 1.0)).xyz;
    float rootScale = length(modelMatrix[1].xyz);
    float scale = (0.65 + phase * 0.95) * rootScale;
    vec3 halfX = camRight * (uSize.x * scale);
    vec3 halfY = camUp * (uSize.y * scale);
    if (isWeatherQuadOutsideFrustum(worldCenter, halfX, halfY)) {
      collapseWeatherVertex();
      return;
    }
    vec3 worldPos = worldCenter + halfX * corner.x + halfY * corner.y;
    float env = sin(phase * 3.14159265);
    vCorner = corner;
    vColor = uColor;
    vAlpha = uAlpha * env * clamp(uIntensity, 0.0, 1.0);
    vPhase = phase;
    vec4 mvPosition = viewMatrix * vec4(worldPos, 1.0);
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
    return;
  }

  vec3 vel = vec3(uWind.x * uWindCoupling, uFallSpeed, uWind.y * uWindCoupling);
  vec3 rawPos = aSeed.xyz * uVolumeSize + vel * uTime;
  if (uMode >= 0.5) {
    float swayT = uTime * (1.1 + aSeed.w * 0.9) + aSeed.x * 29.0;
    rawPos.x += sin(swayT) * uCurlStrength * 0.65;
    rawPos.z += cos(swayT * 0.83 + aSeed.z * 19.0) * uCurlStrength * 0.65;
  }
  vec3 rel = mod(rawPos - uVolumeOrigin, uVolumeSize);
  vec3 localCenter = uVolumeOrigin + rel;
  vec3 worldCenter = (modelMatrix * vec4(localCenter, 1.0)).xyz;
  vec3 axisX = camRight;
  vec3 axisY = camUp;
  if (uMode < 0.5) {
    vec3 worldStreak = mat3(modelMatrix) * (-vel);
    float streakLen = length(worldStreak);
    vec3 streakDir = streakLen > 0.0001 ? worldStreak / streakLen : vec3(0.0, 1.0, 0.0);
    vec3 viewDir = normalize(cameraPosition - worldCenter);
    vec3 side = cross(streakDir, viewDir);
    float sideLen = length(side);
    if (sideLen > 0.001) {
      axisX = side / sideLen;
      axisY = streakDir;
    }
  }
  float rootScale = length(modelMatrix[1].xyz);
  float sizeScale = (0.82 + aSeed.w * 0.36) * rootScale;
  vec3 halfX = axisX * (uSize.x * sizeScale);
  vec3 halfY = axisY * (uSize.y * sizeScale);
  if (isWeatherQuadOutsideFrustum(worldCenter, halfX, halfY)) {
    collapseWeatherVertex();
    return;
  }

  vec2 occUv = (localCenter.xz - uOcclusionBounds.xy) * uOcclusionBounds.z;
  if (occUv.x >= 0.0 && occUv.x <= 1.0 && occUv.y >= 0.0 && occUv.y <= 1.0) {
    vec4 occ = texture2D(uOcclusionMap, occUv);
    if (occ.a > 0.5) {
      float occY = decodeOcclusionHeight(occ);
      if (localCenter.y < occY + 0.05) {
        collapseWeatherVertex();
        return;
      }
    }
  }

  vec3 normRel = rel / max(uVolumeSize, vec3(0.001));
  vec3 edge = min(normRel, 1.0 - normRel);
  float edgeFade = smoothstep(0.0, 0.14, min(edge.x, min(edge.y, edge.z)));

  vec3 worldPos = worldCenter + halfX * corner.x + halfY * corner.y;

  vCorner = corner;
  vColor = uColor;
  vAlpha = uAlpha * edgeFade * clamp(uIntensity, 0.0, 1.0);
  vPhase = aSeed.w;
  vec4 mvPosition = viewMatrix * vec4(worldPos, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
