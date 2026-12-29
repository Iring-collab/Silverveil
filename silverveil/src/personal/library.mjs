// Single-user local storage. The upstream journal and ATLAS events own the
// actual data. The small profile file only selects the character and room.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash, randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {rankMatches} from './relevance.mjs';
import {SessionStore} from '../session/store.mjs';
import {PersonaLayer, TIER} from '../persona/layer-core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const localPython = path.resolve(here, '../../../runtime/python/python.exe');
const maxArtBytes=8*1024*1024;
function imageType(bytes){
  if(bytes.length>=24 && bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a'
    && bytes.toString('ascii',12,16)==='IHDR')return 'image/png';
  if(bytes.length>=12 && bytes.subarray(0,3).toString('hex')==='ffd8ff')return 'image/jpeg';
  if(bytes.length>=16 && bytes.toString('ascii',0,4)==='RIFF' &&
    bytes.toString('ascii',8,12)==='WEBP' && ['VP8L','VP8 ','VP8X'].includes(bytes.toString('ascii',12,16)))return 'image/webp';
  throw new Notice('请选择 PNG、JPG 或 WebP 图片。');
}
const personaFile = 'argent/polaris/assets/persona/Persona_v1.0.md';
const sidPattern = /^s_[a-f0-9]{16}$/;
const profilePattern = /^p_[a-f0-9]{20}$/;
const eventPattern = /^sv-([a-f0-9]{16})-([1-9]\d{0,7})$/;
const hex = () => randomBytes(10).toString('hex');
const sha = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const time = n => new Date(n).toISOString();
const json = file => JSON.parse(fs.readFileSync(file,'utf8'));
export const MAX_ARCHIVE = 64 * 1024 * 1024;

export class Notice extends Error {}
export function check(ok, note = '资料格式不正确，请检查后再试。') {
  if (!ok) throw new Notice(note);
}
export function string(v, limit, empty=false) {
  check(typeof v === 'string' && (empty || v.trim()) && v.length <= limit && !v.includes('\0'));
  return v;
}
function safeKeys(o, keys) {
  check(o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every(k => keys.includes(k)));
}
function atomic(file, s) {
  const tmp = file + '.' + hex() + '.tmp';
  try {
    fs.writeFileSync(tmp, s, {flag:'wx',mode:0o600,flush:true});
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp,{force:true}); }
}
export function saveJSON(file,obj) { atomic(file, JSON.stringify(obj,null,2) + '\n'); }
function readCharacter(c,blank=false) {
  safeKeys(c,['name','description']);
  const name=string(c.name,32,blank).trim();
  check(!/[\r\n]/.test(name));
  return {name,description:string(c.description,6000,true).trim()};
}
function eventId(sid,seq) { return 'sv-'+sid.slice(2)+'-'+seq; }
function source(sid,seq) { return 'sessions/'+sid+'/frames.jsonl#seq-'+seq; }
function allIds(dir, re) {
  if(!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir,{withFileTypes:true}).filter(d=>d.isDirectory() && re.test(d.name)).map(d=>d.name);
}
// One pipe for this local app. Jobs are serialized by the HTTP host and
// carry a fresh profile directory. The worker keeps no search or user cache.
class Atlas {
  constructor(home){this.home=home;this.worker=null;}
  start(){
    const python=fs.existsSync(localPython)?localPython:(process.env.SV_PYTHON||(process.platform==='win32'?'python':'python3'));
    const child=spawn(python,['-I','-B','-X','utf8',path.join(here,'atlas.py'),this.home],{
      cwd:here,windowsHide:true,stdio:['pipe','pipe','pipe'],
      env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TMP:process.env.TMP,TEMP:process.env.TEMP,ARGENT_TRUSTED_PRIVATE:'1'}
    });
    const worker=this.worker={child,task:null};
    let result='',diagnostics='';
    const fail=message=>{
      if(this.worker===worker)this.worker=null;
      if(worker.task){
        if(process.env.SV_TEST_LOG==='1')console.error(diagnostics);
        clearTimeout(worker.task.timer);
        worker.task.reject(new Notice(message||'银辉无法核对资料，已停止这次操作。请检查原资料或备份。'));
        worker.task=null;
      }
      if(child.exitCode===null&&!child.killed)child.kill();
    };
    worker.fail=fail;
    child.stdout.setEncoding('utf8').on('data',s=>{
      result+=s;
      if(!result.includes('\n'))return;
      if(!worker.task)return fail();
      let value;
      try{value=JSON.parse(result);}catch{return fail('记忆程序没有返回有效结果。');}
      result='';clearTimeout(worker.task.timer);worker.task.resolve(value);worker.task=null;
      for(const stream of [child,...child.stdio])stream.unref?.();
    });
    child.stderr.setEncoding('utf8').on('data',s=>{diagnostics=(diagnostics+s).slice(-2000);});
    for(const stream of child.stdio)stream.on('error',()=>fail());
    child.on('error',()=>fail('缺少本机记忆运行环境，请使用完整的个人版目录。'));
    child.on('close',()=>fail());
    return worker;
  }
  run(root,op,fields={}){
    const worker=this.worker||this.start();
    check(!worker.task,'记忆正在处理上一项操作。');
    const data=JSON.stringify({root,op,...fields})+'\n';
    return new Promise((resolve,reject)=>{
      for(const stream of [worker.child,...worker.child.stdio])stream.ref?.();
      worker.task={resolve,reject,timer:setTimeout(()=>worker.fail('本机记忆处理超时，请检查资料后重试。'),60000)};
      worker.child.stdin.write(data);
    });
  }
  close(){
    const worker=this.worker;
    if(!worker)return;
    this.worker=null;
    if(worker.task)worker.fail();
    else worker.child.stdin.end();
  }
}

const eventKeys=['record_id','recorded_at','occurred_at','source','type','status','certainty','content','supersedes'];
// A portable archive has no arbitrary paths, settings, credentials, jobs,
// executable resources or indexes. Restore validates it before creating a profile.
export function parseBackup(archive) {
  safeKeys(archive,['format','sha256','data']);
  check(['silverveil-personal/1','silverveil-personal/2'].includes(archive.format) && archive.sha256===sha(archive.data),'备份不完整或版本不兼容，原资料未改动。');
  const d=archive.data;
  safeKeys(d,['character','current','rooms','events']);
  readCharacter(d.character);
  check(Array.isArray(d.rooms) && Array.isArray(d.events) && d.rooms.length && d.rooms.length<=20000);
  const rooms=new Map(),refs=[],events=new Map(),parents=new Set();
  for (const room of d.rooms) {
    safeKeys(room,['id','frames']);
    const {id,frames}=room;
    check(sidPattern.test(string(id,18)) && !rooms.has(id) && Array.isArray(frames) && frames.length);
    rooms.set(id,frames);
    for(const [idx,f] of frames.entries()) {
      check(f && f.seq===idx && Number.isSafeInteger(f.t) && f.t>0 && f.t<8640000000000000);
      if(!idx) {
        safeKeys(f,['type','t','seq','v','id','cwd','origin','timeRenderVersion','persona']);
        check(f.type==='session' && f.id===id && f.cwd==='.' && f.v===1 && f.origin==='personal' && f.persona===null && (f.timeRenderVersion==null||f.timeRenderVersion===1));
      } else {
        safeKeys(f,['type','t','seq','text','kind','model','used','chosen']);
        if(Object.hasOwn(f,'chosen')){
          check(archive.format==='silverveil-personal/2' && f.type==='user' && !f.kind && Array.isArray(f.chosen)
            && f.chosen.length<=4 && new Set(f.chosen).size===f.chosen.length);
          refs.push(...f.chosen);
        }
        check(['assistant','user'].includes(f.type));
        string(f.text,f.type==='user'?16000:160000);
        if(f.type==='assistant'){
          check(f.kind===undefined && Array.isArray(f.used) && f.used.length<=4);
          string(f.model,160);refs.push(...f.used);
        } else check((f.kind==null || f.kind==='note') && !Object.hasOwn(f,'used') && !Object.hasOwn(f,'model'));
      }
    }
  }
  check(rooms.has(d.current));
  for(const e of d.events){
    safeKeys(e,eventKeys);
    const m=eventPattern.exec(string(e.record_id,32));
    check(m && !events.has(e.record_id) && e.status==='active' && e.type==='decision' && e.certainty==='explicit');
    const sid='s_'+m[1],seq=Number(m[2]);
    const f=rooms.get(sid)?.[seq];
    check(f?.type==='user' && f.text===string(e.content,2400) && e.occurred_at===time(f.t)
      && typeof e.recorded_at==='string' && Number.isFinite(Date.parse(e.recorded_at))
      && time(Date.parse(e.recorded_at))===e.recorded_at);
    check(Array.isArray(e.source) && e.source.length===1 && e.source[0]===source(sid,seq));
    if(Object.hasOwn(e,'supersedes')){
      const a=e.supersedes;
      check(Array.isArray(a) && a.length>0 && (a.length===1 || archive.format==='silverveil-personal/2'));
      for(const id of a){
        check(typeof id==='string' && !parents.has(id));
        parents.add(id);
      }
    }
    events.set(e.record_id,e);
  }
  check(refs.every(id=>events.has(id)));
  // A correction may supersede several equal sources. Each source has at
  // most one successor. Validate the full graph, including secondary edges.
  const next=new Map();
  for(const e of d.events){
    let phrase;
    for(const id of e.supersedes||[]){
      const old=events.get(id);check(old);
      const normalized=old.content.trim().replace(/\s+/gu,' ');
      check(phrase===undefined||normalized===phrase);phrase=normalized;
      next.set(id,e.record_id);
    }
  }
  const done=new Set();
  for(const id of events.keys()){
    const seen=new Set();
    for(let v=id;v&&!done.has(v);v=next.get(v)){
      check(!seen.has(v));seen.add(v);
    }
    for(const v of seen)done.add(v);
  }
  return d;
}

export class Library {
  constructor(home) {
    this.home=path.resolve(home);
    this.atlas=new Atlas(this.home);
    this.profiles=path.join(this.home,'profiles');
    this.selector=path.join(this.home,'active.json');
    fs.mkdirSync(this.profiles,{recursive:true,mode:0o700});
  }
  // Appearance is local-only. The theme belongs to this installation, while
  // an optional picture belongs to just one profile. Neither enters the LLM.
  display(){
    let theme='dark';
    try{if(json(path.join(this.home,'display.json')).theme==='light')theme='light';}catch{}
    const stat=fs.statSync(this.artPath,{throwIfNoEntry:false,bigint:true});
    return {theme,art:stat?.isFile()?String(stat.mtimeNs):null};
  }
  setTheme(theme){
    check(['dark','light'].includes(theme));
    saveJSON(path.join(this.home,'display.json'),{theme});
  }
  get artPath(){return path.join(this.root,'display-image.bin');}
  setImage(data){
    check(this.meta.configured,'请先给角色起名。');
    if(data===null){fs.rmSync(this.artPath,{force:true});return;}
    check(typeof data==='string' && data.length<=4*Math.ceil(maxArtBytes/3),'请选 8 MB 以内的图片。');
    const bytes=Buffer.from(data,'base64');
    check(bytes.length<=maxArtBytes && bytes.toString('base64')===data,'无法读取图片。');
    imageType(bytes);
    atomic(this.artPath,bytes);
  }
  image(){
    check(fs.existsSync(this.artPath) && fs.statSync(this.artPath).size<=maxArtBytes,'图片已变更，请刷新。');
    const bytes=fs.readFileSync(this.artPath);
    return {type:imageType(bytes),data:bytes.toString('base64')};
  }
  async open(){
    if(fs.existsSync(this.selector)) return this.select(json(this.selector).id);
    return this.create();
  }
  async create(data=null){
    const id='p_'+hex(),root=path.join(this.profiles,id);
    fs.mkdirSync(root,{mode:0o700});
    let store;
    try{
      const character=data?readCharacter(data.character):{name:'',description:''};
      const view=await this.atlas.run(root,'start',{events:data?.events??[]});
      store=new SessionStore(root);
      let current;
      if(data){
        for(const room of data.rooms){
          const dir=store.dir(room.id);fs.mkdirSync(dir);
          atomic(path.join(dir,'frames.jsonl'),room.frames.map(f=>JSON.stringify(f)+'\n').join(''));
          store.rebuildIndex(room.id,{dryRun:false,backup:false});
          check(store.load(room.id).frames.length===room.frames.length);
        }
        current=data.current;
        check(view.events.length===data.events.length);
      }else{ current=store.create('.',null,{origin:'personal'}).id; }
      store.closeAll();
      saveJSON(path.join(root,'profile.json'),{character,current,created:Date.now(),configured:!!data});
      await this.select(id,view);
    }catch(err){
      store?.closeAll();
      if(this.id!==id) fs.rmSync(root,{recursive:true,force:true});
      throw err;
    }
  }
  async select(id,initial=null){
    check(profilePattern.test(string(id,22)) && allIds(this.profiles,profilePattern).includes(id));
    const root=path.join(this.profiles,id),meta=json(path.join(root,'profile.json'));
    readCharacter(meta.character,!meta.configured);
    // Untouched 0.1 installations carried a placeholder, never a user choice.
    if(!meta.configured)meta.character={name:'',description:''};
    const view=initial??await this.atlas.run(root,'read');
    const store=new SessionStore(root);
    try{
      check(sidPattern.test(meta.current) && store.load(meta.current));
      if(meta.configured)this.renderCharacter(root,meta.character);
      saveJSON(this.selector,{id});
    }catch(err){store.closeAll();throw err;}
    this.store?.closeAll();
    Object.assign(this,{id,root,meta,store,view});
  }
  renderCharacter(root,c){
    const file=path.join(root,personaFile);
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    const text='你叫'+c.name+'。'+(c.description?'\n'+c.description:'');
    if(!fs.existsSync(file) || fs.readFileSync(file,'utf8')!==text) atomic(file,text);
  }
  character(c){
    const character=readCharacter(c);
    this.saveMeta({character,configured:true});
    this.renderCharacter(this.root,character);
  }
  saveMeta(patch){
    const next={...this.meta,...patch};
    saveJSON(path.join(this.root,'profile.json'),next);
    this.meta=next;
  }
  system(){
    if(!this.meta.configured)return '';
    const layer=new PersonaLayer({budget:24000});
    const {loaded}=layer.load([{path:personaFile,tier:TIER.CORE,name:'角色设定'}],{root:this.root});
    check(loaded===1,'未能读取角色设定。');
    return layer.render({audience:'private'}).text;
  }
  list(){
    return allIds(this.profiles,profilePattern).map(id=>{
      const m=json(path.join(this.profiles,id,'profile.json'));
      return {id,name:m.configured?m.character.name:'未命名资料',created:m.created,configured:m.configured};
    }).sort((a,b)=>b.created-a.created);
  }
  ids(){return allIds(this.store.root,sidPattern);}
  frames(sid=this.meta.current) {
    check(sidPattern.test(string(sid,18)),'对话编号无效。');
    const room=this.store.load(sid);
    check(room,'找不到这段对话。');
    return room.frames;
  }
  room(sid){
    if(sid){this.frames(sid);}else{sid=this.store.create('.',null,{origin:'personal'}).id;}
    this.saveMeta({current:sid});
  }
  add(type,body){return this.store.append(this.meta.current,type,body);}
  describe(){
    const rooms=this.ids().map(id=>{
      const frames=this.frames(id);
      const first=frames.find(f=>f.type==='user');
      const id0=first?eventId(id,first.seq):'';
      const corrected=!!id0 && this.view.events.some(e=>e.supersedes?.includes(id0));
      return {id,title:first?.text.slice(0,50)||'新对话',corrected,empty:frames.length===1,at:frames.at(-1).t};
    }).sort((a,b)=>b.at-a.at);
    return {display:this.display(),profile:this.id,profiles:this.list(),character:this.meta.character,current:this.meta.current,configured:this.meta.configured,
      rooms,frames:this.frames().slice(1),...this.view};
  }
  async remember(seq,previous=null){
    const sid=this.meta.current,frame=this.frames()[seq];
    check(Number.isSafeInteger(seq) && frame?.type==='user' && frame.seq===seq,'只可从自己的原话保存记忆。');
    const rid=eventId(sid,seq);
    if(this.view.events.some(e=>e.record_id===rid))return rid;
    check(!previous || this.view.active.includes(previous),'这条记录已经更正，请打开最新版。');
    string(frame.text,2400);
    const record={record_id:rid,occurred_at:time(frame.t),recorded_at:time(Date.now()),
      type:'decision',certainty:'explicit',status:'active',content:frame.text,source:[source(sid,seq)],
      ...(previous?{supersedes:this.view.duplicates.find(g=>g.includes(previous))||[previous]}:{})};
    this.view=await this.atlas.run(this.root,'put',{events:[record]});
    check(this.view.active.includes(rid),'记忆未能生效。');
    return rid;
  }
  async note(text,previous=null){
    check(!previous || this.view.active.includes(previous),'已经有新版本，请刷新后再改。');
    const msg=this.add('user',{text:string(text,2400).trim(),kind:'note'});
    return this.remember(msg.seq,previous);
  }
  async recall(query,{manual=false}={}){
    string(query,16000);
    if(!this.view.active.length) return [];
    const {hits}=await this.atlas.run(this.root,'recall',{query});
    return rankMatches(this.view,hits,query,manual);
  }
  backup(){
    check(this.meta.configured,'请先为角色起名。');
    const data={character:this.meta.character,current:this.meta.current,
      rooms:this.ids().map(id=>({id,frames:this.frames(id)})),events:this.view.events};
    // Only use /2 when the archive needs non-legacy source or selection data.
    const multi=data.events.some(e=>e.supersedes?.length>1)||data.rooms.some(r=>r.frames.some(f=>Object.hasOwn(f,'chosen')));
    const archive={format:multi?'silverveil-personal/2':'silverveil-personal/1',sha256:sha(data),data};
    parseBackup(archive);
    check(Buffer.byteLength(JSON.stringify(archive))<=MAX_ARCHIVE,'这份资料已超过预览版 64 MB 的备份上限。');
    return archive;
  }
  async restore(archive) { await this.create(parseBackup(archive)); }
  close(){this.store?.closeAll();this.atlas.close();}
}
