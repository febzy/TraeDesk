import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import {cliEnv} from './cli.mjs';
export {locateCLI} from './cli.mjs';

export function redact(value) {
  return String(value??'').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g,'')
    .replace(/((?:authorization["']?\s*[:=]\s*["']?(?:bearer\s+)?|bearer\s+|(?:password|passwd|access_token|refresh_token|api[_-]?key|secret|traecli_personal_access_token)["']?\s*[:=]\s*["']?))[^"'\s,;]+/gi,'$1[已隐去]')
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_\w{20,})\b/g,'[已隐去]');
}

export function decode(line) {
  let e;
  try{e=JSON.parse(line)} catch{return {kind:'info',text:line}}
  const type=String(e?.type||e?.event||'event');
  const item=e?.item||e?.data||e||{};
  const name=String(item.type||type);
  if(/reasoning|thinking/i.test(name+' '+type))return null;
  if(type==='thread.started')return {kind:'info',text:'TRAE 会话已建立',session:e.thread_id};
  if(type==='turn.started')return {kind:'info',text:'TRAE 开始处理任务'};
  if(type==='turn.completed')return {kind:'success',text:'TRAE 已结束本轮执行'};
  if((name==='model_reroute'||name==='model_rerouted')&&typeof item.to_model==='string'&&/^[a-zA-Z0-9][\w.:+-]{0,159}$/.test(item.to_model))
    return {kind:'info',text:'TRAE 平台改派至 '+item.to_model,actualModel:item.to_model};
  if(name==='error'||type.includes('error')||type.includes('failed')||item.status==='failed'){
    return {kind:'error',text:e.error?.message||e.message||item.message||item.error?.message||item.command||type,fatal:type==='turn.failed'};
  }
  if(name==='agent_message'||name==='assistant_message')return {kind:'info',text:item.text||item.message||'收到 TRAE 回复',reply:item.text||item.message};
  if(item.command){
    const result=item.exit_code!=null?'（退出码 '+item.exit_code+'）':'';
    return {kind:'tool',text:'命令'+result+'  '+item.command+(item.aggregated_output?'\n'+String(item.aggregated_output).slice(-1600):'')};
  }
  if(Array.isArray(item.changes))return {kind:'tool',text:item.changes.map(c=>(c.kind||'改动')+'  '+(c.path||c.file||'')).join('\n')};
  const msg=[item.text,item.message,item.name,item.description,e?.message].find(x=>typeof x==='string');
  return {kind:'tool',text:msg||[type,name===type?'':name].join(' ').trim()};
}

export function reportBlocked(report) {
  const text=String(report||'');
  return /writing is blocked by read-only sandbox|rejected by user approval settings|只读沙箱.{0,35}(拦截|阻止|无法|禁止|拒绝)|(?:无法|未能|拒绝|禁止).{0,30}(写入|修改|创建).{0,45}(?:只读|权限不足|无写入权限)|read-only (?:sandbox|filesystem).{0,30}(?:blocked|cannot|denied)/i.test(text);
}

export function compose(t) {
  return ['你是本次项目的实现与自测开发者。仅在当前仓库内工作，不再委派到 TraeDesk。保留已有改动，勿提交、推送、发布、读取凭据或操控真实硬件。遇到需要越权、网络发布、破坏性修改或业务取舍的操作时停下报告。',
    '按任务的范围实现并运行适用测试。最终用简体中文简报，列出实际修改、测试命令和结果、未验证项和阻塞。没有执行的测试不得写为通过。',
    '任务 '+t.id+' · 第 '+t.round+' 轮 · '+t.title,t.prompt,
    ...t.notes.map(n=>'补充要求\n'+n.text),...t.reviews.filter(r=>r.verdict==='rework').map(r=>'审查返工意见\n'+r.text)
  ].join('\n\n');
}

function terminate(p) {
  if(!p?.pid||p.exitCode!==null||p.signalCode!==null)return;
  if(process.platform==='win32'){
    const sys=process.env.SystemRoot||'C:\\Windows';
    const r=spawnSync(path.join(sys,'System32','taskkill.exe'),['/PID',String(p.pid),'/T','/F'],{windowsHide:true,timeout:5000});
    if(r.status!==0)p.kill();
  }else{
    try{process.kill(-p.pid,'SIGTERM')}catch{p.kill()}
  }
}

export async function runCLI({cli,task,dir,signal,log,emit,windowsArgs=[],spawnTool=spawn}){
  signal.throwIfAborted();
  const file=path.join(dir,'report-'+task.round+'-'+Date.now()+'.md');
  const args=['exec','--json','--sandbox','workspace-write','-o',file,...windowsArgs,...(task.selectedModel?['--model',task.selectedModel]:[]),'-'];
  const env=cliEnv();
  const p=spawnTool(cli,args,{cwd:task.project,stdio:['pipe','pipe','pipe'],windowsHide:true,detached:process.platform!=='win32',shell:false,env});
  const stop=()=>terminate(p);
  signal.addEventListener('abort',stop,{once:true});
  let reply='',failure='',lastError='',streamIssue;
  const done=new Promise((resolve,reject)=>{
    p.once('error',reject);
    p.once('close',(code)=>resolve(code));
  });
  function listen(stream,source){
    const lines=createInterface({input:stream,crlfDelay:Infinity});
    lines.on('line',line=>{
      if(!line.trim())return;
      try{
        const event=source==='stderr'?{kind:'tool',text:line}:decode(line);
        if(!event)return;
        log(source,line);
        if(event.reply)reply=event.reply;
        if(event.fatal)failure=String(event.text);
        if(event.kind==='error'||source==='stderr')lastError=redact(event.text).slice(-600);
        if(typeof event.session==='string')task.session=event.session;
        if(event.actualModel)task.actualModel=event.actualModel;
        emit('TRAE',event.kind,event.text);
      }catch(err){streamIssue=err;stop()}
    });
  }
  listen(p.stdout,'stdout');listen(p.stderr,'stderr');
  p.stdin.on('error',err=>{if(err.code!=='EPIPE')lastError=err.message});
  p.stdin.end(compose(task),'utf8');
  let exit;
  try{
    exit=await done;
    signal.throwIfAborted();
    if(streamIssue)throw streamIssue;
    if(exit!==0||failure){
      if(/os error 5|拒绝访问|permission denied/i.test(failure||lastError))throw Error('TRAE 无法访问运行目录或项目文件。请在当前 Windows 用户下启动工作台并检查目录权限，无须管理员模式。');
      throw Error('TRAE 执行未完成（退出码 '+exit+'）。'+(failure||lastError||'请检查 CLI 的登录状态和日志。'));
    }
    const report=(fs.existsSync(file)?fs.readFileSync(file,'utf8').trim():'')||String(reply).trim();
    if(!report)throw Error('CLI 已退出，未返回可用简报。请检查登录、命令版本和原始日志。');
    return report;
  }finally{
    signal.removeEventListener('abort',stop);
    if(fs.existsSync(file))fs.unlinkSync(file);
  }
}

export async function runDemo({task,signal,emit,log,demoDelay}) {
  const tick=async(message,type='info')=>{
    await delay(demoDelay,undefined,{signal});
    log('demo',message);
    emit('TRAE',type,'[演练] '+message);
  };
  const target=path.join(task.project,'price.mjs');
  await tick('读取独立示例仓库，检查价格筛选函数');
  const version=task.round>1;
  await tick(version?'按预设返工步骤补充空报价处理':'只保留有效的正数报价','tool');
  const code='export function lowest(prices) {\n  const valid = prices.filter(n => Number.isFinite(n) && n > 0);\n  return '+(version?'valid.length ? Math.min(...valid) : null':'Math.min(...valid)')+';\n}\n';
  // The demonstration never executes the contents of any editable file.
  if(fs.lstatSync(target).isSymbolicLink())throw Error('示例文件路径异常。');
  fs.writeFileSync(target,code);
  await tick('已修改 price.mjs，可在代码差异中查看','tool');
  await tick('检查示例数据 [12, 0, 8, -1]','tool');
  const check=spawnSync(process.execPath,['--input-type=module','-e',code+'\nif(lowest([12,0,8,-1])!==8)throw Error("failed");'+(version?'if(lowest([])!==null) throw Error("empty");':'')],{encoding:'utf8',windowsHide:true,timeout:6000});
  if(check.status!==0)throw Error('示例函数检查失败。'+check.stderr);
  await tick(version?'2 项检查通过，空数组返回 null':'1 项检查通过，尚未验证空数组','success');
  return '本地脚本演练，不涉及模型调用。\n已更新 price.mjs。'+(version?'两项示例检查通过，空报价返回 null。':'正常报价检查通过。空数组仍返回 Infinity，可用「空报价应返回 null」试一次返工。')+'\n演练只执行预设步骤，不解析自由文本。';
}

