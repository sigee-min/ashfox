const fs=require('fs'),root=process.cwd(),get=x=>require(root+'/'+x);
get('scripts/tests/tsRegister');
const {compileVfxRecipe}=get('packages/engine-core/src/vfx/compile'),{emitVfxGlb}=get('packages/engine-core/src/export/targets/gltf/vfx/vfxGltf');
const recipes=get('packages/engine-core/tests/support/showcasecache').compileShowcaseVfxRecipesCached();
const out='/tmp/proof2583/'+process.argv[2];fs.mkdirSync(out,{recursive:true});
const names=['prismatic_ripple','aurora_pulse','firefly_spiral','ring','dome'];
const data={};
for(const name of names){
let recipe=recipes[name]??{...recipes.prismatic_ripple,name,elements:[{...recipes.prismatic_ripple.elements[0],primitive:name==='dome'?{kind:'dome',shape:'sphere',radius:8,subdiv:2}:{kind:'ring',innerRadius:4,outerRadius:9},texture:{kind:name==='dome'?'radial_flare':'ring_wave',width:64,height:64,seed:1,blendMode:'additive'}}],emitters:[]};
let c=compileVfxRecipe(recipe),b=emitVfxGlb(c);fs.writeFileSync(out+'/'+name+'.glb',b);data[name]=[c.durationSeconds,c.stats];}
fs.writeFileSync(out+'/data.json',JSON.stringify(data));
get('node_modules/esbuild').buildSync({stdin:{contents:fs.readFileSync('/tmp/view2583.js','utf8'),resolveDir:root},bundle:true,loader:{'.glsl':'text'},outfile:out+'/main.js',platform:'browser'});
fs.writeFileSync(out+'/index.html','<body><script src="main.js"></script>');
