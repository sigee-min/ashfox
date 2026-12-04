/**
 * Single-authority Three.js AAA water shader & dual-mode strategy
 * (`realistic_stylized` vs `voxel_block`). Shared between the generated Three.js runtime
 * SDK (`sdk/three/world.ts`) and the Asset Studio WebGL viewer (`scripts/landing/viewer/worldWater.js`).
 */

import { DEFAULT_ASHFOX_SETTINGS } from '../../settings';

export const WORLD_WATER_VERTEX_GLSL = /* glsl */ `
#ifndef USE_UV1
attribute vec2 uv1;
#endif
attribute float _water_depth;
uniform float uTime;
uniform float uMode;
uniform float uFlowSpeed;
uniform float uHasDepth;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec3 wn = normalize(mat3(modelMatrix) * normal);
  float isTop = smoothstep(0.45, 0.85, abs(wn.y));
  float depth = uHasDepth > 0.5 ? max(_water_depth, 0.0) : 1.0;
  float shoreDamp = uHasDepth > 0.5 ? smoothstep(0.05, 0.65, depth) : 0.6;
  float voxelMode = step(0.5, uMode);
  float t = uTime * max(uFlowSpeed, 0.0);
  float w1 = sin(wp.x * 1.9 + wp.z * 1.1 - t * 2.3 + cos(wp.z * 1.6 - wp.x * 0.8));
  float w2 = cos(wp.z * 2.5 - wp.x * 1.4 - t * 1.6);
  wp.y += (w1 * 0.6 + w2 * 0.4) * 0.026 * shoreDamp * isTop * (1.0 - voxelMode);
  vWorldPos = wp.xyz;
  vWorldNormal = wn;
  vUv = uv;
  vFlow = uv1;
  vDepth = _water_depth;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`.trim();

export const WORLD_WATER_FRAGMENT_GLSL = /* glsl */ `
uniform float uTime;
uniform float uMode;
uniform float uFlowSpeed;
uniform float uClarity;
uniform float uFoamStrength;
uniform float uCausticsStrength;
uniform float uHasRippleMap;
uniform sampler2D uRippleMap;
uniform float uHasEnvMap;
uniform sampler2D uEnvMap;
uniform float uHasDepth;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uHorizonColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float waveHeight(vec2 p) {
  vec2 pMacro = p * 0.55;
  vec2 warp = vec2(valueNoise(pMacro * 0.72), valueNoise(pMacro * 0.72 + vec2(7.3, 13.1))) * 0.85;
  vec2 rm = mat2(0.8, 0.6, -0.6, 0.8) * (pMacro + warp);
  float macro = valueNoise(rm * 1.45) * 0.62 + valueNoise(pMacro * 1.15 - warp * 0.5) * 0.38;
  vec2 pCap = p * 2.25 + warp * 0.65;
  vec2 rc = mat2(0.68, -0.73, 0.73, 0.68) * pCap;
  float cap = valueNoise(rc * 2.3) * 0.34 + valueNoise(pCap * 3.9 + vec2(3.1, -5.7)) * 0.18;
  return macro + cap;
}

vec2 procWaveGrad(vec2 p) {
  float eps = 0.07;
  float h0 = waveHeight(p);
  float hx = waveHeight(p + vec2(eps, 0.0));
  float hz = waveHeight(p + vec2(0.0, eps));
  return vec2(h0 - hx, h0 - hz) / eps;
}

void sampleFlowNormals(
  vec2 uvCoord,
  vec2 worldXZ,
  vec2 flowVec,
  float timeSec,
  out vec3 outSurfN,
  out vec3 outSparkleN
) {
  float speed = length(flowVec);
  float flowMix = smoothstep(0.02, 0.35, speed);
  vec2 stillDrift = vec2(0.22, -0.15);
  vec2 advVec = mix(stillDrift, flowVec, flowMix);
  float phase0 = fract(timeSec * 0.42);
  float phase1 = fract(phase0 + 0.5);
  float blend = abs(2.0 * phase0 - 1.0);

  vec2 uvA = uvCoord - advVec * (phase0 * 0.32);
  vec2 uvB = uvCoord - advVec * (phase1 * 0.32) + vec2(0.37, 0.61);
  vec3 nA = uHasRippleMap > 0.5 ? texture2D(uRippleMap, uvA).xyz * 2.0 - 1.0 : vec3(sin(uvA.x * 12.0) * 0.1, sin(uvA.y * 12.0) * 0.1, 1.0);
  vec3 nB = uHasRippleMap > 0.5 ? texture2D(uRippleMap, uvB).xyz * 2.0 - 1.0 : vec3(cos(uvB.x * 11.0) * 0.1, cos(uvB.y * 11.0) * 0.1, 1.0);
  vec3 tNorm = normalize(mix(nA, nB, blend));

  vec2 wA = worldXZ - advVec * (phase0 * 2.2);
  vec2 wB = worldXZ - advVec * (phase1 * 2.2) + vec2(5.3, -3.7);
  vec2 procGrad = mix(procWaveGrad(wA), procWaveGrad(wB), blend);
  float capBoost = 1.0 + min(speed, 2.5) * 0.18;

  outSurfN = normalize(vec3(tNorm.x * 0.48 + procGrad.x * 0.14 * capBoost, 1.0, tNorm.y * 0.48 + procGrad.y * 0.14 * capBoost));
  outSparkleN = normalize(vec3(tNorm.x * 0.85 + procGrad.x * 0.28 * capBoost, 1.0, tNorm.y * 0.85 + procGrad.y * 0.28 * capBoost));
}

float flowStreakNoise(vec2 worldXZ, vec2 flowVec, float phase) {
  vec2 base = worldXZ * 2.2 - flowVec * (phase * 2.4);
  float n0 = valueNoise(base);
  float n1 = valueNoise(base + flowVec * 0.35);
  float n2 = valueNoise(base + flowVec * 0.7);
  return (n0 + n1 + n2) / 3.0;
}

float causticPattern(vec2 p, float t) {
  vec2 q = mat2(0.8, -0.6, 0.6, 0.8) * p;
  float n1 = valueNoise(q * 2.6 + vec2(t * 0.55, -t * 0.42));
  float n2 = valueNoise(p * 3.1 - vec2(t * 0.48, t * 0.61) + n1 * 0.9);
  float ridge = 1.0 - clamp(abs(n1 - n2) * 2.4, 0.0, 1.0);
  return pow(ridge, 3.0);
}

void main() {
  float depth = uHasDepth > 0.5 ? max(vDepth, 0.0) : 2.2;
  vec3 surfN = normalize(vWorldNormal);
  float isVertical = 1.0 - abs(surfN.y);
  float voxelMode = step(0.5, uMode);

  vec2 activeUv = voxelMode > 0.5 ? (floor(vUv * 128.0) + 0.5) / 128.0 : vUv;
  vec2 worldXZ = voxelMode > 0.5 ? (floor(vWorldPos.xz * 16.0) + 0.5) / 16.0 : vWorldPos.xz;
  float flowTime = uTime * max(uFlowSpeed, 0.0);
  float activeTime = voxelMode > 0.5 ? floor(flowTime * 6.0) / 6.0 : flowTime;

  vec3 rippleN;
  vec3 sparkleRippleN;
  sampleFlowNormals(activeUv, worldXZ, vFlow, activeTime, rippleN, sparkleRippleN);
  vec3 slopeTiltedN = normalize(vec3(rippleN.x + surfN.x * 0.72, max(surfN.y, 0.25), rippleN.z + surfN.z * 0.72));
  vec3 slopeSparkleN = normalize(vec3(sparkleRippleN.x + surfN.x * 0.72, max(surfN.y, 0.25), sparkleRippleN.z + surfN.z * 0.72));
  float vertBlend = clamp(isVertical * 0.85, 0.0, 1.0);
  vec3 N = normalize(mix(slopeTiltedN, surfN, vertBlend));
  vec3 NSparkle = normalize(mix(slopeSparkleN, surfN, vertBlend));

  // 1. Beer-Lambert depth absorption in linear space: transparent emerald-turquoise shallows -> deep sapphire.
  vec3 absorption = exp(-depth * vec3(0.52, 0.16, 0.08));
  vec3 shallowCol = mix(vec3(0.012, 0.135, 0.13), vec3(0.032, 0.23, 0.185), clamp(1.0 - depth * 0.6, 0.0, 1.0));
  vec3 deepCol = vec3(0.004, 0.024, 0.072);
  vec3 bodyCol = mix(deepCol, shallowCol, absorption);

  // 2. Advected underwater shallow caustics (0 < depth < 3.2m)
  float flowSpd = length(vFlow);
  float p0 = fract(activeTime * 0.42);
  float p1 = fract(p0 + 0.5);
  float pBlend = abs(2.0 * p0 - 1.0);
  float causticMask = smoothstep(3.2, 0.12, depth) * (1.0 - isVertical);
  float cVal = mix(
    causticPattern((worldXZ - vFlow * (p0 * 1.4)) * 0.45, activeTime),
    causticPattern((worldXZ - vFlow * (p1 * 1.4) + vec2(3.1, 4.7)) * 0.45, activeTime),
    pBlend
  );
  bodyCol += vec3(0.055, 0.14, 0.12) * cVal * causticMask * (voxelMode > 0.5 ? 0.35 : 0.72) * (max(uCausticsStrength, 0.0) / 0.45);

  // 3. Schlick Fresnel + multi-band zenith/sky/horizon/sun-halo reflection (+ optional envMap)
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uSunDir);
  float NdotV = max(dot(N, V), 0.02);
  float fresnel = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0);
  vec3 reflDir = normalize(reflect(-V, N));
  float up = clamp(reflDir.y, 0.0, 1.0);
  vec3 skyBand = mix(uHorizonColor, uSkyColor, pow(up, 0.52));
  vec3 zenithBand = mix(skyBand, uSkyColor * 0.72, smoothstep(0.42, 0.95, up));
  vec3 horizonBand = mix(zenithBand, uHorizonColor * 1.05, exp(-up * 16.0) * 0.44);
  vec3 reflCol = mix(horizonBand, uHorizonColor * 0.44, smoothstep(0.0, -0.28, reflDir.y));
  float rDotL = max(dot(reflDir, L), 0.0);
  reflCol += uSunColor * (pow(rDotL, 12.0) * 0.25 + pow(rDotL, 72.0) * 0.55);
  if (uHasEnvMap > 0.5) {
    vec2 envUv = vec2(atan(reflDir.z, reflDir.x) / 6.2831853 + 0.5, asin(clamp(reflDir.y, -1.0, 1.0)) / 3.1415926 + 0.5);
    reflCol = mix(reflCol, texture2D(uEnvMap, envUv).rgb, 0.65);
  }
  vec3 litWater = mix(bodyCol, reflCol, clamp(fresnel * 0.92, 0.04, 0.94));

  // 4. Dual-lobe GGX sun reflection (broad warm solar sheen + sharp micro-ripple sparkle lobe 0.035)
  vec3 H = normalize(V + L);
  float rBroad = voxelMode > 0.5 ? 0.22 : 0.14;
  float a2Broad = rBroad * rBroad;
  float nh1 = max(dot(N, H), 0.0);
  float d1 = nh1 * nh1 * (a2Broad - 1.0) + 1.0;
  float specBroad = a2Broad / max(3.14159 * d1 * d1, 0.0005);

  float rSparkle = voxelMode > 0.5 ? 0.09 : 0.035;
  float a2Sparkle = rSparkle * rSparkle;
  float nh2 = max(dot(NSparkle, H), 0.0);
  float d2 = nh2 * nh2 * (a2Sparkle - 1.0) + 1.0;
  float specSparkle = a2Sparkle / max(3.14159 * d2 * d2, 0.0002);
  litWater += uSunColor * (specBroad * max(dot(N, L), 0.0) * 0.14 + specSparkle * max(dot(NSparkle, L), 0.0) * 0.52);

  // 5. Anisotropic flow streaks, slope/speed rapids foam, shoreline contact foam, and waterfall foam
  float sA = flowStreakNoise(worldXZ, vFlow, p0);
  float sB = flowStreakNoise(worldXZ + vec2(4.1, -2.9), vFlow, p1);
  float streakRaw = mix(sA, sB, pBlend);
  float streaks = smoothstep(0.54, 0.84, streakRaw) * smoothstep(0.05, 0.35, flowSpd) * (1.0 - isVertical);
  litWater += mix(uHorizonColor, vec3(0.65, 0.82, 0.92), 0.5) * streaks * 0.13;

  float rapidIntensity = smoothstep(1.15, 2.2, flowSpd) * (1.0 - isVertical);
  float rapidCell = mix(
    valueNoise(worldXZ * 2.8 - vFlow * (p0 * 2.2)),
    valueNoise((worldXZ + vec2(3.7, 5.1)) * 2.8 - vFlow * (p1 * 2.2)),
    pBlend
  );
  float rapidsFoam = rapidIntensity * smoothstep(0.36, 0.78, rapidCell * 0.6 + streakRaw * 0.5);

  float shoreNoise = valueNoise(worldXZ * 2.6 + vec2(activeTime * 0.22, -activeTime * 0.18)) * 0.6 + valueNoise(worldXZ * 5.8 - vec2(activeTime * 0.28, activeTime * 0.21)) * 0.4;
  float shorePulse = 0.12 * sin(activeTime * 2.2 + shoreNoise * 4.2);
  float shoreFoam = (1.0 - smoothstep(0.0, 0.44, depth)) * smoothstep(0.36, 0.72, shoreNoise + (0.24 - depth * 0.55) + shorePulse);
  float fallFoam = isVertical * 0.35 * (0.4 + 0.6 * smoothstep(0.25, 0.82, sin(vUv.y * 12.0 - activeTime * 5.2 + shoreNoise * 2.2)));
  float foam = clamp(max(max(shoreFoam, rapidsFoam * 0.92), max(fallFoam * 0.85, streaks * 0.16)) * (max(uFoamStrength, 0.0) / 0.65), 0.0, 1.0);
  if (voxelMode > 0.5) {
    foam = step(0.45, foam) * 0.85;
    float checker = step(0.5, fract((activeUv.x + activeUv.y) * 64.0));
    litWater *= 0.94 + 0.08 * checker;
  }
  vec3 finalCol = mix(litWater, vec3(0.84, 0.92, 0.98), foam * 0.86);

  // 6. Depth-driven alpha, distance fog, tone mapping & sRGB output parity
  float baseAlpha = clamp(mix(0.34, 0.93, 1.0 - absorption.r) + (0.7 - clamp(uClarity, 0.0, 1.0)) * 0.34, 0.22, 0.96);
  float alpha = max(baseAlpha, foam * 0.92);
  float dist = length(cameraPosition - vWorldPos);
  float fogAmt = 1.0 - exp(-pow(dist * max(uFogDensity, 0.0), 2.0));
  finalCol = mix(finalCol, uFogColor, clamp(fogAmt, 0.0, 1.0));
  gl_FragColor = vec4(finalCol, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`.trim();

export const THREE_WORLD_WATER_TYPES = [
  "export type AshfoxWaterStyle = 'realistic_stylized' | 'voxel_block';",
  'export interface AshfoxExportedWaterConfig { readonly style?: AshfoxWaterStyle; readonly flowSpeed?: number; readonly clarity?: number; readonly foamStrength?: number; readonly causticsStrength?: number; }',
].join('\n');

export const THREE_WORLD_WATER_HELPERS = [
  `const ASHFOX_WATER_VERTEX = ${JSON.stringify(WORLD_WATER_VERTEX_GLSL)};`,
  `const ASHFOX_WATER_FRAGMENT = ${JSON.stringify(WORLD_WATER_FRAGMENT_GLSL)};`,
  `const ASHFOX_WATER_DEFAULTS = ${JSON.stringify(DEFAULT_ASHFOX_SETTINGS.water)};`,
  'function extractWaterRippleMap(meshes: Set<THREE.Mesh>): THREE.Texture | null {',
  '  for (const mesh of meshes) {',
  '    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];',
  '    for (const m of mats) { const std = m as THREE.MeshStandardMaterial; if (std?.normalMap) return std.normalMap; }',
  '  }',
  '  return null;',
  '}',
  'function applyWaterUniformConfig(uniforms: Record<string, THREE.IUniform>, cfg?: AshfoxExportedWaterConfig): void {',
  '  uniforms.uFlowSpeed!.value = typeof cfg?.flowSpeed === "number" ? cfg.flowSpeed : ASHFOX_WATER_DEFAULTS.flowSpeed;',
  '  uniforms.uClarity!.value = typeof cfg?.clarity === "number" ? cfg.clarity : ASHFOX_WATER_DEFAULTS.clarity;',
  '  uniforms.uFoamStrength!.value = typeof cfg?.foamStrength === "number" ? cfg.foamStrength : ASHFOX_WATER_DEFAULTS.foamStrength;',
  '  uniforms.uCausticsStrength!.value = typeof cfg?.causticsStrength === "number" ? cfg.causticsStrength : ASHFOX_WATER_DEFAULTS.causticsStrength;',
  '}',
  'function createAshfoxWaterMaterial(meshes: Set<THREE.Mesh>, style: AshfoxWaterStyle, cfg?: AshfoxExportedWaterConfig): THREE.ShaderMaterial {',
  '  const ripple = extractWaterRippleMap(meshes);',
  '  const hasDepth = [...meshes].some((m) => Boolean(m.geometry?.getAttribute("_water_depth")));',
  '  const mat = new THREE.ShaderMaterial({',
  '    vertexShader: ASHFOX_WATER_VERTEX,',
  '    fragmentShader: ASHFOX_WATER_FRAGMENT,',
  '    transparent: true,',
  '    depthWrite: false,',
  '    side: THREE.DoubleSide,',
  '    uniforms: {',
  '      uTime: { value: 0 },',
  '      uMode: { value: style === "voxel_block" ? 1 : 0 },',
  '      uFlowSpeed: { value: ASHFOX_WATER_DEFAULTS.flowSpeed },',
  '      uClarity: { value: ASHFOX_WATER_DEFAULTS.clarity },',
  '      uFoamStrength: { value: ASHFOX_WATER_DEFAULTS.foamStrength },',
  '      uCausticsStrength: { value: ASHFOX_WATER_DEFAULTS.causticsStrength },',
  '      uHasRippleMap: { value: ripple ? 1 : 0 },',
  '      uRippleMap: { value: ripple },',
  '      uHasEnvMap: { value: 0 },',
  '      uEnvMap: { value: null },',
  '      uHasDepth: { value: hasDepth ? 1 : 0 },',
  '      uSunDir: { value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() },',
  '      uSunColor: { value: new THREE.Color(1.0, 0.96, 0.88) },',
  '      uSkyColor: { value: new THREE.Color("#5c93d4") },',
  '      uHorizonColor: { value: new THREE.Color("#c6dff4") },',
  '      uFogColor: { value: new THREE.Color("#cfe4f7") },',
  '      uFogDensity: { value: 0.0012 },',
  '    },',
  '  });',
  '  applyWaterUniformConfig(mat.uniforms, cfg);',
  '  return mat;',
  '}',
].join('\n');
