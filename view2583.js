import * as T from 'three';
import {loadVfxGlbScene} from './packages/render-core/src/glbVfx';
(async()=>{
let r=new T.WebGLRenderer({antialias:true,preserveDrawingBuffer:true});r.setSize(512,512);document.body.appendChild(r.domElement);let gl=r.getContext(),ext=gl.getExtension('WEBGL_debug_renderer_info'),info={renderer:gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),version:gl.getParameter(gl.VERSION),timer:!!gl.getExtension('EXT_disjoint_timer_query_webgl2'),frames:[]};
 r.debug.onShaderError=(g,p,v,f)=>{throw Error(g.getProgramInfoLog(p)+g.getShaderInfoLog(v)+g.getShaderInfoLog(f))};
 const timer=gl.getExtension('EXT_disjoint_timer_query_webgl2');
 const measure=async q=>{while(!gl.getQueryParameter(q,gl.QUERY_RESULT_AVAILABLE))await new Promise(done=>setTimeout(done,5));
 if(gl.getParameter(timer.GPU_DISJOINT_EXT))throw Error('GPU disjoint');const ns=gl.getQueryParameter(q,gl.QUERY_RESULT);gl.deleteQuery(q);return ns/1e6/5;};
 const pixel=new Uint8Array(4),sync=()=>gl.readPixels(256,256,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
 const crop=document.createElement("canvas");crop.width=crop.height=224;
 const capture=async file=>{crop.getContext('2d').drawImage(r.domElement,144,144,224,224,0,0,224,224);
 for(const [prefix,canvas] of [['',r.domElement],['crop-',crop]])await fetch(prefix+file,{method:'POST',body:await new Promise(done=>canvas.toBlob(done))})};
let camera=new T.PerspectiveCamera(38,1,.01,100);camera.position.set(2,2.8,4);camera.lookAt(0,.35,0);
let s=new T.Scene();s.background=new T.Color(0x191b23);
for(let [name,[duration,stats]] of Object.entries(await(await fetch('data.json')).json())){
let h=await loadVfxGlbScene(new Uint8Array(await(await fetch(name+'.glb')).arrayBuffer()));s.add(h.root);
for(let u of [0,.127,.323,.545,.817,.999,1]){
h.poseAt(duration*u);r.render(s,camera);sync();let q=gl.createQuery();gl.beginQuery(timer.TIME_ELAPSED_EXT,q);let start=performance.now();for(let i=0;i<5;i++)r.render(s,camera);gl.endQuery(timer.TIME_ELAPSED_EXT);sync();info.frames.push({name,u,duration,stats,ms:(performance.now()-start)/5,gpuMs:await measure(q),draws:r.info.render.calls,triangles:r.info.render.triangles});await capture(name+'-'+u+'.png');}
s.remove(h.root);h.dispose();}
await fetch('result.json',{method:'POST',body:JSON.stringify(info)});
})().catch(e=>fetch('error.txt',{method:'POST',body:e.stack}));
