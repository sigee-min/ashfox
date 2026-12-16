import * as T from 'three';
import {createAshfoxWorldAtmosphere,createWorldWeatherController,createWorldParticlesController,createAshfoxWorldPost} from './packages/library/sdk/three/adapters/v185';
import {WetnessController} from './packages/library/sdk/spec/wetness';
import {environment} from './packages/library/sdk/content/environment';
(async()=>{
const presets=await(await fetch('presets.json')).json();
let r=new T.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});r.setSize(512,512);r.info.autoReset=false;document.body.appendChild(r.domElement);let gl=r.getContext(),ext=gl.getExtension('WEBGL_debug_renderer_info'),info={renderer:gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),version:gl.getParameter(gl.VERSION),timer:!!gl.getExtension('EXT_disjoint_timer_query_webgl2'),frames:[]};
 r.debug.onShaderError=(g,p,v,f)=>{throw Error(g.getProgramInfoLog(p)+g.getShaderInfoLog(v)+g.getShaderInfoLog(f))};
 const timer=gl.getExtension('EXT_disjoint_timer_query_webgl2');
 const measure=async q=>{while(!gl.getQueryParameter(q,gl.QUERY_RESULT_AVAILABLE))await new Promise(done=>setTimeout(done,5));
 if(gl.getParameter(timer.GPU_DISJOINT_EXT))throw Error('GPU disjoint');const ns=gl.getQueryParameter(q,gl.QUERY_RESULT);gl.deleteQuery(q);return ns/1e6/3;};
 const pixel=new Uint8Array(4),sync=()=>gl.readPixels(256,256,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
 const crop=document.createElement("canvas");crop.width=crop.height=224;
 const capture=async file=>{crop.getContext('2d').drawImage(r.domElement,file.startsWith('splash')?16:144,file.startsWith('splash')?48:144,224,224,0,0,224,224);
 for(const [prefix,canvas] of [['',r.domElement],['crop-',crop]])await fetch(prefix+file,{method:'POST',body:await new Promise(done=>canvas.toBlob(done))})};
for(const quality of ['mobile','balanced','high','ultra']){
for(const name of ['rain','ashfall','ambient','splash','bloom']){
const camera=new T.PerspectiveCamera(50,1,.05,100);camera.position.set(1.5,2,4);camera.lookAt(0,.65,0);if(name==='bloom'){camera.position.set(.2,.85,1.8);camera.lookAt(-.25,.45,0)}if(name==='splash'){camera.position.set(1,1.5,1);camera.lookAt(0,0,0)}camera.updateMatrixWorld();
const s=new T.Scene();s.background=new T.Color(0x1b2234);
for(const [w,h,d,x,y,z] of [[60,.1,60,0,-.05,0],[.48,1.6,.45,.13,.8,0]]){let box=new T.Mesh(new T.BoxGeometry(w,h,d),new T.MeshBasicMaterial({color:y>0?0x66534b:0x353c49}));box.position.set(x,y,z);s.add(box)}
const wetness=new WetnessController(),profile=environment.profiles[name==='splash'?'rain':name],ambient=!profile;
let c=ambient?createWorldParticlesController(s,['chimney_smoke','ember','hearth_flame'].map((preset,i)=>({preset,shape:'point',radius:.45,position:[-.22,.15,.09],seed:'ash2583'+i,rateScale:3,stageMask:15})),{quality,presets}):createWorldWeatherController(s,{quality,wetness,worldState:{weatherPresets:[profile],life:{ambientPresets:presets}},queryColumnHeight:(x,z)=>Math.abs(x-.13)<.24&&Math.abs(z)<.225?1.6:0});
wetness.update(60);
const root=new T.Group();root.userData.worldMeta={atmosphere:await(await fetch('atmo.json')).json()};s.add(root);
const atmo=createAshfoxWorldAtmosphere(s,undefined,{quality});atmo.attach(root);atmo.setEnabled(true);
let post=createAshfoxWorldPost(r,s,{quality});post.setSize(512,512);post.setEnabled(true);
for(let t of [.125,.25,.375]){
let wind={x:1.4,z:.6};
if(ambient)c.update(.125,'night',wind,{x:1.5,z:4},camera);else c.update(.125,'day',wind,camera);
const draw=()=>{r.info.reset();post.render(camera,0);};draw();sync();let q=gl.createQuery();gl.beginQuery(timer.TIME_ELAPSED_EXT,q);let start=performance.now();for(let i=0;i<3;i++)draw();gl.endQuery(timer.TIME_ELAPSED_EXT);sync();info.frames.push({name,quality,t,stats:c.getStats(),ms:(performance.now()-start)/3,gpuMs:await measure(q),draws:r.info.render.calls,triangles:r.info.render.triangles});await capture(name+'-'+quality+'-'+t+'.png');
}
post.dispose();atmo.dispose();c.dispose();
}}
await fetch('world.json',{method:'POST',body:JSON.stringify(info)});
})().catch(e=>fetch('error.txt',{method:'POST',body:e.stack}));
