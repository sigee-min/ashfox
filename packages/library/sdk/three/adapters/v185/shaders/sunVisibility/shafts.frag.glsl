// Half-resolution volumetric light shaft raymarcher (#3048 Track B, #3273 R2).
// Reconstructs world position to opaque or water depth, integrates cascade visibility
// and shared world-space 3D cloud transmittance per sample, Henyey-Greenstein phase,
// and Beer-Lambert extinction driven by fog_density.
varying vec2 vUv;

uniform sampler2D uDepthTex;
uniform sampler2D uAshfoxSunDepthAtlas;
uniform float uAshfoxSunVisReady;
uniform vec4 uAshfoxSunVisTier;
uniform vec4 uAshfoxCascadeOrtho[4];
uniform vec4 uAshfoxCascadeSplits;
uniform mat4 uAshfoxCascadeMatrices[4];
uniform vec4 uAshfoxCloudShadow;
uniform float uAshfoxCloudStorm;
uniform vec4 uAshfoxCloudAdvect;
uniform vec4 uAshfoxCloudFieldWindow;
uniform sampler2D uAshfoxCloudFieldTex;
uniform float uAshfoxCloudFieldReady;
uniform vec4 uAshfoxSunVisDir;
uniform float toneMappingExposure;
uniform vec3 uAshfoxSunVisSunColor;
uniform vec4 uAshfoxShaftParams;
uniform float uAshfoxShaftClearAirM;
uniform mat4 uInvProjection;
uniform mat4 uCameraMatrixWorld;
uniform vec2 uCameraNearFar;

// @ashfox:generated-start aerial
// @ashfox:generated-end aerial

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
  float jitter = ashfoxShaftIgn(gl_FragCoord.xy);
  float invSteps = 1.0 / float(steps);
  float safeExt = max(extinction, 0.0);
  float safePhase = max(phase, 0.0);
  bool hasClouds = uAshfoxCloudShadow.y > 0.001 && uAshfoxCloudShadow.z > 0.001;

  float invCount = 1.0 / float(max(cascadeCount, 1));
  int curIdx = -1;
  vec3 scStart = vec3(0.0);
  vec3 scDir = vec3(0.0);
  float curBias = 0.0004;

  float viewTrans = 1.0;
  float scatterAcc = 0.0;
  for (int i = 0; i < 16; i++) {
    if (i >= steps) break;
    float u0 = float(i) * invSteps;
    float u1 = float(i + 1) * invSteps;
    // Concentrate samples in foreground/midground gaps while spanning full maxDistM.
    float t0 = marchDist * (0.28 * u0 + 0.72 * u0 * u0);
    float t1 = marchDist * (0.28 * u1 + 0.72 * u1 * u1);
    float dt = max(t1 - t0, 0.0);
    float t = mix(t0, t1, jitter);
    float stepTrans = exp(-safeExt * dt);
    float stepWeight = safePhase * (1.0 - stepTrans);
    // Attenuate near-camera in-scatter so shaded foreground walls stay crisp while air gaps glare.
    float nearDistFade = smoothstep(18.0, 64.0, t);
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
    if (sunVis > 0.001) {
      float cloudTrans = 1.0;
      if (hasClouds) {
        cloudTrans = ashfoxSampleCloudTransmittanceField(
          uAshfoxCloudFieldTex,
          uAshfoxCloudFieldWindow,
          uAshfoxCloudFieldReady,
          camPos + rayDir * t,
          sunDir,
          uAshfoxCloudShadow.x,
          uAshfoxCloudShadow.y,
          uAshfoxCloudShadow.z,
          uAshfoxCloudAdvect.w,
          uAshfoxCloudStorm,
          uAshfoxCloudShadow.w,
          uAshfoxCloudAdvect.xy,
          uAshfoxCloudAdvect.z
        );
      }
      scatterAcc += viewTrans * sunVis * cloudTrans * stepWeight * nearDistFade;
    }
    viewTrans *= stepTrans;
  }

  // A surface receives shaft light with the haze, so the clear air stays clear. Open sky holds it all.
  float onset = rawDepth < 1.0 ? ashfoxAerialOnset(uAshfoxShaftClearAirM, rayLen) : 1.0;
  vec3 radiance = uAshfoxSunVisSunColor * (scatterAcc * 3.4 * onset) * daylightGate;
  gl_FragColor = vec4(radiance * toneMappingExposure, linearDepthM);
}
