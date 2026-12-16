const fs=require('fs'),dir='/tmp/proof2583/'+process.argv[2],cp=require('child_process');
const srv=require('http').createServer((req,res)=>{
const path=dir+'/'+require('path').basename(req.url);
if(req.method==='POST'){let b=[];req.on('data',d=>b.push(d));req.on('end',()=>{fs.writeFileSync(path,Buffer.concat(b));res.end('ok');if(/result.json|world.json|error.txt/.test(req.url)){child.kill();srv.close();console.log(path)}});}
else if(fs.existsSync(path))res.end(fs.readFileSync(path));else{res.statusCode=404;res.end()}
});srv.listen(0,'127.0.0.1',()=>{global.child=cp.spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',['--headless=new','--no-first-run','--no-default-browser-check','--user-data-dir=/tmp/chrome2583'+process.argv[2],'--enable-logging=stderr','http://127.0.0.1:'+srv.address().port+'/index.html'],{stdio:'inherit'});setTimeout(()=>{child.kill();process.exit()},60000).unref()});
