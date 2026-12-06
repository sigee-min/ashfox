/**
 * Canonical Three.js outdoor world atmosphere: deep-azure-to-haze Rayleigh sky dome,
 * multi-layered sunlit cumulus clouds, Henyey-Greenstein Mie solar halo, low-angle
 * golden directional sun with CSM cascades, cool skylight GI bounce, PMREM sky IBL,
 * and distance-layered Rayleigh/Mie aerial perspective.
 */
import { WORLD_ATMO_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_ATMO_TUNING;
const f = formatShaderFloat;

export const WORLD_SKY_VERTEX_GLSL = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  vec4 p = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * p;
  gl_Position.z = gl_Position.w;
}
`.trim();

export const WORLD_SKY_FRAGMENT_GLSL = /* glsl */ `
uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uHaze;
uniform vec3 uGround;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uTime;
uniform float uCloudCover;
varying vec3 vDir;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
    mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
}

float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) {
    v += a * noise(p);
    p = p * 2.03 + vec2(11.7, 7.3);
    a *= 0.5;
  }
  return v;
}

float hgPhase(float cosTheta, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

float cumulusDensity(vec2 uv) {
  vec2 warp = vec2(fbm(uv * 0.65), fbm(uv * 0.65 + vec2(5.2, 1.3))) * 0.32;
  float d = fbm(uv + warp);
  float puff = fbm((uv + warp) * 2.35 + vec2(2.7, 4.1));
  return d * 0.72 + puff * 0.28;
}

void main() {
  vec3 dir = normalize(vDir);
  float h = dir.y;
  float up = clamp(h, 0.0, 1.0);

  vec3 col = mix(uHorizon, uZenith, 1.0 - exp(-up * ${f(T.rayleighZenithPower)}));
  col = mix(col, uHaze, exp(-up * ${f(T.horizonHazeFalloff)}) * ${f(T.horizonHazeStrength)});
  col = mix(col, mix(uHaze, uGround, 0.45), smoothstep(0.0, -0.18, h));

  float sdRaw = clamp(dot(dir, uSunDir), -1.0, 1.0);
  float sd = max(sdRaw, 0.0);
  float mie = hgPhase(sdRaw, ${f(T.mieAnisotropy)});
  col += uSunColor * (mie * ${f(T.mieGlowStrength)} + pow(sd, ${f(T.sunHaloWidePower)}) * ${f(T.sunHaloWideGain)} + pow(sd, ${f(T.sunHaloCorePower)}) * ${f(T.sunHaloCoreGain)});

  if (h > 0.0 && uCloudCover > 0.0) {
    vec2 baseUv = dir.xz / (h + 0.14);
    vec2 uv1 = baseUv * ${f(T.cloudLayer1Scale)} + vec2(uTime * ${f(T.cloudSpeedX)}, uTime * ${f(T.cloudSpeedZ)});
    float shape1 = cumulusDensity(uv1);
    float thr1 = 0.65 - uCloudCover * 0.42;
    float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
    vec2 sunStep = normalize(uSunDir.xz + vec2(0.0001, 0.0)) * 0.12;
    float dSun = cumulusDensity(uv1 + sunStep);
    float selfShadow = smoothstep(-0.14, 0.14, dSun - shape1);
    float underShade = smoothstep(0.36, 0.78, shape1);
    vec3 cloudTop = mix(vec3(1.0, 0.99, 0.97), uSunColor * 1.06, ${f(T.cloudWarmTopMix)}) * (1.0 + pow(sd, 4.0) * 0.35);
    vec3 cloudShade = mix(vec3(0.44, 0.54, 0.70), uZenith, 0.46) * 0.82;
    vec3 col1 = mix(cloudTop, cloudShade, clamp(selfShadow * 0.66 + underShade * 0.34, 0.0, 0.84));

    vec2 uv2 = baseUv * ${f(T.cloudLayer2Scale)} + vec2(uTime * ${f(T.cloudSpeedX * 1.45)}, uTime * ${f(T.cloudSpeedZ * 0.8)}) + vec2(17.3, -9.1);
    float shape2 = fbm(uv2) * 0.65 + fbm(uv2 * 2.6 + vec2(5.7, 3.1)) * 0.35;
    float thr2 = 0.68 - uCloudCover * 0.38;
    float c2 = smoothstep(thr2, thr2 + 0.14, shape2) * 0.68;
    vec3 col2 = mix(cloudTop * 0.98, cloudShade * 1.08, smoothstep(0.42, 0.78, shape2));

    float fade = smoothstep(${f(T.cloudHorizonFadeMin)}, ${f(T.cloudHorizonFadeMax)}, h);
    float cloudAlpha = clamp(max(c1, c2) * fade * ${f(T.cloudDensityOpacity)}, 0.0, 1.0);
    vec3 cloudCol = mix(col2, col1, smoothstep(0.05, 0.55, c1));
    col = mix(col, cloudCol, cloudAlpha);
  }

  float disc = smoothstep(${f(T.sunDiscInnerCos)}, ${f(T.sunDiscOuterCos)}, sd);
  col += uSunColor * disc * ${f(T.sunDiscIntensity)};
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`.trim();

export const WORLD_AERIAL_VERT_PARS = 'varying vec3 vAerialWorldPos;';

export const WORLD_AERIAL_VERT_BODY = [
  '#include <worldpos_vertex>',
  'vec4 aerialWp = vec4(transformed, 1.0);',
  '#ifdef USE_INSTANCING',
  'aerialWp = instanceMatrix * aerialWp;',
  '#endif',
  'aerialWp = modelMatrix * aerialWp;',
  'vAerialWorldPos = aerialWp.xyz;',
].join('\n');

export const WORLD_AERIAL_FRAG_PARS = [
  'uniform vec3 uAerialZenith;',
  'uniform vec3 uAerialHorizon;',
  'uniform vec3 uAerialFog;',
  'uniform vec3 uAerialSunDir;',
  'uniform vec3 uAerialSunColor;',
  'uniform float uAerialNear;',
  'uniform float uAerialMid;',
  'uniform float uAerialFar;',
  'uniform float uAerialRayleighGain;',
  'uniform float uAerialMieGain;',
  'varying vec3 vAerialWorldPos;',
].join('\n');

export const WORLD_AERIAL_FRAG_BODY = [
  '#ifdef USE_FOG',
  '  vec3 aerialVec = vAerialWorldPos - cameraPosition;',
  '  float aerialDist = length(aerialVec);',
  '  vec3 aerialDir = aerialVec / max(aerialDist, 0.0001);',
  '  float fgClear = smoothstep(uAerialNear, uAerialMid, aerialDist);',
  '  float farMix = smoothstep(uAerialMid, uAerialFar, aerialDist);',
  '  float rayleighT = clamp(1.0 - exp(-max(aerialDist - uAerialNear, 0.0) * fogDensity * 1.15), 0.0, 0.88) * fgClear * uAerialRayleighGain;',
  '  vec3 midSteel = mix(uAerialZenith * 1.12, mix(vec3(0.46, 0.62, 0.82), uAerialHorizon, 0.28), 0.54);',
  '  vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), uAerialHorizon, 0.65), uAerialFog, 0.42);',
  '  vec3 scatterCol = mix(midSteel, farHaze, farMix);',
  '  float mieDot = max(dot(aerialDir, uAerialSunDir), 0.0);',
  '  float miePhase = pow(mieDot, 4.0) * 0.42 + pow(mieDot, 24.0) * 0.38;',
  '  scatterCol += uAerialSunColor * miePhase * uAerialMieGain * farMix;',
  '  float expFog = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);',
  '  float totalAerial = clamp(max(rayleighT, expFog), 0.0, 0.96);',
  '  gl_FragColor.rgb = mix(gl_FragColor.rgb, scatterCol, totalAerial);',
  '#endif',
].join('\n');

export const THREE_WORLD_ATMO_TYPES = [
  'export interface AshfoxWorldWaterEnv { readonly sunDir: THREE.Vector3; readonly sunColor: THREE.Color; readonly skyColor: THREE.Color; readonly horizonColor: THREE.Color; readonly fogColor: THREE.Color; readonly fogDensity: number; }',
  'export interface AshfoxWorldAtmosphere {',
  '  attach(root: THREE.Object3D, camera?: THREE.Camera): void;',
  '  prepareRoot(root: THREE.Object3D): void;',
  '  detach(): void;',
  '  setEnabled(next: boolean): boolean;',
  '  update(camera?: THREE.Camera, delta?: number): void;',
  '  isAttached(): boolean;',
  '  isActive(): boolean;',
  '  setStage(plain: AshfoxWorldTimeStage, opts?: { readonly bake?: boolean; readonly weatherMultiplier?: number }): boolean;',
  '  resetStage(): boolean;',
  '  rebake(): void;',
  '  getWaterEnv(): AshfoxWorldWaterEnv;',
  '  dispose(): void;',
  '}',
].join('\n');

export const THREE_WORLD_ATMO_HELPERS = [
  `const ASHFOX_SKY_VERTEX = ${JSON.stringify(WORLD_SKY_VERTEX_GLSL)};`,
  `const ASHFOX_SKY_FRAGMENT = ${JSON.stringify(WORLD_SKY_FRAGMENT_GLSL)};`,
  `const ASHFOX_AERIAL_VERT_PARS = ${JSON.stringify(WORLD_AERIAL_VERT_PARS)};`,
  `const ASHFOX_AERIAL_VERT_BODY = ${JSON.stringify(WORLD_AERIAL_VERT_BODY)};`,
  `const ASHFOX_AERIAL_FRAG_PARS = ${JSON.stringify(WORLD_AERIAL_FRAG_PARS)};`,
  `const ASHFOX_AERIAL_FRAG_BODY = ${JSON.stringify(WORLD_AERIAL_FRAG_BODY)};`,
  `const ASHFOX_ATMO_TUNING = ${JSON.stringify(T)};`,
  'interface AshfoxAerialUniforms {',
  '  uAerialZenith: { value: THREE.Color }; uAerialHorizon: { value: THREE.Color }; uAerialFog: { value: THREE.Color };',
  '  uAerialSunDir: { value: THREE.Vector3 }; uAerialSunColor: { value: THREE.Color };',
  '  uAerialNear: { value: number }; uAerialMid: { value: number }; uAerialFar: { value: number };',
  '  uAerialRayleighGain: { value: number }; uAerialMieGain: { value: number };',
  '}',
  'function createAshfoxAerialUniforms(): AshfoxAerialUniforms {',
  '  return {',
  '    uAerialZenith: { value: new THREE.Color(ASHFOX_ATMO_TUNING.fallbackSkyColor) },',
  '    uAerialHorizon: { value: new THREE.Color(ASHFOX_ATMO_TUNING.fallbackHorizonColor) },',
  '    uAerialFog: { value: new THREE.Color(ASHFOX_ATMO_TUNING.fallbackFogColor) },',
  '    uAerialSunDir: { value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() },',
  '    uAerialSunColor: { value: new THREE.Color(1, 0.96, 0.88) },',
  '    uAerialNear: { value: ASHFOX_ATMO_TUNING.aerialNearMeters },',
  '    uAerialMid: { value: ASHFOX_ATMO_TUNING.aerialMidMeters },',
  '    uAerialFar: { value: ASHFOX_ATMO_TUNING.aerialFarMeters },',
  '    uAerialRayleighGain: { value: ASHFOX_ATMO_TUNING.aerialRayleighGain },',
  '    uAerialMieGain: { value: ASHFOX_ATMO_TUNING.aerialMieGain },',
  '  };',
  '}',
  'function injectAshfoxAerialShader(shader: THREE.WebGLProgramParametersWithUniforms, au: AshfoxAerialUniforms): void {',
  '  Object.assign(shader.uniforms, au);',
  '  shader.vertexShader = shader.vertexShader.replace("#include <common>", "#include <common>\\n" + ASHFOX_AERIAL_VERT_PARS).replace("#include <worldpos_vertex>", ASHFOX_AERIAL_VERT_BODY);',
  '  shader.fragmentShader = shader.fragmentShader.replace("#include <common>", "#include <common>\\n" + ASHFOX_AERIAL_FRAG_PARS).replace("#include <fog_fragment>", ASHFOX_AERIAL_FRAG_BODY);',
  '}',
  'function isAshfoxLodOrHorizonNode(obj: THREE.Object3D): boolean {',
  '  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {',
  '    if (cur.name === "world_horizon" || /_LOD[12](?:_|$)/i.test(cur.name || "")) return true;',
  '  }',
  '  return false;',
  '}',
  'function bindAshfoxWorldMaterial(mat: THREE.Material, csm: CSM | null, au: AshfoxAerialUniforms, worldRoot?: THREE.Object3D | null, allowPom = true): void {',
  '  const std = mat as THREE.MeshStandardMaterial;',
  '  if (!std || !std.isMeshStandardMaterial) return;',
  '  if (std.name === "world_water" || std.name === "world_water_cascade") return;',
  '  const skipPom = !allowPom || std.name === "world_horizon";',
  '  const terrainArr = skipPom ? null : resolveAshfoxTerrainArray(std, worldRoot);',
  '  const heightTex = (skipPom || terrainArr) ? null : resolveAshfoxHeightMap(std, worldRoot);',
  '  const arrTag = terrainArr ? terrainArr.base : heightTex;',
  '  const ud = (std.userData as Record<string, unknown>);',
  '  if (!ud.__ashfoxBaseCompile) { ud.__ashfoxBaseCompile = std.onBeforeCompile; ud.__ashfoxBaseKey = std.customProgramCacheKey; }',
  '  if (ud.__ashfoxAerialBound && ud.__ashfoxCsm === csm && ud.__ashfoxPomTex === arrTag) return;',
  '  const baseCompile = ud.__ashfoxBaseCompile as THREE.Material["onBeforeCompile"];',
  '  const baseKey = ud.__ashfoxBaseKey as THREE.Material["customProgramCacheKey"];',
  '  if (csm) csm.setupMaterial(std);',
  '  const csmCompile = csm ? std.onBeforeCompile : undefined;',
  '  std.customProgramCacheKey = () => `${baseKey ? baseKey.call(std) : ""}|${csm ? "csm" : ""}|aerial${terrainArr ? "|terrainArr" : heightTex ? "|pom" : ""}`;',
  '  std.onBeforeCompile = (shader, r) => {',
  '    if (baseCompile && baseCompile !== csmCompile) baseCompile.call(std, shader, r);',
  '    if (csmCompile) csmCompile.call(std, shader, r);',
  '    if (terrainArr) injectAshfoxTerrainArrayShader(shader, terrainArr);',
  '    else if (heightTex) injectAshfoxPomShader(shader, heightTex);',
  '    injectAshfoxAerialShader(shader, au);',
  '  };',
  '  ud.__ashfoxAerialBound = true; ud.__ashfoxCsm = csm; ud.__ashfoxPomTex = arrTag; std.needsUpdate = true;',
  '}',
  'function resolveAshfoxStage(worldState?: AshfoxWorldStateMeta | null, stageName?: string): AshfoxWorldTimeStage {',
  '  const stages = Array.isArray(worldState?.timeStages) ? worldState.timeStages : [];',
  '  const named = (n?: string) => (n ? stages.find((s) => s.stage === n) : undefined);',
  '  const s = named(stageName) ?? named(worldState?.defaultStage) ?? named("noon") ?? stages[0];',
  '  return s ?? { stage: "noon", sunElevationDeg: ASHFOX_ATMO_TUNING.fallbackSunElevationDeg, sunAzimuthDeg: ASHFOX_ATMO_TUNING.fallbackSunAzimuthDeg, skyColor: ASHFOX_ATMO_TUNING.fallbackSkyColor, horizonColor: ASHFOX_ATMO_TUNING.fallbackHorizonColor, fogColor: ASHFOX_ATMO_TUNING.fallbackFogColor, fogDensity: ASHFOX_ATMO_TUNING.fallbackFogDensity, ambientRgb: [...ASHFOX_ATMO_TUNING.fallbackAmbientRgb] };',
  '}',
  'export function createAshfoxWorldAtmosphere(scene: THREE.Scene, renderer?: THREE.WebGLRenderer): AshfoxWorldAtmosphere {',
  '  const skyMat = new THREE.ShaderMaterial({',
  '    name: "world_sky", side: THREE.BackSide, depthWrite: false, fog: false,',
  '    uniforms: {',
  '      uZenith: { value: new THREE.Color(ASHFOX_ATMO_TUNING.fallbackSkyColor) },',
  '      uHorizon: { value: new THREE.Color(ASHFOX_ATMO_TUNING.fallbackHorizonColor) },',
  '      uHaze: { value: new THREE.Color(ASHFOX_ATMO_TUNING.fallbackFogColor) },',
  '      uGround: { value: new THREE.Color("#48566a") },',
  '      uSunDir: { value: new THREE.Vector3(0, 1, 0) },',
  '      uSunColor: { value: new THREE.Color("#fff5e4") },',
  '      uTime: { value: 0 },',
  '      uCloudCover: { value: ASHFOX_ATMO_TUNING.cloudCoverage },',
  '    },',
  '    vertexShader: ASHFOX_SKY_VERTEX, fragmentShader: ASHFOX_SKY_FRAGMENT,',
  '  });',
  '  const sky = new THREE.Mesh(new THREE.SphereGeometry(ASHFOX_ATMO_TUNING.skyRadius, 48, 24), skyMat);',
  '  sky.name = "ashfoxWorldSky"; sky.frustumCulled = false; sky.renderOrder = -1000;',
  '  const hemi = new THREE.HemisphereLight("#bcd6f5", ASHFOX_ATMO_TUNING.hemiGroundCoolHex, ASHFOX_ATMO_TUNING.hemiDayIntensity);',
  '  hemi.name = "ashfoxWorldSkyFill";',
  '  const group = new THREE.Group(); group.name = "ashfoxWorldAtmosphere"; group.add(sky, hemi); group.visible = false;',
  '  scene.add(group);',
  '  const aerial = createAshfoxAerialUniforms();',
  '  const sunDir = new THREE.Vector3(0, 1, 0); const lightDir = new THREE.Vector3(0, 1, 0); const sunColor = new THREE.Color("#fff5e4");',
  '  let csm: CSM | null = null; let fallbackSun: THREE.DirectionalLight | null = null;',
  '  let attached = false; let enabled = false; let fog: THREE.FogExp2 | null = null;',
  '  let envRT: THREE.WebGLRenderTarget | null = null; let stateSaved = false; let savedEnv: THREE.Texture | null = null; let savedEnvIntensity = 1; let savedBg: THREE.Scene["background"] = null; let savedFog: THREE.Scene["fog"] = null;',
  '  let worldRoot: THREE.Object3D | null = null; let elapsed = 0; let sunIntensity = ASHFOX_ATMO_TUNING.sunDayIntensity;',
  '  const shadowExclude = /water|canopy|vfx|sky|flora/i;',
  '  const bakeEnvironment = (): void => {',
  '    if (!renderer) return;',
  '    envRT?.dispose(); envRT = null;',
  '    const envScene = new THREE.Scene(); const envSky = new THREE.Mesh(new THREE.SphereGeometry(10, 32, 16), skyMat); envScene.add(envSky);',
  '    const pmrem = new THREE.PMREMGenerator(renderer); envRT = pmrem.fromScene(envScene, 0, 0.1, 100); pmrem.dispose(); envSky.geometry.dispose();',
  '  };',
  '  const ensureCsm = (camera?: THREE.Camera): void => {',
  '    if (csm || !camera) return;',
  '    if (fallbackSun) { fallbackSun.target.removeFromParent(); fallbackSun.removeFromParent(); fallbackSun = null; }',
  '    csm = new CSM({ camera, parent: group, cascades: ASHFOX_ATMO_TUNING.csmCascades, maxFar: ASHFOX_ATMO_TUNING.csmMaxFar, mode: "practical", shadowMapSize: ASHFOX_ATMO_TUNING.csmShadowMapSize, shadowBias: ASHFOX_ATMO_TUNING.csmShadowBias, lightDirection: lightDir.clone().negate(), lightIntensity: sunIntensity, lightFar: ASHFOX_ATMO_TUNING.csmLightFar, lightMargin: ASHFOX_ATMO_TUNING.csmLightMargin });',
  '    csm.fade = true;',
  '    for (const l of csm.lights) { l.shadow.normalBias = ASHFOX_ATMO_TUNING.csmShadowNormalBias; l.shadow.radius = ASHFOX_ATMO_TUNING.csmShadowRadius; l.color.copy(sunColor); l.intensity = sunIntensity; }',
  '    if (worldRoot) prepareMeshes(worldRoot);',
  '  };',
  '  const ensureFallbackSun = (): void => {',
  '    if (csm || fallbackSun) return;',
  '    fallbackSun = new THREE.DirectionalLight(sunColor, sunIntensity); fallbackSun.name = "ashfoxWorldSun";',
  '    fallbackSun.position.copy(lightDir).multiplyScalar(280); group.add(fallbackSun, fallbackSun.target);',
  '  };',
  '  const prepareMeshes = (root: THREE.Object3D): void => {',
  '    const primaryMats = new Set<THREE.Material>();',
  '    root.traverse((obj) => {',
  '      const mesh = obj as THREE.Mesh; if (!mesh.isMesh) return;',
  '      const isSec = isAshfoxLodOrHorizonNode(obj);',
  '      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];',
  '      const names = `${mesh.name} ${mats.map((m) => m?.name || "").join(" ")}`;',
  '      const additive = mats.some((m) => m?.blending === THREE.AdditiveBlending);',
  '      const translucent = mats.some((m) => m?.transparent && m.opacity < 0.95);',
  '      const skip = additive || translucent || shadowExclude.test(names);',
  '      mesh.castShadow = !skip; mesh.receiveShadow = !additive;',
  '      for (const m of mats) {',
  '        if (!m) continue;',
  '        const std = m as THREE.MeshStandardMaterial;',
  '        if ("envMapIntensity" in std) std.envMapIntensity = /terrain|road/i.test(std.name) ? ASHFOX_ATMO_TUNING.envMapIntensityTerrain : ASHFOX_ATMO_TUNING.envMapIntensityDefault;',
  '        if (!isSec) primaryMats.add(m);',
  '      }',
  '    });',
  '    const bound = new Set<THREE.Material>();',
  '    root.traverse((obj) => {',
  '      const mesh = obj as THREE.Mesh; if (!mesh.isMesh) return;',
  '      for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {',
  '        if (m && m.blending !== THREE.AdditiveBlending && !bound.has(m)) { bound.add(m); bindAshfoxWorldMaterial(m, csm, aerial, worldRoot ?? root, primaryMats.has(m)); }',
  '      }',
  '    });',
  '  };',
  '  const applyStage = (plain: AshfoxWorldTimeStage, weatherMult = 1): void => {',
  '    const elDeg = plain.sunElevationDeg; const azDeg = plain.sunAzimuthDeg;',
  '    const daylight = Math.min(1, Math.max(0, (elDeg + 6) / 24));',
  '    const lightEl = elDeg >= 0 ? elDeg : Math.max(18, -elDeg + 10);',
  '    const az = THREE.MathUtils.degToRad(azDeg); const el = THREE.MathUtils.degToRad(lightEl); const trueEl = THREE.MathUtils.degToRad(elDeg);',
  '    lightDir.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).normalize();',
  '    sunDir.set(Math.sin(az) * Math.cos(trueEl), Math.sin(trueEl), Math.cos(az) * Math.cos(trueEl)).normalize();',
  '    const warmth = 1 - Math.min(1, Math.max(0, (lightEl - 12) / 42));',
  '    sunColor.set("#fff5e4").lerp(new THREE.Color("#ffba73"), warmth * 0.72);',
  '    if (daylight < 1) sunColor.lerp(new THREE.Color("#9ab0e6"), 1 - daylight);',
  '    sunIntensity = THREE.MathUtils.lerp(ASHFOX_ATMO_TUNING.sunNightIntensity, ASHFOX_ATMO_TUNING.sunDayIntensity + (1 - warmth) * 0.45, daylight);',
  '    const u = skyMat.uniforms;',
  '    (u.uZenith!.value as THREE.Color).set(plain.skyColor || ASHFOX_ATMO_TUNING.fallbackSkyColor).multiplyScalar(0.94);',
  '    (u.uHorizon!.value as THREE.Color).set(plain.horizonColor || ASHFOX_ATMO_TUNING.fallbackHorizonColor);',
  '    (u.uHaze!.value as THREE.Color).set(plain.fogColor || ASHFOX_ATMO_TUNING.fallbackFogColor).lerp(u.uHorizon!.value as THREE.Color, 0.32);',
  '    (u.uGround!.value as THREE.Color).copy(u.uHaze!.value as THREE.Color).multiplyScalar(0.55);',
  '    (u.uSunDir!.value as THREE.Vector3).copy(sunDir);',
  '    (u.uSunColor!.value as THREE.Color).copy(sunColor).multiplyScalar(0.2 + 0.8 * daylight);',
  '    aerial.uAerialZenith.value.copy(u.uZenith!.value as THREE.Color);',
  '    aerial.uAerialHorizon.value.copy(u.uHorizon!.value as THREE.Color);',
  '    aerial.uAerialFog.value.copy(u.uHaze!.value as THREE.Color);',
  '    aerial.uAerialSunDir.value.copy(sunDir);',
  '    aerial.uAerialSunColor.value.copy(sunColor);',
  '    hemi.color.copy(u.uZenith!.value as THREE.Color).lerp(new THREE.Color("#ffffff"), ASHFOX_ATMO_TUNING.hemiSkyMixWhite);',
  '    hemi.groundColor.set(ASHFOX_ATMO_TUNING.hemiGroundCoolHex).lerp((u.uHaze!.value as THREE.Color).clone().multiplyScalar(0.55), 0.45);',
  '    const amb = plain.ambientRgb ?? ASHFOX_ATMO_TUNING.fallbackAmbientRgb;',
  '    const ambLuma = Math.min(1, Math.max(0, 0.2126 * (amb[0] ?? 0.88) + 0.7152 * (amb[1] ?? 0.91) + 0.0722 * (amb[2] ?? 0.96)));',
  '    hemi.intensity = THREE.MathUtils.lerp(ASHFOX_ATMO_TUNING.hemiNightIntensity, ASHFOX_ATMO_TUNING.hemiDayIntensity, daylight) * (0.72 + 0.32 * ambLuma);',
  '    if (csm) { csm.lightDirection.copy(lightDir).negate(); for (const l of csm.lights) { l.color.copy(sunColor); l.intensity = sunIntensity; } }',
  '    else if (fallbackSun) { fallbackSun.color.copy(sunColor); fallbackSun.intensity = sunIntensity; fallbackSun.position.copy(lightDir).multiplyScalar(280); }',
  '    const density = Math.max(0, plain.fogDensity ?? ASHFOX_ATMO_TUNING.fallbackFogDensity) * Math.max(0.1, weatherMult);',
  '    if (fog) { fog.color.copy(u.uHaze!.value as THREE.Color); fog.density = density; }',
  '    else fog = new THREE.FogExp2((u.uHaze!.value as THREE.Color).clone(), density);',
  '    if (attached && enabled && renderer) renderer.setClearColor(fog.color, 1);',
  '  };',
  '  const applyEnabled = (): void => {',
  '    const on = attached && enabled; group.visible = on;',
  '    if (on) {',
  '      if (!stateSaved) { savedEnv = scene.environment; savedEnvIntensity = scene.environmentIntensity; savedBg = scene.background; savedFog = scene.fog; stateSaved = true; }',
  '      if (envRT) { scene.environment = envRT.texture; scene.environmentIntensity = ASHFOX_ATMO_TUNING.sceneEnvIntensity; }',
  '      scene.background = null; scene.fog = fog;',
  '      if (renderer && fog) renderer.setClearColor(fog.color, 1);',
  '    } else if (stateSaved) {',
  '      scene.environment = savedEnv; scene.environmentIntensity = savedEnvIntensity;',
  '      scene.background = savedBg; scene.fog = savedFog;',
  '      stateSaved = false; savedEnv = null; savedBg = null; savedFog = null;',
  '    }',
  '  };',
  '  const setStage: AshfoxWorldAtmosphere["setStage"] = (plain, opts) => {',
  '    if (!attached || !plain) return false;',
  '    applyStage(plain, opts?.weatherMultiplier ?? 1);',
  '    if (opts?.bake) { const live = Boolean(envRT && scene.environment === envRT.texture); bakeEnvironment(); if (live && envRT) scene.environment = envRT.texture; }',
  '    return true;',
  '  };',
  '  const attach: AshfoxWorldAtmosphere["attach"] = (root, camera) => {',
  '    worldRoot = root; fog = null;',
  '    const meta = (root.userData as { worldMeta?: { worldState?: AshfoxWorldStateMeta } } | undefined)?.worldMeta;',
  '    applyStage(resolveAshfoxStage(meta?.worldState));',
  '    if (camera) ensureCsm(camera); else ensureFallbackSun();',
  '    bakeEnvironment(); prepareMeshes(root); attached = true; if (enabled) applyEnabled();',
  '  };',
  '  return {',
  '    attach,',
  '    prepareRoot(root) { if (attached) prepareMeshes(root); },',
  '    detach() { enabled = false; applyEnabled(); attached = false; worldRoot = null; fog = null; envRT?.dispose(); envRT = null; csm?.remove(); csm?.dispose(); csm = null; },',
  '    setEnabled(next) { enabled = Boolean(next); applyEnabled(); return attached && enabled; },',
  '    update(camera, delta = 0) {',
  '      if (!attached || !enabled) return;',
  '      elapsed += delta; (skyMat.uniforms.uTime as { value: number }).value = elapsed;',
  '      if (camera) { sky.position.copy(camera.position); ensureCsm(camera); if (csm) { if (csm.camera !== camera) { csm.camera = camera; csm.updateFrustums(); } csm.update(); } }',
  '    },',
  '    isAttached: () => attached, isActive: () => attached && enabled, setStage,',
  '    resetStage() { if (!attached) return false; const meta = (worldRoot?.userData as { worldMeta?: { worldState?: AshfoxWorldStateMeta } } | undefined)?.worldMeta; applyStage(resolveAshfoxStage(meta?.worldState)); const live = Boolean(envRT && scene.environment === envRT.texture); bakeEnvironment(); if (live && envRT) scene.environment = envRT.texture; return true; },',
  '    rebake() { if (!attached) return; bakeEnvironment(); applyEnabled(); },',
  '    getWaterEnv: () => ({ sunDir, sunColor, skyColor: skyMat.uniforms.uZenith!.value as THREE.Color, horizonColor: skyMat.uniforms.uHorizon!.value as THREE.Color, fogColor: fog?.color ?? (skyMat.uniforms.uHorizon!.value as THREE.Color), fogDensity: attached && enabled && fog ? fog.density : 0 }),',
  '    dispose() { this.detach(); group.removeFromParent(); sky.geometry.dispose(); skyMat.dispose(); },',
  '  };',
  '}',
].join('\n');
