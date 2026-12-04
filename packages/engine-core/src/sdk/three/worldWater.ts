/**
 * Single-authority Three.js AAA 6-layer stylized water shader & dual-mode strategy
 * (`realistic_stylized` vs `voxel_block`). Shared between the generated Three.js runtime
 * SDK (`sdk/three/world.ts`) and the Asset Studio WebGL viewer (`scripts/landing/viewer/worldWater.js`).
 */

import { DEFAULT_ASHFOX_SETTINGS } from '../../settings';

export const WORLD_WATER_VERTEX_GLSL = /* glsl */ `
#ifndef USE_UV1
attribute vec2 uv1;
#endif
attribute float _water_depth;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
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

vec3 sampleFlowNormal(vec2 uvCoord, vec2 flowVec, float timeSec) {
  float speed = length(flowVec);
  vec2 dir = speed > 0.05 ? flowVec / speed : vec2(0.0);
  float phase0 = fract(timeSec * 0.42);
  float phase1 = fract(timeSec * 0.42 + 0.5);
  float blend = abs(2.0 * phase0 - 1.0);
  vec2 uvA = speed > 0.05 ? uvCoord - dir * phase0 : uvCoord + vec2(timeSec * 0.04, timeSec * 0.025);
  vec2 uvB = speed > 0.05 ? uvCoord - dir * phase1 : uvCoord - vec2(timeSec * 0.032, -timeSec * 0.038);
  vec3 nA = uHasRippleMap > 0.5 ? texture2D(uRippleMap, uvA).xyz * 2.0 - 1.0 : vec3(sin(uvA.x * 12.0) * 0.08, sin(uvA.y * 12.0) * 0.08, 1.0);
  vec3 nB = uHasRippleMap > 0.5 ? texture2D(uRippleMap, uvB).xyz * 2.0 - 1.0 : vec3(cos(uvB.x * 11.0) * 0.08, cos(uvB.y * 11.0) * 0.08, 1.0);
  vec3 tNorm = normalize(mix(nA, nB, blend));
  return normalize(vec3(tNorm.x * 0.65, 1.0, tNorm.y * 0.65));
}

float causticPattern(vec2 p, float t) {
  float a = sin(p.x * 5.2 + t * 1.9 + sin(p.y * 4.1 - t * 1.4));
  float b = cos(p.y * 5.7 - t * 1.6 + cos(p.x * 4.6 + t * 1.2));
  return pow(clamp(0.5 + 0.25 * (a + b), 0.0, 1.0), 3.0);
}

void main() {
  float depth = uHasDepth > 0.5 ? max(vDepth, 0.0) : 2.2;
  vec3 surfN = normalize(vWorldNormal);
  float isVertical = 1.0 - abs(surfN.y);
  float voxelMode = step(0.5, uMode);

  // Voxel mode snaps UVs onto 16px/m texel cells and quantizes time slices.
  vec2 activeUv = voxelMode > 0.5 ? (floor(vUv * 128.0) + 0.5) / 128.0 : vUv;
  float flowTime = uTime * max(uFlowSpeed, 0.0);
  float activeTime = voxelMode > 0.5 ? floor(flowTime * 6.0) / 6.0 : flowTime;
  vec3 rippleN = sampleFlowNormal(activeUv, vFlow, activeTime);
  vec3 N = normalize(mix(rippleN, surfN, clamp(isVertical * 0.85, 0.0, 1.0)));

  // 1. Beer-Lambert depth absorption: shallow emerald -> rich teal -> deep ocean navy.
  vec3 absorption = exp(-depth * vec3(0.42, 0.14, 0.07));
  vec3 shallowCol = mix(vec3(0.06, 0.36, 0.34), vec3(0.14, 0.46, 0.38), clamp(1.0 - depth * 0.5, 0.0, 1.0));
  vec3 deepCol = vec3(0.015, 0.09, 0.19);
  vec3 bodyCol = mix(deepCol, shallowCol, absorption);

  // 2. Underwater shallow caustics (0 < depth < 3.5m)
  float causticMask = smoothstep(3.5, 0.15, depth) * (1.0 - isVertical);
  float cVal = causticPattern(vWorldPos.xz * 0.38, activeTime);
  bodyCol += vec3(0.18, 0.32, 0.28) * cVal * causticMask * (voxelMode > 0.5 ? 0.35 : 0.75) * (max(uCausticsStrength, 0.0) / 0.45);

  // 3. Schlick Fresnel (F0 = 0.02, IOR 1.33) + sky/horizon reflection
  vec3 V = normalize(cameraPosition - vWorldPos);
  float NdotV = max(dot(N, V), 0.02);
  float fresnel = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0);
  vec3 reflDir = reflect(-V, N);
  vec3 skyRefl = mix(uHorizonColor, uSkyColor, pow(clamp(reflDir.y * 0.5 + 0.5, 0.0, 1.0), 0.7));
  vec3 litWater = mix(bodyCol, skyRefl, clamp(fresnel * 0.88, 0.04, 0.92));

  // 4. GGX sun glint
  vec3 L = normalize(uSunDir);
  vec3 H = normalize(V + L);
  float NdotH = max(dot(N, H), 0.0);
  float rough = voxelMode > 0.5 ? 0.16 : 0.085;
  float a2 = rough * rough;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float spec = a2 / max(3.14159 * denom * denom, 0.0005);
  litWater += uSunColor * spec * max(dot(N, L), 0.0) * 0.28;

  // 5. Animated shoreline & contact foam + aerated waterfall risers
  float shoreWave = 0.5 + 0.5 * sin(depth * 14.0 - activeTime * 2.6 + sin(vWorldPos.x * 1.7 + vWorldPos.z * 1.9));
  float shoreFoam = (1.0 - smoothstep(0.0, 0.65, depth)) * smoothstep(0.32, 0.75, shoreWave + (0.25 - depth * 0.35));
  float fallFoam = isVertical * (0.45 + 0.55 * smoothstep(0.2, 0.8, sin(vUv.y * 10.0 - activeTime * 5.0)));
  float foam = clamp(max(shoreFoam, fallFoam * 0.85) * (max(uFoamStrength, 0.0) / 0.65), 0.0, 1.0);
  if (voxelMode > 0.5) {
    foam = step(0.45, foam) * 0.85;
    float checker = step(0.5, fract((activeUv.x + activeUv.y) * 64.0));
    litWater *= 0.94 + 0.08 * checker;
  }
  vec3 finalCol = mix(litWater, vec3(0.92, 0.96, 1.0), foam * 0.82);

  // 6. Depth-driven alpha & distance fog
  float baseAlpha = clamp(mix(0.52, 0.95, 1.0 - absorption.r) + (0.7 - clamp(uClarity, 0.0, 1.0)) * 0.3, 0.25, 0.96);
  float alpha = max(baseAlpha, foam * 0.92);
  float dist = length(cameraPosition - vWorldPos);
  float fogAmt = 1.0 - exp(-pow(dist * max(uFogDensity, 0.0), 2.0));
  finalCol = mix(finalCol, uFogColor, clamp(fogAmt, 0.0, 1.0));
  gl_FragColor = vec4(finalCol, alpha);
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
