/** Vertex pulling shared by lit, shadow, depth and temporal passes. */
import * as THREE from 'three';
import { threeAdapter } from './adapter';
import { bindGbufferProgram } from './postGbuffer';
import { clusterIds, regionalPoses } from './post/motion';
import { getArrayCutout, setArraySurface } from './arraySurface';
import type { PropTextures } from './regionalTextures';

type Program = Pick<
  THREE.WebGLProgramParametersWithUniforms,
  'uniforms' | 'vertexShader' | 'fragmentShader'
>;
export interface ClusterTables {
  poseCount: number;
  points: THREE.DataTexture;
  indices: THREE.DataTexture;
  rows: THREE.DataTexture;
  poses: THREE.DataTexture;
  visible: { value: THREE.DataTexture | null };
}

const declarations = `
uniform highp usampler2D propPoints;
uvec4 propWord(int index) {
  int width=textureSize(propPoints,0).x;
  return texelFetch(propPoints,ivec2(index%width,index/width),0);
}
vec4 propAttribute(int index) {
  return uintBitsToFloat(propWord(index));
}
uniform highp sampler2D propIndices, propRows, propPoses, propVisible;
vec4 propRead(highp sampler2D table,int index) {
  int width=textureSize(table,0).x;
  return texelFetch(table,ivec2(index%width,index/width),0);
}
int propIndex(highp sampler2D table,int index){
  return int(propRead(table,index/4)[index%4]);
}
mat4 propMatrix(int index) {
  return mat4(propRead(propPoses,index),propRead(propPoses,index+1),propRead(propPoses,index+2),propRead(propPoses,index+3));
}
`;

const fetchPosition = `
#ifndef USE_INSTANCING
#define USE_INSTANCING
#endif
int propSlot=propIndex(propVisible,gl_InstanceID);
ivec4 propRow=ivec4(propRead(propRows,propSlot));
int propVertex=propIndex(propIndices,propRow.x+min(gl_VertexID,propRow.y-1))*9;
mat4 instanceMatrix=propMatrix(propRow.z);
uvec4 propPoint=propWord(propVertex);
vec3 position=uintBitsToFloat(propPoint.xyz);
uint ashfoxLayer=propPoint.w;
`;
const fetchUv = `vec4 propUV=propAttribute(propVertex+3);
vec2 uv=propUV.xy;
vec2 uv1=propUV.zw;
`;

const fetchCaster = fetchPosition + fetchUv;
const fetchVertex = `${fetchPosition}vec4 propNormal=propAttribute(propVertex+1);
vec3 normal=propNormal.xyz;
vec4 tangent=propAttribute(propVertex+2);
${fetchUv}vec3 color=propAttribute(propVertex+4).rgb;
vec4 _sky_edge=propAttribute(propVertex+5);
vec4 _light_st=propAttribute(propVertex+6);
vec4 _pom_bounds=propAttribute(propVertex+7);
vec4 propFactors=propAttribute(propVertex+8);
`;

const vertex = (program: Program, tables: ClusterTables, fetch = fetchVertex) => {
  const { points, indices, rows, poses, visible } = tables;
  Object.assign(program.uniforms, {
    propPoints: { value: points },
    propIndices: { value: indices },
    propRows: { value: rows },
    propPoses: { value: poses },
    propVisible: visible,
  });
  program.vertexShader =
    declarations +
    program.vertexShader.replace(/void main\s*\(\s*\)\s*\{/, (match) => match + fetch);
};

const maps = (program: Program, page: PropTextures, shadow: boolean) => {
  program.uniforms.propBase = { value: page.base };
  if (shadow) {
    program.vertexShader =
      'varying vec3 propST;\n' +
      program.vertexShader.replace(
        '#include <uv_vertex>',
        '#include <uv_vertex>\npropST=vec3(uv,float(ashfoxLayer));',
      );
    program.fragmentShader =
      'uniform highp sampler2DArray propBase; varying vec3 propST;\n' +
      program.fragmentShader.replace(
        '#include <map_fragment>',
        'diffuseColor.a*=texture(propBase,propST).a;',
      );
    return;
  }
  Object.assign(program.uniforms, {
    propPacked: { value: page.mr },
    propNormalMap: { value: page.normal },
  });
  program.vertexShader =
    'varying vec3 propST; varying vec4 propPbr; varying float propRough;\n' +
    program.vertexShader.replace(
      '#include <uv_vertex>',
      `
    #include <uv_vertex>
    propST=vec3(uv,float(ashfoxLayer));
    propPbr=propFactors; propRough=propNormal.w;
  `,
    );
  program.fragmentShader =
    `
    uniform highp sampler2DArray propBase, propPacked, propNormalMap;
    varying vec3 propST;
    varying vec4 propPbr; varying float propRough;
  ` +
    program.fragmentShader.replace(
      '#include <map_fragment>',
      `
    vec4 propColor=texture(propBase,propST);
    diffuseColor*=propColor;
  `,
    );
  // A page can mix meshes with and without tangents. Three normalizes both
  // axes in normal_vertex, so keep absent frames out of that path.
  program.vertexShader = program.vertexShader.replace(
    '#include <normal_vertex>',
    `
    #if defined(USE_TANGENT) && !defined(FLAT_SHADED)
      if (tangent.w == 0.0) {
        vNormal = normalize(transformedNormal);
        vTangent = vBitangent = vec3(0.0);
      } else
    #endif
    {
      #include <normal_vertex>
    }
    `,
  );
  program.fragmentShader = program.fragmentShader
    .replace(
      '#include <roughnessmap_fragment>',
      `
      vec3 propOrm=texture(propPacked,propST).rgb;
      float roughnessFactor=propRough*propOrm.g;
    `,
    )
    .replace('#include <metalnessmap_fragment>', 'float metalnessFactor=propPbr.w*propOrm.b;')
    .replace(
      '#include <normal_fragment_maps>',
      `
      #ifdef USE_TANGENT
        vec3 propN=texture(propNormalMap,propST).xyz*2.0-1.0;
        if(dot(vTangent,vTangent)>0.0) {
          mat3 propTbn=mat3(normalize(vTangent),normalize(vBitangent),normal);
          normal=normalize(propTbn*propN);
        }
      #endif
    `,
    )
    .replace('#include <emissivemap_fragment>', 'totalEmissiveRadiance+=propColor.rgb*propPbr.rgb;')
    .replace(
      '#include <aomap_fragment>',
      `
      reflectedLight.indirectDiffuse*=propOrm.r;
      #ifdef USE_ENVMAP
        reflectedLight.indirectSpecular*=computeSpecularOcclusion(saturate(dot(geometryNormal,geometryViewDir)),propOrm.r,material.roughness);
      #endif
    `,
    );
};

const install = (
  material: THREE.Material,
  tables: ClusterTables,
  page?: PropTextures,
  shadow = false,
) => {
  const bridge = threeAdapter().materialHooks;
  const previous = bridge.read(material);
  bridge.install(material, {
    cacheKey: () => previous.cacheKey?.call(material) + '|regional-cluster:' + Number(!!page),
    compile(shader, renderer) {
      previous.compile?.call(material, shader, renderer);
      if (shadow) {
        // Pulled poses already provide the instance transform. These casters
        // have no Three batching, morph targets, skeleton or displacement map.
        shader.vertexShader = shader.vertexShader.replace(
          /#include <(?:batching|morph|skin|displacementmap)\w*>/g,
          '',
        );
      }
      vertex(shader, tables, shadow ? fetchCaster : fetchVertex);
      if (page) maps(shader, page, shadow);
    },
  });
};

export const bindCluster = (mesh: THREE.Mesh, tables: ClusterTables, page?: PropTextures) => {
  const material = mesh.material as THREE.Material;
  install(material, tables, page);
  if (page)
    setArraySurface(material, {
      ...page,
      uvScale: 1,
      layers: Array.from({ length: page.layers }, () => ({ wet: true })),
      glowFrom: page.layers,
      emission: new Float32Array(page.layers * 3),
    });
  const bindVertex = (proxy: THREE.ShaderMaterial) => {
    vertex(proxy, tables);
    proxy.defines.ASHFOX_CLUSTER = 1;
  };
  clusterIds.set(mesh, {
    span: tables.poseCount,
    bind(proxy) {
      bindVertex(proxy);
      const poses = regionalPoses.get(mesh);
      if (poses) {
        proxy.defines.ASHFOX_JOINTS = 1;
        proxy.uniforms.uPrevJoints = {
          get value() {
            return poses.previous ?? tables.poses;
          },
        };
      }
      const cutout = getArrayCutout(material);
      if (cutout) {
        proxy.defines.ASHFOX_CLUSTER_CUTOUT = 1;
        proxy.uniforms.uSurfaceBase = { value: cutout.base };
      }
    },
  });
  bindGbufferProgram(material, (proxy) => {
    bindVertex(proxy);
    if (page) {
      proxy.vertexShader =
        'flat out vec4 propPbr; flat out float propRough;\n' +
        proxy.vertexShader.replace(
          'vUv = uv;',
          'vUv = uv; propPbr=propFactors; propRough=propNormal.w;',
        );
      proxy.fragmentShader =
        'flat in vec4 propPbr; flat in float propRough;\n' +
        proxy.fragmentShader
          .replace('float rough = uRoughness;', 'float rough = propRough;')
          .replaceAll('clamp(uMetalness,', 'clamp(propPbr.w,')
          .replace('if (uMetalness <', 'if (propPbr.w <')
          .replace(
            'em += uSurfaceEmission[surfaceLayer] * surfaceBase.rgb;',
            'em += propPbr.rgb * surfaceBase.rgb;',
          );
    }
    const key = proxy.customProgramCacheKey();
    proxy.customProgramCacheKey = () => key + '|cluster:' + Number(!!page);
  });
  const depth =
    mesh.customDepthMaterial ??
    new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  const distance = mesh.customDistanceMaterial ?? new THREE.MeshDistanceMaterial();
  mesh.customDepthMaterial = depth;
  mesh.customDistanceMaterial = distance;
  // A solid caster needs only the pulled positions, regardless of its color page.
  const mask = material.alphaTest > 0 || material.alphaToCoverage ? page : undefined;
  install(depth, tables, mask, true);
  install(distance, tables, mask, true);
};
