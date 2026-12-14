import assert from 'node:assert/strict';
import { generateRuntimeSdk } from '../../../src';

// Run the emitted fragment functions through the existing WebGL2 fixture. Only
// the URP light buffer, engine macros and HLSL type spellings are substituted.
const fragment = (shader: string, name: string) => {
  const fn = shader.match(
    new RegExp('(?:float|half)[234]? ' + name + '\\([^)]*\\)[^{]*\\{(?:[^{}]|\\{[^{}]*\\})*\\}'),
  );
  assert.ok(fn, name);
  return fn[0]
    .replace(/(?:float|half)([234])/g, 'vec$1')
    .replace(/\bhalf\b/g, 'float')
    .replace(/ : SV_Target/g, '')
    .replace('UNITY_SETUP_INSTANCE_ID(i);', '')
    .replace('tex2D(', 'texture(')
    .replace(
      'any(source.xyz != _AshfoxPoint[i].xyz)',
      'any(notEqual(source.xyz, _AshfoxPoint[i].xyz))',
    )
    .replace('i < _AshfoxCubeCount', 'float(i) < _AshfoxCubeCount');
};

const header = `
precision highp float;
precision highp int;
out vec4 result;
`;

const depthShader = (shader: string) => `${header}
struct Pixel { vec4 uv; vec4 color; vec3 worldPos; };
uniform sampler2D _MainTex;
const vec4 _MainTex_ST = vec4(1,1,0,0);
const vec4 _MainTex_ActorUv = vec4(0,0,1,0);
const vec4 _Color = vec4(1,1,1,.8);
const float _ActorMaterial=1., _ActorVertexColor=1., _AlphaClip=1., _Cutoff=.5, _IsOpaque=1.;
const vec4 _AshfoxOrigin=vec4(-6,0,0,10);
#define saturate(x) clamp(x,0.,1.)
#define clip(x) if ((x)<0.) discard
${['ActorTextureUv', 'Base', 'AshfoxDelta', 'AshfoxDepth', 'PointFragment'].map((name) => fragment(shader, name)).join('\n')}
void main(){
    Pixel p = Pixel(vec4(.5,.75,.5,gl_FragCoord.y*.5),vec4(1,1,1,.8),vec3(4,0,0));
    result = vec4(PointFragment(p));
}`;

const visibilityShader = (shader: string) => `${header}
uniform sampler2D atlas;
#define USE_CLUSTER_LIGHT_LOOP 0
#define USE_FORWARD_PLUS 0
#define USE_STRUCTURED_BUFFER_FOR_LIGHT_DATA 0
#define SAMPLE_TEXTURE2D_ARRAY_LOD(t,s,uv,face,lod) (face==0. ? texture(atlas,uv) : vec4(1.))
${shader.match(/#define ASHFOX_FACE_SIZE .*/)?.[0]}
const vec4 _AdditionalLightsPosition[2]=vec4[2](vec4(6,0,0,1),vec4(2,0,0,1));
uint GetPerObjectLightIndex(uint index){return 1u-index;}
const vec4 _AshfoxPoint[2]=vec4[2](vec4(6,0,0,10),vec4(2,0,0,10));
float _AshfoxCubeCount;
${fragment(shader, 'AshfoxLightPosition')}
${fragment(shader, 'AshfoxVisibility')}
void main(){
    vec3 receiver = vec3(0,0,(gl_FragCoord.y-1.5)*3.);
    _AshfoxCubeCount=1.;
    float nearLight=AshfoxVisibility(receiver,0u);
    float farLight=AshfoxVisibility(receiver,1u);
    _AshfoxCubeCount=2.;
    result=vec4(nearLight,farLight,AshfoxVisibility(receiver,0u),AshfoxVisibility(receiver,1u));
}`;

export function unityPointProbe() {
  const shader = generateRuntimeSdk('unity').find(
    (f) => f.fileName === 'AshfoxWorldLeafBlock.shader',
  )!.content;
  assert.match(shader, /Name "AshfoxPointDepth"[\s\S]*#pragma fragment PointFragment/);
  assert.match(shader, /shadowAttenuation \*= AshfoxVisibility\(data.positionWS, index\)/);
  return `
    const draw = (fragmentShader, uniforms) => {
      const material = new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3, uniforms, fragmentShader,
        vertexShader: 'in vec3 position; void main(){gl_Position=vec4(position,1.);}'
      });
      const plane = new THREE.Mesh(new THREE.PlaneGeometry(2,2),material);
      plane.frustumCulled=false;
      const target = new THREE.WebGLRenderTarget(1,2,{magFilter:THREE.NearestFilter,minFilter:THREE.NearestFilter});
      renderer.setRenderTarget(target);
      renderer.setClearColor(0xffffff,1);
      renderer.render(plane,camera);
      material.dispose();
      plane.geometry.dispose();
      return target;
    };
    const alpha = new THREE.DataTexture(new Uint8Array([255,255,255,160,255,255,255,255]),1,2);
    alpha.needsUpdate=true;
    const depth = draw(${JSON.stringify(depthShader(shader))},{_MainTex:{value:alpha}});
    const light = draw(${JSON.stringify(visibilityShader(shader))},{atlas:{value:depth.texture}});
    const pixels = new Uint8Array(8);
    renderer.readRenderTargetPixels(light,0,0,1,2,pixels);
    if (pixels.join() !== '255,255,255,255,255,0,255,0') throw new Error('point visibility '+pixels);
    renderer.setRenderTarget(null);
    alpha.dispose(); depth.dispose(); light.dispose();
  `;
}
