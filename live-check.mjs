import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {startServer} from './server.mjs';
import {windowsOptions,probeWrite} from './lib/windows.mjs';
import {pathToFileURL} from 'node:url';

export function verifyResult(root,token,round,diff){
  const names=fs.readdirSync(root).filter(n=>n!=='.git');
  if(!names.includes('result.json'))throw Error('TRAE 未写出 result.json，不能通过。请查看执行记录中的写入结果和权限提示。');
  if(names.length!==1)throw Error('测试目录出现额外文件，请在差异面板检查。');
  const file=path.join(root,'result.json'),stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.nlink!==1||stat.size>1024)throw Error('测试文件类型或大小异常。');
  const expected=round===1?{marker:token,round:1}:{marker:token,round:2,verified:true};
  const got=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  if(!got||Object.keys(got).length!==Object.keys(expected).length||Object.entries(expected).some(([k,v])=>got[k]!==v))
    throw Error('文件的标识或轮次与本次测试不一致。');
  if(!diff.includes('result.json')||!diff.includes(token))throw Error('差异中缺少预期的文件或标识。');
}

async function main(){
  const marker=randomBytes(6).toString('hex');
  const resultDir=path.join(import.meta.dirname,'checks',marker);
  const server=await startServer({port:0,dataDir:resultDir});
  let id,phase='开始',closed=false;
  const receipt={marker,status:'started',rounds:[]};
  function update(status,message=''){
    receipt.status=status;receipt.message=message;receipt.time=new Date().toISOString();
    fs.writeFileSync(path.join(resultDir,'check.json'),JSON.stringify(receipt,null,2));
  }
  const close=async()=>{if(!closed){closed=true;await server.close()}};
  process.once('SIGINT',()=>{update('stopped','用户停止');close().finally(()=>process.exit(130))});
  async function api(route,data){
    const r=await fetch(server.url+route,{redirect:'error',signal:AbortSignal.timeout(30000),
      ...(data?{method:'POST',headers:{'Content-Type':'application/json','X-TraeDesk':'1'},body:JSON.stringify(data)}:{})});
    const body=await r.json();if(!r.ok)throw Error(body.error);return body;
  }
  try{
    const state=await api('/api/state');
    receipt.version=state.cli.version;receipt.login=state.cli.login;
    console.log('TRAE CLI',receipt.version,'\n'+state.cli.message);
    if(!state.cli.ready||state.cli.login!=='saved')throw Error('请先运行 Setup-TRAE.cmd 核实登录状态。');
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'TraeDesk-check-'));
    execFileSync('git',['init','--quiet','--template='],{cwd:root,windowsHide:true});
    receipt.project=root;
    console.log('独立测试仓库  '+root+'\n检查记录  '+resultDir);
    if(process.platform==='win32'){
      phase='Windows 沙箱预检';
      receipt.sandbox={states:[],write:'pending'};
      update('running',phase);
      const options=await windowsOptions(state.cli.path,root,{notify:msg=>{
        console.log(msg);receipt.sandbox.states.push(msg);update('running',phase);
      }});
      await probeWrite(state.cli.path,root,options);
      receipt.sandbox.write='verified';
      console.log('已在独立仓库验证沙箱写入并清理测试文件。');
      update('running',phase);
    }
    phase='派单';
    const task=await api('/api/tasks',{confirm:true,title:'TRAE 实机联调 · 两轮文件校验',project:root,
      prompt:'仅做独立联通性测试。只在当前目录创建 result.json，首次内容严格为 '+JSON.stringify({marker,round:1})+'。如果收到后续返工要求，按最新意见替换内容。只写这一个文件，不创建其他文件，不装依赖，不提交，读回核实后用一句话报告。'});
    id=task.id;receipt.id=id;
    const route='/api/tasks/'+id;
    console.log('监控地址  '+server.url+'\n执行中请保持窗口打开，按 Ctrl+C 可停止。');
    if(process.argv.includes('--open')) {
      const p=spawn('explorer.exe',[server.url],{windowsHide:true,stdio:'ignore',detached:true});
      p.on('error',()=>{});p.unref();
    }
    for(let round=1;round<=2;round++){
      phase='第 '+round+' 轮';update('running',phase);
      const deadline=Date.now()+180000;
      let seen='';
      let completed;
      while(true){
        const data=await api(route);
        if(data.updatedAt!==seen){seen=data.updatedAt;console.log(phase+'  '+data.status+'  事件 '+data.events.length)}
        if(data.status==='review'){completed=data;break}
        if(!['running','queued'].includes(data.status))throw Error(data.error||data.status);
        if(Date.now()>deadline){await api(route+'/stop',{});throw Error('超过 180 秒，已请求停止。')}
        await delay(900);
      }
      const diff=(await api(route+'/diff')).diff;
      verifyResult(root,marker,round,diff);
      receipt.rounds.push({round,verified:true,requestedModel:completed.selectedModel,reroutedTo:completed.actualModel});
      console.log(phase+' 的实际文件及差异已核对。');
      if(round===1)await api(route+'/review',{verdict:'rework',text:'自动化测试的第二阶段。保留原 marker，在现有 result.json 中把 round 改为数字 2，新增 verified 布尔值 true。最终只保留这三个字段。'});
      else await api(route+'/review',{verdict:'pass',text:'联调程序已核对两轮 JSON 的随机标识、字段类型、轮次和文件差异。'});
    }
    if((await api(route)).status!=='done')throw Error('任务未完成验收。');
    update('passed','两轮真实 CLI 文件检查及验收成功。');
    console.log('通过。两轮真实 CLI 写入、差异、退回和验收均已验证。');
  }catch(err){
    update('failed',phase+' · '+err.message.slice(0,600));
    console.error(receipt.message);process.exitCode=1;
  }finally{
    console.log('结果文件  '+path.join(resultDir,'check.json'));
    if(process.argv.includes('--open')&&id){
      console.log('可继续查看本次监控页。按回车结束此测试服务。');
      await new Promise(resolve=>{process.stdin.resume();process.stdin.once('data',()=>{process.stdin.pause();resolve()})});
    }
    await close();
  }
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)await main();

