// Emitted from packages/library/sdk/shader-core/sunVisibility/sunVisibility.core.glsl (hlsl); do not edit.
// Pure GLSL kernel for #3048 sun visibility: per-cascade PCSS, projected #3036 cloud shadows,
// volumetric single-scattering shafts, and bilateral depth-rejecting upsample.
// Pure engine-neutral subset: math kernels only, no I/O declarations or preprocessor directives.

float ashfoxSunVisCascadeBias(float texelWidthM, float depthSpanM, float biasScale) {
  float span = max(depthSpanM, 0.001);
  return max(0.00005, (max(texelWidthM, 0.0) * biasScale) / span);
}

float ashfoxSunVisLinearDepth(float depth01, float nearM, float farM) {
  return nearM + clamp(depth01, 0.0, 1.0) * max(farM - nearM, 0.0);
}

float ashfoxSunVisPenumbraMeters(
  float blockerDistM,
  float receiverDistM,
  float angularRadiusRad,
  float maxPenumbraM
) {
  float gap = max(0.0, receiverDistM - blockerDistM);
  return clamp(gap * tan(angularRadiusRad), 0.0, maxPenumbraM);
}

float ashfoxSunVisPenumbraUv(
  float penumbraM,
  float orthoWidthM,
  float texelSize,
  float minTexels,
  float maxTexels
) {
  float safeWidth = max(orthoWidthM, 0.001);
  float rawUv = max(0.0, penumbraM) / safeWidth;
  return clamp(rawUv, minTexels * texelSize, maxTexels * texelSize);
}

float ashfoxSunVisHash21(float2 p) {
  float3 p3 = frac(p.xyx * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return frac((p3.x + p3.y) * p3.z);
}

float ashfoxSunVisValueNoise(float2 p) {
  float2 i = floor(p);
  float2 f = frac(p);
  float2 u = f * f * (3.0 - 2.0 * f);
  float a = ashfoxSunVisHash21(i);
  float b = ashfoxSunVisHash21(i + float2(1.0, 0.0));
  float c = ashfoxSunVisHash21(i + float2(0.0, 1.0));
  float d = ashfoxSunVisHash21(i + float2(1.0, 1.0));
  return lerp(lerp(a, b, u.x), lerp(c, d, u.x), u.y);
}

float ashfoxSunVisCloudFbm3(float2 p) {
  float s = 0.55 * ashfoxSunVisValueNoise(p);
  float2 q = float2(0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y) * 2.04 + float2(13.7, 7.3);
  s += 0.30 * ashfoxSunVisValueNoise(q);
  q = float2(0.8 * q.x - 0.6 * q.y, 0.6 * q.x + 0.8 * q.y) * 2.03 + float2(5.1, 19.4);
  s += 0.15 * ashfoxSunVisValueNoise(q);
  return s;
}

float2 ashfoxSunVisCloudUv(
  float3 worldPos,
  float3 sunDir,
  float cloudAltM,
  float2 layerScale,
  float2 driftRate,
  float2 layerOffset,
  float clockS,
  float2 windScale
) {
  float altScale = clamp(cloudAltM, 60.0, 1200.0) / 220.0;
  float sy = max(sunDir.y, 0.08);
  float dist = max(0.0, cloudAltM - worldPos.y) / sy;
  float2 hit = worldPos.xz + sunDir.xz * dist;
  float2 dirXZ = hit / (max(cloudAltM, 1.0) * 1.15);
  return dirXZ * (layerScale / altScale) + clockS * driftRate * windScale + layerOffset;
}

float ashfoxSunVisCloudTransmittance(
  float3 worldPos,
  float3 sunDir,
  float cloudAltM,
  float coverage,
  float density,
  float storm,
  float clockS,
  float2 windScale,
  int layerCount
) {
  float s = clamp(storm, 0.0, 1.0);
  float effCover = lerp(coverage, max(coverage, 0.88), s);
  float effDensity = max(density, 0.0) * (1.0 + s * 0.95);
  if (sunDir.y <= 0.01 || effCover <= 0.001 || effDensity <= 0.001 || layerCount <= 0) {
    return 1.0;
  }
  float oneMinusA = 1.0;
  float2 uv0 = ashfoxSunVisCloudUv(
    worldPos,
    sunDir,
    cloudAltM,
    float2(0.42, 0.42),
    float2(0.009, 0.0035),
    float2(0.0, 0.0),
    clockS,
    windScale
  );
  float thr0 = 0.66 - effCover * 0.42;
  float d0 = smoothstep(thr0, thr0 + 0.14, ashfoxSunVisCloudFbm3(uv0));
  float a0 = 1.0 - exp(-d0 * effDensity * 1.65);
  oneMinusA *= (1.0 - a0);
  if (layerCount >= 2) {
    float2 uv1 = ashfoxSunVisCloudUv(
      worldPos,
      sunDir,
      cloudAltM * 1.65,
      float2(0.72 / 1.65, 0.72 / 1.65),
      float2(0.015, 0.0055),
      float2(3.7, -2.1),
      clockS,
      windScale
    );
    float thr1 = 0.69 - effCover * 0.36;
    float d1 = smoothstep(thr1, thr1 + 0.16, ashfoxSunVisCloudFbm3(uv1));
    float a1 = 1.0 - exp(-d1 * effDensity * 1.02);
    oneMinusA *= (1.0 - a1);
  }
  if (layerCount >= 3) {
    float2 uv2 = ashfoxSunVisCloudUv(
      worldPos,
      sunDir,
      cloudAltM * 2.8,
      float2(1.45 / 2.8, 0.55 / 2.8),
      float2(0.024, 0.007),
      float2(-5.3, 4.1),
      clockS,
      windScale
    );
    float thr2 = 0.72 - effCover * 0.30;
    float d2 = smoothstep(thr2, thr2 + 0.18, ashfoxSunVisCloudFbm3(uv2));
    float a2 = 1.0 - exp(-d2 * effDensity * 0.52);
    oneMinusA *= (1.0 - a2);
  }
  float horizonFade = smoothstep(0.01, 0.14, sunDir.y);
  float alpha = clamp(1.0 - oneMinusA, 0.0, 0.92) * horizonFade;
  return clamp(1.0 - alpha * 0.72, 0.0, 1.0);
}

float ashfoxSunVisHgPhase(float cosTheta, float g) {
  float c = clamp(cosTheta, -1.0, 1.0);
  float gg = clamp(g, -0.95, 0.95);
  float g2 = gg * gg;
  return (1.0 - g2) / (12.566370614359172 * pow(max(1.0 + g2 - 2.0 * gg * c, 0.0001), 1.5));
}

float2 ashfoxSunVisShaftStep(
  float sunVis,
  float cloudTrans,
  float phase,
  float extinction,
  float stepLenM,
  float viewTrans
) {
  float stepExt = max(extinction, 0.0) * max(stepLenM, 0.0);
  float stepTrans = exp(-stepExt);
  float scatter = viewTrans * clamp(sunVis, 0.0, 1.0) * clamp(cloudTrans, 0.0, 1.0) * max(phase, 0.0) * (1.0 - stepTrans);
  return float2(scatter, viewTrans * stepTrans);
}

float ashfoxSunVisBilateralWeight(float centerDepthM, float sampleDepthM, float sigmaM) {
  float diff = abs(sampleDepthM - centerDepthM);
  float s = max(sigmaM, 0.0001);
  float r = diff / s;
  return exp(-r * r * 0.5);
}
