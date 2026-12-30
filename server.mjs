import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {Board} from './lib/board.mjs';
import {locateCLI,redact} from './lib/runner.mjs';
const appDir=import.meta.dirname;
const assets={'/':['index.html','text/html'],'/index.html':['index.html','text/html'],'/style.css':['style.css','text/css'],'/app.js':['app.js','text/javascript']};
const portNo=Number(process.env.TRAEDESK_PORT||17863);
async function body(req){
  if(req.headers['x-traedesk']!=='1'||req.headers['content-type']?.split(';')[0].trim()!=='application/json')throw Error('请求标识或类型无效。');
  let length=0,parts=[];
  for await(const part of req){
    length+=part.length;if(length>128*1024)throw Error('请求内容过长。');
    parts.push(part);
  }
  const obj=JSON.parse(Buffer.concat(parts).toString('utf8'));
  if(!obj||typeof obj!=='object'||Array.isArray(obj))throw Error('请求内容无效。');
  return obj;
}
export async function startServer({port=portNo,dataDir=path.join(appDir,'data'),cliPath=locateCLI(),demoDelay=1100}={}){
  let board,url,host;
  const service=http.createServer(async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Content-Security-Policy',"default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; form-action 'none'");
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cache-Control','no-store');
    function json(obj,status=200){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(obj))}
    try{
      const name=req.url.split('?')[0];
      if(req.headers.host!==host||(req.headers.origin&&req.headers.origin!==url)||(req.headers['sec-fetch-site']==='cross-site'&&name.startsWith('/api/')))return json({error:'仅允许本机同源访问。'},403);
      if(req.method==='GET'&&Object.hasOwn(assets,name)){
        const [file,mime]=assets[name],buf=fs.readFileSync(path.join(appDir,'public',file));
        res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'});res.end(buf);return;
      }
      if(req.method==='GET'&&name==='/api/state')return json(board.state());
      const route=name.match(/^\/api\/tasks\/(TD-[a-f0-9]{12})(?:\/(diff|log|review|retry|note|stop))?$/);
      if(req.method==='GET'&&route){
        const t=board.find(route[1]);
        if(!route[2])return json(t);
        if(route[2]==='diff')return json({diff:await board.diff(t)});
        if(route[2]==='log'){
          const file=board.file(t,'events.jsonl');
          res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Content-Disposition':'attachment; filename="'+t.id+'.jsonl"'});
          if(fs.existsSync(file))fs.createReadStream(file).on('error',()=>res.destroy()).pipe(res);else res.end();
          return;
        }
      }
      if(req.method==='POST'){
        const data=await body(req);
        if(name==='/api/tasks')return json({ok:true,id:await board.create(data)});
        if(name==='/api/pause'){board.setPause(data.paused);return json({ok:true})}
        if(route&&route[2]){
          const t=board.find(route[1]);
          board.act(t,route[2],data);
          return json({ok:true,id:t.id});
        }
      }
      json({error:'未找到请求的资源。'},404);
    }catch(error){
      if(!res.headersSent)json({error:redact(error.message)},400);else res.destroy();
    }
  });
  await new Promise((resolve,reject)=>{
    service.once('error',reject);
    service.listen(port,'127.0.0.1',resolve);
  });
  host='127.0.0.1:'+service.address().port;url='http://'+host;
  try{board=new Board({dataDir,cliPath,demoDelay,appDir})}catch(err){service.close();throw err}
  const close=async()=>{
    const stopped=new Promise(resolve=>service.close(resolve));
    service.closeIdleConnections();
    await board.close();await stopped;
  };
  return {url,close};
}
function openPage(url){
  if(!process.argv.includes('--open'))return;
  const proc=spawn(process.platform==='win32'?'explorer.exe':process.platform==='darwin'?'open':'xdg-open',[url],{stdio:'ignore',windowsHide:true,detached:true});
  proc.on('error',()=>console.log('请在浏览器中打开 '+url));proc.unref();
}
async function main(){
  try{
    const {url,close}=await startServer();
    console.log('TraeDesk  /  本地协作工作台\n'+url+'\n关闭此窗口会停止调度。按 Ctrl+C 正常退出。');
    openPage(url);
    let stopping=false;
    const shutdown=()=>{if(!stopping){stopping=true;close().catch(console.error)}};
    for(const sig of ['SIGINT','SIGTERM','SIGHUP'])process.on(sig,shutdown);
  }catch(err){
    if(err.code==='EADDRINUSE'){
      const existing='http://127.0.0.1:'+portNo;
      try{
        const info=await fetch(existing+'/api/state',{signal:AbortSignal.timeout(1600),redirect:'error'}).then(r=>r.json());
        if(info.name==='TraeDesk'){console.log('工作台已启动 '+existing);openPage(existing);return}
      }catch{}
      console.error('端口被其他应用占用。请更换环境变量 TRAEDESK_PORT 后再启动。');
    }else console.error(err.message);
    process.exitCode=1;
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();

