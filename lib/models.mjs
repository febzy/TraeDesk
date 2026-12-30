import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const valid=/^[a-zA-Z0-9][\w.+:-]{0,119}$/;
const fallback=()=>({models:['Auto'],unconfirmedModels:[]});

// Project files and prompts cannot add identifiers to the CLI allowlist.
// Read only the CLI's model catalogue. Never send the raw cache to the browser.
export function catalogue(data){
  const models=new Set(),unconfirmedModels=new Set();
  for(const m of Array.isArray(data?.models)?data.models:[]){
    const name=m?.slug;
    if(typeof name!=='string'||!valid.test(name)||name==='smart'||m.visibility!=='list'||m.supported_in_api===false)continue;
    const assessment=m.business_metadata?.access?.assessment?.type;
    if(name!=='Auto'&&assessment&&assessment!=='allowed'&&assessment!=='unknown')continue;
    models.add(name);
    if(name!=='Auto'&&assessment!=='allowed')unconfirmedModels.add(name);
  }
  return models.size?{models:[...models],unconfirmedModels:[...unconfirmedModels]}:fallback();
}

export function modelReader(home=process.env.TRAECLI_HOME||path.join(process.env.TRAE_HOME||path.join(os.homedir(),'.trae'),'cli')){
  const file=path.join(home,'models_cache.json');
  let stamp,cached;
  return ()=>{
    try{
      if(!path.isAbsolute(home)||home.startsWith('\\\\')||home.startsWith('//'))return fallback();
      const stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.size>12*1024*1024)return fallback();
      const current=stat.mtimeMs+'-'+stat.size+'-'+stat.ino;
      if(cached&&stamp===current)return cached;
      cached=catalogue(JSON.parse(fs.readFileSync(file,'utf8')));
      stamp=current;
      return cached;
    }catch{return fallback()}
  };
}

export function modelKey(value,{models}){
  if(value===undefined||value==='smart')return 'smart';
  if(typeof value!=='string'||!valid.test(value)||!models.includes(value))
    throw Error('指定模型不在本机 TRAE 的模型列表中。请在 TRAE 用 /model 刷新后重新选择。');
  return value;
}

export function chooseModel(task,list){
  const key=modelKey(task.model,list);
  if(key!=='smart')return {name:key,reason:list.unconfirmedModels.includes(key)?'手动指定，账号权限待确认':'手动指定'};
  const text=[task.title,task.prompt,...(task.notes||[]).map(n=>n.text),...(task.reviews||[]).filter(n=>n.verdict==='rework').map(n=>n.text)].join('\n');
  const complex=task.round>=3||text.length>2600||/重构|跨模块|跨进程|多模块|并发|多线程|线程安全|死锁|竞态|内存泄漏|性能瓶颈|架构设计|数据库迁移|事务一致性|运动控制|机械臂|路径规划|点云配准|\b(refactor\w*|concurren\w*|deadlock|multithread\w*|race condition|memory leak|schema migration)\b/i.test(text);
  const flash=['GLM-5.3-Flash','GLM-3-Flash','GLM-5.3-FlashX'];
  const full=['GLM-5.4','GLM-4','GLM-5.3'];
  const order=complex?[...full,...flash]:[...flash,...full];
  const name=order.find(n=>list.models.includes(n)&&!list.unconfirmedModels.includes(n));
  if(name)return {name,reason:complex?'复杂任务或多次返工':'常规任务'};
  if(list.models.includes('Auto'))return {name:'Auto',reason:'未找到已确认可用的首选 GLM，使用 TRAE 自动选择'};
  throw Error('当前没有已确认可用的首选模型，请在 TRAE 刷新模型列表或手动选择。');
}

