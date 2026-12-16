const {PNG}=require('pngjs'),{GIFEncoder,quantize,applyPalette}=require('gifenc'),fs=require('fs')
process.chdir(__dirname)
const out='proof/'
fs.mkdirSync(out,{recursive:true})
const worlds=['lantern_harbor','floating_orchard','cbd_boulevard']
const median=a=>a.sort((a,b)=>a-b)[Math.floor(a.length/2)]
for(const rev of ['before','after']){
const log=fs.readFileSync(rev==='before'?'pre.log':'post.log','utf8')
if(log.includes('ERROR')||log.match(/"error":(?!0)/))throw Error('WebGL errors')
fs.writeFileSync(out+rev+'.log',log.replace(/^.*\.js .*$/gm,''))
fs.mkdirSync(out+rev,{recursive:true})
for(const file of fs.readdirSync(rev).filter(f=>f.endsWith('.png')))fs.copyFileSync(rev+'/'+file,out+rev+'/'+file)
for(const w of [...worlds.map(w=>w+'-balanced'),...['mobile','high','ultra','balanced-rev'].map(q=>'lantern_harbor-'+q)]){
const stats=log.split('\n').filter(l=>l.startsWith(w+' ')&&l.includes('{"reverse"')).map(l=>JSON.parse(l.slice(l.indexOf('{'))))
if(stats.length!==8)throw Error(w)
let cost=log.split('\n').find(l=>l.startsWith('cost '+w.split('-')[1]+' '))
let times=cost?JSON.parse(cost.slice(cost.indexOf('['))):[]
const ms=scale=>median(times.filter(([s])=>s===scale).map(([,t])=>t))
console.log(rev,w,median(stats.slice(2,7).map(s=>s.ms)).toFixed(2),stats[3].calls,ms(1)?.toFixed(3),ms(.5)?.toFixed(3),stats[3].exp)
}}
const read=(rev,w,i)=>PNG.sync.read(fs.readFileSync(rev+'/'+w+'-balanced'+i+'.png'))
const lum=(im,x,y)=>[.2126,.7152,.0722].reduce((a,b,i)=>a+b*im.data[4*(y*720+x)+i],0)
for(let [j,w] of worlds.entries()){
let gif=GIFEncoder(),results=[[],[]]
for(let i=0;i<7;i++){
const pair=new PNG({width:720,height:864})
for(let [k,rev] of ['before','after'].entries()){
const im=read(rev,w,i)
PNG.bitblt(im,pair,0,0,720,432,0,432*k)
const [x,y,width,height]=[[110,100,500,220],[0,142,284,184],[225,48,405,96]][j]
if(i===3){const crop=new PNG({width,height});PNG.bitblt(im,crop,x,y,width,height,0,0);fs.writeFileSync(out+rev+'/'+w+'-crop.png',PNG.sync.write(crop))}
let rows=[]
const [x1,x2,y1,y2]=[[0,720,245,293],[0,280,253,303],[300,420,105,125]][j]
for(let y=y1;y<y2;y++){
let sum=0;for(let x=x1;x<x2;x++)sum+=lum(im,x,y)
rows.push(sum/(x2-x1))
}
results[k].push(rows.slice(1).reduce((a,v,i)=>a+Math.abs(v-rows[i]),0)/(rows.length-1))
}
const palette=quantize(pair.data,256)
gif.writeFrame(applyPalette(pair.data,palette),720,864,{palette,delay:250})
}
gif.finish();fs.writeFileSync(out+w+'.gif',gif.bytes())
console.log(w,results.map(a=>a.map(v=>v.toFixed(3)).join(' ')))
}
