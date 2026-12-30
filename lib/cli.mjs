import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync} from 'node:child_process';

export function cliEnv(){
  const env={...process.env};
  for(const k of Object.keys(env))if(/^TRAEDESK_|^OPENAI_API_KEY$|^CODEX_|^GIT_/i.test(k))delete env[k];
  return env;
}

function isFile(file) {
  try{return fs.statSync(file).isFile()}catch{return false}
}
function local(file) {
  return typeof file==='string' && path.isAbsolute(file) && !file.startsWith('\\\\') && !file.startsWith('//');
}

// The official Windows alias traecli.cmd delegates to the binary beside it.
// Execute the binary itself, with no cmd.exe interpolation or re-parsing.
export function locateCLI({home=os.homedir(),env=process.env,windows=process.platform==='win32'}={}){
  const paths=(env.PATH||'').split(path.delimiter).map(d=>d.replace(/^"|"$/g,'')).filter(local);
  const bins=windows?[env.LOCALAPPDATA,path.join(home,'AppData','Local')].filter(local)
    .flatMap(d=>[path.join(d,'Programs','TraeCLI','bin'),path.join(d,'TraeCLI','current')]):[];
  const dirs=[...new Set([...bins,...paths,...['.local/bin','.trae/bin','.trae/cli/bin','.trae-cn/bin'].map(d=>path.join(home,d))])];
  if(local(env.TRAEDESK_CLI)&&isFile(env.TRAEDESK_CLI)&&(!windows||/\.exe$/i.test(env.TRAEDESK_CLI)))return env.TRAEDESK_CLI;
  for(const dir of dirs){
    const binary=path.join(dir,windows?'traecli.exe':'traecli');
    if(isFile(binary))return binary;
    if(!windows)continue;
    const sidecar=path.join(dir,'traex.exe');
    if(!isFile(sidecar))continue;
    const alias=path.join(dir,'traecli.cmd');
    if(bins.includes(dir))return sidecar;
    try{
      if(fs.statSync(alias).size<1024&&/^\s*(?:@echo off\s+)?@?"?%~dp0traex\.exe"?\s+%\*\s*$/i.test(fs.readFileSync(alias,'utf8')))return sidecar;
    }catch{}
  }
  return null;
}

// Only persist derived, non-sensitive status. Never capture raw auth responses.
export function inspectCLI(file,{exec=spawnSync}={}){
  const status={ready:false,path:file||'',version:'',login:'unknown',message:''};
  if(!file)return {...status,message:'未找到 TRAE CLI。请打开 Setup-TRAE.cmd 查看安装说明。'};
  const run=args=>exec(file,args,{windowsHide:true,encoding:'utf8',timeout:7000,maxBuffer:1024*1024,shell:false,stdio:['ignore','pipe','pipe']});
  const ver=run(['--version']);
  if(ver.status!==0)return {...status,message:'无法运行 TRAE CLI。请核对程序位置和执行权限。'};
  status.version=String(ver.stdout||'').match(/\b\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0]||'';
  const usage=run(['exec','--help']);
  if(usage.status!==0||!['--json','--sandbox','--output-last-message'].every(x=>usage.stdout?.includes(x))){
    return {...status,message:'当前 CLI 不支持所需的自动执行选项，请核对版本。'};
  }
  const login=run(['login','status']);
  const msg=(login.stdout||'')+'\n'+(login.stderr||'');
  if(login.status===0&&!/未登录|没有本地|not logged in/i.test(msg))status.login='saved';
  else if(/没有本地|未登录|not logged in|no local.*login/i.test(msg))status.login='missing';
  status.ready=status.login!=='missing';
  status.message=status.login==='saved'?'本地已保存 TRAE 登录。模型连通性以真实任务结果为准。':
    status.login==='missing'?'未检测到本地登录。请运行 Setup-TRAE.cmd 完成登录后重启。':'已识别 CLI，暂时无法确认登录状态。';
  return status;
}

