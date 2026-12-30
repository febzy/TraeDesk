'use strict';
const $ = id => document.getElementById(id);
const paths = {
  menu:'M3 5h18M3 12h18M3 19h18', close:'M6 6l12 12M6 18L18 6', plus:'M5 12h14M12 5v14',
  code:'M7 6l-6 6 6 6m10-12 6 6-6 6M14 4l-4 16', pause:'M8 5v14M16 5v14',
  play:'M6 4l13 8-13 8z', demo:'M9 3h6m-5 0v6l-6 9q-1 3 2 3h12q3 0 2-3l-6-9V3M7 14h10',
  verify:'M9 4H5v17h14V4h-4m-6-2h6v5H9zM8 13l3 3 5-5', file:'M5 3h10l4 4v14H5zM9 11h6m-6 5h6',
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6', diff:'M3 4h18v16H3zM12 4v16M6 12h3m6 0h3m-1.5-1.5v3',
  live:'M2 12h5l3-8 4 16 3-8h5', down:'M6 10l6 6 6-6', stop:'M5 5h14v14H5z',
  clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2', folder:'M3 20V5h7l2 3h9v12z',
  user:'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 20q0-6 8-6t8 6',
  download:'M4 16v5h16v-5M12 3v12m-5-5 5 5 5-5', send:'M3 3l18 9-18 9 3-9zM6 12h15',
  check:'M4 13l5 5L20 6', retry:'M4 11a8 8 0 1 1 2 7M4 5v6h6'
};
const statuses = {queued:'排队中',running:'执行中',review:'待审查',done:'已完成',failed:'失败',blocked:'受阻',stopped:'已停止',closed:'未通过'};
const actionText = {stop:'停止任务',retry:'重试',pass:'审查通过',rework:'要求返工',note:'追加要求',close:'结束未通过'};
const el = (tag, cls='', ...children) => {
  const node = document.createElement(tag);
  node.className = cls;
  node.append(...children);
  return node;
};
function icon(name) {
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg');
  const path=document.createElementNS(ns,'path');
  const attrs={viewBox:'0 0 24 24',class:'ico',fill:'none',stroke:'currentColor','stroke-width':'1.8','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'};
  for (const [k,v] of Object.entries(attrs)) svg.setAttribute(k,v);
  path.setAttribute('d',paths[name]);
  svg.append(path);
  return svg;
}
document.querySelectorAll('[data-icon]').forEach(n=>n.prepend(icon(n.dataset.icon)));
function btn(label, glyph, fn, cls='') {
  const b=el('button',cls,icon(glyph),label);
  b.type='button';
  b.onclick=fn;
  b.dataset.write='';
  return b;
}
const shortDate = (iso,timeOnly=false) => {
  const d=new Date(iso);
  if (!Number.isFinite(+d)) return '—';
  const tm=d.toTimeString().slice(0,8);
  if (timeOnly) return tm;
  return d.toDateString()===new Date().toDateString() ? tm.slice(0,5) : (d.getMonth()+1)+'/'+d.getDate()+' '+tm.slice(0,5);
};
const empty = (text,glyph='file') => el('div','empty',icon(glyph),text);
const pill = status => el('span','pill '+status,el('i','dot'),statuses[status]||status);
const base = path => String(path||'').split(/[\\/]/).filter(Boolean).pop() || path || '—';
const url = id => '/api/tasks/'+encodeURIComponent(id);
let state, selected='', detail, tab='events', filter='all', online=false, busy=false;
let runningPoll=false, pollAgain=false, listHash='', detailHash='', diffHash='', diffVersion=0;
let follow=true, toastTimer, submitAction, feedKey='', feedCount=0;
function toast(text) {
  clearTimeout(toastTimer);
  $('toast').textContent=text;
  $('toast').hidden=false;
  toastTimer=setTimeout(()=>$('toast').hidden=true,4400);
}
async function api(path,body) {
  const opts=body ? {method:'POST',headers:{'Content-Type':'application/json','X-TraeDesk':'1'},body:JSON.stringify(body)} : {};
  const res=await fetch(path,{...opts,cache:'no-store',signal:AbortSignal.timeout(body?30000:10000)});
  const data=await res.json();
  if (!res.ok || data.ok===false) throw new Error(data.error || '请求失败，HTTP '+res.status);
  return data;
}
function refreshButtons() {
  document.querySelectorAll('[data-write]').forEach(b=>{
    b.disabled=busy || !online || Boolean(b.dataset.locked);
    b.title=b.dataset.locked || (!online ? '请等待本机服务连接' : b.id==='demo'?'使用独立示例，不调用 TRAE':'');
  });
  $('submit').disabled=busy;
  $('close').disabled=$('cancel').disabled=busy;
}
function toggleMenu(open) {
  document.body.classList.toggle('open',open);
  $('menu').setAttribute('aria-expanded',String(open));
  $('shade').hidden=!open;
}
$('menu').onclick=()=>toggleMenu(true);
$('shade').onclick=$('closeMenu').onclick=()=>toggleMenu(false);
document.addEventListener('keydown',ev=>{ if (ev.key==='Escape') toggleMenu(false) });
function renderList() {
  if (!state) return;
  const q=$('search').value.trim().toLowerCase();
  const items=state.tasks.filter(t=>
    (filter==='all' || (filter==='active' ? ['queued','running'].includes(t.status) : t.status===filter)) &&
    (t.title+' '+t.project+' '+t.id).toLowerCase().includes(q));
  const hash=JSON.stringify([selected,items]);
  if (hash===listHash) return;
  listHash=hash;
  $('count').textContent=state.tasks.length;
  const nodes=items.map(t=>{
    const tag=el('small','truncate', t.demo ? '演练 · 独立示例' : base(t.project));
    const b=el('button','task',el('strong','',t.title),tag,el('span','task-line',pill(t.status),el('small','',shortDate(t.updatedAt))));
    b.setAttribute('aria-current',String(t.id===selected));
    b.title=t.title+'\n'+(t.project||'');
    b.onclick=()=>{select(t.id);toggleMenu(false);poll()};
    return b;
  });
  if (!nodes.length) nodes.push(empty(state.tasks.length?'没有匹配的任务':'暂无任务','folder'));
  $('tasks').replaceChildren(...nodes);
}
$('search').oninput=renderList;
document.querySelectorAll('[data-filter]').forEach(b=> b.onclick=()=>{
  filter=b.dataset.filter;
  document.querySelectorAll('[data-filter]').forEach(x=>x.setAttribute('aria-pressed',String(x===b)));
  renderList();
});
function select(id) {
  if (id===selected) return;
  selected=id;
  detail=null;
  detailHash=diffHash=feedKey='';
  diffVersion++;
  $('workspace').hidden=true;
  setTab('events');
  setFollow(true);
  $('main').scrollTop=0;
  renderList();
}
function renderStatus() {
  const {paused,cli}=state;
  $('offline').hidden=true;
  $('paused').hidden=!paused;
  $('cliText').textContent=cli.login==='saved'?'TRAE · 登录已保存':cli.login==='missing'?'TRAE · 请登录':cli.ready?'已检测到 CLI':cli.path?'CLI 需检查':'未检测到 CLI';
  $('cli').className='conn '+(cli.ready?'ready':'missing');
  $('cli').title=cli.message || '查看 TRAE CLI 连接详情';
  $('pause').replaceChildren(icon(paused?'play':'pause'),paused?'恢复下发':'暂停下发');
  $('pause').className=paused?'primary':'';
  $('sync').className='side-footer online';
  $('sync').replaceChildren(el('i','dot'),'本机服务已连接');
  $('welcomeInfo').hidden=cli.ready;
  $('welcomeInfo').textContent=cli.message+' 现在可以先试运行本地演练。';
  if (!state.tasks.some(t=>t.id===selected)) select(state.tasks[0]?.id || '');
  $('welcome').hidden=!!selected;
  $('workspace').hidden=!detail;
  renderList();
  refreshButtons();
}
async function poll() {
  if (runningPoll) {pollAgain=true;return}
  runningPoll=true;
  try {
    state=await api('/api/state');
    online=true;
    renderStatus();
    const summary=state.tasks.find(t=>t.id===selected);
    if (summary && (!detail || summary.updatedAt!==detail.updatedAt || summary.status!==detail.status || summary.round!==detail.round)) {
      const id=selected;
      const item=await api(url(id));
      if (id===selected) {
        const hash=JSON.stringify(item);
        if (hash!==detailHash) {
          detail=item;
          renderDetail(item);
          detailHash=hash;
        }
        if (tab==='diff') updateDiff();
      }
    }
  } catch(e) {
    online=false;
    $('offline').hidden=false;
    $('offline').textContent='无法同步本机服务，将自动重试。'+e.message;
    $('cli').className='conn';
    $('cliText').textContent='连接中断';
    $('sync').className='side-footer';
    $('sync').textContent='等待重新连接…';
    refreshButtons();
  } finally {
    runningPoll=false;
    if (pollAgain) {pollAgain=false; poll()}
  }
}
function setFollow(yes) {
  follow=yes;
  $('follow').setAttribute('aria-pressed',String(yes));
  $('follow').replaceChildren(icon('down'),yes?'跟随最新':'回到最新');
  if (yes) $('feed').scrollTop=$('feed').scrollHeight;
}
$('follow').onclick=()=>setFollow(!follow);
$('feed').onscroll=()=>{
  const f=$('feed');
  if (follow && f.scrollTop+f.clientHeight<f.scrollHeight-8) setFollow(false);
};
function showFeed(t) {
  const events=t.events||[];
  const key=t.id+'/'+t.round+'/'+JSON.stringify(events[0]);
  if (key!==feedKey || events.length<feedCount || !feedCount) {
    $('feed').replaceChildren();
    feedCount=0;
    feedKey=key;
  }
  $('eventCount').textContent=(events.length>=350?'最近 ':'')+events.length+' 条事件';
  if (!events.length) $('feed').replaceChildren(empty('等待任务开始','live'));
  const lines=document.createDocumentFragment();
  for (const ev of events.slice(feedCount)) {
    const [cls,glyph]=({'TRAE':['trae','code'],'主控助手':['lead','verify'],'用户':['user','user']})[ev.actor] || ['','live'];
    const tm=el('time','',shortDate(ev.time,true));
    tm.title=new Date(ev.time).toLocaleString();
    const content=el('div','',el('h3','',ev.actor||'系统'),el('pre',ev.kind,ev.text||''));
    lines.append(el('article','event',tm,el('span','avatar '+cls,icon(glyph)),content));
  }
  $('feed').append(lines);
  feedCount=events.length;
  if (follow) $('feed').scrollTop=$('feed').scrollHeight;
}
function doc(heading,text,cls='') {
  return el('article','document',el('h3','',heading),el('pre',cls,text||'—'));
}
function renderDetail(t) {
  $('workspace').hidden=false;
  const s=t.status;
  const eyebrow=el('div','eyebrow',pill(s));
  if (t.demo) eyebrow.append(el('span','pill demo','本地演练 · 非真实 TRAE'));
  eyebrow.append(el('small','', '第 '+t.round+' 轮'));
  const project=el('span','',icon('folder'),base(t.project));
  project.title=t.project || '';
  const meta=el('div','meta',project,el('span','',icon('clock'),'创建于 '+shortDate(t.createdAt)),el('span','', '最近更新 '+shortDate(t.updatedAt,true)));
  if (!t.demo && (t.model || t.selectedModel || t.actualModel)) {
    const parts=[];
    if (t.model==='smart') parts.push('按任务选择');
    else if (t.model && t.model!==t.selectedModel) parts.push('指定 '+t.model);
    if (t.selectedModel) parts.push('请求 '+t.selectedModel);
    if (t.actualModel && t.actualModel!==t.selectedModel) parts.push('平台改派至 '+t.actualModel);
    meta.append(el('span','',icon('code'),parts.join(' · ')));
  }
  $('jobTitle').replaceChildren(eyebrow,el('h1','',t.title),meta);
  const controls=[];
  function action(key,glyph,style='') {
    const b=btn(actionText[key],glyph,()=>act(key,t),style);
    if (key==='rework' && t.round>=4) b.dataset.locked='已达 3 次返工上限';
    controls.push(b);
  }
  if (s!=='done'&&s!=='closed') action('note','plus');
  if (['running','queued'].includes(s)) action('stop','stop','stop');
  if (['failed','stopped','blocked'].includes(s)) action('retry','retry','primary');
  if (s==='review') {action('close','close');action('rework','retry'); action('pass','check','primary')}
  $('controls').replaceChildren(...controls);
  const desc=[];
  if (t.error) desc.push(el('div','notice danger',t.error));
  if (s==='review') {
    const tip=t.demo && t.round===1 ? '演练第一轮保留了空报价问题。查看代码差异后，点击「要求返工」并填写「空报价应返回 null」。'
      : t.round>=4?'已达到返工上限。请先核实改动，再决定是否通过审查。':'开发已提交，请核实代码差异和测试结果。可在审查记录中查看交付报告。';
    desc.push(el('div','notice',tip));
  }
  if (t.demo && s==='done') desc.push(el('div','notice','演练已结束。本次使用独立示例，没有调用 TRAE。'));
  $('summary').replaceChildren(...desc);
  showFeed(t);
  const reviews=[];
  if (t.report) reviews.push(doc('本轮交付报告',t.report));
  for (const r of [...(t.reviews||[])].reverse()) {
    const item=el('article','document',el('div','row',el('span','pill '+(r.verdict==='pass'?'done':'review'),actionText[r.verdict]),el('strong','',r.actor),el('small','',new Date(r.time).toLocaleString())));
    if (r.text) item.append(el('pre','',r.text));
    reviews.push(item);
  }
  if (!reviews.length) reviews.push(empty('暂无交付报告或审查记录','verify'));
  $('reviews').replaceChildren(...reviews);
  const info=[doc('任务要求',t.prompt),doc('项目目录',t.project,'code'),doc('任务编号',t.id,'code')];
  for (const n of t.notes||[]) info.push(doc('追加要求 · '+shortDate(n.time),n.text));
  const log=el('a','',icon('download'),'下载执行日志（已过滤常见凭据，分享前请复核）');
  log.href=url(t.id)+'/log';
  log.download='';
  info.push(el('div','document',log));
  $('info').replaceChildren(...info);
  refreshButtons();
}
function setTab(name) {
  tab=name;
  document.querySelectorAll('[data-tab]').forEach(b=>{
    const active=b.dataset.tab===name;
    b.setAttribute('aria-pressed',String(active));
    $(b.dataset.tab).hidden=!active;
  });
  if (name==='diff') {diffHash='';updateDiff()}
  if (name==='events' && follow) $('feed').scrollTop=$('feed').scrollHeight;
}
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>setTab(b.dataset.tab));
async function updateDiff() {
  if (!detail) return;
  const key=[detail.id,detail.updatedAt,detail.status].join('/');
  if (diffHash===key) return;
  if (!diffHash) $('diff').replaceChildren(empty('正在读取代码差异…','diff'));
  diffHash=key;
  const v=++diffVersion;
  try {
    const {diff}=await api(url(detail.id)+'/diff');
    if (v!==diffVersion) return;
    if (!diff) return $('diff').replaceChildren(empty('暂未检测到代码改动','diff'));
    const patch=el('pre','patch');
    const prev=$('diff').querySelector('pre');
    for (const line of diff.split('\n')) {
      const cls=/^(diff |--- |\+\+\+ )/.test(line)?'file':line.startsWith('@@')?'hunk':line.startsWith('-')?'del':line.startsWith('+')?'add':'';
      patch.append(el('span',cls,line||' '));
    }
    const reload=btn('刷新','retry',()=>{diffHash='';updateDiff()},'link');
    $('diff').replaceChildren(el('div','promptline','项目文件改动',reload),patch);
    patch.scrollTop=prev?.scrollTop || 0;
    patch.scrollLeft=prev?.scrollLeft || 0;
  } catch(e) {
    if (v===diffVersion) $('diff').replaceChildren(empty('获取差异失败。'+e.message,'diff'));
  }
}
function showDialog(title,fields,submit,action,red=false) {
  $('dialogTitle').textContent=title;
  $('fields').replaceChildren(...fields);
  $('error').hidden=true;
  $('cancel').hidden=!action;
  $('submit').className=red?'primary stop':'primary';
  $('submit').textContent=submit;
  submitAction=action;
  $('dialog').showModal();
  $('fields').querySelector('input:not([type=checkbox]),textarea')?.focus();
}
function field(name,label,placeholder,multi=false,required=true,maxLength=8000) {
  const input=el(multi?'textarea':'input');
  input.required=required;
  input.name=name;
  input.placeholder=placeholder;
  input.autocomplete='off';
  if (multi) input.rows=5;
  input.maxLength=({title:140,prompt:24000,project:1200})[name]||maxLength;
  return el('label','',label,input);
}
function consent() {
  const c=el('input'); c.type='checkbox'; c.required=true;
  return el('label','check',c,'我信任该项目，同意将任务和相关代码上下文提交给 TRAE，允许它在原目录写入文件、运行命令并使用会员额度。');
}
function cliInfo() {
  const cli=state?.cli;
  const fields=[el('p','',cli?.message || (state?'尚未发现 CLI':'本机服务正在连接。'))];
  if (cli?.path) {
    fields.push(el('p','mono','TRAE CLI '+(cli.version||'')+'\n'+cli.path),el('p','hint','默认按任务选择模型，也可以在新建任务时指定。仅请求工作区写入权限，登录信息保留在官方 CLI 中。'));
  } else if (state) {
    fields.push(el('p','hint','请运行工作台目录中的 Setup-TRAE.cmd，按提示完成安装与登录，再重启工作台。未安装时也可以体验本地演练。'));
  }
  showDialog('TRAE CLI 状态',fields,'知道了');
}
function createTask() {
  const model=el('select');
  model.name='model';
  model.required=true;
  model.disabled=!state.cli.ready;
  const models=new Set(['smart',...(Array.isArray(state.models)?state.models:[])]);
  for (const id of models) {
    const label=state.unconfirmedModels?.includes(id)?id+'（权限待确认）':id;
    const option=el('option','',id==='smart'?'按任务选择':label);
    option.value=id;
    model.append(option);
  }
  const modelWarning=el('p','notice warn');
  modelWarning.setAttribute('role','alert');
  modelWarning.hidden=true;
  model.onchange=()=>{
    modelWarning.hidden=true;
    const check=$('fields').querySelector('[type=checkbox]');
    if(check)check.checked=false;
  };
  const picker=el('input'); picker.type='file';picker.accept='.json,application/json';picker.hidden=true;
  const load=btn('导入任务文件','folder',()=>picker.click());
  const imported=el('span','hint','选择 TraeDesk 生成的 JSON，自动填入任务信息。');
  picker.onchange=async()=>{
    const file=picker.files?.[0]; if(!file)return;
    try{
      if(file.size>128*1024)throw Error('文件过大');
      const data=JSON.parse(await file.text());
      if(!picker.isConnected)return;
      const keys=['title','project','prompt'];
      if(data.format!=='TraeDesk/1'||keys.some(key=>typeof data[key]!=='string'||!data[key].trim()||data[key].length>$('fields').querySelector('[name='+key+']').maxLength))throw Error('格式不符');
      const requested=data.model??'smart';
      if(typeof requested!=='string'||requested.length>160)throw Error('格式不符');
      for(const key of keys)$('fields').querySelector('[name='+key+']').value=data[key];
      model.value=models.has(requested)?requested:'';
      model.onchange();
      if(!model.value){
        modelWarning.textContent='文件指定的模型「'+requested+'」当前不可用，请重新选择。';
        modelWarning.hidden=false;
      }
      imported.textContent='已导入 '+file.name+'，请核对项目路径、模型和任务内容。';
    }catch(e){imported.textContent='导入失败，请选择有效的 TraeDesk 任务文件。'}
    finally{picker.value=''}
  };
  showDialog('新建开发任务',[
    el('div','actions',load,picker,imported),
    field('title','任务名称','例如，为比价模块添加输入校验'),
    field('project','项目目录 · Git 仓库根目录','例如 D:\\Projects\\MyApp'),
    el('label','','执行模型',model),modelWarning,
    field('prompt','任务要求','写明目标、允许修改的范围和验收方法。不要包含密钥或密码。',true),
    el('p','notice warn',state.cli.ready?'真实任务会在项目原目录执行。请先保存重要改动，避免其他工具同时写入。':state.cli.message+' 当前只可预览。'),
    ...(state.cli.ready?[consent()]:[])
  ],!state.cli.ready?'关闭预览':state.paused?'加入队列':'确认下发',state.cli.ready?data=>post('/api/tasks',{...data,confirm:true},'开发任务已加入队列',true):undefined);
  if(!state.cli.ready)$('form').querySelectorAll('#fields [name]').forEach(input=>input.readOnly=true);
}
function act(key,t) {
  const fields=[el('p','muted', t.title+' · 第 '+t.round+' 轮'+(t.demo?' · 本地演练':''))];
  if (key==='note') {
    fields.push(field('text','补充内容','输入具体的改动要求',true,true,4000),el('p','hint',t.demo?'演练只执行预设步骤，追加内容仅记入任务。':'将在下一轮执行时传给 TRAE。追加要求不会插入当前回合，也不会单独启动新一轮。'));
  } else if (key==='close') {
    fields.push(field('text','未通过原因（选填）','记录需要另行处理的问题。',true,false),el('p','notice warn','该任务将结束，不再返工。项目中已写入的代码会保留。'));
  } else if (key==='stop') {
    fields.push(el('p','notice warn','停止后不会自动撤销已经写入的文件。请在“代码差异”中核实当前改动。'));
  } else if (key==='retry') {
    fields.push(el('p','','使用现有任务要求及追加内容重新执行，保留已经产生的代码改动。'));
  } else {
    const rework=key==='rework';
    fields.push(field('text',rework?'返工意见':'审查意见（选填）',rework?'指出具体问题、位置和期望结果。':'记录已验证的功能及测试结论。',true,rework));
    fields.push(el('p','hint',rework?'提交后将进入第 '+(t.round+1)+' 轮。最多可返工 3 次。':'确认已核实改动和测试结果。通过后，任务会标记为已完成。'));
  }
  if (!t.demo && (key==='retry'||key==='rework')) fields.push(consent());
  const review=key==='pass'||key==='rework'||key==='close';
  showDialog(actionText[key],fields, '确认'+(key==='close'?'结束':key==='stop'?'停止':key==='retry'?'重试':key==='note'?'追加':key==='pass'?'通过':'返工'),
    data=>post(url(t.id)+'/'+(review?'review':key),review?{...data, verdict:key}:data, actionText[key]+' · 已提交'),key==='stop');
}
async function post(path,data,message,newTask=false) {
  if (busy) return;
  busy=true;
  refreshButtons();
  try {
    const res=await api(path,data);
    $('dialog').close();
    if (newTask && res.id) {
      $('search').value='';
      document.querySelector('[data-filter="all"]').click();
      select(res.id);
      toggleMenu(false);
    }
    toast(message);
    poll();
  } catch(e) {
    if ($('dialog').open) {
      $('error').textContent=e.message;
      $('error').hidden=false;
    } else toast(e.message);
  } finally {
    busy=false;
    refreshButtons();
  }
}
$('close').onclick=$('cancel').onclick=()=>$('dialog').close();
$('dialog').oncancel=e=>{if (busy) e.preventDefault()};
$('form').onsubmit=e=>{
  e.preventDefault();
  if (busy) return;
  if (!submitAction) return $('dialog').close();
  const data={};
  for (const input of $('fields').querySelectorAll('[name]')) {
    if (input.required && !input.value.trim()) {
      $('error').textContent='请填写必填项目，不能只输入空格。';
      $('error').hidden=false;
      input.focus();
      return;
    }
    data[input.name]=input.value.trim();
  }
  submitAction(data);
};
$('cli').onclick=cliInfo;
$('demo').title='使用独立示例，不调用 TRAE';
$('create').onclick=$('firstCreate').onclick=createTask;
$('demo').onclick=$('firstDemo').onclick=()=>post('/api/tasks',{demo:true},'已创建独立演练，不消耗 TRAE 额度',true);
$('pause').onclick=()=>post('/api/pause',{paused:!state.paused},state.paused?'任务下发已恢复':'已暂停后续任务下发');
poll();
setInterval(poll,1300);
