// Half-resolution volumetric light shaft raymarcher (#3048 Track B).
// Reconstructs world position to opaque or water depth, integrates cascade visibility,
// #3036 cloud transmittance, Henyey-Greenstein phase, and Beer-Lambert extinction once.
varying vec2 vUv;

uniform sampler2D uDepthTex;
uniform sampler2D uAshfoxSunDepthAtlas;
uniform float uAshfoxSunVisReady;
uniform vec4 uAshfoxSunVisTier;
uniform vec4 uAshfoxCascadeOrtho[4];
uniform vec4 uAshfoxCascadeSplits;
uniform mat4 uAshfoxCascadeMatrices[4];
uniform vec4 uAshfoxCloudShadow;
uniform vec4 uAshfoxCloudWind;
uniform vec4 uAshfoxSunVisDir;
uniform vec3 uAshfoxSunVisSunColor;
uniform vec4 uAshfoxShaftParams;
uniform mat4 uInvProjection;
uniform mat4 uCameraMatrixWorld;

vec3 ashfoxReconstructWorldPos(vec2 uv, float depthSample) {
  vec4 ndc = vec4(uv * 2.0 - 1.0, depthSample * 2.0 - 1.0, 1.0);
  vec4 viewPos = uInvProjection * ndc;
  viewPos /= max(abs(viewPos.w), 0.00001);
  return (uCameraMatrixWorld * viewPos).xyz;
}

float ashfoxSampleCascadeVisibility(vec3 worldPos, float viewDistM, int cascadeCount) {
  if (uAshfoxSunVisReady < 0.5 || cascadeCount <= 0) return 1.0;
  int idx = cascadeCount - 1;
  if (cascadeCount > 1 && viewDistM <= uAshfoxCascadeSplits.x) idx = 0;
  else if (cascadeCount > 2 && viewDistM <= uAshfoxCascadeSplits.y) idx = 1;
  else if (cascadeCount > 3 && viewDistM <= uAshfoxCascadeSplits.z) idx = 2;

  mat4 m;
  vec4 ortho;
  if (idx == 0) { m = uAshfoxCascadeMatrices[0]; ortho = uAshfoxCascadeOrtho[0]; }
  else if (idx == 1) { m = uAshfoxCascadeMatrices[1]; ortho = uAshfoxCascadeOrtho[1]; }
  else if (idx == 2) { m = uAshfoxCascadeMatrices[2]; ortho = uAshfoxCascadeOrtho[2]; }
  else { m = uAshfoxCascadeMatrices[3]; ortho = uAshfoxCascadeOrtho[3]; }

  vec4 sc = m * vec4(worldPos, 1.0);
  vec3 p = sc.xyz / max(sc.w, 0.00001);
  if (p.x < 0.0 || p.x > 1.0 || p.y < 0.0 || p.y > 1.0 || p.z < 0.0 || p.z > 1.0) {
    return 1.0;
  }
  float invCount = 1.0 / float(max(cascadeCount, 1));
  vec2 atlasUv = vec2((p.x + float(idx)) * invCount, p.y);
  float blocker01 = texture2D(uAshfoxSunDepthAtlas, atlasUv).r;
  float depthSpan = max(ortho.w - ortho.z, 1.0);
  float bias = max(0.0004, (ortho.x / 1024.0) / depthSpan);
  return p.z - bias <= blocker01 ? 1.0 : 0.0;
}

float ashfoxShaftIgn(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

void main() {
  float daylightGate = uAshfoxSunVisDir.w;
  int steps = int(uAshfoxSunVisTier.z + 0.5);
  int cascadeCount = int(uAshfoxSunVisTier.w + 0.5);
  float extinction = uAshfoxShaftParams.x;
  float anisotropy = uAshfoxShaftParams.y;
  float maxDistM = uAshfoxShaftParams.z;
  if (daylightGate <= 0.001 || steps <= 0 || extinction <= 0.00001) {
    gl_FragColor = vec4(0.0);
    return;
  }

  float rawDepth = texture2D(uDepthTex, vUv).r;
  vec3 camPos = (uCameraMatrixWorld * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  vec3 farWorld = ashfoxReconstructWorldPos(vUv, rawDepth);
  vec3 rayVec = farWorld - camPos;
  float rayLen = max(length(rayVec), 0.0001);
  vec3 rayDir = rayVec / rayLen;
  float marchDist = min(rayLen, maxDistM);

  vec3 sunDir = normalize(uAshfoxSunVisDir.xyz);
  float cosTheta = dot(rayDir, sunDir);
  float phase = ashfoxSunVisHgPhase(cosTheta, anisotropy);
  float stepLen = marchDist / float(steps);
  float jitter = ashfoxShaftIgn(gl_FragCoord.xy);
  int cloudLayers = int(uAshfoxCloudWind.w + 0.5);

  float viewTrans = 1.0;
  float scatterAcc = 0.0;
  for (int i = 0; i < 16; i++) {
    if (i >= steps) break;
    float t = (float(i) + jitter) * stepLen;
    vec3 wp = camPos + rayDir * t;
    float sunVis = ashfoxSampleCascadeVisibility(wp, t, cascadeCount);
    float cloudTrans = ashfoxSunVisCloudTransmittance(
      wp,
      sunDir,
      uAshfoxCloudShadow.x,
      uAshfoxCloudShadow.y,
      uAshfoxCloudShadow.z,
      uAshfoxCloudWind.z,
      uAshfoxCloudShadow.w,
      uAshfoxCloudWind.xy,
      cloudLayers
    );
    vec2 stepRes = ashfoxSunVisShaftStep(sunVis, cloudTrans, phase, extinction, stepLen, viewTrans);
    scatterAcc += stepRes.x;
    viewTrans = stepRes.y;
  }

  vec3 radiance = uAshfoxSunVisSunColor * scatterAcc * daylightGate;
  gl_FragColor = vec4(radiance, clamp(1.0 - viewTrans, 0.0, 1.0));
}
