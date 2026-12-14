import {
  SURFACE_CLASSES,
  SURFACE_TUNING,
  WEATHERING_CLASSES,
} from '../../../library/sdk/spec/surface';
import { WORLD_FACE_EDGE } from '../../../library/sdk/spec/worldManifest';
import { translateHlsl } from '../../../library/sdk/shader-core/emit';

export const surfaceIds = Object.keys(SURFACE_CLASSES);
export const surfaceVariation = { none: 0, rot4: 1, mirror: 2, offset: 4 };
const f = (n: number) => (Number.isInteger(n) ? n + '.0' : String(n));
const vector = (values: readonly number[]) =>
  'vec' + values.length + '(' + values.map(f).join(', ') + ')';
export function nativeSurface(
  dialect: 'hlsl' | 'gdshader',
  t = SURFACE_TUNING,
  edge = WORLD_FACE_EDGE,
  classes = SURFACE_CLASSES,
) {
  const optics = Object.values(classes).map((c, i) => {
    const values = [
      c.f0 === 'albedo' ? -1 : c.f0,
      c.microRoughnessAmp,
      c.clearcoat,
      c.clearcoatRoughness,
    ];
    return `if (id == ${i}) { climate = ${WEATHERING_CLASSES.indexOf(c.weatheringClass)}; return ${vector(values)}; }`;
  });
  const responses = WEATHERING_CLASSES.map(
    (name, i) => `if (id == ${i}) return ${vector(t.weatherResponse[name])};`,
  );

  // Both native lit adapters use the same layer packing, face classification and material terms.
  const [dx, dy] = dialect === 'hlsl' ? ['ddx', 'ddy'] : ['dFdx', 'dFdy'];
  const body = `
vec4 surfaceOptics(int id, out int climate) {
  ${optics.join('\n  ')}
  climate = -1;
  return vec4(0.04, 0.0, 0.0, 1.0);
}
vec4 surfaceResponse(int id) {
  ${responses.join('\n  ')}
  return vec4(0.0,0.0,0.0,0.0);
}
vec3 surfaceTilt(vec2 tilt, vec2 uv, vec3 wp) {
  vec2 dx = ${dx}(uv);
  vec2 dy = ${dy}(uv);
  vec3 px = ${dx}(wp);
  vec3 py = ${dy}(wp);
  float det = dx.x * dy.y - dx.y * dy.x;
  vec3 u = px * dy.y - py * dx.y;
  vec3 v = py * dx.x - px * dy.x;
  if (dot(tilt,tilt) == 0.0 || det == 0.0) return vec3(0.0,0.0,0.0);
  return (normalize(u) * tilt.x + normalize(v) * tilt.y) * sign(det);
}
${edgeSource(t, edge)}${finishSource(t, edge)}${atlasSource}`;

  const uniforms = [
    'vec4 surfaceLayers[256]',
    'vec4 surfaceRects[256]',
    'vec4 surfaceGates',
    'vec2 surfaceQuality',
    'float surfaceCount',
  ];
  const source =
    uniforms.map((x) => (dialect === 'hlsl' ? '' : 'uniform ') + x + ';').join('\n') + body;
  return dialect === 'hlsl' ? translateHlsl(source) : source;
}

export function surfaceKernel(terrain: string) {
  const block = terrain.match(
    /\/\/ Generated from [^\n]*surface\.core\.glsl[\s\S]*?(?=\/\/ @ashfox:generated-end surface)/u,
  );
  if (!block) throw new Error('Missing emitted surface core');
  return block[0];
}

const edgeSource = (
  t: typeof SURFACE_TUNING,
  edge: typeof WORLD_FACE_EDGE,
) => `float nearestKind(vec4 d, uvec4 kinds, uint kind) {
  return min(min(kinds.x == kind ? d.x : 1e4, kinds.y == kind ? d.y : 1e4),
             min(kinds.z == kind ? d.z : 1e4, kinds.w == kind ? d.w : 1e4));
}
vec4 surfaceFace(vec2 extent, vec4 sky) {
  vec2 bytes = round(sky.zw * 255.0);
  return vec4(extent, dot(bytes, vec2(1.0,256.0)), sky.y);
}
vec4 surfaceDistances(vec2 uv, vec4 face, out uvec4 kinds) {
  uint word = min(face.x,face.y) > 0.0 ? uint(round(face.z)) : ${edge.kindContinue}u;
  uint bits = ${edge.bitsPerEdge}u;
  uint mask = (1u << bits) - 1u;
  kinds = uvec4(word, word >> bits, word >> (bits*2u), word >> (bits*3u)) & uvec4(mask,mask,mask,mask);
  return max(vec4(0.0,0.0,0.0,0.0),vec4(uv, face.xy-uv).xzyw);
}
float surfaceLayer(float layer, vec4 d, uvec4 k) {
  float border = surfaceLayers[int(layer)].z;
  if (surfaceGates.y > 0.5 && border >= 0.0 && border < surfaceCount) {
    float frame = min(nearestKind(d,k,${edge.kindOpen}u),min(nearestKind(d,k,${edge.kindConvex}u),nearestKind(d,k,${edge.kindMaterialChange}u)));
    if (frame < ${f(t.borderWidthM)}) return border;
  }
  return layer;
}
vec4 surfaceWeather(vec4 d, uvec4 k, float sky, float up, int id, float cavity) {
  if (id == 1) return surfaceResponse(id)*max(cavity,1.0-smoothstep(0.0,${f(t.grimeSkyLimit)},sky));
  float ground = nearestKind(d,k,${edge.kindGroundContact}u);
  float height = id == 3 ? ground : min(ground,nearestKind(d,k,${edge.kindWaterContact}u));
  vec4 heights = ${vector([t.mossHeightM, t.grimeHeightM, t.dampHeightM, t.dustHeightM])};
  if (id < 0 || id >= 4) return vec4(0.0,0.0,0.0,0.0);
  if (height >= heights[id]) return vec4(0.0,0.0,0.0,0.0);
  vec4 weights = ashfoxWeatherMask(d,uvec4(0u,0u,0u,0u),height,sky);
  weights.w *= step(0.5,up);
  return surfaceResponse(id)*(weights[id]*ashfoxEdgeBand(height,heights[id]));
}
`;
const finishSource = (
  t: typeof SURFACE_TUNING,
  edge: typeof WORLD_FACE_EDGE,
) => `vec2 surfaceUv(vec2 uv, vec3 wp, vec3 wn, float layer, inout vec2 dx, inout vec2 dy, out uint seed, out uint mode) {
  seed = 0u;
  mode = surfaceGates.w > 0.5 ? uint(surfaceLayers[int(layer)].x) & 7u : 0u;
  if (mode == 0u) return uv;
  seed = ashfoxBlockHash(ivec3(floor(wp-wn*0.5)));
  vec2 gx = dx;
  vec2 gy = dy;
  return ashfoxStochasticUvGrad(uv,gx,gy,seed,mode,dx,dy);
}
vec2 surfaceNormal(vec2 n, uint seed, uint mode) {
  if (mode == 0u) return n;
  return vec2(dot(n,ashfoxUvLinear(vec2(1.0,0.0),seed,mode,0.0)),dot(n,ashfoxUvLinear(vec2(0.0,1.0),seed,mode,0.0)));
}
vec4 surfaceFinish(vec3 wp, vec3 wn, float dist, float layer, vec4 d, uvec4 k, vec4 face, float signalValue, inout vec3 col, inout float rough, out vec4 tilt) {
  vec4 info = surfaceLayers[int(layer)];
  int climate;
  vec4 optics = surfaceOptics(int(info.y),climate);
  if (info.w >= 0.0) climate = int(info.w);
  if (surfaceQuality.y < 0.5) optics.z = 0.0;
  vec3 bevel = surfaceGates.x > 0.5 ? ashfoxEdgeBevel(d,k) : vec3(0.0,0.0,0.0);
  tilt = vec4(bevel.xy * ${f(t.bevelStrength)}, 0.0, 0.0);
  float cavity = ashfoxEdgeBand(nearestKind(d,k,${edge.kindConcave}u),${f(t.borderWidthM)});
  vec4 weather = vec4(0.0,0.0,0.0,0.0);
  if (surfaceGates.z > 0.5 && min(face.x,face.y)>0.0) weather = surfaceWeather(d,k,face.w,wn.y,climate,cavity);
  float hue = signalValue * ${f(t.macroHueAmp)};
  col *= (1.0+signalValue*${f(t.macroAlbedoAmp)})*vec3(1.0+hue,1.0,1.0-hue);
  col *= (1.0+bevel.z-cavity*${f(t.cavityShade)}*surfaceGates.x)*(1.0+weather.rgb);
  rough = rough*(1.0-signalValue*${f(t.macroRoughnessAmp)})+weather.a;
  if (dist < surfaceQuality.x && optics.y > 0.0) {
    vec3 detail = ashfoxDetailSurface(wp,optics.y,${f(t.detailScaleM)})*(1.0-smoothstep(0.0,surfaceQuality.x,dist));
    tilt.zw = detail.xy;
    rough += detail.z;
  }
  rough = clamp(rough,0.08,0.98);
  return optics;
}
float surfaceMacro(vec3 wp) {
  return ashfoxSurfaceMacroSignal(wp,${vector([t.macroNearM, t.macroFarM])});
}
`;

const atlasSource = `
float surfaceAtlas(float slot, inout vec2 uv, vec3 wp, vec3 wn, vec4 face, inout vec2 dx, inout vec2 dy, out vec4 d, out uvec4 kinds, out uint seed, out uint mode) {
  d = vec4(0.0,0.0,0.0,0.0);
  kinds = uvec4(0u,0u,0u,0u);
  seed = 0u;
  mode = 0u;
  if (slot < 1.0 || slot > surfaceCount) return -1.0;
  float source = slot - 1.0;
  vec4 rect = surfaceRects[int(source)];
  vec2 tile = (uv-rect.xy)/rect.zw;
  d = surfaceDistances(tile*face.xy,face,kinds);
  float layer = surfaceLayer(source,d,kinds);
  vec4 target = surfaceRects[int(layer)];
  dx /= rect.zw;
  dy /= rect.zw;
  vec2 varied = surfaceUv(tile,wp,wn,layer,dx,dy,seed,mode);
  uv = target.xy + (mode == 0u ? tile : fract(varied))*target.zw;
  dx *= target.zw;
  dy *= target.zw;
  return layer;
}
`;
