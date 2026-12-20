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
uniform vec2 uCameraNearFar;

float ashfoxShaftLinearViewDepth(float depthSample) {
  float ndcZ = depthSample * 2.0 - 1.0;
  float n = uCameraNearFar.x;
  float f = uCameraNearFar.y;
  return (2.0 * n * f) / max(f + n - ndcZ * (f - n), 0.0001);
}

vec3 ashfoxReconstructWorldPos(vec2 uv, float depthSample) {
  vec4 ndc = vec4(uv * 2.0 - 1.0, depthSample * 2.0 - 1.0, 1.0);
  vec4 viewPos = uInvProjection * ndc;
  viewPos /= max(abs(viewPos.w), 0.00001);
  return (uCameraMatrixWorld * viewPos).xyz;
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
  float rawDepth = texture2D(uDepthTex, vUv).r;
  float linearDepthM = ashfoxShaftLinearViewDepth(rawDepth);
  if (daylightGate <= 0.001 || steps <= 0 || extinction <= 0.00001) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, linearDepthM);
    return;
  }
  vec3 camPos = uCameraMatrixWorld[3].xyz;
  vec3 farWorld = ashfoxReconstructWorldPos(vUv, rawDepth);
  vec3 rayVec = farWorld - camPos;
  float rayLen = max(length(rayVec), 0.0001);
  vec3 rayDir = rayVec / rayLen;
  float marchDist = min(rayLen, maxDistM);

  vec3 sunDir = normalize(uAshfoxSunVisDir.xyz);
  float cosTheta = dot(rayDir, sunDir);
  float phase = ashfoxSunVisHgPhase(cosTheta, anisotropy);
  if (phase <= 0.0001) {
    gl_FragColor = vec4(0.0, 0.0, 0.0, linearDepthM);
    return;
  }
  float cloudTrans = 1.0;
  if (uAshfoxCloudShadow.y > 0.001 && uAshfoxCloudShadow.z > 0.001) {
    int cloudLayers = int(uAshfoxCloudWind.w + 0.5);
    vec3 cloudMidPos = camPos + rayDir * (marchDist * 0.5);
    cloudTrans = ashfoxSunVisCloudTransmittance(
      cloudMidPos,
      sunDir,
      uAshfoxCloudShadow.x,
      uAshfoxCloudShadow.y,
      uAshfoxCloudShadow.z,
      uAshfoxCloudWind.z,
      uAshfoxCloudShadow.w,
      uAshfoxCloudWind.xy,
      cloudLayers
    );
    if (cloudTrans <= 0.0001) {
      gl_FragColor = vec4(0.0, 0.0, 0.0, linearDepthM);
      return;
    }
  }
  float stepLen = marchDist / float(steps);
  float jitter = ashfoxShaftIgn(gl_FragCoord.xy);
  // Hoist loop-invariant Beer-Lambert transmittance and scattering weight out of the raymarch loop.
  float stepTrans = exp(-max(extinction, 0.0) * max(stepLen, 0.0));
  float stepWeight = clamp(cloudTrans, 0.0, 1.0) * max(phase, 0.0) * (1.0 - stepTrans);

  float invCount = 1.0 / float(max(cascadeCount, 1));
  int curIdx = -1;
  vec3 scStart = vec3(0.0);
  vec3 scDir = vec3(0.0);
  float curBias = 0.0004;

  float viewTrans = 1.0;
  float scatterAcc = 0.0;
  for (int i = 0; i < 16; i++) {
    if (i >= steps) break;
    float t = (float(i) + jitter) * stepLen;
    float nearDistFade = smoothstep(18.0, 72.0, t);
    float sunVis = 1.0;
    if (uAshfoxSunVisReady >= 0.5 && cascadeCount > 0) {
      int idx = cascadeCount - 1;
      if (cascadeCount > 1 && t <= uAshfoxCascadeSplits.x) idx = 0;
      else if (cascadeCount > 2 && t <= uAshfoxCascadeSplits.y) idx = 1;
      else if (cascadeCount > 3 && t <= uAshfoxCascadeSplits.z) idx = 2;
      if (idx != curIdx) {
        curIdx = idx;
        mat4 m;
        vec4 ortho;
        if (idx == 0) { m = uAshfoxCascadeMatrices[0]; ortho = uAshfoxCascadeOrtho[0]; }
        else if (idx == 1) { m = uAshfoxCascadeMatrices[1]; ortho = uAshfoxCascadeOrtho[1]; }
        else if (idx == 2) { m = uAshfoxCascadeMatrices[2]; ortho = uAshfoxCascadeOrtho[2]; }
        else { m = uAshfoxCascadeMatrices[3]; ortho = uAshfoxCascadeOrtho[3]; }
        scStart = (m * vec4(camPos, 1.0)).xyz;
        scDir = (m * vec4(rayDir, 0.0)).xyz;
        curBias = max(0.0004, (ortho.x / 1024.0) / max(ortho.w - ortho.z, 1.0));
      }
      vec3 p = scStart + scDir * t;
      if (p.x >= 0.0 && p.x <= 1.0 && p.y >= 0.0 && p.y <= 1.0 && p.z >= 0.0 && p.z <= 1.0) {
        vec2 atlasUv = vec2((p.x + float(idx)) * invCount, p.y);
        sunVis = p.z - curBias <= texture2D(uAshfoxSunDepthAtlas, atlasUv).r ? 1.0 : 0.0;
      }
    }
    scatterAcc += viewTrans * sunVis * stepWeight * nearDistFade;
    viewTrans *= stepTrans;
  }

  // Keep backlit foreground/midground silhouettes crisp while open sky around the sun glares.
  float occlDistFade = mix(0.12, 1.0, smoothstep(28.0, 96.0, linearDepthM));
  vec3 radiance = uAshfoxSunVisSunColor * (scatterAcc * 1.35 * occlDistFade) * daylightGate;
  gl_FragColor = vec4(radiance, linearDepthM);
}
