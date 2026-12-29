import * as THREE from 'three';
import {
  MATERIAL_EFFECTS,
  checkMaterialPreset,
  checkMaterialSample,
  type MaterialSlot,
  type MaterialControls,
  type MaterialEffects,
} from '../../../spec/materialEffects';
import { THREE_V185_MATERIAL_HOOKS } from './materialHookAdapter';

function sampleMaterialRow(id: MaterialSlot, rows: readonly (readonly number[])[], time: number) {
  if (rows.length === 1 || time < rows[1]![0]!) return rows[0]!;
  const next = rows.findIndex((row, i) => i > 0 && row[0]! > time);
  if (next < 0) return rows[rows.length - 1]!.slice(1);
  const a = rows[next - 1]!,
    b = rows[next]!,
    f = (time - a[0]!) / (b[0]! - a[0]!);
  return Object.values(MATERIAL_EFFECTS[id]).map((range, i) =>
    range[4] === 'step' ? a[i + 1]! : a[i + 1]! + (b[i + 1]! - a[i + 1]!) * f,
  );
}

const slotFragment = `
uniform vec4 fxFlash, fxRim, fxEdge, fxMotion, fxStroke;
uniform vec2 fxCut;
varying vec4 fxBounds;
vec2 fxWrap(vec2 p) {
  if (all(equal(fxMotion.xy, vec2(0.0)))) return p;
  return fxBounds.xy + fract((p - fxBounds.xy) / fxBounds.zw + fxMotion.xy) * fxBounds.zw;
}
float fxCoverage(vec4 texel, vec2 uv) {
  if (fxCut.x <= 0.0) return 0.0;
  vec2 cell = floor(uv * vec2(textureSize(map, 0)));
  uint hash = uint(cell.x) + 65537u * uint(cell.y);
  hash = (hash ^ (hash >> 16u)) * 2246822519u;
  hash = (hash ^ (hash >> 13u)) * 3266489917u;
  float noise = float(hash >> 8u) / 16777216.0;
  float mask = fxEdge.w < 0.5 ? noise : fxEdge.w < 1.5 ? texel.a : dot(texel.rgb,vec3(0.2126,0.7152,0.0722));
  if (mask < fxCut.x || fxCut.x >= 1.0) discard;
  return float(mask - fxCut.x < fxCut.y);
}
// A wrap discontinuity must not select a coarse mip containing neighboring charts.
vec4 fxSample(sampler2D tex, vec2 uv) {
  return textureGrad(tex, fxWrap(uv), dFdx(uv), dFdy(uv));
}
`;

function effectUniforms(data: MaterialEffects) {
  const width = Math.min(1024, data.rects.length);
  const height = Math.ceil(data.rects.length / width);
  const pixels = new Float32Array(width * height * 4);
  data.rects.forEach((rect, i) => pixels.set(rect, i * 4));
  const table = new THREE.DataTexture(pixels, width, height, THREE.RGBAFormat, THREE.FloatType);
  table.needsUpdate = true;
  return {
    fxRects: { value: table },
    fxCount: { value: data.rects.length },
    fxFlash: { value: new THREE.Vector4(0, 0, 0, 0) },
    fxRim: { value: new THREE.Vector4(0, 0, 0, 0) },
    fxEdge: { value: new THREE.Vector4(0, 0, 0, 0) },
    fxMotion: { value: new THREE.Vector4(0, 0, 0, 0) },
    fxStroke: { value: new THREE.Vector4(0, 0, 0, 0) },
    fxViewport: { value: new THREE.Vector2() },
    fxCut: { value: new THREE.Vector2() },
  };
}

function patchMaterialPass(
  material: THREE.Material,
  source: THREE.Material,
  uniforms: ReturnType<typeof effectUniforms>,
  pass: 'lit' | 'shadow' | 'stroke',
) {
  const hooks = THREE_V185_MATERIAL_HOOKS;
  const original = hooks.read(source);
  const key = source.customProgramCacheKey() + '|ashfoxEffects:' + pass;
  hooks.install(material, {
    cacheKey: () => key,
    compile(shader, renderer) {
      original.compile?.call(material, shader, renderer);
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader =
        `uniform highp sampler2D fxRects;
uniform int fxCount;
uniform vec4 fxStroke;
uniform vec2 fxViewport;
varying vec4 fxBounds;
` +
        shader.vertexShader.replace(
          '#include <uv_vertex>',
          `#include <uv_vertex>
      fxBounds=vec4(0.,0.,1.,1.);
      int width = textureSize(fxRects,0).x;
      for(int i=0; i<fxCount; ++i){
        vec4 r = texelFetch(fxRects,ivec2(i%width,i/width),0);
        if(all(greaterThanEqual(vMapUv,r.xy-0.000016)) && all(lessThanEqual(vMapUv,r.xy+r.zw+0.000016))){
          fxBounds=r; break;
        }
      }`,
        );
      if (pass === 'stroke')
        shader.vertexShader = shader.vertexShader.replace(
          '#include <project_vertex>',
          `#include <project_vertex>
      float angle = float(gl_InstanceID)*0.392699082;
      gl_Position.xy += vec2(cos(angle),sin(angle))*2.0*fxStroke.w*gl_Position.w/fxViewport;
      `,
        );
      shader.fragmentShader = shader.fragmentShader
        .replace('void main() {', slotFragment + '\nvoid main() {')
        .replace(
          '#include <map_fragment>',
          `#include <map_fragment>
        float edge = fxCoverage(diffuseColor,fxWrap(vMapUv));`,
        );
      for (const chunk of [
        'map_fragment',
        'normal_fragment_maps',
        'roughnessmap_fragment',
        'metalnessmap_fragment',
        'aomap_fragment',
        'emissivemap_fragment',
      ] as const) {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <' + chunk + '>',
          THREE.ShaderChunk[chunk].replaceAll('texture2D(', 'fxSample('),
        );
      }
      if (pass === 'shadow') return;
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        pass === 'stroke'
          ? 'outgoingLight=fxStroke.rgb;\n#include <opaque_fragment>'
          : `outgoingLight=mix(outgoingLight,fxFlash.rgb,fxFlash.a);
        if(fxRim.w>0.) outgoingLight+=fxRim.rgb*pow(max(0.,1.-abs(dot(normal,normalize(vViewPosition)))),fxRim.w);
        outgoingLight+=fxEdge.rgb*edge + diffuseColor.rgb*fxMotion.z;
        #include <opaque_fragment>`,
      );
    },
  });
}

const boundEffectMeshes = new WeakSet<THREE.Mesh>();

function strokeMesh(mesh: THREE.Mesh, ink: THREE.MeshBasicMaterial) {
  // Use the original vertex buffers and pose. gl_InstanceID selects a screen-space offset.
  const geometry = new THREE.InstancedBufferGeometry();
  geometry.instanceCount = 16;
  geometry.index = mesh.geometry.index;
  geometry.attributes = mesh.geometry.attributes;
  geometry.morphAttributes = mesh.geometry.morphAttributes;
  geometry.morphTargetsRelative = mesh.geometry.morphTargetsRelative;
  geometry.drawRange = mesh.geometry.drawRange;
  const stroke =
    mesh instanceof THREE.SkinnedMesh
      ? new THREE.SkinnedMesh(geometry, ink)
      : new THREE.Mesh(geometry, ink);
  if (stroke instanceof THREE.SkinnedMesh && mesh instanceof THREE.SkinnedMesh) {
    stroke.bindMode = mesh.bindMode;
    stroke.bind(mesh.skeleton, mesh.bindMatrix);
  }
  stroke.morphTargetInfluences = mesh.morphTargetInfluences;
  return stroke;
}

function bindEffectMesh(
  mesh: THREE.Mesh,
  source: THREE.MeshStandardMaterial,
  data: MaterialEffects,
) {
  const uniforms = effectUniforms(data);
  const oldDepth = mesh.customDepthMaterial,
    oldDistance = mesh.customDistanceMaterial;
  const base = source.clone();
  const shadow = { map: source.map, alphaTest: source.alphaTest, alphaMap: source.alphaMap };
  const depth = new THREE.MeshDepthMaterial({ ...shadow, depthPacking: THREE.RGBADepthPacking });
  const distance = new THREE.MeshDistanceMaterial(shadow);
  patchMaterialPass(base, source, uniforms, 'lit');
  patchMaterialPass(depth, depth, uniforms, 'shadow');
  patchMaterialPass(distance, distance, uniforms, 'shadow');
  boundEffectMeshes.add(mesh);
  mesh.material = base;
  mesh.customDepthMaterial = depth;
  mesh.customDistanceMaterial = distance;
  let stroke: ReturnType<typeof strokeMesh> | undefined;
  const outline = (width: number) => {
    if (width > 0 && !stroke) {
      const ink = new THREE.MeshBasicMaterial({
        ...shadow,
        depthWrite: false,
        side: source.side,
        polygonOffset: true,
        polygonOffsetUnits: 2,
      });
      patchMaterialPass(ink, ink, uniforms, 'stroke');
      stroke = strokeMesh(mesh, ink);
      stroke.frustumCulled = false;
      stroke.renderOrder = mesh.renderOrder + 1;
      stroke.onBeforeRender = (renderer) => {
        renderer.getDrawingBufferSize(uniforms.fxViewport.value);
      };
      mesh.add(stroke);
    }
    if (stroke) {
      stroke.visible = width > 0;
      // Keep translated samples behind the unshifted face even on grazing cutouts.
      stroke.material.polygonOffsetFactor = 1.5 * width;
    }
  };
  return {
    data,
    update(time: number, overrides: Map<MaterialSlot, number[]>) {
      const read = (id: MaterialSlot) =>
        overrides.get(id) ??
        (data.slots[id] ? sampleMaterialRow(id, data.slots[id]!, time) : [0, 0, 0, 0, 0, 0]);
      const [t, w, r, g, b, mask] = read('dissolve');
      uniforms.fxCut.value.set(t, w);
      uniforms.fxEdge.value.set(r, g, b, mask);
      uniforms.fxFlash.value.fromArray(read('hit_flash'));
      const [power, rr, rg, rb] = read('fresnel');
      uniforms.fxRim.value.set(rr, rg, rb, power);
      const [width, sr, sg, sb] = read('outline');
      uniforms.fxStroke.value.set(sr, sg, sb, width);
      outline(width);
      const [u, v] = read('uv_scroll');
      const [gain, hz, phase] = read('emissive_pulse');
      uniforms.fxMotion.value.set(
        (time * u) % 1,
        (time * v) % 1,
        gain * (0.5 + 0.5 * Math.cos(2 * Math.PI * (time * hz + phase))),
        0,
      );
    },
    dispose() {
      boundEffectMeshes.delete(mesh);
      mesh.material = source;
      mesh.customDepthMaterial = oldDepth;
      mesh.customDistanceMaterial = oldDistance;
      if (stroke) {
        stroke.removeFromParent();
        stroke.material.dispose();
        stroke.geometry.index = null;
        stroke.geometry.attributes = {};
        stroke.geometry.dispose();
      }
      uniforms.fxRects.value.dispose();
      base.dispose();
      depth.dispose();
      distance.dispose();
    },
  };
}

function effectTargets(root: THREE.Object3D) {
  const targets: { mesh: THREE.Mesh; source: THREE.MeshStandardMaterial; data: MaterialEffects }[] =
    [];
  root.traverse((mesh) => {
    if (!(mesh instanceof THREE.Mesh)) return;
    if (boundEffectMeshes.has(mesh)) throw new Error('Material effects already bound');
    const source = mesh.material;
    if (Array.isArray(source)) {
      if (source.some((m) => m.userData.ashfoxMaterialEffects))
        throw new Error('Expected a single surface per primitive');
      return;
    }
    const data: MaterialEffects | undefined = source.userData?.ashfoxMaterialEffects;
    if (!data) return;
    if (
      mesh instanceof THREE.InstancedMesh ||
      !(source instanceof THREE.MeshStandardMaterial) ||
      !source.map ||
      typeof data.surface !== 'string' ||
      !data.surface ||
      !data.rects?.length ||
      data.rects.some(
        (r) =>
          r.length !== 4 ||
          !r.every(Number.isFinite) ||
          r[0] < 0 ||
          r[1] < 0 ||
          r[2] <= 0 ||
          r[3] <= 0 ||
          r[0] + r[2] > 1 + Number.EPSILON ||
          r[1] + r[3] > 1 + Number.EPSILON,
      )
    )
      throw new Error('Unsupported material effect binding');
    checkMaterialPreset(data.slots);
    targets.push({ mesh, source, data });
  });
  return targets;
}

/** Bind one cloned scene. Time is absolute in seconds and overrides last until reset. */
export function bindAshfoxMaterialEffects(root: THREE.Object3D) {
  const targets = effectTargets(root);
  const bound = targets.map(({ mesh, source, data }) => bindEffectMesh(mesh, source, data));
  const overrides = new Map<string, Map<MaterialSlot, number[]>>();
  for (const { data } of bound) overrides.set(data.surface, new Map());
  let time = 0;
  const seek = (seconds: number) => {
    if (typeof seconds !== 'number' || !Number.isFinite(Math.fround(seconds)) || seconds < 0)
      throw new Error('Invalid effect time');
    time = seconds;
    for (const entry of bound) entry.update(time, overrides.get(entry.data.surface)!);
  };
  seek(0);
  return {
    surfaces: [...overrides.keys()],
    seek,
    set<S extends MaterialSlot>(surface: string, id: S, controls: MaterialControls<S>) {
      if (!bound.some(({ data }) => data.surface === surface && Object.hasOwn(data.slots, id)))
        throw new Error('Unbound material slot');
      if (Object.keys(controls).length !== Object.keys(MATERIAL_EFFECTS[id]).length)
        throw new Error('Unexpected material control');
      const values = Object.keys(MATERIAL_EFFECTS[id]).map(
        (k) => controls[k as keyof MaterialControls<S>],
      );
      checkMaterialSample(id, values);
      overrides.get(surface)!.set(id, values);
      seek(time);
    },
    reset() {
      for (const map of overrides.values()) map.clear();
      seek(0);
    },
    dispose() {
      for (const entry of bound.splice(0)) entry.dispose();
      overrides.clear();
    },
  };
}
