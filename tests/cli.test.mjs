import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {locateCLI,inspectCLI} from '../lib/cli.mjs';
import {runCLI} from '../lib/runner.mjs';
import {verifyResult} from '../live-check.mjs';

function temporary(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'td-cli-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
  return dir;
}
test('自动识别国内版 Windows 安装目录，不依赖父进程的 PATH',t=>{
  const home=temporary(t);
  const dir=path.join(home,'AppData','Local','Programs','TraeCLI','bin');
  const alias=path.join(dir,'traecli.cmd'),exe=path.join(dir,'traex.exe');
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(alias,'@echo off\r\n"%~dp0traex.exe" %*\r\n');
  const opts={env:{PATH:'',LOCALAPPDATA:path.join(home,'different')},home,windows:true};
  assert.equal(locateCLI(opts),null);
  fs.writeFileSync(exe,'');
  assert.equal(locateCLI(opts),exe);
  assert.equal(locateCLI({env:{PATH:dir},home:path.join(home,'other'),windows:true}),exe);
  fs.writeFileSync(alias,'echo unsupported alias');
  assert.equal(locateCLI({env:{PATH:dir},home:path.join(home,'other'),windows:true}),null);
});
test('独立解析登录、版本、必需选项，不公开账号字段',()=>{
  const fake=(status,msg)=>((exe,args)=>args[0]==='--version'?{status:0,stdout:'traecli 0.226.0\ninstallation: public'}:
    args[0]==='exec'?{status:0,stdout:'--sandbox --output-last-message --json'}:{status,stderr:msg});
  const info=inspectCLI('traex.exe',{exec:fake(0,'已保存 TRAE 登录。 private@example.invalid')});
  assert.equal(info.ready,true);assert.equal(info.version,'0.226.0');assert.equal(info.login,'saved');
  assert.ok(!JSON.stringify(info).includes('private'));
  assert.equal(inspectCLI('traex.exe',{exec:fake(1,'没有本地 TRAE 登录。')}).ready,false);
  assert.equal(inspectCLI('traex.exe',{exec:()=>({status:0,stdout:'old'})}).ready,false);
  assert.equal(inspectCLI(null).ready,false);
});
test('简报文件为空时回退到最后回复，失败时清除本轮临时文件',async t=>{
  const dir=temporary(t);
  for(const code of [0,1]){
    const promise=runCLI({dir,cli:'traex.exe',task:{title:'test',project:dir,round:1,notes:[],reviews:[]},signal:new AbortController().signal,
      emit(){},log(){},spawnTool:(exe,args,opts)=>{
        fs.writeFileSync(args[5],code?'failed report':' ');
        return spawn(process.execPath,['-e',"console.log(JSON.stringify({type:'item.completed',item:{type:'assistant_message',message:'ok'}}));process.exitCode="+code],opts);
      }});
    if(code)await assert.rejects(promise,/退出码/);
    else assert.equal(await promise,'ok');
    assert.deepEqual(fs.readdirSync(dir),[]);
  }
});
test('联调检查必须读到任务规定的真实文件、对应轮次和差异',t=>{
  const dir=temporary(t),file=path.join(dir,'result.json'),marker='f2d930',diff='result.json '+marker;
  fs.writeFileSync(file,JSON.stringify({marker,round:1}));
  verifyResult(dir,marker,1,diff);
  assert.throws(()=>verifyResult(dir,marker,2,diff));
  fs.writeFileSync(file,JSON.stringify({marker,round:2,verified:true}));
  assert.throws(()=>verifyResult(dir,marker,2,''));
  assert.throws(()=>verifyResult(dir,'other',2,diff));
  verifyResult(dir,marker,2,diff);
});

