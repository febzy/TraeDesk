import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawnSync,execFileSync} from 'node:child_process';
import {routeCommand,projectRule} from '../lib/command.mjs';
import {reportBlocked} from '../lib/runner.mjs';
const tool=path.join(import.meta.dirname,'..','td.mjs');
function fixture(t){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'td-command-'));
  const project=path.join(home,'项目 A');
  t.after(()=>fs.rmSync(home,{force:true,recursive:true,maxRetries:5}));
  fs.mkdirSync(project);
  execFileSync('git',['init','--quiet','--template='],{cwd:project,windowsHide:true});
  return {home,project};
}

test('升级已有接入块，只更新指定区域，保留用户规则与 BOM，拒绝重复标记',t=>{
  const {project}=fixture(t);
  const f=path.join(project,'AGENTS.md'), prefix='\uFEFF# Existing\n\n',suffix='\n原始说明\n';
  const old='<!-- TraeDesk:begin -->\n旧配置\n<!-- TraeDesk:end -->';
  fs.writeFileSync(f,prefix+old+suffix);
  const call=(input='Y\n')=>spawnSync(process.execPath,[tool,'connect',project],{encoding:'utf8',input,windowsHide:true,timeout:7000});
  assert.equal(call('N\n').status,0);assert.equal(fs.readFileSync(f,'utf8'),prefix+old+suffix);
  assert.equal(call().status,0);
  const upgraded=fs.readFileSync(f,'utf8');
  assert.ok(upgraded.startsWith(prefix)&&upgraded.endsWith(suffix));
  assert.match(upgraded,/\/trae/);assert.doesNotMatch(upgraded,/旧配置/);
  assert.equal(call().status,0);assert.equal(fs.readFileSync(f,'utf8'),upgraded);
  fs.appendFileSync(f,old);
  assert.notEqual(call().status,0);assert.equal(fs.readFileSync(f,'utf8'),upgraded+old);
});
test('只筛选本项目的真实任务，命令解析不下发任务',async t=>{
  const {project,home}=fixture(t);
  const item={id:'TD-123456789abc',status:'running',title:'A',project,updatedAt:'2026-01-01'};
  const state={name:'TraeDesk',version:1,cli:{ready:true},tasks:[{...item,project:home},{...item,demo:true},item]};
  let calls=0;
  const request=async(route,body)=>{assert.equal(route,'/api/state');assert.equal(body,undefined);calls++;return state};
  const cases=[['','status'],['：状态','status'],['规划 做一个模块','plan'],['审查','review'],['继续','continue'],['开发','spec'],['增加过滤，但先别写','plan']];
  for(const [input,action] of cases){
    const result=await routeCommand({home,project,input,request});
    assert.equal(result.action,action);assert.equal(result.dispatched,false);
    assert.equal(result.service,'online');assert.equal(result.tasks.length,1);
    if(action==='spec')assert.match(result.next,/不重复/);
  }
  assert.equal(calls,cases.length);assert.ok(projectRule(home).includes(path.join(home,'GUIDE.md')));
});
test('服务离线时按当前目录恢复任务，不将其他目录任务作为候选',async t=>{
  const {project,home}=fixture(t);
  const key='TD-123456789abc',dir=path.join(home,'data',key);
  fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'task.json'),JSON.stringify({id:key,project,status:'review',title:'Example'}));
  const result=await routeCommand({project,home,input:'继续',request:async()=>{throw Error('not connected')}});
  assert.equal(result.latest.id,key);assert.equal(result.service,'offline');
  assert.equal(result.dispatched,false);assert.match(result.next,/跟进/);
});
test('明确报告只读阻塞时识别为受阻，正常完成时不触发',()=>{
  assert.equal(reportBlocked('无法完成本任务：当前环境为只读沙箱，所有写入路径均被拦截。'),true);
  assert.equal(reportBlocked('writing is blocked by read-only sandbox; rejected by user approval settings'),true);
  assert.equal(reportBlocked('已更新只读模式的 UI，测试全部通过。'),false);
});

