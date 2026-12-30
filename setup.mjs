import {spawnSync} from 'node:child_process';
import {locateCLI,inspectCLI} from './lib/cli.mjs';
const checkOnly=process.argv.includes('--check');
const bin=locateCLI();
if(!bin){
  console.log('未找到 TRAE CLI。请按国内版官方说明安装，重开窗口后再检查。');
  console.log('https://docs.trae.cn/cli_get-started-with-trae-cli');
  console.log('已有安装时，可把 TRAEDESK_CLI 指向官方 traex.exe 或 traecli.exe。');
  process.exitCode=1;
}else{
  const info=inspectCLI(bin);
  console.log('TRAE CLI',info.version||'未知版本','\n'+info.path+'\n'+info.message);
  if(info.login==='missing'&&!checkOnly){
    console.log('请在官方 CLI 中完成登录。进入对话后按 Ctrl+D 返回。');
    const result=spawnSync(bin,[],{stdio:'inherit',shell:false});
    const after=inspectCLI(bin);
    console.log(after.message);
    if(result.status!==0||after.login!=='saved')process.exitCode=1;
  }else if(!info.ready||info.login!=='saved')process.exitCode=1;
  if(!process.exitCode&&!checkOnly)console.log('可运行 Test-TRAE.cmd 联调，或 Start.cmd 启动工作台。');
}

