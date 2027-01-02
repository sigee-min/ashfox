/** Compact quad vertex pulling is identical in depth, distance, ID, G-buffer and lit passes. */
import * as THREE from 'three';
import type { RegionalArchetype } from '../../../spec/regionalIndex';
import { fixtureVoxel } from '../worldInteriorLighting';
import { lightOwnerId } from '../regionalSource';
import { pointSources } from '../regionalCasters';
import { threeAdapter } from '../adapter';
import { getArraySurface, getArrayCutout, patchArrayCutout } from '../arraySurface';
import { bindGbufferProgram } from '../postGbuffer';
import { LEAF_BLOCK_WIND } from '../worldLeafBlock';
import { clusterIds } from '../post/motion';

interface VoxelSource {
  id: string;
  design: RegionalArchetype;
  removed: ReadonlySet<string>;
}
interface VoxelTables {
  voxelTime: { value: number };
  voxelWind: { value: { x: number; y: number; z: number } };
  /** Brick origin in blocks. */
  voxelPage: { value: THREE.Vector3 };
  /** How far the plants stand, from none to all, while their fine page is shown. */
  voxelKept: { value: number };
  voxelCount: { value: number };
  voxelGaps: { value: Int32Array };
  voxelTrim?: { value: THREE.DataTexture };
  voxelSupport?: { value: THREE.DataTexture };
  voxelRows: { value: THREE.DataTexture };
  voxelLight: { value: THREE.DataTexture };
  /** Every sprig of a crown, two texels each. */
  voxelSprigs: { value: THREE.DataTexture | null };
}
const voxelDeclarations = `
#define ASHFOX_VOXEL_CORNERS
uniform float voxelUvScale;
#if defined(ASHFOX_PLANTS) || defined(ASHFOX_SPRIGS)
uniform float voxelTime;
uniform vec3 voxelWind;
#endif
#ifdef ASHFOX_PLANTS
uniform vec3 voxelPage;
uniform float voxelKept;
out float voxelRise;
flat out float voxelGround;
// The eye in brick space and the block top the plant stands on.
flat out vec4 voxelStand;
#endif
#ifdef ASHFOX_SPRIGS
uniform highp usampler2D voxelSprigs;
uvec4 sprigTexel(int i){return texelFetch(voxelSprigs,ivec2(i&63,i>>6),0);}
// Signed 10-bit parts of a block from the cell centre, turned in quarters.
vec3 sprigPoint(uint n,uint yaw){
  vec3 p=vec3(ivec3(uvec3(n<<22u,n<<12u,n<<2u))>>22)/511.;
  for(uint i=0u;i<yaw;i++)p=vec3(-p.z,p.y,p.x);
  return p;
}
vec3 sprigNormal(uint n,uint yaw){
  vec2 e=vec2(ivec2(uvec2(n<<24u,n<<16u))>>24)/127.;
  vec3 v=vec3(e.x,1.-abs(e.x)-abs(e.y),e.y);
  if(v.y<0.)v.xz=(1.-abs(v.zx))*vec2(v.x<0.?-1.:1.,v.z<0.?-1.:1.);
  for(uint i=0u;i<yaw;i++)v=vec3(-v.z,v.y,v.x);
  return normalize(v);
}
#endif
uniform ivec2 voxelGaps[8];
#ifdef VOXEL_TRIM
uniform highp sampler2D voxelTrim;
uniform int voxelCount;
uniform highp sampler2D voxelSupport;
vec4 voxelVertexData(int k) { return texelFetch(voxelTrim,ivec2(k&1023,k>>10),0); }
#endif
uniform highp usampler2D voxelRows;
uniform highp sampler2D voxelLight;
uvec2 voxelRecord(int address,int firstRow){
  uvec4 pair=texelFetch(voxelRows,ivec2((address>>1)&63,firstRow+(address>>7)),0);
  return (address&1)==0?pair.xy:pair.zw;
}
vec4 voxelSample(int slot){
  vec4 value=texelFetch(voxelLight,ivec2(slot&63,slot>>6),0);
  return vec4(value.x,round(value.yzw*255.));
}
float voxelEndpoint(int rank){
  return float(rank >> 6) + uintBitsToFloat(texelFetch(voxelRows,ivec2(rank & 63,0),0).r);
}
vec3 voxelPoint(ivec3 p){
  return vec3(voxelEndpoint(p.x),voxelEndpoint(p.y),voxelEndpoint(p.z));
}
#ifdef VOXEL_FIXTURE
flat out int voxelFixture;
#endif
out vec3 voxelLocal;
flat out vec3 voxelOutward;
flat out vec3 voxelAxis;
// A negative sky for trim, one for a block, two for a sprig and the wall behind it.
out vec4 voxelTint;
`;
const voxelVertex = `
#ifdef VOXEL_FIXTURE
voxelFixture=-1;
#endif
int quad=gl_VertexID>>2;
for(int i=0;i<8;i++){
  ivec2 gap=voxelGaps[i];
  if(gap.y==0 || quad<gap.x)break;
  quad+=gap.y;
}
int corner=gl_VertexID&3;
vec3 position,normal=vec3(0.),color=vec3(1.);
vec2 uv,uv1=vec2(1.,0.);
vec4 tangent,_pom_bounds,_sky_edge=vec4(1.,1.,0.,0.),_light_st=vec4(0.);
float voxelWeight=0.;
uint ashfoxLayer;
#ifdef VOXEL_TRIM
if(quad>=voxelCount){
  #ifdef VOXEL_FIXTURE
  int tri=quad-voxelCount;
  voxelFixture=int(voxelVertexData(textureSize(voxelTrim,0).y*1024-1-(tri>>2))[3-(tri&3)]);
  #endif
  int k=((quad-voxelCount)*3+min(2,corner))*5;
  vec4 pos=voxelVertexData(k),norm=voxelVertexData(k+1),stId=voxelVertexData(k+3);
  int id=int(stId.z);
  ivec2 at=ivec2(id&511,id>>9);
  vec4 support=texelFetch(voxelSupport,at,0);
  position=(support.x!=0.||((stId.w<0.)!=VOXEL_PANE))?vec3(0.):pos.xyz;
  normal=norm.xyz;
  voxelLocal=pos.xyz;
  voxelOutward=norm.xyz;
  tangent=voxelVertexData(k+2);
  voxelAxis=vec3(0.);
  if(stId.w>0.){
    uint edge=uint(stId.w-1.), size=uint(abs(tangent.w)-1.);
    tangent.w=sign(tangent.w);
    _sky_edge.zw=vec2(uvec2(edge,edge>>8u)&255u)/255.;
    _light_st.zw=vec2(uvec2(size,size>>8u)&255u);
  }
  ashfoxLayer=uint(pos.w);
  uv=stId.xy;
  _pom_bounds=voxelVertexData(k+4);
  voxelTint=vec4(VOXEL_PANE?_pom_bounds.rgb:vec3(norm.w),-round(support.y*255.)/254.);
}else
#endif
{
int firstQuadRow=int(texelFetch(voxelRows,ivec2(0),0).g);
uvec2 record=voxelRecord(quad,firstQuadRow);
uint edgeBits=record.x, cuts=record.y;
#ifdef ASHFOX_SPRIGS
bool sprig=(edgeBits>>29u)==7u;
vec3 sprigCell=vec3(uvec3(edgeBits,edgeBits>>8u,edgeBits>>4u)&15u);
if(sprig){
  // It stands for one whole side of its cell, which gives its material and light.
  uint side=cuts&7u, high=side&1u;
  uvec3 at=uvec3(sprigCell)<<6u;
  at[side>>1u]+=63u*high;
  record=uvec2(at.x|at.y<<10u|at.z<<20u|(side>>1u)<<30u,(cuts&0xffe00000u)|high<<20u|64575u);
}
#else
const bool sprig=false;
#endif
bool edge=!sprig && (edgeBits>>30u)==3u;
if(edge){
  quad-=int(edgeBits&8191u);
  record=voxelRecord(quad,firstQuadRow);
}
uint qa=record.x, qb=record.y;
int axis=int(qa>>30u), positive=int((qb>>20u)&1u);
int u=axis==0?2:0, v=3-axis-u;
ivec3 low=ivec3(uvec3(qa,qa>>10u,qa>>20u)&1023u);
low[axis]+=positive;
ivec3 high=low;
high[u]+=int(qb&1023u)+1;
high[v]+=int((qb>>10u)&1023u)+1;

normal[axis]=float(positive*2-1);
vec3 faceU=vec3(0.);
faceU[u]=axis==1?1.:(axis==0?-normal.x:normal.z);
vec3 faceV=cross(normal,faceU);

ivec3 endpoint=low;
if((corner==1 || corner==2)!=(faceU[u]<0.))endpoint[u]=high[u];
if((corner>=2)!=(faceV[v]<0.))endpoint[v]=high[v];
int side=int((edgeBits>>13u)&3u);
int along=side<2?u:v;
if(edge){
  int fixedAxis=side<2?v:u;
  bool forward=((axis==2)==(positive==1))==(side==0||side==3);
  int k=forward?corner:(4-corner)&3;
  int first=int((edgeBits>>15u)&1023u), second=int((cuts>>10u)&1023u);
  endpoint[fixedAxis]=(side&1)==0?low[fixedAxis]:high[fixedAxis];
  endpoint[along]=k==0?high[along]:k==1?low[along]+first:k==2?low[along]+int(cuts&1023u):second!=0?low[along]+second:high[along];
}
position=voxelPoint(endpoint);
voxelLocal=position;
voxelOutward=normal;
int row=int(qb>>21u);
uvec4 face=texelFetch(voxelRows,ivec2(row&63,1+(row>>6)),0);
ashfoxLayer=face.x;
uv=vec2(dot(position,faceU),-dot(position,faceV)+float(face.y&128u)/256.);
vec3 origin=voxelPoint(low), extent=voxelPoint(high)-origin;
vec2 limits=vec2(extent[u],extent[v]);
vec2 st=vec2(faceU[u]>0.?position[u]-origin[u]:limits.x-(position[u]-origin[u]),
             faceV[v]<0.?position[v]-origin[v]:limits.y-(position[v]-origin[v]));
vec3 tangentU=faceU;
#ifdef ASHFOX_PLANTS
if((face.y&64u)!=0u){
  vec3 crop=vec3(uvec3(face.z&127u,(face.z>>8u)&255u,(face.z>>16u)&255u))/128.;
  st=mix(crop.xy,vec2(crop.z,1.),st);
  // A positive side stands on the far plane of its cell.
  origin[axis]-=float(positive);
  ivec3 cell=ivec3(voxelPage.xyz)+ivec3(origin+.5);
  float v=1.-st.y;
  float meters=length(modelMatrix[0].xyz);
  vec3 foot=(modelMatrix*vec4(origin+.5,1.)).xyz;
  // The ID pass is a raw shader: take the eye from the view matrix every pass declares.
  vec3 view=(-viewMatrix[3].xyz*mat3(viewMatrix)-foot)/meters;
  voxelStand=vec4(origin+.5+view,origin.y);
  float phase=dot(vec2(cell.xz)+.5,vec2(.53,.37));
  float wave=.65*sin(phase-voxelTime*2.)+.35*sin(phase*3.+voxelTime*3.);
  vec2 sway=.1*voxelWind.xz/max(4.,length(voxelWind.xz));
  uint h=ashfoxCellHash(cell.x,cell.y,cell.z), g=ashfoxCellHash(cell.x+1,cell.y+1,cell.z+1);
  int kind=int(face.z>>7u)&1, card=2*positive+axis/2;
  position=ashfoxCardPoint(origin,kind,card,h,g,vec2(st.x,v),crop.y,voxelKept,abs(sway),sway*wave);
  uv1.y=1.;
  vec2 dir=ashfoxCardAlong(kind,card,h);
  tangentU=vec3(dir.x,0.,dir.y);
  uv=st;
  voxelRise=v;
  voxelGround=float(face.z>>24u);
  normal=vec3(0.,1.,0.);
  voxelOutward=normal;
  voxelLocal=position;
}
#endif
if(!sprig && (face.y&1u)!=0u){
  uv=vec2(-uv.y,uv.x);
  st=vec2(limits.y-st.y,st.x);
  limits=limits.yx;
  tangentU=faceV;
}
// A partial box owns a cell edge only on a complete, grid-aligned side.
voxelAxis=all(equal((low|high)&63,ivec3(0)))?tangentU:vec3(0.);
tangent=vec4(tangentU,-1.);
float lit=1., leaf=1.;
#ifdef ASHFOX_SPRIGS
if(sprig || (face.y&32u)!=0u){
  leaf=2.;
  vec4 shade=uintBitsToFloat(sprigTexel(0)), wind=uintBitsToFloat(sprigTexel(1));
  mat3 basis=mat3(modelMatrix);
  float scale=dot(basis[0],basis[0]);
  vec3 centre=sprig?sprigCell+.5:position;
  // The ID and distance passes declare no camera position.
  vec3 view=-viewMatrix[3].xyz*mat3(viewMatrix)-(modelMatrix*vec4(centre,1.)).xyz;
  float nearby=1.-smoothstep(shade.z,shade.w,length(view));
  if(!sprig)lit=mix(shade.y,shade.x,nearby);
  else{
    uint yaw=(edgeBits>>24u)&3u;
    int at=2*int((edgeBits>>12u)&2047u), wing=int((edgeBits>>23u)&1u);
    uvec4 a=sprigTexel(at), b=sprigTexel(at+1);
    uint points[6]=uint[6](a.x,a.y,a.z,a.w,b.x,b.y);
    vec3 root=sprigPoint(points[wing],yaw);
    vec3 across=sprigPoint(points[wing+1],yaw)-root, up=sprigPoint(points[wing+3],yaw)-root;
    // One winding faces every eye, so no pass draws or lights a back side.
    bool parallel=projectionMatrix[2][3]==0.;
    vec3 eye=parallel?vec3(viewMatrix[0].z,viewMatrix[1].z,viewMatrix[2].z)*basis:view*basis/scale-root;
    int k=dot(cross(across,up),eye)<0.?(4-corner)&3:corner;
    int column=wing+int(k==1||k==2), tip=int(k>1);
    vec3 offset=sprigPoint(points[column+3*tip],yaw);
    if(((edgeBits>>26u)&3u)==0u)offset*=nearby;
    position=centre+offset;
    position+=ashfoxLeafBlockDisp((modelMatrix*vec4(position,1.)).xyz,.65*float(tip),voxelTime,
      wind.x*length(voxelWind.xz)/length(vec2(.9,.35)),wind.y)*basis/scale;
    voxelLocal=centre;
    voxelAxis=vec3(0.);
    normal=sprigNormal(tip==0?b.z:b.z>>16u,yaw);
    across=normalize(across-normal*dot(across,normal));
    tangent=vec4(across,dot(cross(normal,across),up)<0.?1.:-1.);
    st=vec2(float(column)*.5,1.-float(tip))*.99+.005;
    uv=st;
    limits=vec2(1.);
    lit=float((tip==0?b.w:b.w>>8u)&255u)/255.;
  }
}
#endif
_pom_bounds=vec4(uv-st,uv-st+limits);
uv/=voxelUvScale;
_pom_bounds/=voxelUvScale;
_light_st.zw=limits;
if(VOXEL_TERRAIN){
  int slot=4*quad+int(endpoint[u]==high[u])+2*int(endpoint[v]==high[v]);
  vec4 a=voxelSample(slot), b=a;
  if(edge && endpoint[along]!=low[along] && endpoint[along]!=high[along]){
    b=voxelSample(slot+(along==u?1:2));
    voxelWeight=(position[along]-origin[along])/extent[along];
  }
  _sky_edge.xy=mix(a.xy,b.xy,voxelWeight);
  color*=1.-.2*mix(floor(a.z/64.),floor(b.z/64.),voxelWeight)*(1.-uv1.y*float((face.y>>6u)&1u));
  _light_st.xy=mod(vec2(a.z,b.z),64.);
}
voxelTint=vec4(vec3(uvec3(face.z,face.z>>8u,face.z>>16u)&255u)/255.*lit,leaf);
#ifdef ASHFOX_PLANTS
if((face.y&64u)!=0u){
  voxelAxis=vec3(0.);
  voxelTint=vec4(1.);
}
#endif
if(face.w!=VOXEL_SURFACE)position=vec3(0.);
}
`;
const voxelLighting = `
precision highp float;
precision highp int;
#ifdef ASHFOX_PLANTS
in float voxelRise;
flat in float voxelGround;
flat in vec4 voxelStand;
#endif
uniform highp sampler2D voxelLight;
in vec3 voxelLocal;
flat in vec3 voxelOutward;
flat in vec3 voxelAxis;
in vec4 voxelTint;
vec2 voxelFaceLight(){
  vec3 n=voxelOutward;
  int axis=n.x!=0.?0:(n.y!=0.?1:2);
  int face=axis*2+int(n[axis]>0.);
  ivec3 c=clamp(ivec3(floor(voxelLocal-n*.0001)),ivec3(0),ivec3(15));
  int i=c.x+16*c.z+256*c.y+face*4096;
  vec4 pair=texelFetch(voxelLight,ivec2((i>>1)&63,i>>7),0);
  return (i&1)==0?pair.rg:pair.ba;
}
#ifdef ASHFOX_VOXEL_SHELL
uint voxelByte(int i){
  vec4 texel=texelFetch(voxelLight,ivec2((i>>2)&63,192+(i>>8)),0);
  return uint(round(texel[i&3]*255.));
}
bool voxelFilled(int i){return (voxelByte(i>>3)&(1u<<uint(i&7)))!=0u;}
#endif
float voxelExposure(){
  // Downward faces reserve their weather bit for fixture cover.
  return voxelTint.a<=0.?1.:(voxelOutward.y<0.?0.:mod(round(voxelFaceLight().x*255.),2.));
}
float voxelSky(){
  return voxelTint.a<=0.?-voxelTint.a:floor(voxelFaceLight().x*127.5+.25)/127.;
}
float voxelContact(){
  vec3 n=voxelOutward;
  int axis=n.x!=0.?0:(n.y!=0.?1:2);
  vec3 c=clamp(floor(voxelLocal-n*.0001),vec3(0),vec3(15));
  vec2 info=voxelFaceLight();
  uint code=uint(round(info.y*255.));
  vec4 ao=vec4(uvec4(code,code>>2u,code>>4u,code>>6u)&3u);
  vec3 u=axis==0?vec3(0.,0.,-n.x):vec3(axis==1?1.:n.z,0.,0.);
  vec3 q=voxelLocal-vec3(c)-.5;
  vec2 st=clamp(vec2(dot(q,u),dot(q,cross(n,u)))+.5,0.,1.);
  if(ao.x+ao.z>ao.y+ao.w){ao=ao.yxwz;st.x=1.-st.x;}
  vec4 shade=round(255.*(1.-ao*(.65/3.)))/255.;
  return shade.x+(shade.y-shade.x)*st.x+(shade.w-shade.x)*st.y+
    (shade.x+shade.z-shade.y-shade.w)*min(st.x,st.y);
}
`;
// Point shadows exclude only the generating cells of this placement's light.
// A greedy quad can cross the edge of the mask, so test the fragment, not the vertex.
function voxelShadowMask(
  mesh: THREE.Mesh,
  at: readonly number[],
  owner: VoxelSource | undefined,
  trim: boolean,
) {
  if (!owner) return;
  const masks = new Map<string, { slot: number; cells: Map<string, number> }>();
  for (const [index, light] of owner.design.lights!.entries()) {
    const cells = new Map<string, number>();
    for (const member of light.members) {
      const source = fixtureVoxel(member, owner.design.targets);
      if (!source) continue;
      const cell = source.map((n, i) => n - at[i]! * 16);
      if (cell.some((n) => n < 0 || n >= 16)) continue;
      cells.set(lightOwnerId(owner.id, member.id), cell[0]! + 16 * cell[2]! + 256 * cell[1]!);
    }
    if (trim || cells.size) masks.set(lightOwnerId(owner.id, light.id), { slot: index + 1, cells });
  }
  if (!masks.size) return;
  const mask = { value: new Uint32Array(128) },
    fixture = { value: 0 };
  mesh.onBeforeShadow = (_r, _o, _c, camera) => {
    const current = masks.get(pointSources.get(camera)!);
    fixture.value = current?.slot ?? 0;
    const bits = mask.value;
    bits.fill(0);
    if (current)
      for (const [member, i] of current.cells)
        if (!owner.removed.has(member)) bits[i >> 5]! |= 1 << (i & 31);
  };
  return { mask, fixture };
}
function voxelInputs(
  tables: VoxelTables,
  surface: number,
  terrain: boolean,
  trim: boolean,
  plantDefine: string,
  sprigDefine: string,
  voxelUvScale: { value: number },
) {
  return function vertex(
    shader: Pick<THREE.WebGLProgramParametersWithUniforms, 'uniforms' | 'vertexShader'>,
    corners = terrain,
    plants = plantDefine,
  ) {
    Object.assign(shader.uniforms, tables, { voxelUvScale });
    shader.vertexShader =
      (trim && !corners ? '#define VOXEL_TRIM\n' : '') +
      (plants && plants + threeAdapter().shaders.cards) +
      (sprigDefine && sprigDefine + LEAF_BLOCK_WIND) +
      voxelDeclarations +
      shader.vertexShader.replace(
        /void main\s*\(\s*\)\s*\{/,
        (match) =>
          match +
          voxelVertex
            .replaceAll('VOXEL_PANE', String(surface === 3))
            .replace('VOXEL_SURFACE', surface + 'u')
            .replace('VOXEL_TERRAIN', String(corners)),
      );
  };
}
type VoxelShader = Pick<
  THREE.WebGLProgramParametersWithUniforms,
  'uniforms' | 'vertexShader' | 'fragmentShader'
>;
function excludeFixture(
  shader: VoxelShader,
  distanceMask: NonNullable<ReturnType<typeof voxelShadowMask>>,
) {
  shader.vertexShader = '#define VOXEL_FIXTURE\n' + shader.vertexShader;
  shader.uniforms.voxelExcluded = distanceMask.mask;
  shader.uniforms.voxelSource = distanceMask.fixture;
  shader.fragmentShader =
    `
            in vec3 voxelLocal;
            flat in vec3 voxelOutward;
            uniform highp uvec4 voxelExcluded[32];
            flat in int voxelFixture;
            uniform int voxelSource;
          ` +
    shader.fragmentShader.replace(
      /void main\s*\(\s*\)\s*\{/,
      (m) =>
        m +
        `
            if(voxelFixture>0 && voxelFixture==voxelSource)discard;
            ivec3 c=ivec3(floor(voxelLocal-voxelOutward*.0001));
            if(voxelFixture<0 && all(greaterThanEqual(c,ivec3(0)))&&all(lessThan(c,ivec3(16)))){
              int i=c.x+16*c.z+256*c.y;
              if((voxelExcluded[i>>7][(i>>5)&3] & (1u<<uint(i&31)))!=0u)discard;
            }
          `,
    );
}
/** The fragment chunks a lit page replaces. */
function voxelFragment(terrain: boolean, plants: boolean): [string, string][] {
  const visibility = terrain ? '1.' : '(voxelTint.a<=0.?1.:voxelContact())';
  const chunks: [string, string][] = [
    [
      '#include <color_fragment>',
      `
          #include <color_fragment>
          diffuseColor.rgb*=voxelTint.rgb*${visibility};
        `,
    ],
    [
      '#include <lights_fragment_begin>',
      `
          // Leaves reflect no sky, as in the meshes of the same crowns.
          if(voxelTint.a>1.5){material.specularColor=material.specularColorBlended=vec3(0.);material.specularF90=0.;}
          #include <lights_fragment_begin>
        `,
    ],
  ];
  // The page shader has already tested the crossed pixels. Three's
  // material-wide test would run again after ground relief and detail.
  if (plants) chunks.push(['#include <alphatest_fragment>', '']);
  return chunks;
}
function voxelPageProgram(
  material: THREE.Material,
  tables: VoxelTables,
  surface: number,
  terrain: boolean,
  trim: boolean,
) {
  const plants = terrain && material.alphaTest > 0;
  const sprigDefine = surface === 1 && material.alphaTest > 0 ? '#define ASHFOX_SPRIGS\n' : '';
  const plantDefine = plants ? '#define ASHFOX_PLANTS\n' : '';
  const key =
    '|voxel:' + surface + Number(terrain) + ':' + Number(trim) + Number(plants) + sprigDefine;
  const voxelUvScale = { value: getArraySurface(material)?.uvScale ?? 1 };
  const bridge = threeAdapter().materialHooks;
  const lighting = (terrain ? '' : '#define ASHFOX_VOXEL_SHELL\n') + voxelLighting;
  const fragment = voxelFragment(terrain, plants);
  const vertex = voxelInputs(
    tables,
    surface,
    terrain,
    trim,
    plantDefine,
    sprigDefine,
    voxelUvScale,
  );
  function install(
    target: THREE.Material,
    shadow: boolean,
    distanceMask?: ReturnType<typeof voxelShadowMask>,
  ) {
    const previous = bridge.read(target);
    bridge.install(target, {
      cacheKey: () => previous.cacheKey?.call(target) + key + (distanceMask ? '|excluded' : ''),
      compile(shader, renderer) {
        previous.compile?.call(target, shader, renderer);
        const cut = getArrayCutout(material);
        if (shadow && cut) patchArrayCutout(shader, cut);
        // Plants are outside every shadow draw range.
        vertex(shader, terrain, shadow ? '' : plantDefine);
        if (distanceMask) excludeFixture(shader, distanceMask);
        if (shadow) return;
        shader.fragmentShader =
          plantDefine +
          lighting +
          fragment.reduce(
            (text, [chunk, body]) => text.replace(chunk, body),
            shader.fragmentShader,
          );
      },
    });
  }
  return { install, vertex, gbufferPrefix: terrain ? plantDefine : lighting };
}
function bindVoxelProgram(
  mesh: THREE.Mesh,
  tables: VoxelTables,
  surface: number,
  terrain: boolean,
  trim: boolean,
  at: readonly number[],
  owner?: VoxelSource,
) {
  const material = mesh.material as THREE.Material;
  const pane = surface === 3;
  const { install, vertex, gbufferPrefix } = voxelPageProgram(
    material,
    tables,
    surface,
    terrain,
    trim,
  );
  install(material, false);
  bindGbufferProgram(material, (shader) => {
    vertex(shader);
    shader.fragmentShader = gbufferPrefix + shader.fragmentShader;
  });
  if (mesh.customDepthMaterial) return;
  // ShaderMaterial keys include the actual source. IDs need position and UV only,
  // so a ground page uses the same unlit vertex inputs as an untrimmed wall.
  clusterIds.set(mesh, { span: 1, bind: (shader) => vertex(shader, false) });
  if (!pane) {
    mesh.customDepthMaterial = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      alphaTest: material.alphaTest,
    });
    mesh.customDistanceMaterial = new THREE.MeshDistanceMaterial({
      alphaTest: material.alphaTest,
    });
    install(mesh.customDepthMaterial, true);
    install(mesh.customDistanceMaterial, true, voxelShadowMask(mesh, at, owner, trim));
  }
}
export { bindVoxelProgram };
export type { VoxelTables, VoxelSource };
