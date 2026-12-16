const {PNG}=require('pngjs'),fs=require('fs')
for(const m of ['tideline_heron','climbing_gecko','gliding_ray','stride','horse','orchard_automaton']){
 for(const [kind,x,y,w,h] of [['full',0,0,640,360],['crop',190,70,260,220]]){
 const png=new PNG({width:w*2,height:h*2})
 for(const [row,l] of ['modern_daylight','golden_hour'].entries())for(const [col,v] of ['parent','verified'].entries()){
 const src=PNG.sync.read(fs.readFileSync(v+'/'+m+'-'+l+'.png'))
 PNG.bitblt(src,png,x,y,w,h,col*w,row*h)
 }
 fs.writeFileSync(m+'-'+kind+'.png',PNG.sync.write(png))
 }
}
