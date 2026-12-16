const fs=require('fs'),root=process.cwd(),get=x=>require(root+'/'+x);
get('scripts/tests/tsRegister');
const {compileVfxRecipe}=get('packages/engine-core/src/vfx/compile'),{emitVfxGlb}=get('packages/engine-core/src/export/targets/gltf/vfx/vfxGltf');
const recipes=get('packages/engine-core/tests/support/showcasecache').compileShowcaseVfxRecipesCached();
const out='/tmp/proof2583/'+process.argv[2];fs.mkdirSync(out,{recursive:true});
fs.writeFileSync(out+"/atmo.json",JSON.stringify(get("packages/engine-core/tests/support/worldatmo").baseAtmosphere({bloom:{threshold:1,intensity:.45}})));
fs.writeFileSync(out+"/presets.json" ,JSON.stringify(get("packages/engine-core/tests/support/worldparticles").ALL_STD_PRESETS));
get('node_modules/esbuild').buildSync({stdin:{contents:fs.readFileSync('/tmp/world2583.js','utf8'),resolveDir:root},bundle:true,loader:{'.glsl':'text'},outfile:out+'/main.js',platform:'browser'});
fs.writeFileSync(out+'/index.html','<body><script src="main.js"></script>');
