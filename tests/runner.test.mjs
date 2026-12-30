import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {runCLI,decode,redact} from '../lib/runner.mjs';
function temp(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'td-runner-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
  return root;
}
test('脚本替身核对 CLI 参数、标准输入、分段事件与最终简报，不调用 TRAE',async t=>{
  const root=temp(t),events=[],raw=[];
  const task={id:'TD-0123456789ab',title:'试验任务',project:root,prompt:'按要求实现 & "保留引号"',round:2,notes:[{text:'额外说明'}],reviews:[{verdict:'rework',text:'修正边界'}]};
  const fake=[
    "const fs=require('node:fs');const input=fs.readFileSync(0,'utf8');",
    "if(!input.includes('额外说明')||!input.includes('修正边界')||!input.includes('按要求实现'))process.exit(5);",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'abc'}));",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'model_reroute',from_model:'GLM-5.3-Flash',to_model:'example-test'}}));",
    "process.stdout.write('{\"type\":\"item.com');",
    "console.log('pleted\",\"item\":{\"type\":\"command_execution\",\"command\":\"node --test\",\"exit_code\":0}}');",
    "fs.writeFileSync(process.argv[1],'已完成：测试通过');console.log(JSON.stringify({type:'turn.completed'}))"
  ].join('\n');
  task.selectedModel='GLM-5.3-Flash';
  const report=await runCLI({task,dir:root,cli:'traecli.exe',signal:new AbortController().signal,emit:(...a)=>events.push(a),log:(...a)=>raw.push(a),
    windowsArgs:['-c','windows.sandbox="unelevated"'],
    spawnTool:(bin,args,opts)=>{
      assert.equal(bin,'traecli.exe');assert.equal(opts.shell,false);
      assert.deepEqual(args.slice(0,5),['exec','--json','--sandbox','workspace-write','-o']);
      assert.deepEqual(args.slice(6),['-c','windows.sandbox="unelevated"','--model','GLM-5.3-Flash','-']);
      return spawn(process.execPath,['-e',fake,args[5]],opts);
    }});
  assert.equal(report,'已完成：测试通过');assert.equal(task.session,'abc');
  assert.equal(task.actualModel,'example-test');
  assert.equal(raw.length,4);assert.match(events[2][2],/node --test/);
});
test('无简报或非零退出码都不能误报成功',async t=>{
  const dir=temp(t);
  for(const code of [0,7]){
    await assert.rejects(runCLI({cli:'traecli.exe',dir,task:{project:dir,notes:[],reviews:[],round:1},signal:new AbortController().signal,emit(){},log(){},
      spawnTool:(bin,args,opts)=>spawn(process.execPath,['-e','process.exit('+code+')'],opts)}),code?/退出码 7/:/未返回/);
  }
  assert.equal(decode('{"type":"item.completed","item":{"type":"reasoning"}}'),null);
  assert.equal(decode('{"type":"turn.failed","error":{"message":"network"}}').fatal,true);
  assert.ok(!redact('Authorization: Bearer ExampleToken123').includes('ExampleToken123'));
});
test('接入空目录、重入和导入文件准备不重复写规则，不发送模型请求',t=>{
  const root=temp(t),project=path.join(root,'新建项目 one');
  const client=path.join(import.meta.dirname,'..','td.mjs');
  fs.mkdirSync(project);
  function cmd(args,input='Y\n'){
    const res=spawnSync(process.execPath,[client,...args],{input,encoding:'utf8',windowsHide:true,timeout:8000});
    assert.equal(res.status,0,res.stderr);return res.stdout;
  }
  cmd(['connect',project],'N\n');assert.deepEqual(fs.readdirSync(project),[]);
  cmd(['connect',project]);cmd(['connect',project]);
  const read=()=>fs.readFileSync(path.join(project,'AGENTS.md'),'utf8');
  assert.equal(read().split('<!-- TraeDesk:begin -->').length,2);
  fs.writeFileSync(path.join(project,'AGENTS.md'),'# 原始规则\n');
  cmd(['connect',project]);assert.ok(read().startsWith('# 原始规则\n'));
  const file=path.join(root,'新任务.json');
  cmd(['prepare',project,'验证','-',file],'编写一个函数');
  const body=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(body.format,'TraeDesk/1');assert.equal(body.prompt,'编写一个函数');
  assert.equal(body.confirm,undefined);
});

