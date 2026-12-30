import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {selectSandbox,windowsOptions,probeWrite} from '../lib/windows.mjs';

const scoped=['-c','windows.sandbox="unelevated"'];
test('已有沙箱不更改，明确只读、需更新和未知状态不派单',()=>{
  for(const mode of ['elevated','unelevated'])assert.deepEqual(selectSandbox({status:'ready',mode}),[]);
  for(const cfg of [
    {status:'notConfigured',policy:'read-only'},
    {status:'ready',profile:':read-only'},
    {status:'notConfigured',mode:'elevated'},
    {status:'notConfigured',profile:'enterprise'},
    {status:'updateRequired'}, {status:'unknown'}
  ])assert.throws(()=>selectSandbox(cfg));
});

test('只有未配置时才临时指定非管理员沙箱，复核生效后才返回参数',async()=>{
  const calls=[], messages=[];
  const read=async(bin,dir,opts)=>{
    calls.push(opts.args);
    assert.equal(bin,'traex.exe');assert.equal(dir,'project');
    return opts.args?{status:'ready',mode:'unelevated'}:{status:'notConfigured',policy:null};
  };
  assert.deepEqual(await windowsOptions('traex.exe','project',{read,notify:m=>messages.push(m)}),scoped);
  assert.deepEqual(calls,[undefined,scoped]);assert.equal(messages.length,2);
  for(const result of [{status:'notConfigured'},{status:'ready',mode:null},{status:'ready',mode:'unelevated',policy:'read-only'}]){
    const again=async(bin,dir,opts)=>opts.args?result:{status:'notConfigured'};
    await assert.rejects(windowsOptions('traex.exe','project',{read:again}),/未就绪|只读/);
  }
});

function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'td-sandbox-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
  fs.writeFileSync(path.join(root,'untouched.txt'),'keep');
  return root;
}
test('仅用受限 Windows 沙箱校验随机标记，成功后清理探针，不修改其他文件',async t=>{
  const cwd=fixture(t);
  const execute=async(bin,args,opts)=>{
    assert.equal(opts.cwd,cwd);assert.equal(opts.shell,false);
    assert.deepEqual(args.slice(0,10),['sandbox','windows','--cd',cwd,'--permission-profile',':workspace','--include-managed-config',...scoped,'--']);
    const [,file,marker]=args.at(-1).match(/'(traedesk-probe-([a-f0-9]{24})\.txt)'/);
    fs.writeFileSync(path.join(cwd,file),marker);
  };
  await probeWrite('traex.exe',cwd,scoped,{execute});
  assert.deepEqual(fs.readdirSync(cwd),['untouched.txt']);
  assert.equal(fs.readFileSync(path.join(cwd,'untouched.txt'),'utf8'),'keep');
});

test('即使退出码正常，缺文件也停下；隔离桌面不可用或拒绝访问给出具体提示',async t=>{
  const cwd=fixture(t);
  await assert.rejects(probeWrite('traex.exe',cwd,[],{execute:async()=>{}}),/未验证到/);
  for(const [stderr,pattern] of [['CreateDesktopW failed: 5',/隔离桌面/],['os error 5',/被拒绝/],['secret-output',/未调用模型/]]){
    const execute=async()=>{throw Object.assign(Error('failed'),{stderr})};
    await assert.rejects(probeWrite('traex.exe',cwd,[],{execute}),err=>pattern.test(err.message)&&!err.message.includes('secret-output'));
  }
});

