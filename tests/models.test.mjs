import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {catalogue,chooseModel,modelKey,modelReader} from '../lib/models.mjs';

function model(slug,type='allowed'){
  return {slug,visibility:'list',supported_in_api:true,business_metadata:{access:{assessment:{type}}},description:'do not export'};
}
const sample=[model('GLM-5.3-Flash'),model('GLM-5.4','unknown'),model('GLM-5.3'),model('Auto')];
const list=catalogue({models:sample});

test('常规任务选 Flash，复杂任务避开未确认型号，权限确认后自动启用 5.4',()=>{
  const choose=(params,l=list)=>chooseModel(params,l).name;
  assert.equal(choose({title:'修复输入校验',round:1}),'GLM-5.3-Flash');
  assert.equal(choose({title:'跨模块重构'}),'GLM-5.3');
  assert.equal(choose({title:'小改动',notes:[{text:'还要修复多线程死锁'}]}),'GLM-5.3');
  assert.equal(choose({round:3}),'GLM-5.3');
  assert.equal(choose({round:1,title:'修复竞态'},catalogue({models:[model('GLM-5.4'),model('GLM-5.3')]})),'GLM-5.4');
  assert.equal(choose({title:'重构',model:'GLM-5.3-Flash'}),'GLM-5.3-Flash');
  assert.equal(choose({title:'日常功能',model:'Auto'}),'Auto');
  assert.match(chooseModel({model:'GLM-5.4'},list).reason,/待确认/);
});
test('显式选择必须与可见的 CLI 列表一致，未列出或参数注入均拒绝',()=>{
  const c=catalogue({models:[...sample,model('no-access','denied'),{...model('hidden'),visibility:'hide'},
    {...model('disabled'),supported_in_api:false},model('--bad'),model('bad arg')]});
  assert.deepEqual(c,list);
  assert.equal(modelKey(undefined,c),'smart');
  for(const invalid of ['GLM-4','GLM-3-Flash','--bad','bad arg','hidden','disabled','no-access','',42,null]){
    assert.throws(()=>modelKey(invalid,c),/指定模型/);
  }
  assert.throws(()=>chooseModel({model:'GLM-5.3'},catalogue({})),/指定模型/);
  assert.throws(()=>chooseModel({},catalogue({models:[model('GLM-5.4','unknown')]})),/没有已确认/);
});
test('只返回型号和待确认名单，目录不存在或模型缓存损坏时可使用 Auto，文件更新后再读取',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'td-models-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  const file=path.join(dir,'models_cache.json');
  const read=modelReader(dir);
  assert.equal(chooseModel({},read()).name,'Auto');
  fs.writeFileSync(file,'{invalid');assert.deepEqual(read().models,['Auto']);
  fs.writeFileSync(file,JSON.stringify({models:sample,other:'private'}));
  assert.deepEqual(read(),{models:['GLM-5.3-Flash','GLM-5.4','GLM-5.3','Auto'],unconfirmedModels:['GLM-5.4']});
  fs.writeFileSync(file,JSON.stringify({models:[model('GLM-5.4'),model('Auto')]}));
  assert.equal(chooseModel({title:'多线程'},read()).name,'GLM-5.4');
});

