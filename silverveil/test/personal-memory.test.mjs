import test from 'node:test';
import assert from 'node:assert/strict';
import { Library, parseBackup } from '../src/personal/library.mjs';
import {launch, trial} from '../src/personal/server.mjs';
import { Chat, prepare, recentTurns } from '../src/personal/chat.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {once} from 'node:events';

const here=tmpdir();
function instance(t) {
  const home=fs.mkdtempSync(path.join(here,'试验 房间-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const lib=new Library(home);t.after(()=>lib.close());
  return lib;
}
function rehash(a){
  a.sha256=createHash('sha256').update(JSON.stringify(a.data)).digest('hex');
  return a;
}
async function provider(t) {
  const bodies=[];
  const endpoint=http.createServer(async(req,res)=>{
    let b='';for await(const chunk of req)b+=chunk;
    const body=JSON.parse(b);bodies.push(body);
    res.setHeader('Connection','close');
    assert.equal(req.url,'/v1/chat/completions');
    if(body.model==='blocked') {res.writeHead(401);res.end('do-not-display');return;}
    if(body.model.startsWith('part-')){
      const ending=body.model.slice(5);
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      const packet=choice=>'data: '+JSON.stringify({choices:[{index:0,...choice}]})+'\n\n';
      res.write(packet({delta:{content:'文字片段'}}));
      if(ending==='close')return setTimeout(()=>res.destroy(),35);
      if(ending.startsWith('error'))res.write('data: {"error":{"message":"test marker"}}\n\n');
      if(ending==='bad')res.write('data: {bad-json}\n\n');
      if(ending==='event')res.write('event: error\ndata: {"message":"test marker"}\n\n');
      if(ending==='short')res.write(packet({delta:{},finish_reason:'length'}));
      if(ending.startsWith('stop'))res.write(packet({delta:{},finish_reason:'stop'}));
      return res.end(['empty','stop','error'].includes(ending)?'':'data: [DONE]');
    }
    if(body.model==='slow'){res.writeHead(200);res.flushHeaders();return;}
    if(body.model==='redirect'){res.writeHead(307,{Location:'/other'});res.end();return;}
    const word=body.messages[0].content.includes('下周一')?'周一下午两点':'虚构回复';
    if(body.stream) {
      res.writeHead(200,{'Content-Type':'text/event-stream'});
      for(const part of ['答',word])res.write('data: '+JSON.stringify({choices:[{index:0,delta:{content:part}}]})+'\n\n');
      res.end('data: [DONE]\n\n');
    }else{
      res.writeHead(200,{'Content-Type':'application/json'});
      res.end(JSON.stringify({choices:[{message:{content:word},finish_reason:'stop'}]}));
    }
  });
  endpoint.listen(0,'127.0.0.1');await once(endpoint,'listening');
  t.after(()=>{endpoint.closeAllConnections();endpoint.close();});
  return {url:'http://127.0.0.1:'+endpoint.address().port+'/v1',bodies};
}

test('empty profile is genuinely blank and renders only user choices',async t=>{
  const lib=instance(t);await lib.open();
  const persona=path.join(lib.root,'argent/polaris/assets/persona/Persona_v1.0.md');
  for(const file of [persona,path.join(lib.root,'AGENTS.md'),path.join(lib.root,'argent/aegis')])
    assert.equal(fs.existsSync(file),false);
  assert.equal(lib.system(),'');
  assert.deepEqual(lib.describe().character,{name:'',description:''});
  assert.throws(()=>lib.character({name:'  ',description:''}));
  assert.throws(()=>lib.backup());
  lib.character({name:'夏至',description:'研究海洋'});
  assert.equal(fs.readFileSync(persona,'utf8'),'你叫夏至。\n研究海洋');
  assert.match(lib.system(),/研究海洋/);
  const id=lib.id;
  await lib.create();assert.equal(lib.system(),'');
  await lib.select(id);assert.equal(lib.meta.character.name,'夏至');
});

test('theme persists, portraits are local to a profile and excluded from backup and model input',async t=>{
  const lib=instance(t);await lib.open();
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZbcAAAAASUVORK5CYII=';
  assert.deepEqual(lib.display(),{theme:'dark',art:null});
  assert.throws(()=>lib.setImage(png));assert.throws(()=>lib.setTheme('automatic'));
  lib.character({name:'星尘',description:''});
  const first=lib.id;
  lib.setTheme('light');lib.setImage(png);
  assert.throws(()=>lib.setImage(Buffer.from('<svg/>').toString('base64')));
  assert.throws(()=>lib.setImage('a'.repeat(12*1024*1024)));
  assert.deepEqual(lib.image(),{type:'image/png',data:png});
  assert.ok(lib.display().art);
  const archive=lib.backup();
  assert.ok(!JSON.stringify([archive,lib.describe(),lib.system()]).includes(png));
  await lib.restore(archive);
  assert.deepEqual(lib.display(),{theme:'light',art:null});
  assert.throws(()=>lib.image());
  await lib.select(first);assert.equal(lib.image().data,png);
  lib.setImage(null);assert.equal(lib.display().art,null);
  assert.equal(lib.backup().sha256,archive.sha256);
});

test('original frames → revision → fresh process-equivalent instance → switched channel, accepted body only',async t=>{
  const {url,bodies}=await provider(t);
  const lib=instance(t); await lib.open();
  const chat=new Chat(lib);
  lib.character({name:'海风',description:'说话简洁，喜欢看海。'});
  chat.configure({url,mode:'local',model:'one',stream:false,key:'only-process-credential'});
  await chat.ask('不要在新对话重放这句。');
  await chat.ask('项目演示安排在周五。',{remember:true});
  assert.equal(lib.view.active.length,1);
  const old=lib.view.active[0],oldEvent=lib.view.events[0];
  const next=await lib.note('项目演示改到下周一下午两点。',old);
  assert.deepEqual(lib.view.active,[next]);
  assert.equal((await lib.recall('项目演示'))[0].record_id,next);
  await assert.rejects(lib.note('再次修改',old));
  await chat.ask('项目演示现在定在哪天？');
  assert.doesNotMatch(JSON.stringify(bodies.at(-1)),/周五/);
  assert.ok(bodies.at(-1).messages[0].content.includes(next));
  assert.match(bodies.at(-1).messages[0].content,/[+-]\d\d:\d\d/);
  assert.ok(lib.frames().some(f=>f.text?.includes('周五')));
  lib.room();lib.close();
  // Simulate moving only primary data. Neither the merged index nor the
  // search cache should be required to reopen a profile.
  fs.rmSync(path.join(lib.root,'memory','merged'),{recursive:true,force:true});
  const reopened=new Library(lib.home);t.after(()=>reopened.close());
  await reopened.open();
  const switched=new Chat(reopened);
  assert.equal(switched.settings().hasKey,false);
  switched.configure({url,mode:'local',model:'two',stream:true});
  const deltas=[];
  const {answer}=await switched.ask('项目演示最后定在哪天？',{emit:p=>deltas.push(p.delta)});
  assert.equal(answer.text,'答周一下午两点');
  assert.equal(answer.text,deltas.join(''));
  assert.deepEqual(answer.used,[next]);
  const request=bodies.at(-1);
  assert.equal(request.model,'two');
  assert.equal(request.messages.length,2);
  assert.equal(request.tools,undefined);
  assert.match(request.messages[0].content,/海风/);
  assert.match(request.messages[0].content,/喜欢看海/);
  assert.ok(request.messages[0].content.includes(next));
  assert.doesNotMatch(JSON.stringify(request),/重放这句|周五/);
  assert.deepEqual(reopened.view.events.find(e=>e.record_id===old),oldEvent);
  assert.equal(bodies.length,4);
  const archive=reopened.backup();
  assert.doesNotMatch(JSON.stringify(archive),/only-process-credential|127\.0\.0\.1|\.merged|\.sqlite/);
  const moved=instance(t);
  await moved.restore(archive);
  assert.equal(moved.backup().sha256,archive.sha256);
  assert.deepEqual(moved.view.active,[next]);
  assert.equal((await moved.recall('项目演示'))[0].content,'项目演示改到下周一下午两点。');
  const prior=moved.id;
  await moved.create();
  assert.deepEqual(await moved.recall('项目演示'),[]);
  assert.equal(moved.describe().rooms.length,1);
  await moved.select(prior);
  assert.equal(moved.backup().sha256,archive.sha256);
});

test('backup is validated before switching and refuses tampering, orphaned sources or cycles',async t=>{
  const lib=instance(t);await lib.open();
  lib.character({name:'演示角色',description:''});
  const id=await lib.note('演示在周五');
  const newer=await lib.note('演示改到下周一',id);
  const oldId=lib.id,a=lib.backup();
  const bad=structuredClone(a);bad.data.character.name='破损';
  await assert.rejects(lib.restore(bad));
  for(const mutate of [
    d=>{d.rooms[0].id='../invalid';},
    d=>{d.events[0].source[0]='elsewhere';},
    d=>{d.events[1].content='不是原话';},
    d=>{d.events[0].supersedes=[newer];},
    d=>{d.events[1].supersedes=['missing'];},
    d=>{d.apiKey='x';},
    d=>{d.rooms[0].frames[1].seq=30;},
  ]){
    const b=structuredClone(a);mutate(b.data);assert.throws(()=>parseBackup(rehash(b)));
  }
  assert.equal(lib.id,oldId);assert.equal(lib.list().length,1);
  assert.equal(lib.backup().sha256,a.sha256);
});

test('no implicit network, no remote key reuse, no redirect, no provider error body saved, stop and retry',async t=>{
  const lib=instance(t);await lib.open();
  lib.character({name:'演示角色',description:''});
  const {url,bodies}=await provider(t),chat=new Chat(lib);
  await assert.rejects(chat.ask('你好'));
  assert.equal(lib.frames().length,1);
  assert.throws(()=>chat.configure({mode:'cloud',url:'https://example.invalid',model:'m',key:'demo'}));
  assert.throws(()=>chat.configure({mode:'local',url:'https://example.invalid',model:'m'}));
  chat.configure({mode:'cloud',url:'https://a.invalid/v1',model:'m',key:'mock',consent:true});
  assert.throws(()=>chat.configure({mode:'cloud',url:'https://b.invalid/v1',model:'m',reuse:true,consent:true}));
  assert.equal(bodies.length,0);
  chat.configure({mode:'local',url,model:'blocked'});
  await assert.rejects(chat.ask('你好'),/401/);
  chat.configure({mode:'local',url,model:'redirect'});
  await assert.rejects(chat.ask('你好',{retry:true}));
  chat.configure({mode:'local',url,model:'slow'});
  const c=new AbortController();setTimeout(()=>c.abort(),140);
  await assert.rejects(chat.ask('你好',{retry:true,signal:c.signal}),/停止/);
  assert.equal(lib.frames().length,2);
  chat.configure({mode:'local',url,model:'working'});
  await chat.ask('你好',{retry:true});
  assert.deepEqual(lib.frames().map(f=>f.type),['session','user','assistant']);
  assert.doesNotMatch(JSON.stringify(lib.backup()),/do-not-display/);
});

test('bounded memory selection and no mechanical replay of standalone notes',()=>{
  const rows=Array.from({length:6},(_,i)=>({record_id:'e'+i,content:'a'.repeat(1500)+i,occurred_at:'2026-01-06T10:00:00+08:00'}));
  const r=prepare('角色','日期',rows,[{type:'user',kind:'note',text:'x'},{type:'user',text:'yes'}]);
  assert.equal(r.picked.length,2);
  assert.equal(r.messages[1].content,'yes');
  assert.equal(r.messages.length,3);
  assert.doesNotMatch(r.messages[0].content,/"e2"/);
});

test('temporary onboarding uses a fresh room, has no profile side effects and the app reuses a single worker',async t=>{
  const lib=instance(t);await lib.open();
  const before=lib.describe(),worker=lib.atlas.worker.child.pid;
  const scratch=path.join(lib.home,'temporary');fs.mkdirSync(scratch);
  for(const day of ['周六','周日']){
    const answer=await trial(lib.home,day,scratch);
    assert.equal(answer.current,day+'下午看展。');
    assert.equal(answer.original,'周五下午看展。');
    assert.deepEqual(lib.describe(),before);
    assert.equal(lib.atlas.worker.child.pid,worker);
  }
  await assert.rejects(trial(lib.home,'周八',scratch));
  assert.ok(!fs.readdirSync(lib.home).some(p=>p.startsWith('.sample-')));
  assert.deepEqual(fs.readdirSync(scratch),[]);
  await lib.atlas.run(lib.root,'read');assert.equal(lib.atlas.worker.child.pid,worker);
  const closed=once(lib.atlas.worker.child,'close');
  lib.close();await closed;
  await lib.open();
  assert.deepEqual(lib.describe(),before);
});

test('reopen uses the app already owning this directory without returning a second address',async t=>{
  const lib=instance(t);
  let called;
  const main=await launch({home:lib.home,reopenPage:url=>{called=url;}});
  t.after(()=>main.close());
  const other=await launch({home:lib.home,reopenPage:()=>assert.fail()});
  assert.deepEqual(other,{reopened:true});assert.equal(called,main.url);
  const close=once(main.server,'close');main.close();await close;
});

test('duplicate originals retain independent sources, only the current correction is sent and restorable',async t=>{
  const lib=instance(t);await lib.open();lib.character({name:'河畔',description:''});
  const one=await lib.note('周五下午看展。');
  lib.room();const two=await lib.note('周五下午看展。');
  assert.deepEqual(new Set(lib.view.duplicates[0]),new Set([one,two]));
  assert.equal((await lib.recall('看展')).length,1);
  assert.equal(lib.backup().format,'silverveil-personal/1');
  const newer=await lib.note('周六下午看展。',two);
  assert.deepEqual(lib.view.active,[newer]);
  assert.deepEqual(new Set(lib.view.events.find(e=>e.record_id===newer).supersedes),new Set([one,two]));
  lib.room();
  const last=await lib.note('周日下午看展。',newer);
  const extra=await lib.note('我比较喜欢热茶。');
  const a=lib.backup();
  assert.equal(a.format,'silverveil-personal/2');
  assert.throws(()=>parseBackup({...a,format:'silverveil-personal/1'}));
  for(const change of [
    by=>{by(newer).supersedes=[one,extra];},
    by=>{by(newer).supersedes.push(one);},
    by=>{by(two).supersedes=[last];},
    by=>{by(extra).supersedes=[two];},
    by=>{by(one).supersedes=['missing'];},
  ]){
    const bad=structuredClone(a);change(id=>bad.data.events.find(e=>e.record_id===id));
    assert.throws(()=>parseBackup(rehash(bad)));
  }
  await lib.restore(a);assert.equal(lib.backup().sha256,a.sha256);
  const {url,bodies}=await provider(t);
  const chat=new Chat(lib);chat.configure({url,mode:'local',model:'one'});
  lib.room();
  const q='我们哪天去看展？';
  assert.deepEqual(await chat.preview(q),[last]);assert.equal(bodies.length,0);
  const {answer}=await chat.ask(q);
  assert.deepEqual(answer.used,[last]);
  assert.match(JSON.stringify(bodies[0]),/周日/);
  assert.doesNotMatch(JSON.stringify(bodies[0]),/周五|周六|热茶/);
  assert.deepEqual(await chat.preview('我喜欢听什么音乐？'),[]);
  assert.deepEqual(await chat.preview('我'),[]);
  assert.ok((await lib.recall('我',{manual:true})).length>=1);
});

test('follow-up paraphrases before a revision are withheld without rewriting the journal',()=>{
  const sid='s_0000000000000012',id='sv-0000000000000012-1';
  const view={active:['new'],events:[{record_id:id},{record_id:'new',recorded_at:new Date(50).toISOString(),supersedes:[id]}]};
  const turns=[
    {type:'user',t:5,seq:1},{type:'assistant',t:6,used:[id]},
    {type:'user',t:20,seq:3},{type:'assistant',t:30,used:[]},
    {type:'user',t:52,seq:5},{type:'assistant',t:60,used:['new']}
  ];
  assert.deepEqual(recentTurns(view,sid,turns).map(f=>f.t),[20,52,60]);
  assert.equal(turns.length,6);
});

test('review is local, a zero selection is binding across a failed send, retry and restore',async t=>{
  const lib=instance(t);await lib.open();lib.character({name:'海风',description:''});
  const old=await lib.note('周五下午看展。'),current=await lib.note('周日下午看展。',old);
  const other=await lib.note('午饭在湖边吃。');
  lib.room();
  const {url,bodies}=await provider(t),chat=new Chat(lib);
  chat.configure({mode:'local',url,model:'blocked'});
  const q='我们哪天去看展？';
  assert.deepEqual(await chat.preview(q),[current]);
  for(const chosen of [[old],[current,current],[],['unknown'],[1,2,3,4,5],null]){
    if(Array.isArray(chosen)&&!chosen.length)continue;
    await assert.rejects(chat.ask(q,{chosen}));
  }
  await assert.rejects(chat.ask(q,{revision:0}));
  assert.equal(lib.frames().length,1);assert.equal(bodies.length,0);
  await assert.rejects(chat.ask(q,{chosen:[]}),/401/);
  const backup=lib.backup();
  assert.equal(backup.format,'silverveil-personal/2');
  await lib.restore(backup);
  chat.configure({mode:'local',url,model:'working'});
  assert.deepEqual((await chat.ask(q,{retry:true})).answer.used,[]);
  assert.equal(bodies.length,2);assert.doesNotMatch(JSON.stringify(bodies),/周日|周五|湖边/);
  assert.equal(lib.frames().length,3);
  lib.room();const pick=await chat.ask(q,{chosen:[other]});
  assert.deepEqual(pick.answer.used,[other]);
  assert.match(JSON.stringify(bodies.at(-1)),/湖边/);
  assert.doesNotMatch(JSON.stringify(bodies.at(-1)),/周日|周五/);
  const invalid=structuredClone(lib.backup());
  invalid.data.rooms.find(r=>r.id===lib.meta.current).frames[1].chosen=['unknown'];
  assert.throws(()=>parseBackup(rehash(invalid)));
});

test('only the latest model window may save or refresh the list',async t=>{
  const lib=instance(t),chat=new Chat(lib);
  const current={mode:'local',model:'A',url:'http://127.0.0.1:1234/v1'};
  const first=chat.settings().revision;
  chat.configure({...current,revision:first});
  const loaded=chat.settings();
  assert.throws(()=>chat.configure({mode:'offline',revision:first}),/另一窗口/);
  await assert.rejects(chat.localModels({...current,revision:first}),/另一窗口/);
  assert.deepEqual(chat.settings(),loaded);
  assert.equal(new Chat(lib).settings().model,'A');
  chat.configure({...current,model:'B',revision:loaded.revision});
  assert.equal(new Chat(lib).settings().model,'B');
});

test('a damaged model file leaves notes accessible offline until explicit reconfiguration',async t=>{
  const lib=instance(t);await lib.open();lib.character({name:'安',description:''});
  const note=await lib.note('去看展。');
  const file=path.join(lib.home,'model.json');
  for(const raw of ['{"mode":', 'null', '{"mode":"local"}','{"mode":"unknown"}']){
    fs.writeFileSync(file,raw);
    const chat=new Chat(lib);
    assert.ok(chat.settings().invalidSettings);
    assert.equal(chat.settings().mode,'offline');
    assert.equal(chat.settings().ready,false);
    assert.equal(fs.readFileSync(file,'utf8'),raw);
    assert.ok((await lib.recall('看展')).some(r=>r.record_id===note));
    chat.configure({mode:'local',model:'demo',url:'http://localhost:1234/v1'});
    assert.equal(chat.settings().invalidSettings,false);
    assert.equal(new Chat(lib).settings().model,'demo');
  }
  fs.writeFileSync(file,'\uFEFF'+fs.readFileSync(file,'utf8'));
  assert.equal(new Chat(lib).settings().model,'demo');
});

test('a URL must remain valid after canonicalization and restart',t=>{
  const lib=instance(t),chat=new Chat(lib);
  const cfg={mode:'local',model:'演示',url:'http://127.0.0.1:11434/模型/v1/chat/completions/'};
  chat.configure(cfg);
  const current=chat.settings();
  assert.equal(current.url,'http://127.0.0.1:11434/%E6%A8%A1%E5%9E%8B/v1');
  assert.equal(new Chat(lib).settings().url,current.url);
  assert.throws(()=>chat.configure({...cfg,url:'http://localhost:1234/'+('模'.repeat(120))}),/缩短地址/);
  assert.deepEqual(chat.settings(),current);
  assert.equal(new Chat(lib).settings().url,current.url);
});

test('reopening a cloud profile restores the endpoint and stream choice but requires a new key',t=>{
  const lib=instance(t),chat=new Chat(lib);
  const cfg={mode:'cloud',model:'example',url:'https://example.invalid/v1',stream:false,consent:true};
  chat.configure({...cfg,key:'test-value-for-one-run'});
  assert.ok(chat.settings().ready);
  assert.ok(!JSON.stringify(chat.settings()).includes('test-value-for-one-run'));
  assert.ok(!fs.readFileSync(path.join(lib.home,'model.json'),'utf8').includes('test-value-for-one-run'));
  const fresh=new Chat(lib);
  assert.equal(fresh.settings().ready,false);
  assert.equal(fresh.settings().stream,false);
  assert.equal(fresh.settings().model,cfg.model);
  assert.equal(fresh.settings().url,cfg.url);
  assert.throws(()=>fresh.configure({...cfg,reuse:true}),/密钥/);
  fresh.configure({mode:'offline'});
  assert.equal(new Chat(lib).settings().mode,'offline');
});

test('the model picker accepts only usable, unique local model names',async t=>{
  const endpoint=http.createServer((req,res)=>{
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({data:[null,{},17,'x',' demo ','demo',' 雨 ','','\t','a\nb','x\0y','a'.repeat(161)].map(id=>({id}))}));
  });
  endpoint.listen(0,'127.0.0.1');await once(endpoint,'listening');
  t.after(()=>{endpoint.closeAllConnections();endpoint.close();});
  const chat=new Chat(instance(t));
  const list=await chat.localModels({url:'http://127.0.0.1:'+endpoint.address().port+'/v1'});
  assert.deepEqual(list,['x','demo','雨']);
  assert.equal(chat.settings().mode,'offline');
});

test('complete streams only, including terminal events with no trailing newline',async t=>{
  const lib=instance(t);await lib.open();lib.character({name:'海风',description:''});
  const {url}=await provider(t),chat=new Chat(lib);
  for(const ending of ['done','stop','stop-done','close','empty','error','error-done','bad','event','short']){
    lib.room();chat.configure({mode:'local',url,model:'part-'+ending,stream:true});
    const ok=['done','stop','stop-done'].includes(ending);
    if(ok)await chat.ask('测试');
    else await assert.rejects(chat.ask('测试'));
    assert.equal(lib.frames().filter(f=>f.type==='assistant').length,ok?1:0,ending);
    assert.equal(chat.settings().connection,ok?'ok':'failed');
  }
});
