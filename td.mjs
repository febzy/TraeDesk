import path from 'node:path';
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {setTimeout as sleep} from 'node:timers/promises';
import {createInterface} from 'node:readline/promises';
import {checkRepo} from './lib/changes.mjs';
import {projectRule,routeCommand} from './lib/command.mjs';
const home=import.meta.dirname;
const base='http://127.0.0.1:'+Number(process.env.TRAEDESK_PORT||17863);
const [op,id,...rest]=process.argv.slice(2);
const endpoint='/api/tasks/'+encodeURIComponent(id||'');
async function request(route,payload){
  const args=payload?{method:'POST',headers:{'Content-Type':'application/json','X-TraeDesk':'1'},body:JSON.stringify({...payload,actor:'主控助手'})}:{};
  let res;
  try{res=await fetch(base+route,{...args,redirect:'error',signal:AbortSignal.timeout(60000)})}
  catch{throw Error('本地服务未响应，请双击 '+path.join(home,'Start.cmd')+' 再试，检查 '+base)}
  const data=await res.json();
  if(!res.ok)throw Error(data.error);
  return data;
}
const print=x=>console.log(typeof x==='string'?x:JSON.stringify(x,null,2));
function readArgument(value) {
  if(!value)throw Error('缺少输入内容。');
  if(value==='-')return fs.readFileSync(0,'utf8').replace(/^\uFEFF/,'').trim();
  if(value.startsWith('@'))return fs.readFileSync(value.slice(1),'utf8').replace(/^\uFEFF/,'').trim();
  return value;
}
function brief(t){
  return {id:t.id,title:t.title,project:t.project,status:t.status,demo:t.demo,round:t.round,model:t.model,selectedModel:t.selectedModel,actualModel:t.actualModel,
    error:t.error,report:t.report,notes:t.notes,reviews:t.reviews,
    lastEvents:t.events?.slice(-4).map(e=>e.text.slice(0,220))};
}
function taskOptions(){
  // Only parse the trailing options. A title or prompt can itself contain a flag.
  const options=rest.slice(2);
  const index=options.indexOf('--model');
  if(index<0)return {model:'smart',options};
  const model=options[index+1];
  if(!model||!/^[a-zA-Z0-9][a-zA-Z0-9._:+-]{0,119}$/.test(model)||options.lastIndexOf('--model')!==index)
    throw Error('请用一次 --model 指定 smart 或工作台列出的完整模型名。');
  options.splice(index,2);
  return {model,options};
}
async function connect(){
  const rl=createInterface({input:process.stdin,output:process.stdout});
  const lines=rl[Symbol.asyncIterator]();
  const ask=async label=>{process.stdout.write(label);return (await lines.next()).value??''};
  try{
    let target=id||await ask('将项目文件夹拖到这里或输入绝对路径，按回车继续\n> ');
    target=target.trim().replace(/^"|"$/g,'');
    if(!path.isAbsolute(target)||target.startsWith('\\\\'))throw Error('只支持已存在的本地项目文件夹。');
    const project=fs.realpathSync(target);
    const nested=(a,b)=>{const r=path.relative(a,b);return !r||(!r.startsWith('..'+path.sep)&&r!=='..'&&!path.isAbsolute(r))};
    if(!fs.statSync(project).isDirectory()||path.parse(project).root===project||nested(home,project)||nested(project,home))throw Error('请选择与工作台分开的业务项目目录。');
    const file=path.join(project,'AGENTS.md');
    const oldStat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(oldStat&&(!oldStat.isFile()||oldStat.isSymbolicLink()||oldStat.nlink>1||oldStat.size>500000))throw Error('AGENTS.md 需要手工检查，未作修改。');
    const old=oldStat?new TextDecoder('utf-8',{fatal:true}).decode(fs.readFileSync(file)):'';
    const guide=projectRule(home);
    const norm=s=>s.replace(/\r\n/g,'\n').trim();
    const blocks=old.match(/<!-- TraeDesk:begin -->[\s\S]*?<!-- TraeDesk:end -->/g)||[];
    if(old.includes('<!-- TraeDesk:begin -->')||old.includes('<!-- TraeDesk:end -->')){
      if(blocks.length!==1)throw Error('协作标记缺失或重复，未修改原文件。');
      if(norm(blocks[0])===norm(guide)){print('已接入 /trae，无需重复设置。');return}
    }
    const update=blocks.length===1;
    const init=!fs.existsSync(path.join(project,'.git'));
    if(init){
      const lookup=spawnSync('git',['-c','core.fsmonitor=false','rev-parse','--show-toplevel'],{cwd:project,encoding:'utf8',windowsHide:true});
      if(lookup.error)throw lookup.error;
      if(lookup.status===0)throw Error('当前目录在另一个仓库里。请选择根目录 '+lookup.stdout.trim());
      if(fs.readdirSync(project).length)throw Error('此目录已有文件但尚未初始化 Git。请先确认目录和忽略规则，再单独初始化 Git。');
    }else await checkRepo(project);
    print('项目目录  '+project+'\n'+(init?'将在空目录初始化本地 Git 仓库，不做提交。\n':'')+(update?'只更新 AGENTS.md 中 TraeDesk 标记之间的规则，启用 /trae。':oldStat?'将在现有 AGENTS.md 末尾追加 /trae 引导，原内容保持不变。':'将创建 AGENTS.md，记录此项目如何使用 /trae。'));
    print('该文件会包含本机工作台路径。不会自动联网或发出任务。');
    const answer=await ask('确认接入请输入 Y，其他输入取消 > ');
    if(answer.trim().toUpperCase()!=='Y')return print('已取消。');
    if(init){
      const result=spawnSync('git',['init','--quiet','--template='],{cwd:project,windowsHide:true});
      if(result.status!==0)throw Error('Git 初始化失败。');
    }
    await checkRepo(project);
    if(oldStat){
      const current=fs.lstatSync(file);
      if(current.ino!==oldStat.ino||current.size!==oldStat.size||current.mtimeMs!==oldStat.mtimeMs||current.nlink!==1||current.isSymbolicLink())throw Error('文件发生变化，请先核对。');
      if(update){
        const currentText=fs.readFileSync(file,'utf8');
        if(currentText.replace(/^\uFEFF/,'')!==old)throw Error('内容已改变，请重新检查。');
        const updated=guide.trim().replace(/\r\n/g,currentText.includes('\r\n')?'\r\n':'\n');
        fs.writeFileSync(file,currentText.replace(blocks[0],()=>updated),'utf8');
      }else fs.appendFileSync(file,'\r\n\r\n'+guide);
    }else fs.writeFileSync(file,guide,{flag:'wx'});
    print('已接入。打开该项目，在新对话里输入「/trae 需求」或「用 TraeDesk 协作，需求」。');
  }finally{rl.close()}
}
async function main(){
  if(op==='connect')return connect();
  if(op==='/trae')return print(await routeCommand({home,request,project:process.cwd(),input:process.argv.slice(3).join(' ')}));
  if(!op||op==='help')return print('td.cmd status | demo | connect [项目目录] | prepare "项目根目录" "标题" "@任务文件" [文件名.json] [--model MODEL] | local [ID] | local-diff ID | submit "项目根目录" "标题" "@任务文件" [--model MODEL] --confirm | wait ID [秒] | inspect ID | diff ID | note ID "内容" | rework ID "意见" | pass ID "意见" | stop ID | retry ID | pause | resume\nMODEL 默认为 smart，可用 status 查看可选型号。');
  if(op==='prepare'){
    if(!id||!rest[0]?.trim()||!rest[1])throw Error('请指定项目根目录、标题和任务说明。');
    const {model,options}=taskOptions();
    if(options.length>1||options[0]?.startsWith('--'))throw Error('请指定一个交接文件名，可选 --model MODEL。');
    const project=await checkRepo(path.resolve(id)),prompt=readArgument(rest[1]);
    if(!prompt||prompt.length>24000||rest[0].length>140)throw Error('请将标题控制在 140 字内，任务说明控制在 24000 字内。');
    const dest=path.resolve(options[0]||path.join(home,'handoff','task-'+Date.now()+'.json'));
    if(!dest.toLowerCase().endsWith('.json'))throw Error('交接文件的扩展名应为 .json。');
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.writeFileSync(dest,JSON.stringify({format:'TraeDesk/1',title:rest[0],project,prompt,model},null,2),{flag:'wx',mode:0o600});
    return print('仅已准备，未派单。在工作台选择「新建任务 → 导入任务文件」并核对。\n'+dest);
  }
  if(op==='local'||op==='local-diff'){
    const root=path.join(home,'data');
    if(!id&&op==='local'){
      if(!fs.existsSync(root))return print([]);
      return print(fs.readdirSync(root).filter(key=>/^TD-[a-f0-9]{12}$/.test(key)).flatMap(key=>{
        const record=path.join(root,key,'task.json');
        if(!fs.existsSync(record))return [];
        const {title,project,status,round,updatedAt,model,selectedModel,actualModel}=JSON.parse(fs.readFileSync(record,'utf8'));
        return [{id:key,title,project,status,round,updatedAt,model,selectedModel,actualModel}];
      }).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).slice(0,30));
    }
    if(!/^TD-[a-f0-9]{12}$/.test(id||''))throw Error('请提供任务 ID。');
    if(op==='local-diff')return print(fs.readFileSync(path.join(root,id,'changes.diff'),'utf8'));
    return print(brief(JSON.parse(fs.readFileSync(path.join(root,id,'task.json'),'utf8'))));
  }
  const state=await request('/api/state');
  if(state.name!=='TraeDesk'||state.version!==1)throw Error('该端口不是兼容的 TraeDesk 服务。');
  if(op==='status')return print({...state,tasks:state.tasks.slice(0,30)});
  if(op==='demo')return print(await request('/api/tasks',{demo:true}));
  if(op==='submit'){
    const {model,options}=taskOptions();
    if(options.length!==1||options[0]!=='--confirm'||!id)throw Error('提交任务需要路径、标题、内容和 --confirm。');
    if(model!=='smart'&&(!Array.isArray(state.models)||!state.models.includes(model)))
      throw Error('当前工作台未列出该模型，未派单。用 status 核对可选型号，旧版本工作台请重启。');
    return print(await request('/api/tasks',{project:path.resolve(id),title:rest[0],prompt:readArgument(rest[1]),model,confirm:true}));
  }
  if(op==='pause'||op==='resume')return print(await request('/api/pause',{paused:op==='pause'}));
  if(!/^TD-[0-9a-f]{12}$/.test(id||''))throw Error('请提供任务 ID。');
  if(op==='diff')return print((await request(endpoint+'/diff')).diff||'尚未发现可显示的差异。');
  if(op==='inspect'||op==='wait'){
    const timeout=Math.min(3600,Math.max(0,Number(rest[0]||60)));
    const end=Date.now()+timeout*1000;
    for(;;){
      const t=await request(endpoint);
      if(op==='inspect'||!['running','queued'].includes(t.status)||Date.now()>=end)return print(brief(t));
      await sleep(1000);
    }
  }
  if(op==='note')return print(await request(endpoint+'/note',{text:readArgument(rest[0])}));
  if(['stop','retry'].includes(op))return print(await request(endpoint+'/'+op,{}));
  if(['pass','rework','close'].includes(op))return print(await request(endpoint+'/review',{verdict:op,text:readArgument(rest[0])}));
  throw Error('未识别的命令。运行 td.cmd help 查看用法。');
}
try{await main()}catch(err){console.error(err.message);process.exitCode=1}

