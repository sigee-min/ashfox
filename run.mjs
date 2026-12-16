import puppeteer from 'puppeteer-core'
import fs from 'node:fs'
import http from 'node:http'
import {execSync} from 'node:child_process'
const dir=import.meta.dirname,rev=process.argv[2]
execSync('node_modules/.bin/esbuild --bundle --loader:.glsl=text --outfile='+dir+'/'+rev+'.js <'+dir+'/view')
process.chdir(dir)
const server=http.createServer((req,res)=>{if(req.url==='/')return res.end('<html></html>');fs.createReadStream('.'+req.url).on('error',()=>res.end()).pipe(res)}).listen(0,'127.0.0.1')
const b=await puppeteer.launch({executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',args:['--enable-unsafe-swiftshader']})
console.log(await b.version())
try{
for(const [world,q,r=false] of [['lantern_harbor','balanced'],['floating_orchard','balanced'],['cbd_boulevard','balanced'],...['mobile','high','ultra'].map(q=>['lantern_harbor',q]),['lantern_harbor','balanced',true]]){
let page=await b.newPage();page.on('console',m=>{if(m.type()==='error')console.error(m.text())});page.on('pageerror',console.error)
await page.goto('http://127.0.0.1:'+server.address().port);await page.addScriptTag({path:rev+'.js'})
let name=world+'-'+q+(r?'-rev':'')
console.log(name,await page.evaluate((...a)=>window.run(...a),new URL(JSON.parse(fs.readFileSync(rev+'-'+(world.includes('cbd')?'cbd':'show')+'.log')).result.exports.find(e=>e.id===world).directory.replace(/^.*worlds\//,rev+'/')+'/'+world+'.world.json',page.url()).href,q,r))
for(let i=0;i<8;i++){let {png,...stats}=await page.evaluate(i=>window.frame(i,i===7),i);console.log(name,i,JSON.stringify(stats));fs.writeFileSync(rev+'/'+name+i+'.png',Buffer.from(png,'base64'))}
if(world==='lantern_harbor'&&!r)console.log('cost',q,JSON.stringify(await page.evaluate(()=>window.cost())))
await page.close()
}
}finally{await b.close();server.close()}
