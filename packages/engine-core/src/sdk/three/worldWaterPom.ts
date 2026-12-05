import { WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';

const T = WORLD_WATER_TUNING;
const f = formatShaderFloat;

/**
 * Distance-faded Parallax Occlusion Mapping (0–18m smooth fade-out) shader chunks
 * for Three.js `MeshStandardMaterial` surfaces carrying a height map (`heightPng`).
 * Materials without a height map never receive this injection.
 */
export const WORLD_POM_FRAG_PARS = /* glsl */ `
uniform sampler2D uAshfoxHeightMap;
uniform float uAshfoxHasHeightMap;
uniform float uAshfoxPomScale;
uniform float uAshfoxPomFadeStart;
uniform float uAshfoxPomFadeEnd;

vec2 ashfoxComputePomUv(vec2 baseUv, vec3 viewVec, vec3 viewN) {
  float dist = length(viewVec);
  float fade = 1.0 - smoothstep(uAshfoxPomFadeStart, uAshfoxPomFadeEnd, dist);
  if (uAshfoxHasHeightMap < 0.5 || fade <= 0.002) return baseUv;
  vec3 dp1 = dFdx(-viewVec);
  vec3 dp2 = dFdy(-viewVec);
  vec2 duv1 = dFdx(baseUv);
  vec2 duv2 = dFdy(baseUv);
  vec3 dp2perp = cross(dp2, viewN);
  vec3 dp1perp = cross(viewN, dp1);
  vec3 tanU = dp2perp * duv1.x + dp1perp * duv2.x;
  vec3 tanV = dp2perp * duv1.y + dp1perp * duv2.y;
  float maxLenSq = max(dot(tanU, tanU), dot(tanV, tanV));
  if (maxLenSq <= 1e-10) return baseUv;
  float invMax = inversesqrt(maxLenSq);
  vec3 V = normalize(viewVec);
  vec3 tView = vec3(
    dot(V, tanU * invMax),
    dot(V, tanV * invMax),
    max(abs(dot(V, viewN)), 0.25)
  );
  float numLayers = mix(4.0, 10.0, 1.0 - clamp(abs(dot(V, viewN)), 0.0, 1.0));
  float layerDepth = 1.0 / numLayers;
  float curLayer = 0.0;
  float scale = uAshfoxPomScale * fade;
  vec2 deltaUv = ((tView.xy / tView.z) * scale) / numLayers;
  vec2 curUv = baseUv;
  float curH = 1.0 - texture2D(uAshfoxHeightMap, curUv).r;
  for (int i = 0; i < 10; i++) {
    if (float(i) >= numLayers || curLayer >= curH) break;
    curUv -= deltaUv;
    curLayer += layerDepth;
    curH = 1.0 - texture2D(uAshfoxHeightMap, curUv).r;
  }
  vec2 prevUv = curUv + deltaUv;
  float afterH = curH - curLayer;
  float beforeH = (1.0 - texture2D(uAshfoxHeightMap, prevUv).r) - (curLayer - layerDepth);
  float denom = beforeH - afterH;
  float weight = clamp(-afterH / max(denom, 0.0001), 0.0, 1.0);
  vec2 finalUv = mix(curUv, prevUv, weight);
  return baseUv + clamp(finalUv - baseUv, vec2(-0.02), vec2(0.02));
}
`.trim();

export const WORLD_POM_FRAG_SETUP = /* glsl */ `
#include <logdepthbuf_fragment>
vec2 ashfoxPomBaseUv = vec2(0.0);
#ifdef USE_MAP
  ashfoxPomBaseUv = vMapUv;
#elif defined(USE_NORMALMAP)
  ashfoxPomBaseUv = vNormalMapUv;
#elif defined(USE_UV)
  ashfoxPomBaseUv = vUv;
#endif
#ifdef FLAT_SHADED
  vec3 ashfoxPomN = normalize(cross(dFdx(vViewPosition), dFdy(vViewPosition)));
#else
  vec3 ashfoxPomN = normalize(vNormal);
#endif
vec2 ashfoxPomUv = ashfoxComputePomUv(ashfoxPomBaseUv, vViewPosition, ashfoxPomN);
`.trim();

/** Injects distance-faded POM (`0-18m`) GLSL into a compiled Three.js `MeshStandardMaterial` shader. */
export const patchThreePomShaderSource = (fragmentShader: string): string => {
  const withPars = fragmentShader.replace(
    '#include <common>',
    `#include <common>\n${WORLD_POM_FRAG_PARS}`,
  );
  const withSetup = withPars.replace('#include <logdepthbuf_fragment>', WORLD_POM_FRAG_SETUP);
  return withSetup
    .replace('#include <map_fragment>', THREE_POM_MAP_FRAGMENT)
    .replace('#include <roughnessmap_fragment>', THREE_POM_ROUGHNESS_FRAGMENT)
    .replace('#include <metalnessmap_fragment>', THREE_POM_METALNESS_FRAGMENT)
    .replace('#include <normal_fragment_maps>', THREE_POM_NORMAL_FRAGMENT);
};

const THREE_POM_MAP_FRAGMENT = /* glsl */ `
#ifdef USE_MAP
  vec4 sampledDiffuseColor = texture2D( map, ashfoxPomUv );
  #ifdef DECODE_VIDEO_TEXTURE
    sampledDiffuseColor = sRGBTransferEOTF( sampledDiffuseColor );
  #endif
  diffuseColor *= sampledDiffuseColor;
#endif
`.trim();

const THREE_POM_ROUGHNESS_FRAGMENT = /* glsl */ `
float roughnessFactor = roughness;
#ifdef USE_ROUGHNESSMAP
  vec4 texelRoughness = texture2D( roughnessMap, ashfoxPomUv );
  roughnessFactor *= texelRoughness.g;
#endif
`.trim();

const THREE_POM_METALNESS_FRAGMENT = /* glsl */ `
float metalnessFactor = metalness;
#ifdef USE_METALNESSMAP
  vec4 texelMetalness = texture2D( metalnessMap, ashfoxPomUv );
  metalnessFactor *= texelMetalness.b;
#endif
`.trim();

const THREE_POM_NORMAL_FRAGMENT = /* glsl */ `
#ifdef USE_NORMALMAP_OBJECTSPACE
  normal = texture2D( normalMap, ashfoxPomUv ).xyz * 2.0 - 1.0;
  #ifdef FLIP_SIDED
    normal = - normal;
  #endif
  #ifdef DOUBLE_SIDED
    normal = normal * faceDirection;
  #endif
  normal = normalize( normalMatrix * normal );
#elif defined( USE_NORMALMAP_TANGENTSPACE )
  vec3 mapN = texture2D( normalMap, ashfoxPomUv ).xyz * 2.0 - 1.0;
  #if defined( USE_PACKED_NORMALMAP )
    mapN = vec3( mapN.xy, sqrt( saturate( 1.0 - dot( mapN.xy, mapN.xy ) ) ) );
  #endif
  mapN.xy *= normalScale;
  normal = normalize( tbn * mapN );
#elif defined( USE_BUMPMAP )
  normal = perturbNormalArb( - vViewPosition, normal, dHdxy_fwd(), faceDirection );
#endif
`.trim();

export const THREE_WORLD_POM_HELPERS = [
  `const ASHFOX_POM_FRAG_PARS = ${JSON.stringify(WORLD_POM_FRAG_PARS)};`,
  `const ASHFOX_POM_FRAG_SETUP = ${JSON.stringify(WORLD_POM_FRAG_SETUP)};`,
  `const ASHFOX_POM_MAP_FRAG = ${JSON.stringify(THREE_POM_MAP_FRAGMENT)};`,
  `const ASHFOX_POM_ROUGH_FRAG = ${JSON.stringify(THREE_POM_ROUGHNESS_FRAGMENT)};`,
  `const ASHFOX_POM_METAL_FRAG = ${JSON.stringify(THREE_POM_METALNESS_FRAGMENT)};`,
  `const ASHFOX_POM_NORM_FRAG = ${JSON.stringify(THREE_POM_NORMAL_FRAGMENT)};`,
  'function resolveAshfoxHeightMap(std: THREE.MeshStandardMaterial, root?: THREE.Object3D | null): THREE.Texture | null {',
  '  const ud = std.userData as { ashfoxHeightMap?: THREE.Texture; heightPng?: THREE.Texture } | undefined;',
  '  if (ud?.ashfoxHeightMap instanceof THREE.Texture) return ud.ashfoxHeightMap;',
  '  if (ud?.heightPng instanceof THREE.Texture) return ud.heightPng;',
  '  if (std.displacementMap) return std.displacementMap;',
  '  if (std.bumpMap) return std.bumpMap;',
  '  const rootTex = (root?.userData as { terrainHeightMap?: THREE.Texture } | undefined)?.terrainHeightMap;',
  '  if (rootTex instanceof THREE.Texture && /terrain/i.test(std.name)) return rootTex;',
  '  return null;',
  '}',
  'function injectAshfoxPomShader(shader: THREE.WebGLProgramParametersWithUniforms, heightTex: THREE.Texture): void {',
  '  shader.uniforms.uAshfoxHeightMap = { value: heightTex };',
  '  shader.uniforms.uAshfoxHasHeightMap = { value: 1 };',
  `  shader.uniforms.uAshfoxPomScale = { value: ${f(T.pomHeightScale)} };`,
  `  shader.uniforms.uAshfoxPomFadeStart = { value: ${f(T.pomFadeStartM)} };`,
  `  shader.uniforms.uAshfoxPomFadeEnd = { value: ${f(T.pomFadeEndM)} };`,
  '  shader.fragmentShader = shader.fragmentShader',
  '    .replace("#include <common>", "#include <common>\\n" + ASHFOX_POM_FRAG_PARS)',
  '    .replace("#include <logdepthbuf_fragment>", ASHFOX_POM_FRAG_SETUP)',
  '    .replace("#include <map_fragment>", ASHFOX_POM_MAP_FRAG)',
  '    .replace("#include <roughnessmap_fragment>", ASHFOX_POM_ROUGH_FRAG)',
  '    .replace("#include <metalnessmap_fragment>", ASHFOX_POM_METAL_FRAG)',
  '    .replace("#include <normal_fragment_maps>", ASHFOX_POM_NORM_FRAG);',
  '}',
].join('\n');
