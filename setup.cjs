const fs=require('fs'),path=require('path'),base=process.cwd()+'/packages/engine-core/tests/support/';
let ws=__dirname+'/show/.ashfoxworkspace', c=JSON.parse(fs.readFileSync(ws));delete c.packs;c.exports=c.exports.filter(x=>['lantern_harbor','floating_orchard'].includes(x.name));fs.writeFileSync(ws,JSON.stringify(c))
const {testModelWorkspace}=require(base+'propbundle'),{WORLD_VEHICLE_MODELS}=require(base+'propmodel'),{actorFiles,streetConfig}=require(base+'streetModels')
const name='cbd_boulevard',v=testModelWorkspace(Object.values(WORLD_VEHICLE_MODELS)),people=['npc_commuter_casual','npc_commuter_coat','npc_commuter_suit'].map(name=>({name,path:name+'.ashfox'})),cfg=streetConfig(name,v.cfg,people,[])
cfg.exports=[JSON.parse(JSON.stringify(c.exports[0]).replaceAll(c.exports[0].name,name))]
for(let {path:p,source} of [...actorFiles(people),...v.files,{path:'assets/worlds/'+name+'.ashfox',source:fs.readFileSync(base+name+'.ashfox')},{path:'.ashfoxworkspace',source:JSON.stringify(cfg)}]){let f=__dirname+'/cbd/'+p;fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,source)}
