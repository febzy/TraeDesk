import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {checkRepo,snapshot,changes} from './changes.mjs';
import {redact,runCLI,runDemo,reportBlocked} from './runner.mjs';
import {inspectCLI} from './cli.mjs';
import {windowsOptions} from './windows.mjs';
import {modelReader,modelKey,chooseModel} from './models.mjs';

const now=()=>new Date().toISOString();
const exists=fs.existsSync;
function write(file,value){
  const temp=file+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(temp,value,{mode:0o600});
  fs.renameSync(temp,file);
}
function read(file){return fs.readFileSync(file,'utf8')}
function expect(ok,why){if(!ok)throw Error(why)}
function field(value,max=5000,required=true){
  expect(typeof value==='string'&&value.length<=max&&!value.includes('\0')&&(!required||value.trim()),'请填写有效内容，最多 '+max+' 个字符。');
  return value.trim();
}
function overlap(a,b){
  const r=path.relative(a,b);
  return !r || (r!=='..'&&!r.startsWith('..'+path.sep)&&!path.isAbsolute(r));
}
const brief=({id,title,project,status,demo,round,createdAt,updatedAt,error,model,selectedModel,actualModel})=>({id,title,project,status,demo,round,createdAt,updatedAt,error,model,selectedModel,actualModel});
const onHold=new Set(['stopped','blocked','failed']);
const actors=new Set(['主控助手','用户']);
export class Board {
  constructor({dataDir,cliPath,demoDelay,appDir}){
    this.root=dataDir;
    this.appDir=appDir;
    this.info=inspectCLI(cliPath);
    this.cli=this.info.ready?cliPath:null;
    this.readModels=modelReader();
    this.demoDelay=demoDelay;
    this.tasks=[];
    this.pendingDiff=new Map();
    fs.mkdirSync(this.root,{recursive:true});
    this.root=fs.realpathSync(this.root);
    this.settings=path.join(this.root,'settings.json');
    this.paused=exists(this.settings)&&JSON.parse(read(this.settings)).paused;
    for(const key of fs.readdirSync(this.root)){
      if(!/^TD-[0-9a-f]{12}$/.test(key))continue;
      const src=path.join(this.root,key,'task.json');
      if(!exists(src))continue;
      const t=JSON.parse(read(src));
      expect(t.id===key,'任务记录损坏，请检查 '+src);
      if(t.status==='running'||t.status==='queued'){
        t.status='blocked';
        t.error='工作台重启后暂停了旧任务。请先核对项目文件和已有进程，再决定是否重试。';
        this.event(t,'系统','error',t.error);
      }
      this.tasks.push(t);
    }
    this.tasks.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  }
  dir(t){return path.join(this.root,t.id)}
  file(t,name){return path.join(this.dir(t),name)}
  state(){return {name:'TraeDesk',version:1,paused:this.paused,cli:this.info,...this.readModels(),tasks:this.tasks.map(brief)}}
  find(id){const t=this.tasks.find(entry=>entry.id===id);expect(t,'找不到这个任务。');return t}
  record(t){write(this.file(t,'task.json'),JSON.stringify(t))}
  event(t,actor,kind,text){
    t.updatedAt=now();
    t.events.push({time:t.updatedAt,actor,kind,text:redact(text).slice(0,3500)});
    if(t.events.length>350)t.events.splice(0,t.events.length-350);
    if(this.active?.task===t&&actor==='TRAE'){
      if(!this.flushTimer)this.flushTimer=setTimeout(()=>{this.flushTimer=null;this.record(t)},300);
    }else this.record(t);
  }
  setPause(paused){
    expect(typeof paused==='boolean','暂停状态无效。');
    this.paused=paused;write(this.settings,JSON.stringify({paused}));this.next();
  }
  ensureFree(project,current){
    expect(!this.tasks.some(t=>t!==current&&['queued','running','review'].includes(t.status)&&
      (overlap(t.project,project)||overlap(project,t.project))),'这个目录或其父子项目已有待处理的任务，请先完成审查或停止任务。');
  }
  async create(body){
    const id='TD-'+randomUUID().replaceAll('-','').slice(0,12);
    const demo=body.demo===true;
    let project,title,prompt;
    if(demo){
      title='报价筛选 · 最低有效价格';
      prompt='独立演练。过滤非数字和非正数，返回最低有效报价；空报价应返回 null。检验正常报价和空数组。第一轮预留空报价问题供审查，不调用真实 TRAE。';
      project=path.join(this.root,id,'example');
    }else{
      expect(body.confirm===true,'请确认将该项目交给 TRAE 执行。');
      expect(this.cli,this.info.message);
      title=field(body.title,140);prompt=field(body.prompt,24000);
      project=await checkRepo(field(body.project,1200));
      for(const parent of [this.appDir,this.root])expect(!overlap(project,parent)&&!overlap(parent,project),'请选择工作台目录和数据目录之外的独立业务仓库。');
      this.ensureFree(project);
    }
    const time=now(),actor=actors.has(body.actor)?body.actor:'用户';
    const t={id,title,project,status:'queued',demo,round:1,createdAt:time,updatedAt:time,error:'',prompt,events:[],report:'',notes:[],reviews:[],actor};
    if(!demo)t.model=modelKey(body.model,this.readModels());
    fs.mkdirSync(this.dir(t));
    if(demo){
      fs.mkdirSync(project);
      execFileSync('git',['init','--quiet','--template='],{cwd:project,windowsHide:true,timeout:10000});
      fs.writeFileSync(path.join(project,'price.mjs'),'export function lowest(prices) {\n  return Math.min(...prices);\n}\n');
    }
    this.event(t,demo?'系统':actor,'info',demo?'已创建本地脚本演练，使用独立 Git 仓库，不消耗会员额度。':'已下发任务 · '+title);
    this.tasks.unshift(t);
    this.next();
    return id;
  }
  act(t,action,body){
    const actor=actors.has(body.actor)?body.actor:'用户';
    if(action==='stop'){
      expect(['running','queued'].includes(t.status),'只可停止排队或执行中的任务。');
      if(this.active?.task===t){
        this.event(t,actor,'note','已请求停止，保留已有代码改动。');
        this.active.control.abort();
      }else{
        t.status='stopped';this.event(t,actor,'note','已取消排队。');
      }
    }else if(action==='retry'){
      expect(onHold.has(t.status),'该状态无法重试。');this.ensureFree(t.project,t);
      expect(t.demo||this.cli,'请先安装 TRAE CLI。');
      t.status='queued';t.error='';this.event(t,actor,'note','已重新排队。');
    }else if(action==='note'){
      expect(!['done','closed'].includes(t.status),'已结束任务不能再追加要求。');
      const text=field(body.text,4000);
      expect(t.notes.length<30,'补充要求较多，请拆分任务。');
      t.notes.push({time:now(),text});this.event(t,actor,'note','补充要求 · 下次执行时使用\n'+text);
    }else if(action==='review'){
      expect(t.status==='review','请等待任务进入待审查状态。');
      const verdict=body.verdict;
      expect(['pass','rework','close'].includes(verdict),'审查结论无效。');
      const text=field(body.text??'',8000,verdict==='rework');
      if(verdict==='rework'){
        expect(t.round<4,'已达三次返工上限，请人工核对后再做决定。');
        expect(t.demo||this.cli,'请先安装 TRAE CLI。');
        t.round++;t.status='queued';
      }else t.status=verdict==='pass'?'done':'closed';
      t.reviews.push({time:now(),actor,verdict,text});
      this.event(t,actor,verdict==='pass'?'success':'note',(verdict==='pass'?'审查通过':verdict==='close'?'未通过，已结束':'要求返工')+(text?'\n'+text:''));
    }else throw Error('操作不存在。');
    this.next();
  }
  async diff(t){
    const saved=this.file(t,'changes.diff');
    if(t.status!=='running'&&exists(saved))return read(saved);
    if(!exists(this.file(t,'baseline.json')))return '';
    if(!this.pendingDiff.has(t.id)){
      const p=changes(t.project,this.dir(t)).then(redact).finally(()=>this.pendingDiff.delete(t.id));
      this.pendingDiff.set(t.id,p);
    }
    return this.pendingDiff.get(t.id);
  }
  next(){
    if(this.paused||this.active||this.closing)return;
    const t=this.tasks.findLast(task=>task.status==='queued');
    if(!t)return;
    const control=new AbortController();
    this.active={task:t,control};
    this.active.job=this.run(t,control.signal).catch(error=>{
      t.status='failed';t.error=redact(error.message);console.error('任务存储错误',t.error);
    }).finally(()=>{this.active=null;this.next()});
  }
  async run(t,signal){
    t.status='running';t.report='';t.error='';
    delete t.actualModel;delete t.selectedModel;delete t.session;
    const dir=this.dir(t);
    const emit=(...args)=>this.event(t,...args);
    let bytes=0;
    const log=(source,line)=>{
      if(bytes>=12*1024*1024)return;
      const entry=JSON.stringify({time:now(),round:t.round,source,line:redact(line).slice(0,64000)})+'\n';
      bytes+=Buffer.byteLength(entry);
      fs.appendFileSync(this.file(t,'events.jsonl'),entry);
      if(bytes>=12*1024*1024)emit('系统','note','本次日志已达到 12 MiB 上限，后续仅显示最近事件。');
    };
    const timer=setTimeout(()=>{this.active?.control.abort(Error('本轮执行已超过 60 分钟。'))},3600000);
    try{
      emit('系统','info','第 '+t.round+' 轮 · 正在检查仓库和变更基线');
      const root=await checkRepo(t.project);
      expect(!path.relative(t.project,root),'工作目录发生了变化，已停止。');
      signal.throwIfAborted();
      if(!exists(this.file(t,'baseline.json')))emit('系统','info',await snapshot(t.project,dir)||'已建立变更基线。');
      signal.throwIfAborted();
      let windowsArgs=[];
      if(!t.demo&&process.platform==='win32'){
        emit('系统','info','正在检查 TRAE 的 Windows 沙箱，尚未派单');
        try{
          windowsArgs=await windowsOptions(this.cli,t.project,{signal,notify:msg=>emit('系统','info',msg)});
        }catch(err){
          signal.throwIfAborted();
          t.status='blocked';t.error=redact(err.message).slice(0,600);
          emit('系统','error',t.error);
          return;
        }
      }
      signal.throwIfAborted();
      if(!t.demo){
        let selection;
        try{selection=chooseModel(t,this.readModels())}
        catch(err){
          t.status='blocked';t.error=redact(err.message);
          emit('系统','error',t.error);return;
        }
        t.model??='smart';t.selectedModel=selection.name;
        emit('系统','info',selection.reason+' · 请求模型 '+selection.name);
      }
      emit('系统','info',t.demo?'开始运行本地演练脚本':'启动 TRAE CLI · 请求工作区写入权限');
      const report=await (t.demo?runDemo:runCLI)({cli:this.cli,task:t,dir,signal,log,emit,demoDelay:this.demoDelay,windowsArgs});
      signal.throwIfAborted();
      t.report=redact(report).slice(0,40000);
      write(this.file(t,'round-'+t.round+'.md'),t.report);
      emit('系统','info','正在核对本轮结束时的代码差异');
      const diff=redact(await changes(t.project,dir));
      write(this.file(t,'changes.diff'),diff);write(this.file(t,'round-'+t.round+'.diff'),diff);
      signal.throwIfAborted();
      if(!t.demo&&reportBlocked(t.report)){
        t.status='blocked';
        t.error='TRAE 报告受只读或审批限制，未进入验收。请核对报告和实际差异，确认此项目的权限后再重试。';
        emit('系统','error',t.error);
        return;
      }
      t.status='review';emit('系统','success','已提交简报与差异，等待独立审查。');
    }catch(err){
      try{if(exists(this.file(t,'baseline.json')))write(this.file(t,'changes.diff'),redact(await changes(t.project,dir)))}catch{}
      const timedOut=signal.aborted&&signal.reason?.name!=='AbortError';
      t.status=signal.aborted&&!timedOut?'stopped':'failed';
      t.error=t.status==='stopped'?'':redact((timedOut?signal.reason:err).message).slice(0,1600);
      emit('系统',t.error?'error':'note',t.error||'执行已停止，已写入的文件保留在原目录。');
    }finally{
      clearTimeout(timer);clearTimeout(this.flushTimer);this.flushTimer=null;
    }
  }
  async close(){
    this.closing=true;
    if(this.active){this.active.control.abort();await this.active.job}
  }
}

