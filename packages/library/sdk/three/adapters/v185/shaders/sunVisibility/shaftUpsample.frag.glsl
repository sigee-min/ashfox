// Depth-rejecting bilateral half-to-full resolution volumetric shaft upsample (#3048 Track B).
varying vec2 vUv;

uniform sampler2D uDepthTex;
uniform sampler2D uShaftTex;
uniform sampler2D uColorTex;
uniform float uHasColor;
uniform vec2 uHalfTexel;
uniform vec2 uCameraNearFar;
uniform float uDepthRejectSigmaM;
uniform float uShaftIntensity;

float ashfoxLinearViewDepth(float depthSample) {
  float ndcZ = depthSample * 2.0 - 1.0;
  float n = uCameraNearFar.x;
  float f = uCameraNearFar.y;
  return (2.0 * n * f) / max(f + n - ndcZ * (f - n), 0.0001);
}

void main() {
  if (uHasColor < 0.5 && uShaftIntensity <= 0.0001) discard;
  vec4 baseColor = uHasColor > 0.5 ? texture2D(uColorTex, vUv) : vec4(0.0);
  if (uShaftIntensity <= 0.0001) {
    gl_FragColor = baseColor;
    return;
  }
  float centerDepthM = ashfoxLinearViewDepth(texture2D(uDepthTex, vUv).r);
  vec2 baseUv = floor(vUv / uHalfTexel) * uHalfTexel + uHalfTexel * 0.5;

  vec3 acc = vec3(0.0);
  float wSum = 0.0;
  for (int y = 0; y <= 1; y++) {
    for (int x = 0; x <= 1; x++) {
      vec2 sUv = clamp(baseUv + vec2(float(x) - 0.5, float(y) - 0.5) * uHalfTexel, vec2(0.0), vec2(1.0));
      vec4 shaftSample = texture2D(uShaftTex, sUv);
      float w = ashfoxSunVisBilateralWeight(centerDepthM, shaftSample.a, uDepthRejectSigmaM);
      acc += shaftSample.rgb * w;
      wSum += w;
    }
  }
  vec3 shaft = wSum > 0.0001 ? acc / wSum : texture2D(uShaftTex, vUv).rgb;
  gl_FragColor = uHasColor > 0.5
    ? vec4(baseColor.rgb + shaft * uShaftIntensity, baseColor.a)
    : vec4(shaft * uShaftIntensity, 0.0);
}
