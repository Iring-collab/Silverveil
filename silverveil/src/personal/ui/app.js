'use strict';
const $=id=>document.getElementById(id);
const all=s=>[...document.querySelectorAll(s)];
const key=location.hash.slice(1)||sessionStorage.getItem('sv');
if(key)sessionStorage.setItem('sv',key);
history.replaceState(null,'','/');
const tab=crypto.randomUUID();
let state,view='loading',pending=false,configuration='local',timer,heartbeat,exited=false;
let activeEdit,restoreFile,toastId,memoryHits=null;
const el=(tag,cl='',text='')=>{
  const n=document.createElement(tag); if(cl)n.className=cl;n.textContent=text;return n;
};
const button=(label,action,id='',cls='compact')=>{
  const n=el('button',cls,label);n.dataset.action=action;n.dataset.id=id;return n;
};
const isLive=()=>!!state.model.ready;
const at=t=>new Date(t).toLocaleString('zh-CN',{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
const entry=id=>state.events.find(e=>e.record_id===id);
const groupOf=id=>state.duplicates.find(g=>g.includes(id))||[id];
const active=()=>{
  const seen=new Set(),valid=new Set(state.active);
  return state.events.filter(e=>valid.has(e.record_id)).sort((a,b)=>b.recorded_at.localeCompare(a.recorded_at)).filter(e=>{
    const key=groupOf(e.record_id)[0];
    if(seen.has(key))return false;
    seen.add(key);return true;
  });
};
const drafts=new Map();
let profileDraft=null;
function draftKey(){return state.current+(isLive()?'/message':'/search');}
function stash(){
  if(!state?.configured)return;
  const key=draftKey(),text=$('question').value;
  if(text)drafts.set(key,{text,remember:$('remember').checked,manual:manualRemember});
  else drafts.delete(key);
}
function unstash(){
  const d=drafts.get(draftKey());
  $('question').value=d?.text||'';
  $('remember').checked=isLive()&&!!d?.remember;
  manualRemember=!!d?.manual;
}
function connectionText(){
  const m=state.model;
  if(m.invalidSettings)return '请重新设置模型';
  if(!isLive())return m.mode==='cloud'?'请重新连接云端':'离线记忆';
  return m.connection==='failed'?'连接失败':m.connection==='ok'?'上次回复成功':'等待首次回复';
}
function drawConnection(){
  const m=state.model;
  const mode=isLive()?(m.mode==='local'?'本机':'云端')+' · '+m.model:connectionText();
  $('status').dataset.mode=isLive()?m.mode:'offline';
  $('status').dataset.connection=isLive()?m.connection:'offline';
  $('status').replaceChildren(el('b','',mode));
  if(isLive()&&m.connection==='ok')$('status').append(el('span','mini-provider',m.mode==='local'?'本机模型':'云端模型'));
  if(isLive()&&m.connection!=='ok')$('status').append(el('span','short-status',m.connection==='failed'?'连接失败':'待验证'));
  $('status').title=mode+(isLive()?' · '+connectionText():'')+'，点此切换';
  $('status').setAttribute('aria-label',$('status').title);
  $('hint').textContent=isLive()?connectionText():'只存查，不生成回复';
  $('currentModel').textContent=mode+(isLive()?'　'+connectionText():'');
}
const currentOf=e=>{
  const seen=new Set();
  for(;;){
    if(seen.has(e.record_id))return e;
    seen.add(e.record_id);
    const n=state.events.find(v=>v.supersedes?.includes(e.record_id));
    if(!n)return e;e=n;
  }
};
function notify(text,err=false){
  if($('modal').open && err){
    let label=$('panel').querySelector('.error');
    if(!label){label=el('p','error');$('panel').prepend(label);}
    label.textContent=text;$('modal').scrollTop=0;return;
  }
  clearTimeout(toastId);
  $('notice').hidden=false;$('notice').textContent=text;
  toastId=setTimeout(()=>{$('notice').hidden=true;},err?5800:3000);
}
function dismiss(){
  $('modal').close();$('panel').replaceChildren();
  activeEdit=undefined;restoreFile=undefined;review=null;
}
function dialog(title,...children){
  $('panelTitle').textContent=title;$('panel').replaceChildren(...children);
  if(!$('modal').open)$('modal').showModal();
  $('modal').scrollTop=0;
}
function request(op,args={},keepalive=false){
  return fetch('/api',{method:'POST',headers:{'Content-Type':'application/json','X-Silverveil':key||''},
    body:JSON.stringify({profile:state?.profile,room:state?.current,op,tab,...args}),keepalive});
}
async function api(op,args={}){
  const r=await request(op,args);const data=await r.json();
  if(data.modelChanged){
    stash();state.model=data.modelChanged;unstash();
    if(view==='chat')drawChat();else drawConnection();
    modelForm(state.model.mode);
  }
  if(!r.ok||data.error)throw Error(data.error||'操作未完成。');
  if(data.state)state=data.state;
  return data;
}
function waiting(value){
  pending=value;
  if($('question'))$('question').readOnly=value;
  document.body.setAttribute('aria-busy',String(value));
  clearTimeout(timer);
  if(value)timer=setTimeout(()=>{
    document.body.classList.add('waiting');
    if($('modal').open){
      const n=el('div','working','正在处理…');n.setAttribute('role','status');$('panel').prepend(n);
    }else if($('trialBusy').hidden&&$('stop').hidden){
      $('busyText').textContent='正在处理…';$('busyText').hidden=false;
    }
  },320);
  else{
    document.body.classList.remove('waiting');
    $('busyText').hidden=true;$('panel')?.querySelector('.working')?.remove();
  }
}
async function perform(fn){
  if(pending||exited)return;
  $('notice').hidden=true;waiting(true);
  try{await fn();}
  catch(e){notify(e.message==='Failed to fetch'?'本机程序已关闭，请重新打开 Silverveil。':e.message,true);}
  finally{waiting(false);}
}
const narrow=matchMedia('(max-width: 900px)');
let artURL='',artToken='',roomOpen=false;
function refreshAppearance(){
  const light=state.display.theme==='light';
  const root=document.documentElement;
  root.dataset.theme=state.display.theme;
  $('theme').title=light?'切换深色':'切换浅色';
  $('theme').setAttribute('aria-label',$('theme').title);
  $('theme').querySelector('use').setAttribute('href',light?'#i-moon':'#i-sun');
  $('theme').hidden=false;
  const token=state.configured && state.display.art?state.profile+'/'+state.display.art:'';
  if(artToken!==token){
    if(artURL)URL.revokeObjectURL(artURL);
    $('portrait').hidden=true;$('portrait').removeAttribute('src');artURL='';
    artToken=token;
    if(token)loadArt(token);
  }
  $('clearArt').hidden=!token;
  $('artStatus').textContent=token?'本机图片':'记忆星仪';
  drawSky();
}
function drawSky(){
  sky.update(active(),view==='chat',!!artURL);
}
function checkArt(url){
  const img=new Image();
  img.src=url;
  return img.decode().then(()=>{
    if(!img.naturalWidth||!img.naturalHeight||img.naturalHeight*img.naturalWidth>24000000)
      throw Error('请选择 2400 万像素以内的图片。');
  },()=>{throw Error('无法打开这张图片，请换一张 PNG、JPG 或 WebP。');});
}
async function loadArt(token){
  let src='';
  try{
    const response=await api('image');
    if(token!==artToken||exited)return;
    const binary=atob(response.data),bytes=new Uint8Array(binary.length);
    for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
    src=URL.createObjectURL(new Blob([bytes],{type:response.type}));
    await checkArt(src);
    if(token!==artToken||exited)return;
    if(artURL)URL.revokeObjectURL(artURL);
    artURL=src;
    $('portrait').src=src;$('portrait').hidden=false;
    drawSky();
  }catch(e){if(token===artToken && !exited)notify('立绘暂时无法显示，可在设置中重新选择。',true);}
  finally{
    if(src&&src!==artURL)URL.revokeObjectURL(src);
  }
}
function renderRooms(){
  const term=$('roomSearch').value.trim().toLocaleLowerCase();
  const rooms=roomList().filter(b=>b.firstChild.textContent.toLocaleLowerCase().includes(term));
  $('rooms').replaceChildren(...(rooms.length?rooms:[el('p','','没找到这个标题。')]));
}
function drawer(open,focus=false){
  roomOpen=!!open && view==='chat';
  $('roomToggle').setAttribute('aria-expanded',String(roomOpen));
  $('drawer').hidden=!roomOpen;
  $('shade').hidden=!(roomOpen&&narrow.matches);
  document.body.classList.toggle('with-drawer',roomOpen);
  document.querySelector('.desk').inert=roomOpen&&narrow.matches;
  if(roomOpen){
    if(focus)$('roomSearch').value='';
    renderRooms();
    if(focus)$('roomSearch').focus();
  }else if(focus)$('roomToggle').focus();
}
function go(next){
  if(view==='settings'&&next!=='settings'&&state?.configured&&$('name').value)
    profileDraft={name:$('name').value,description:$('bio').value};
  dismiss();view=next;
  all('main>section').forEach(n=>n.hidden=n.id!==view);
  const nav=!['welcome','loading'].includes(view);
  document.body.dataset.view=view;
  $('nav').hidden=!nav;$('status').hidden=!nav;
  $('roomToggle').hidden=!nav;
  drawer(roomOpen&&!narrow.matches);
  all('nav button').forEach(n=>{
    const on=n.dataset.action===view;
    n.classList.toggle('on',on);
    if(on)n.setAttribute('aria-current','page');else n.removeAttribute('aria-current');
  });
  if(view==='loading')return;
  refreshAppearance();
  all('.name').forEach(n=>n.textContent=state.character.name);
  drawConnection();
  if(view==='welcome'){
    $('onboarding').hidden=false;$('trial').hidden=true;$('firstMore').open=false;
    $('nameHint').hidden=true;$('firstName').removeAttribute('aria-invalid');
    $('firstName').value=state.character.name;$('firstBio').value=state.character.description;
    $('resumeProfile').hidden=!state.profiles.some(p=>p.configured);
  }else{
    $('firstName').value='';$('firstBio').value='';
  }
  if(view==='chat') drawChat();
  if(view==='memory'){$('needle').value='';memoryHits=null;drawCards();}
  if(view==='settings'){
    const editing=profileDraft??state.character;
    $('name').value=editing.name;$('bio').value=editing.description;
    $('dataPath').hidden=true;
    $('profiles').replaceChildren(...state.profiles.map(p=>{
      const line=el('div','profile-row');line.append(el('span','',p.name+'　'+at(p.created)));
      line.append(p.id===state.profile?el('small','dot',' 当前'):button('切换','select',p.id));return line;
    }));
  }
  $(view).scrollTop=0;
}
function roomList(){
  return state.rooms.map(r=>{
    const b=button('','room',r.id,'room'+(r.id===state.current?' on':''));
    const draft=drafts.has(r.id+(isLive()?'/message':'/search'))?'草稿 · ':'';
    b.append(el('span','',draft+r.title),el('small','',(r.corrected?'原话已更正 · ':'')+at(r.at)));return b;
  });
}
function drawChat(){
  renderRooms();drawSky();drawConnection();
  const title=state.rooms.find(r=>r.id===state.current)?.title||'新对话';
  const corrected=state.rooms.find(r=>r.id===state.current)?.corrected;
  $('roomTitle').textContent=(corrected?'[已更正] ':'')+title;$('roomTitle').title=title;
  $('matches').hidden=true;$('matches').replaceChildren();
  const empty=state.frames.length===0;
  $('empty').hidden=!empty;
  if(empty){
    const some=state.active.length>0;
    $('emptyTitle').textContent=isLive()?'和'+state.character.name+'聊点什么？':(some?'查一查以前的约定':'写下第一条记忆');
    $('emptyTip').textContent=isLive()?(some?'发送前可核对要带的记忆，回复后还能查原话。':'勾选「记住这句」，以后换个对话也能查到。'):
      some?'在下方输入想查的事。要保存新内容，点「记一条」。':'先记一件事，再开个新对话查原话。接入模型后才能聊天。';
    $('samples').replaceChildren(...(isLive()?[button('查看记忆','memory','','soft'),button('编辑角色','settings','','soft')]:
      [some?button('浏览记忆','memory','','soft'):button('＋ 记一条','add','','primary'),button('连接模型','model','','soft')]));
  }
  $('mode').hidden=isLive();$('rememberOption').hidden=!isLive();
  $('review').hidden=!isLive()||!state.active.length;
  $('messages').replaceChildren(...state.frames.map(frame));
  drawMode();end();
}
function end(){requestAnimationFrame(()=>{$('scroll').scrollTop=$('scroll').scrollHeight;});}
let manualRemember=false;
function rememberDefault(){
  if(manualRemember && $('question').value)return;
  manualRemember=false;
  const value=$('question').value;
  $('remember').checked=isLive() && value.length<=2400 && /^\s*(?:请|帮我)?记住[：:,，]\s*\S/u.test(value);
}
$('question').addEventListener('input',rememberDefault);
$('remember').addEventListener('change',()=>{manualRemember=true;});
function clearDraft(){
  if(state?.configured)drafts.delete(draftKey());
  $('question').value='';$('remember').checked=false;manualRemember=false;
}
function drawMode(){
  $('question').placeholder=isLive()?'给'+state.character.name+'发消息…':'查记忆，例如「哪天去看展？」';
  $('question').maxLength=isLive()?16000:300;
  if(!isLive())$('remember').checked=false;
  $('submit').textContent=isLive()?'发送':'查找';
  $('submit').setAttribute('aria-label',isLive()?'发送':'查找原话');
  $('question').setAttribute('aria-label',isLive()?'输入消息':'查找记忆，回车不会保存');
  document.querySelector('.entry-icon use').setAttribute('href',isLive()?'#i-chat':'#i-find');
}
function frame(f){
  const row=el('div','line '+f.type+(f.kind==='note'?' note':''));row.id='line-'+f.seq;
  const top=el('div','meta'),body=el('div','bubble',f.text);
  if(f.type==='user'){
    const m=entry('sv-'+state.current.slice(2)+'-'+f.seq);
    top.append(el('small','',at(f.t)));
    if(m){
      const valid=state.active.includes(m.record_id);
      top.append(button(valid?'已记住 · 看原话':'已更正 · 看历史','proof',m.record_id));
      if(valid)top.append(button('更正','revise',m.record_id));
    }
    else if(f.text.length<=2400)top.append(button('记住这句','remember',String(f.seq)));
    if(isLive() && state.frames.at(-1)===f && !f.kind)top.append(button('重试','retry'));
    row.append(body,top);
  }else{
    top.append(el('span','avatar','✧'),el('b','',state.character.name),el('small','model-name',f.model));
    row.append(top,body);
    const evidence=button('','evidence',String(f.seq),'trace'+(f.used.length?' with-quote':' quiet'));
    if(f.used.length){
      const quote=entry(f.used[0]);
      const status=state.active.includes(quote.record_id)?'':' · 已更正';
      const caption=f.used.length===1?'发给模型的原话'+status:'发给模型的记忆 · '+f.used.length+' 条，查看全部';
      evidence.append(el('span','trace-label',caption+'　↗'));
      const text=Array.from(quote.content.replace(/\s+/gu,' '));
      evidence.append(el('span','trace-text',text.slice(0,88).join('')+(text.length>88?'…':'')));
    }else evidence.textContent='未带入跨对话记忆　↗';
    row.append(evidence);
  }
  return row;
}
function card(e,detail=false,here=false){
  const live=state.active.includes(e.record_id);
  const n=el('div','card'+(live?'':' history'));
  const head=el('div','card-top');
  const count=groupOf(e.record_id).length;
  const status=live?'当前有效':e.supersedes?'已更正':'最初原话';
  head.append(el('span','',(here?'这次已发送 · ':'')+status+(count>1?' · 同文 '+count+' 处':'')),el('small','',at(e.occurred_at)));
  const ctrls=el('div','actions');
  ctrls.append(button(detail?'回到原话':'查原话'+(e.supersedes?' · 含历史':''),detail?'jump':'proof',e.record_id));
  if(live)ctrls.append(button('更正','revise',e.record_id));
  n.append(head,el('div','quote',e.content),ctrls);return n;
}
function proof(ids,request=false){
  const nodes=[];
  if(request)nodes.push(el('p','',ids.length?'这里只列出随问题发出的原话。同一话题也可能缺少你问的细节，请对照回答查看。':'这次没有发出跨对话记忆。模型仍能看到角色设定和这段对话里的近期消息。'));
  const seen=new Set();
  for(const id of ids){
    const current=currentOf(entry(id));
    const stack=groupOf(current.record_id).map(entry).sort((a,b)=>a.recorded_at.localeCompare(b.recorded_at));
    while(stack.length){
      const e=stack.pop();if(!e||seen.has(e.record_id))continue;
      seen.add(e.record_id);nodes.push(card(e,true,request&&ids.includes(e.record_id)));
      for(const earlier of e.supersedes||[])stack.push(entry(earlier));
    }
  }
  if(request&&!ids.length)nodes.push(button('自己查原话','memory','','soft'));
  dialog(request?'这次发送的记忆':'原话与更正',...nodes);
}
function drawCards(){
  const items=memoryHits??active();
  $('cards').replaceChildren(el('small','',(memoryHits?'匹配到 ':'共 ')+items.length+' 条'));
  if(!items.length)$('cards').append(el('p','',memoryHits?'没有找到相关原话，换几个关键词试试。':'还没有保存的记忆。点击「记一条」开始。'));
  for(const e of items)$('cards').append(card(e));
}
function noteForm(e,seed=''){
  activeEdit=e?.record_id;
  const field=el('label','field',e?'更新后的约定':'要记住的原话');
  const t=el('textarea');t.id='note';t.rows=5;t.maxLength=2400;t.value=e?.content||seed;field.append(t);
  const n=e?groupOf(e.record_id).length:0;
  const explain=n>1?'这句原话在 '+n+' 处存过。一起更正后，每处原话都保留，只查到新版。':
    e?'请写清主题与新约定。更正只影响之后的查找和发送，原话仍在。':'只存入当前角色的本机记忆。';
  dialog(e?'更正记忆':'记一条',el('p','',explain),field,
    button(n>1?'一起更正 '+n+' 处':e?'保存更正':'保存','saveNote','','primary'));t.focus();
}
const presets={ollama:'http://127.0.0.1:11434/v1',studio:'http://127.0.0.1:1234/v1'};
function updateModelControls(){
  if(!$('advanced'))return;
  const local=configuration==='local',url=$('url').value.trim();
  for(const [name,path] of Object.entries(presets)){
    const b=document.querySelector('#presets [data-action="'+name+'"]');
    b.classList.toggle('on',url===path);b.setAttribute('aria-pressed',String(url===path));
  }
  const hasName=!!$('modelName').value.trim();
  $('modelPort').textContent=local?url:'';$('modelPort').title=url;
  $('saveModel').hidden=local&&!hasName&&!$('advanced').open;
  $('saveModel').textContent=configuration==='offline'?'切到离线记忆':'保存并返回对话';
  $('readModels').className=hasName||$('advanced').open?'compact':'primary';
}
function addressChanged(){
  $('choices').hidden=true;$('key').value='';$('consent').checked=false;
  $('modelName').value='';delete $('choicesList').dataset.missing;
  $('key').placeholder=configuration==='cloud'?'请输入密钥':'一般可留空';
  $('panel').querySelector('.error')?.remove();updateModelControls();
}
function setModelMode(mode){
  configuration=mode;$('choices').hidden=true;delete $('choicesList').dataset.missing;
  $('panel').querySelector('.error')?.remove();
  all('#modal .modes button').forEach(b=>{
    b.classList.toggle('on',b.dataset.action===mode);b.setAttribute('aria-pressed',String(b.dataset.action===mode));
  });
  const same=state.model.mode===mode;
  $('fields').hidden=mode==='offline';$('consentRow').hidden=mode!=='cloud';
  $('presets').hidden=mode!=='local';
  $('url').value=same?state.model.url:mode==='local'?presets.ollama:'';
  $('url').placeholder=mode==='cloud'?'https://…/v1':presets.ollama;
  $('modelName').value=same?state.model.model:'';
  $('key').value='';$('consent').checked=false;
  $('key').placeholder=same&&state.model.hasKey?'同一地址可留空沿用本次密钥':mode==='cloud'?'请输入密钥':'一般可留空';
  $('stream').checked=same?state.model.stream:true;
  $('modelHint').textContent=mode==='offline'?'在这台电脑上保存和查找原话，不生成 AI 回复。':
    mode==='local'?'先在电脑上启动已装好的模型服务，再选对应的软件。':'使用兼容 OpenAI Chat Completions 的服务。资料保存在本机，发送消息时会连接云端。';
  $('modelMore').textContent=mode==='cloud'?'接口设置':'手动填写模型或地址';
  $('advanced').open=mode==='cloud'||mode==='local'&&same&&!!state.model.model;
  updateModelControls();
}
function modelForm(mode=state.model.mode==='cloud'?'cloud':'local'){
  dialog('连接模型',$('modelForm').content.cloneNode(true));
  $('fields').dataset.revision=String(state.model.revision);
  if(state.model.invalidSettings)$('panel').prepend(el('p','config-note','原模型设置无法读取，已进入离线记忆。重新保存模型设置即可继续聊天。'));
  setModelMode(mode);
  $('advanced').addEventListener('toggle',updateModelControls);
  $('url').addEventListener('input',addressChanged);
  $('modelName').addEventListener('input',()=>{$('choices').hidden=true;delete $('choicesList').dataset.missing;updateModelControls();});
}
let review=null;
const failedChoices=new Map();
const attemptKey=f=>state.profile+'/'+state.current+'/'+f.seq;
function paintChoices(){
  const chosen=review.chosen;
  const rows=Array.from(chosen,entry).filter(Boolean);
  const size=rows.reduce((n,e)=>n+e.content.length,0);
  const row=(e,checked)=>{
    const label=el('label','choose-row');
    const input=el('input');input.type='checkbox';input.checked=checked;
    input.addEventListener('change',()=>{
      if(input.checked)chosen.add(e.record_id);else chosen.delete(e.record_id);
      paintChoices();
    });
    label.append(input,el('span','',e.content));
    return label;
  };
  // Keep suggestions visible when deselected for a quick undo.
  const primary=new Set([...review.proposed,...chosen]);
  $('chosenRows').replaceChildren(...Array.from(primary,id=>row(entry(id),chosen.has(id))));
  if(!primary.size)$('chosenRows').append(el('p','','没有自动选中的原话。可以自己补选，或直接发送问题。'));
  $('pickHeading').textContent=review.retry?'重试带入的原话':'选择这次带入的原话';
  document.querySelector('[data-action=unpick]').hidden=!chosen.size;
  const tooMuch=rows.length>4||size>4000;
  $('sendChosen').disabled=tooMuch;
  $('pickCount').classList.toggle('over',tooMuch);
  $('pickCount').textContent=tooMuch?'最多选 4 条、合计 4000 字，请少选一些。':
    '已选 '+rows.length+' / 4 条　·　'+size+' / 4000 字';
  $('sendChosen').textContent=chosen.size?'带 '+chosen.size+' 条发送':'不带记忆发送';
  const word=$('addQuote').value.trim().normalize('NFKC').toLowerCase();
  const rest=active().filter(e=>!primary.has(e.record_id));
  const hits=rest.filter(e=>e.content.normalize('NFKC').toLowerCase().includes(word));
  $('moreNotes').hidden=!rest.length;
  $('otherRows').replaceChildren(...hits.slice(0,25).map(e=>row(e,false)));
  if(!hits.length)$('otherRows').append(el('p','','没找到，换个词试试。'));
  if(hits.length>25)$('otherRows').append(el('small','','先显示最近 25 条，可以输入关键词缩小范围。'));
}
async function reviewQuotes(retry=false){
  const previous=state.frames.at(-1);
  const text=retry?previous.text:$('question').value.trim();
  if(!text){$('question').focus();notify('先写下想问的话，再看会带入哪些记忆。');return;}
  const lastChoice=retry?failedChoices.get(attemptKey(previous)):undefined;
  const proposed=retry?(lastChoice??[]):(await api('suggest',{text})).suggested;
  if(proposed.some(id=>!entry(id)))throw Error('记忆已更新，请刷新后再试。');
  const live=proposed.filter(id=>state.active.includes(id));
  review={text,retry,proposed:live,chosen:new Set(live)};
  dialog('发给模型前，核对原话',$('pickForm').content.cloneNode(true));
  $('contextNote').textContent=(retry&&!lastChoice?'重新打开后请再选一次。':retry&&live.length!==proposed.length?'已去掉更正过的旧记录。':'')+
    '自动按话题查找，可能缺少你问的细节。只带勾选的原话，模型也会收到设定、问题和当前对话的近期消息。';
  $('addQuote').addEventListener('input',paintChoices);
  $('moreNotes').open=!live.length;
  paintChoices();
}
async function speak(text,retry,chosen){
  let output='',deliveryError='';
  const retryKey=retry?attemptKey(state.frames.at(-1)):null;
  const body=el('div','bubble','正在检索记忆…'),row=el('div','line assistant');
  $('empty').hidden=true;
  if(!retry){
    const user=el('div','line user');user.append(el('div','bubble',text));$('messages').append(user);
  }
  row.append(body);$('messages').append(row);end();
  $('submit').hidden=true;$('stop').hidden=false;
  try{
    const r=await request('chat',{text,retry,chosen,revision:state.model.revision,remember:!retry&&$('remember').checked});
    const reader=r.body.pipeThrough(new TextDecoderStream()).getReader();
    let pendingLine='',done=false;
    while(true){
      const chunk=await reader.read();if(chunk.done)break;
      const lines=(pendingLine+chunk.value).split('\n');pendingLine=lines.pop();
      for(const line of lines){
        if(!line)continue;
        const obj=JSON.parse(line);
        if(obj.error)throw Error(obj.error);
        if(obj.delta){output+=obj.delta;body.textContent=output;end();}
        if(obj.state){state=obj.state;done=true;}
      }
    }
    if(!done)throw Error('回复中断，可以重试。');
    if(!retry)clearDraft();
    if(retry)failedChoices.delete(retryKey);
  }catch(e){
    const previous=state;
    await api('state');
    if(previous.profile!==state.profile||previous.current!==state.current){location.reload();return;}
    if(state.frames.at(-1)?.type==='user'&&state.frames.at(-1)?.text===text && (retry||state.frames.length>previous.frames.length)){
      if(!retry)clearDraft();
      if(chosen!==undefined)failedChoices.set(attemptKey(state.frames.at(-1)),chosen);
      deliveryError=e.message;
    }else throw e;
  }finally{
    $('submit').hidden=false;$('stop').hidden=true;drawChat();
    if(deliveryError){
      const note=el('p','delivery-error',deliveryError);note.setAttribute('role','alert');
      $('messages').lastElementChild.append(note);end();
    }
  }
}
async function send(retry=false,chosen){
  const text=retry?state.frames.at(-1)?.text:$('question').value.trim();
  if(!text){$('question').focus();return;}
  if(isLive()){
    if(!retry && $('remember').checked && text.length>2400)throw Error('单条记忆最多 2400 字，请缩短内容或取消保存。');
    if(retry&&chosen===undefined&&Array.isArray(state.frames.at(-1)?.chosen)){await reviewQuotes(true);return;}
    await speak(text,retry,chosen);return;
  }
  const {results}=await api('search',{text});
  $('empty').hidden=true;
  const m=$('matches');m.hidden=false;
  m.replaceChildren(el('h3','',results.length?'找到 '+results.length+' 条相关记忆':'没有找到这条记忆。'),...results.map(e=>card(e)));
  if(!results.length){
    m.append(el('p','','换个关键词试试，也可以把刚才的内容存为新记忆。'),button('把这句话记下来','noteSearch','','soft'));
  }
  m.scrollIntoView({block:'start'});
}
async function changeRoom(id){
  stash();$('roomSearch').value='';
  if(!id&&!state.frames.length&&!$('question').value&&$('matches').hidden){
    drawer(false);$('question').focus();notify('已经是空白对话。');return;
  }
  await api('room',{id:id||null});unstash();go('chat');
}
async function action(a,id){
  switch(a){
    case 'dismiss':dismiss();break;
    case 'theme':
      await api('theme',{theme:state.display.theme==='dark'?'light':'dark'});
      refreshAppearance();break;
    case 'demo':
      $('onboarding').hidden=true;$('trial').hidden=false;
      $('trialPick').hidden=false;$('trialResult').hidden=true;$('leaveTrial').hidden=false;
      $('welcome').scrollTop=0;$('trialPick').querySelector('button').focus({preventScroll:true});break;
    case 'backHome':case 'useMine':
      $('trial').hidden=true;$('onboarding').hidden=false;
      if(a==='useMine')$('firstName').focus();else document.querySelector('[data-action="demo"]').focus();
      break;
    case 'changeDay':{
      $('trialBusy').hidden=false;$('leaveTrial').hidden=true;
      all('#trialPick button').forEach(b=>b.disabled=true);
      try{
        const result=await api('trial',{day:id});
        $('trialCurrent').textContent=result.current;$('trialOrigin').textContent=result.original;
        $('trialQuery').textContent=result.question;
        $('trialPick').hidden=true;$('trialResult').hidden=false;
        $('welcome').scrollTop=0;$('trialResult').querySelector('button').focus({preventScroll:true});
      }finally{$('trialBusy').hidden=true;$('leaveTrial').hidden=false;all('#trialPick button').forEach(b=>b.disabled=false);}
      break;
    }
    case 'try':case 'connect':
      if(!$('firstName').value.trim()){
        $('nameHint').hidden=false;$('firstName').setAttribute('aria-invalid','true');
        $('firstName').setAttribute('aria-describedby','nameHint');$('firstName').focus();break;
      }
      await api('character',{character:{name:$('firstName').value.trim(),description:$('firstBio').value}});
      go('chat');if(a==='connect')modelForm();break;
    case 'chat':case 'memory':case 'settings':if(a!==view||$('modal').open)go(a);break;
    case 'rooms':
      if(view!=='chat')go('chat');
      drawer(!roomOpen,true);break;
    case 'closeRooms':drawer(false,true);break;
    case 'resumeProfile':
      dialog('选择已有资料',...state.profiles.filter(p=>p.configured).map(p=>button(p.name+'　'+at(p.created),'select',p.id,'room')));break;
    case 'chooseArt':$('imageInput').value='';$('imageInput').click();break;
    case 'clearArt':dialog('恢复记忆星仪？',el('p','','将移除此角色的本机立绘副本，原始图片保留。'),
      button('恢复星仪','removeArt','','primary'));break;
    case 'removeArt':
      await api('setImage',{data:null});dismiss();refreshAppearance();notify('已恢复记忆星仪。');break;
    case 'room':case 'new':await changeRoom(a==='room'?id:null);break;
    case 'send':case 'retry':await send(a==='retry');break;
    case 'review':await reviewQuotes();break;
    case 'unpick':review.chosen.clear();paintChoices();break;
    case 'confirmQuotes':{
      const {retry,chosen,text}=review;
      if(!retry&&text!==$('question').value.trim())throw Error('问题变了，请返回重新选择。');
      dismiss();await send(retry,[...chosen]);break;
    }
    case 'remember':await api('remember',{seq:Number(id)});drawChat();notify('已保存这句原话。');break;
    case 'proof':proof([id]);break;
    case 'evidence':proof(state.frames.find(f=>f.seq===Number(id)).used,true);break;
    case 'jump':{
      const m=/^sv-([a-f0-9]{16})-(\d+)$/.exec(id);
      await changeRoom('s_'+m[1]);
      requestAnimationFrame(()=>{const target=$('line-'+m[2]);target?.classList.add('selected');target?.scrollIntoView({block:'center'});});
      break;
    }
    case 'noteSearch':noteForm(null,$('question').value.trim());break;
    case 'add':case 'revise':noteForm(id?entry(id):null);break;
    case 'saveNote':{
      const text=$('note').value.trim();
      if(!text)throw Error('请先写下要保存的内容。');
      if(activeEdit && entry(activeEdit).content===text)throw Error('这条内容没有改变。');
      const changed=!!activeEdit;
      await api('note',{text,previous:activeEdit});
      if(!isLive()&&$('question').value.trim()===text)clearDraft();
      go(view);notify(changed?'更正已生效，旧版仍可查。':'已存入记忆。新对话里也能查到。');break;
    }
    case 'filter':{
      const text=$('needle').value.trim();
      memoryHits=text?(await api('search',{text})).results:null;drawCards();break;
    }
    case 'savePerson':
      if(!$('name').value.trim())throw Error('请填写角色名字。');
      await api('character',{character:{name:$('name').value,description:$('bio').value}});profileDraft=null;go('settings');notify('角色设定已更新。');break;
    case 'model':modelForm();break;
    case 'local':case 'cloud':case 'offline':if(configuration!==a)setModelMode(a);break;
    case 'studio':case 'ollama':
      if($('url').value.trim()!==presets[a]){$('url').value=presets[a];addressChanged();}
      break;
    case 'listModels':{
      const prior=$('modelName').value.trim()||$('choicesList').dataset.missing||'';
      const fields=[$('url'),$('key'),$('modelName'),$('choicesList')];
      fields.forEach(f=>f.disabled=true);
      let models;
      const form=$('fields');
      $('choices').hidden=true;
      try{
        ({models}=await api('models',{url:$('url').value.trim(),key:$('key').value,reuse:true,revision:Number(form.dataset.revision)}));
        if(!models.length)throw Error('本机还没有可选模型。请先在模型服务中加载一个。');
      }catch(e){
        if(form===$('fields')){$('advanced').open=true;updateModelControls();}
        throw e;
      }finally{fields.forEach(f=>f.disabled=false);}
      $('panel').querySelector('.error')?.remove();
      $('choicesList').replaceChildren(...models.map(x=>new Option(x,x)));
      const missing=prior&&!models.includes(prior);
      $('choicesList').dataset.missing=missing?prior:'';
      if(missing){
        const placeholder=new Option('原模型已不在列表，请重新选择','');
        placeholder.disabled=true;$('choicesList').prepend(placeholder);
      }
      $('choices').hidden=false;$('modelName').value=missing?'':prior||models[0];
      $('choicesList').value=$('modelName').value;
      $('choicesList').onchange=()=>{$('modelName').value=$('choicesList').value;updateModelControls();};
      $('advanced').open=false;updateModelControls();$('choicesList').focus();
      $('choicesList').scrollIntoView({block:'center'});
      break;
    }
    case 'saveModel':{
      if(configuration!=='offline' && (!$('modelName').value.trim()||!$('url').value.trim())){
        $('advanced').open=true;throw Error('请填写服务地址和模型名称。');
      }
      stash();await api('configure',{model:{mode:configuration,revision:Number($('fields').dataset.revision),url:$('url').value.trim(),model:$('modelName').value.trim(),
        key:$('key').value,consent:$('consent').checked,stream:$('stream').checked,reuse:true}});
      unstash();go('chat');notify(isLive()?'设置已保存，发送消息时会连接模型。':'已切到离线记忆。');break;
    }
    case 'path':$('dataPath').textContent=(await api('folder')).folder;$('dataPath').hidden=false;break;
    case 'export':{
      const archive=await api('backup');
      const blob=URL.createObjectURL(new Blob([JSON.stringify(archive)],{type:'application/json'}));
      const link=el('a');link.download='Silverveil-'+new Date().toISOString().slice(0,10)+'.json';link.href=blob;
      link.click();setTimeout(()=>URL.revokeObjectURL(blob),20000);break;
    }
    case 'import':$('upload').value='';$('upload').click();break;
    case 'blank':case 'select':
      dialog(a==='blank'?'新建空白资料？':'切换资料？',el('p','','当前资料会保留，你随时可以切回来。模型连接将重置为离线记忆。'),
        button('继续',a+'Confirm',id,'primary'));break;
    case 'restore':case 'blankConfirm':case 'selectConfirm':
      await api(a.replace('Confirm',''),{id,archive:restoreFile});
      clearDraft();drawer(false);$('roomSearch').value='';$('roomTitle').textContent='';$('roomTitle').title='';
      $('dataPath').textContent='';$('currentModel').textContent='';$('emptyTitle').textContent='';$('question').placeholder='';
      $('messages').replaceChildren();$('cards').replaceChildren();$('matches').replaceChildren();$('rooms').replaceChildren();
      $('name').value='';$('bio').value='';$('needle').value='';$('profiles').replaceChildren();$('upload').value='';
      memoryHits=null;profileDraft=null;drafts.clear();failedChoices.clear();
      go(state.configured?'chat':'welcome');notify('已切换本机资料。');break;
    case 'exit':
      dialog('退出 Silverveil？',el('p','','已发出的消息保存在本机。未发草稿和本次密钥会在退出后清除。'),button('退出','quit','','primary'));break;
    case 'quit':
      await api('exit');exited=true;clearInterval(heartbeat);sessionStorage.removeItem('sv');go('loading');
      $('loading').replaceChildren(el('h2','','已退出 Silverveil'),el('p','','现在可以关闭此窗口。'));
      if(artURL)URL.revokeObjectURL(artURL);artURL='';artToken='';
      $('stage').remove();
      document.querySelector('main').replaceChildren($('loading'));
      document.querySelector('header').replaceChildren(document.querySelector('header .brand'));
      $('upload').value='';state=null;memoryHits=null;drafts.clear();failedChoices.clear();profileDraft=null;break;
  }
}
document.addEventListener('click',event=>{
  const b=event.target.closest('button[data-action]');if(!b)return;
  if(b.dataset.action==='stop'){api('stop').catch(e=>notify(e.message,true));return;}
  perform(()=>action(b.dataset.action,b.dataset.id));
});
$('modal').addEventListener('cancel',e=>{e.preventDefault();if(!pending)dismiss();});
$('firstName').addEventListener('input',()=>{
  $('nameHint').hidden=true;$('firstName').removeAttribute('aria-invalid');$('firstName').removeAttribute('aria-describedby');
});
$('question').addEventListener('keydown',e=>{
  if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing && e.keyCode!==229){e.preventDefault();perform(send);}
});
$('needle').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.isComposing)perform(()=>action('filter'));});
$('needle').addEventListener('input',()=>{if(!$('needle').value){memoryHits=null;drawCards();}});
$('imageInput').addEventListener('change',()=>perform(async()=>{
  const file=$('imageInput').files?.[0];$('imageInput').value='';
  if(!file)return;
  if(!['image/jpeg','image/png','image/webp'].includes(file.type))throw Error('请选择 PNG、JPG 或 WebP 图片。');
  if(file.size>8*1024*1024)throw Error('请选 8 MB 以内的图片。');
  const url=URL.createObjectURL(file);
  try{await checkArt(url);}finally{URL.revokeObjectURL(url);}
  const data=await new Promise((resolve,reject)=>{
    const reader=new FileReader();reader.onerror=()=>reject(Error('无法读取图片。'));
    reader.onload=()=>resolve(reader.result.split(',')[1]);reader.readAsDataURL(file);
  });
  await api('setImage',{data});
  refreshAppearance();notify('立绘已保存在当前角色的本机目录。');
}));
$('roomSearch').addEventListener('input',renderRooms);
narrow.addEventListener('change',()=>drawer(false));
document.addEventListener('keydown',e=>{
  if(exited||pending||e.isComposing||$('modal').open||!state?.configured)return;
  if(e.key==='Escape'&&roomOpen)drawer(false,true);
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){
    e.preventDefault();if(view!=='chat')go('chat');drawer(true,true);
  }
});
$('upload').addEventListener('change',()=>perform(async()=>{
  const f=$('upload').files?.[0];if(!f)return;
  if(f.size>64*1024*1024)throw Error('备份超过 64 MB。');
  let archive;try{archive=JSON.parse(await f.text());}catch{throw Error('无法读取备份，请选择 Silverveil 导出的 JSON 文件。');}
  const data=await api('preview',{archive});
  restoreFile=archive;
  dialog('从备份恢复',el('p','',data.name+'　·　'+data.rooms+' 段对话，'+data.events+' 条记录（含历史）。将建立一份独立资料，保留当前内容，模型需要重新连接。'),
    button('恢复到新资料','restore','','primary'));
}));
addEventListener('pagehide',()=>{if(!exited)request('leave',{},true).catch(()=>{});});
perform(async()=>{
  try{
    await api('state');
    heartbeat=setInterval(()=>{request('ping').catch(()=>{});},30000);
    go(state.configured?'chat':'welcome');
  }catch(e){$('loading').replaceChildren(el('h2','','请重新打开 Silverveil'),el('p','',e.message));}
});
