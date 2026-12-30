import fs from 'node:fs';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {spawn,execFile} from 'node:child_process';
import {createInterface} from 'node:readline';
import {promisify} from 'node:util';
import {cliEnv} from './cli.mjs';

const exec=promisify(execFile);
const restricted=['-c','windows.sandbox="unelevated"'];
export function selectSandbox({status,mode,policy,profile}){
  if(policy==='read-only'||profile===':read-only')throw Error('项目或用户配置明确要求只读，未发出任务。请在 TRAE 中核对 /permissions 和 /status。');
  if(status==='ready')return [];
  if(status==='notConfigured'&&!mode&&(!profile||profile===':workspace'))return [...restricted];
  if(status==='updateRequired')throw Error('TRAE 的 Windows 沙箱需要更新。请在官方 CLI 中完成设置后再试。');
  throw Error('无法确认 TRAE Windows 沙箱可用，保留现有权限。请先在目标项目中检查 /status 和 /permissions。');
}

// Read only the readiness enum and permission-related fields. Never start a thread,
// request setup, grant permissions, or write the user's TRAE configuration.
export async function readiness(cli,cwd,{args=[],signal,env=cliEnv()}={}){
  signal?.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const p=spawn(cli,['app-server','--stdio',...args],{cwd,env,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']});
    let done=false,status,answer,problem='';
    const timer=setTimeout(()=>finish(Error('TRAE 权限检查超时。请在已登录的 Windows 用户会话中检查 /status。')),18000);
    const abort=()=>finish(signal.reason||Error('检查已停止'));
    signal?.addEventListener('abort',abort,{once:true});
    function finish(error) {
      if(done)return;
      done=true;
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      if(p.exitCode===null&&p.signalCode===null)p.kill();
      if(error)reject(error);else resolve(answer);
    }
    p.on('error',()=>finish(Error('无法启动 TRAE CLI 进行 Windows 权限检查。')));
    p.on('close',()=>finish(answer?undefined:Error(problem||'TRAE 未返回 Windows 沙箱状态。请在官方 CLI 中检查 /status。')));
    p.stdin.on('error',()=>{});
    p.stderr.on('data',chunk=>{
      if(/拒绝访问|os error 5|permission denied/i.test(chunk.toString()))problem='当前进程不能访问 TRAE 运行目录（Windows 错误 5）。请使用登录 CLI 的普通 Windows 账户直接启动。';
    });
    function send(id,method,params){p.stdin.write(JSON.stringify({id,method,params})+'\n')}
    createInterface({input:p.stdout,crlfDelay:Infinity}).on('line',line=>{
      if(done||answer)return;
      let event;try{event=JSON.parse(line)}catch{return}
      if(event.error&&event.id!=null){finish(Error('CLI 权限检查请求失败（'+event.error.code+'）。请核对版本和 /status。'));return}
      if(event.id===1){send(undefined,'initialized',{});send(2,'windowsSandbox/readiness',null)}
      if(event.id===2){
        status=event.result?.status;
        send(3,'config/read',{cwd,includeLayers:false});
      }
      if(event.id===3){
        const conf=event.result?.config;
        if(!conf||!status){finish(Error('TRAE 未能确认 Windows 权限配置。'));return}
        answer={status,mode:conf.windows?.sandbox??null,policy:conf.sandbox_mode??null,profile:conf.default_permissions??null};
        p.stdin.end();
      }
    });
    send(1,'initialize',{clientInfo:{name:'traedesk_check',title:'TraeDesk Check',version:'1.0.0'},capabilities:{experimentalApi:true}});
  });
}
export async function windowsOptions(cli,cwd,{signal,env=cliEnv(),read=readiness,notify=()=>{}}={}){
  const cfg=await read(cli,cwd,{signal,env});
  notify('Windows 沙箱状态 '+cfg.status);
  const options=selectSandbox(cfg);
  if(options.length){
    const applied=await read(cli,cwd,{signal,env,args:options});
    if(applied.status!=='ready'||applied.mode!=='unelevated')throw Error('非管理员沙箱未就绪，已停止。请在 TRAE 中检查 /permissions。');
    selectSandbox(applied);
    notify('本次调用使用非管理员沙箱，状态 ready。保留工作区写入和原有审批策略。');
  }
  return options;
}

// Run only in the dedicated empty test repository. No model call is made here.
export async function probeWrite(cli,cwd,args,{execute=exec,signal}={}){
  const marker=randomBytes(12).toString('hex');
  const name='traedesk-probe-'+marker+'.txt';
  const file=path.join(cwd,name);
  if(fs.existsSync(file))throw Error('测试文件已存在，未写入。');
  const ps=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const script="$ErrorActionPreference='Stop'; [IO.File]::WriteAllText([IO.Path]::Combine([Environment]::CurrentDirectory, '"+name+"'),'"+marker+"')";
  try{
    await execute(cli,['sandbox','windows','--cd',cwd,'--permission-profile',':workspace','--include-managed-config',...args,'--',ps,'-NoProfile','-NonInteractive','-Command',script],
      {cwd,env:cliEnv(),signal,timeout:30000,maxBuffer:128000,windowsHide:true,shell:false});
  }catch(err){
    const details=String(err.stderr||'')+String(err.stdout||'');
    if(/CreateDesktopW failed:\s*5/i.test(details))throw Error('Windows 无法创建隔离桌面（CreateDesktopW 5）。请在正常登录的桌面会话启动测试，无需管理员权限。');
    if(/denied|拒绝访问|os error 5/i.test(details))throw Error('Windows 沙箱写入检查被拒绝。请在目标目录的 TRAE 交互终端核对 /permissions。');
    if(err.killed)throw Error('Windows 沙箱写入检查超时，未调用模型。');
    throw Error('Windows 沙箱文件检查失败，未调用模型。请检查该版本对 sandbox windows 的支持。');
  }
  const info=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!info?.isFile()||info.nlink!==1||info.size!==marker.length||fs.readFileSync(file,'utf8')!==marker)throw Error('未验证到沙箱测试文件，已停止派单。');
  fs.unlinkSync(file);
}

