// Silverveil Personal 0.3.1 — local single-user application, no production bootstrap.
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createHash, randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {Library, MAX_ARCHIVE, Notice, check, parseBackup} from './library.mjs';
import {Chat, ModelChanged} from './chat.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
const pages=new Map([['/',['index.html','text/html']],['/app.js',['app.js','text/javascript']],['/sky.js',['sky.js','text/javascript']],['/app.css',['app.css','text/css']],['/star.svg',['star.svg','image/svg+xml']]]);
const readBody=async(req)=>{
  let bytes=0;const chunks=[];
  for await(const b of req){
    bytes+=b.length;
    check(bytes<=MAX_ARCHIVE+2048,'文件太大。此版支持 64 MB 以内的备份。');
    chunks.push(b);
  }
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}
  catch{throw new Notice('无法读取这些数据。');}
};
const oneLine=body=>JSON.stringify(body)+'\n';

// A second desktop launch asks the running host to open its own window.
// The pipe never carries a browser address, credential or user content.
async function requestWindow(name){
  const client=net.createConnection(name);
  client.setTimeout(2200,()=>client.destroy());
  try{
    await once(client,'connect');
    client.write('window');
    const [reply]=await Promise.race([once(client,'data'),once(client,'close').then(()=>[''])]);
    return String(reply)==='opened';
  }catch{return false;}finally{client.destroy();}
}
// The two-click trial uses ordinary ATLAS writes and a fresh room. No
// sample identity or record is created in the user's library.
export async function trial(home,day,scratch=tmpdir()) {
  check(day==='周六'||day==='周日','请重新选择日期。');
  // This example only ever contains the two synthetic lines below. Keep
  // its writes off portable drives where system temp space is available.
  let temp,sample;
  try{
    try{temp=fs.mkdtempSync(path.join(scratch,'Silverveil-demo-'));}
    catch{temp=fs.mkdtempSync(path.join(home,'.sample-'));}
    sample=new Library(temp);
    await sample.open();
    const old=await sample.note('周五下午看展。');
    const updated=await sample.note(day+'下午看展。',old);
    const prior=sample.meta.current;
    sample.room();
    const question='我们哪天去看展？';
    const hits=await sample.recall(question);
    const original=sample.view.events.find(e=>e.record_id===old);
    check(sample.meta.current!==prior&&hits.length===1&&hits[0].record_id===updated&&
      hits[0].supersedes.includes(old)&&original,'未能在新对话里核验更正。');
    return {question,current:hits[0].content,original:original.content};
  }finally{
    sample?.close();
    if(temp)fs.rmSync(temp,{recursive:true,force:true,maxRetries:3,retryDelay:100});
  }
}

export async function launch({home,watch=false,reopenPage=null}){
  fs.mkdirSync(home,{mode:0o700,recursive:true});
  const id=createHash('sha256').update(fs.realpathSync(home).toLowerCase()).digest('hex').slice(0,28);
  let openAgain=null;
  const lock=net.createServer(s=>{
    s.on('error',()=>s.destroy());
    s.setTimeout(2200,()=>s.destroy());
    s.once('data',packet=>{
      if(String(packet)==='window'&&openAgain?.())s.end('opened');
      else s.end();
    });
  });
  const name=process.platform==='win32'?'\\\\.\\pipe\\sv-personal-'+id:path.join(home,'.instance-'+id);
  try{lock.listen(name);await once(lock,'listening');}
  catch{
    if(reopenPage&&await requestWindow(name))return {reopened:true};
    throw new Notice('这份资料已在使用。刚关掉旧窗口的话，请约 20 秒后再打开。');
  }
  const library=new Library(home);
  let chat;
  try{await library.open();chat=new Chat(library);}
  catch(e){library.close();lock.close();throw e;}
  const secret=randomBytes(32).toString('hex');
  let origin='',busy=false,stop=null,ended=false,timer,closing=false;
  const visits=new Map();
  let last=Date.now();
  const state=()=>({...library.describe(),model:chat.settings()});
  const close=()=>{
    if(ended)return;
    if(busy){closing=true;stop?.abort();return;}
    ended=true;
    clearInterval(timer);library.close();lock.close();
    // Chromium may hold an unused speculative connection. With no job in
    // progress the last response has already been flushed, so close it too.
    server.close();server.closeAllConnections();
  };
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const send=(status,payload)=>{
      if(res.destroyed||res.writableEnded)return;
      if(!res.headersSent) res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
      res.end(oneLine(payload));
    };
    let owner=false;
    try{
      if('http://'+req.headers.host!==origin)return send(403,{error:'请重新打开本机应用。'});
      if(req.method==='GET' && pages.has(req.url)){
        const [file,type]=pages.get(req.url);
        const data=fs.readFileSync(path.join(here,'ui',file));
        res.writeHead(200,{'Content-Type':type+'; charset=utf-8'});
        return res.end(data);
      }
      if(req.method!=='POST'||req.url!=='/api')return send(404,{error:'没有这个页面。'});
      if(req.headers['x-silverveil']!==secret || req.headers.origin!==origin ||
         req.headers['content-type']!=='application/json')return send(403,{error:'请用本次启动打开的窗口。'});
      const args=await readBody(req);
      check(args && typeof args==='object' && typeof args.op==='string');
      const tab=String(args.tab??'primary').slice(0,64);
      last=Date.now();
      if(args.op==='leave'){
        visits.delete(tab);return send(200,{ok:true});
      }
      visits.set(tab,last);
      if(args.op==='ping')return send(200,{ok:true});
      if(args.op==='stop'){stop?.abort();return send(200,{ok:true});}
      if(args.op==='exit'){res.setHeader('Connection','close');res.once('finish',()=>setImmediate(close));send(200,{ok:true});return;}
      if(busy||closing)return send(409,{error:'上一项操作还在进行，请稍候。'});
      busy=owner=true;
      if(!['state','folder'].includes(args.op)){
        check(args.profile===library.id && args.room===library.meta.current,'另一窗口已经切换资料或对话，请刷新。');
      }
      switch(args.op){
        case 'state':break;
        case 'trial':return send(200,await trial(library.home,args.day));
        case 'theme':library.setTheme(args.theme);break;
        case 'setImage':library.setImage(args.data);break;
        case 'image':return send(200,library.image());
        case 'character':library.character(args.character);break;
        case 'configure':chat.configure(args.model);break;
        case 'models':return send(200,{models:await chat.localModels(args)});
        case 'room':library.room(args.id);break;
        case 'remember': await library.remember(args.seq);break;
        case 'note': await library.note(args.text,args.previous);break;
        case 'search':return send(200,{results:await library.recall(args.text,{manual:true})});
        case 'suggest':return send(200,{suggested:await chat.preview(args.text)});
        case 'chat':{
          const ctrl=stop=new AbortController();
          res.once('close',()=>{if(!res.writableEnded)ctrl.abort();});
          res.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8'});
          const emit=payload=>{if(!res.destroyed)res.write(oneLine(payload));};
          await chat.ask(args.text,{remember:args.remember===true,retry:args.retry===true,chosen:args.chosen,revision:args.revision,signal:ctrl.signal,emit});
          return send(200,{state:state()});
        }
        case 'backup':return send(200,library.backup());
        case 'preview':{
          const d=parseBackup(args.archive);
          return send(200,{name:d.character.name,rooms:d.rooms.length,events:d.events.length});
        }
        case 'restore':await library.restore(args.archive);chat.forget();break;
        case 'select':await library.select(args.id);chat.forget();break;
        case 'blank':await library.create();chat.forget();break;
        case 'folder':return send(200,{folder:library.home});
        default:throw new Notice('未知的请求。');
      }
      send(200,{state:state()});
    }catch(e){
      if(e instanceof ModelChanged)return send(409,{error:e.message,modelChanged:chat.settings()});
      if(process.env.SV_TEST_LOG==='1' && !(e instanceof Notice))console.error(e.name,e.code);
      send(400,{error:e instanceof Notice?e.message:'操作没有完成。请检查本机资料目录和可用空间。'});
    }finally{
      if(owner){busy=false;stop=null;last=Date.now();if(closing)setImmediate(close);}
    }
  });
  server.requestTimeout=45000;
  server.listen(0,'127.0.0.1');
  try{await once(server,'listening');}catch(e){close();throw e;}
  origin='http://127.0.0.1:'+server.address().port;
  if(reopenPage)openAgain=()=>{
    if(ended||closing)return false;
    last=Date.now();
    reopenPage(origin+'/#'+secret);
    return true;
  };
  if(watch)timer=setInterval(()=>{
    const now=Date.now();
    for(const [key,seen] of visits)if(now-seen>180000)visits.delete(key);
    if(!busy && !visits.size && now-last>(last===first?90000:18000))close();
  },3000);
  const first=last;
  return {url:origin+'/#'+secret,close,server};
}
function openBrowser(url){
  const [file,args]=process.platform==='win32'?['rundll32.exe',['url.dll,FileProtocolHandler',url]]:
    process.platform==='darwin'?['open',[url]]:['xdg-open',[url]];
  const p=spawn(file,args,{windowsHide:true,stdio:'ignore',detached:true});
  p.on('error',()=>console.error('请在本机浏览器打开显示的地址。'));
  p.unref();
}
async function main(){
  const home=process.env.SV_PERSONAL_HOME||path.resolve(here,'../../../personal-data');
  const headless=process.argv.includes('--headless');
  const piped=process.argv.includes('--desktop');
  const app=await launch({home,watch:!headless,reopenPage:piped&&!headless?openBrowser:null});
  if(app.reopened){process.stdout.write('opened\n');return;}
  if(piped||headless||process.stdout.isTTY)process.stdout.write(app.url+'\n');
  if(!piped&&!headless)openBrowser(app.url);
  process.once('SIGINT',app.close);process.once('SIGTERM',app.close);
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) main().catch(e=>{
  console.error(e instanceof Notice?e.message:'Silverveil 启动失败，请检查安装文件与资料目录。');
  process.exitCode=1;
});
