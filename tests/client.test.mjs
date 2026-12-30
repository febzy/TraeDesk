import test from 'node:test';
import assert from 'node:assert/strict';
import {startServer} from '../server.mjs';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
const run=promisify(execFile);
test('本机控制端与网页服务共用任务、审查记录和真实 Git 差异',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'td-client-'));
  const service=await startServer({port:0,dataDir:root,cliPath:null,demoDelay:25});
  t.after(async()=>{await service.close();await rm(root,{recursive:true,force:true,maxRetries:4})});
  const get=async name=>{
    const r=await fetch(service.url+name);assert.equal(r.status,200);return r.text();
  };
  const html=await get('/');
  const javascript=await get('/app.js');
  assert.match(await get('/style.css'),/\.patch/);
  assert.match(html,/试运行本地演练/);
  assert.match(javascript,/导入任务文件/);
  const ids=new Set([...html.matchAll(/ id="([^"]+)"/g)].map(m=>m[1]));
  for(const [,id] of javascript.matchAll(/\$\('([^']+)'\)/g))assert.ok(ids.has(id),'HTML 缺少控件 '+id);
  const control=async (...args)=>{
    const result=await run(process.execPath,[path.join(import.meta.dirname,'..','td.mjs'),...args],{
      windowsHide:true,env:{...process.env,TRAEDESK_PORT:new URL(service.url).port},timeout:10000});
    return result.stdout;
  };
  const {id}=JSON.parse(await control('demo'));
  assert.equal(JSON.parse(await control('wait',id,'5')).status,'review');
  assert.match(await control('diff',id),/price\.mjs/);
  await control('rework',id,'空报价应返回 null');
  assert.equal(JSON.parse(await control('wait',id,'5')).status,'review');
  assert.match(await control('diff',id),/null/);
  await control('pass',id,'复核完成');
  const t1=JSON.parse(await get('/api/tasks/'+id));
  assert.equal(t1.status,'done');
  assert.equal(t1.reviews.at(-1).actor,'主控助手');
  const second=JSON.parse(await control('demo'));
  assert.equal(JSON.parse(await control('wait',second.id,'5')).status,'review');
  await control('close',second.id,'示例问题未解决');
  assert.equal(JSON.parse(await control('inspect',second.id)).status,'closed');
});

test('任务模型可随交接文件和派单传入，缺失或不支持的型号不触发提交',async t=>{
  const project=await mkdtemp(path.join(tmpdir(),'td-selection-'));
  t.after(()=>rm(project,{recursive:true,force:true,maxRetries:4}));
  await run('git',['init','--quiet','--template='],{cwd:project,windowsHide:true});
  const task={id:'TD-123456789abc',model:'smart',selectedModel:'GLM-5.4',actualModel:'GLM-5.3'};
  const models=['GLM-5.3-Flash','GLM-5.4','GLM-5.3','Auto'],submitted=[];
  const service=createServer(async(req,res)=>{
    if(req.url==='/api/state')return res.end(JSON.stringify({name:'TraeDesk',version:1,models,tasks:[task]}));
    if(req.url==='/api/tasks/'+task.id)return res.end(JSON.stringify(task));
    if(req.url==='/api/tasks'&&req.method==='POST'){
      let body='';for await(const part of req)body+=part;
      submitted.push(JSON.parse(body));
      return res.end(JSON.stringify({id:task.id}));
    }
    res.writeHead(404).end('{}');
  });
  await new Promise(resolve=>service.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>service.close(resolve)));
  const control=async(...args)=>(await run(process.execPath,[path.join(import.meta.dirname,'..','td.mjs'),...args],
    {windowsHide:true,env:{...process.env,TRAEDESK_PORT:String(service.address().port)},timeout:10000})).stdout;
  const file=path.join(project,'任务.json');
  await control('prepare',project,'演示','局部修改',file,'--model',models[0]);
  const prepared=JSON.parse(await readFile(file,'utf8'));
  assert.equal(prepared.model,models[0]);assert.equal(prepared.confirm,undefined);
  const command=['submit',project,'演示','--model'];
  await control(...command,'--confirm');
  await control(...command,'--model',models[0],'--confirm');
  await control(...command,'--confirm','--model',models[1]);
  await assert.rejects(control(...command,'--model','GLM-4','--confirm'),/未列出/);
  await assert.rejects(control(...command,'--model','--confirm'),/完整模型名/);
  await assert.rejects(control(...command,'--model',models[0],'--model',models[1],'--confirm'),/完整模型名/);
  await assert.rejects(control(...command,'--model',models[0]),/--confirm/);
  assert.deepEqual(submitted.map(x=>x.model),['smart',models[0],models[1]]);
  assert.ok(submitted.every(x=>x.prompt==='--model'&&x.confirm===true));
  assert.deepEqual(JSON.parse(await control('status')).tasks[0],task);
  assert.deepEqual(JSON.parse(await control('inspect',task.id)),task);
});

