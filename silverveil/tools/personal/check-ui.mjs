import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import http from 'node:http';
import readline from 'node:readline';
const require=createRequire(import.meta.url);
const {chromium}=require(process.env.SV_PLAYWRIGHT_CORE||'playwright-core');
const bundled=process.argv[2] && process.argv[2]!=='-';
const root=path.resolve(bundled?process.argv[2]:'.');
const out=path.resolve(process.argv[3]||'proof');fs.mkdirSync(out,{recursive:true});
fs.mkdirSync(path.resolve('lab'),{recursive:true});
const data=fs.mkdtempSync(path.resolve('lab','本机验收 '));
const node=bundled?path.join(root,'runtime','node.exe'):process.execPath;
const script=path.join(root,'silverveil','src','personal','server.mjs');
const env={...process.env, SV_PERSONAL_HOME:data,SV_TEST_LOG:'1'};
if(bundled){env.PATH=process.env.SystemRoot+'\\System32';delete env.PYTHONHOME;delete env.SV_PYTHON;}
const received=[];
let models=['本机测试模型','备用模型'];
const endpoint=http.createServer(async(req,res)=>{
  if(req.url==='/v1/models' && req.method==='GET'){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({data:models.map(id=>({id}))}));return;}
  let b='';for await(const c of req)b+=c;
  const body=JSON.parse(b);received.push(body);
  const text=(body.messages[0].content.includes('周一')?'周一下午两点。':'好的。');
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  res.write('data: '+JSON.stringify({choices:[{index:0,delta:{content:text}}]})+'\n\n');
  res.end('data: [DONE]\n\n');
});
endpoint.listen(0,'127.0.0.1');await once(endpoint,'listening');
const browser=await chromium.launch({headless:true,executablePath:process.env.SV_TEST_BROWSER||'C:/Program Files/Google/Chrome/Application/chrome.exe',
  args:['--disable-background-networking','--no-proxy-server','--disable-default-apps','--no-first-run']});
const ctx=await browser.newContext({acceptDownloads:true,locale:'zh-CN',viewport:{width:1440,height:900}});
const page=await ctx.newPage();
let child,err=[],pages=[],stages=[];
let url;
page.setDefaultTimeout(15000);
page.on('pageerror',e=>err.push(e.message));
page.on('console',e=>{if(e.type()==='error')err.push(e.text().slice(0,120));});
const requests={};
page.on('request',req=>{
  const u=new URL(req.url());
  requests[u.protocol]=(requests[u.protocol]||0)+1;
  const expected=url&&new URL(url).origin;
  if(!['http:','blob:'].includes(u.protocol)||u.origin!==expected)
    err.push('unexpected network '+u.protocol+' '+u.hostname);
});
const see=async s=>{await page.locator(s).first().waitFor({state:'visible'});};
const idle=()=>page.waitForFunction(()=>document.body.getAttribute('aria-busy')==='false');
const click=async s=>{await idle();await page.locator(s+':visible').first().click();await idle();};
const act=(op,parent='')=>click(parent+' [data-action="'+op+'"]');
const fill=(id,text)=>page.locator('#'+id).fill(text);
const shot=async name=>{
  await idle();await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  const dims=await page.evaluate(()=>[document.documentElement.scrollWidth-innerWidth,...[...document.querySelectorAll('main > section:not([hidden]),#feed,dialog[open]')].filter(x=>x.clientWidth).map(x=>x.scrollWidth-x.clientWidth)]);
  assert.ok(dims.every(n=>n<=2),name+' overflow '+JSON.stringify(dims));
  await page.screenshot({path:path.join(out,name+'.png'),animations:'disabled',caret:'hide'});pages.push(name);
};
const boot=async()=>{
  child=spawn(node,[script,'--headless'],{env,cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const read=readline.createInterface({input:child.stdout});
  child.stderr.on('data',s=>process.stderr.write(s));
  const line=new Promise((resolve,reject)=>{read.once('line',resolve);child.once('exit',code=>reject(Error('exited '+code)));});
  url=await line;assert.match(url,/^http:\/\/127\.0\.0\.1:\d+\/#/);
  await page.goto(url);await idle();
};
const exit=async()=>{
  const done=once(child,'exit');
  await act('exit');await act('quit');
  const guard=setTimeout(()=>{child.kill();},5000);
  const [code]=await done;clearTimeout(guard);assert.equal(code,0,'server did not exit cleanly');
};
const mobile=async (name)=>{
  for(const width of [390,320]){
    await page.setViewportSize({width,height:844});await shot(name+'-'+width);
  }
  await page.setViewportSize({width:1440,height:900});
};
try{
  await boot();
  const origin=new URL(url).origin;
  const bad=await fetch(origin+'/api',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{"op":"state"}'});
  assert.equal(bad.status,403);
  await see('#welcome');await shot('01-welcome');await mobile('welcome');
  for(const [width,height] of [[320,568],[667,375],[768,1024],[1280,720]]){
    await page.setViewportSize({width,height});await shot('welcome-short-'+width);
    await page.locator('[data-action="try"]').scrollIntoViewIfNeeded();
  }
  await page.setViewportSize({width:1440,height:900});
  assert.equal(await page.inputValue('#firstName'),'');
  await act('try');await see('#welcome');await see('#nameHint');assert.match(await page.innerText('#nameHint'),/起个名字/);
  await act('theme');assert.equal(await page.locator('html').getAttribute('data-theme'),'light');await shot('01b-day');await mobile('welcome-day');await act('theme');
  for(const day of ['周六','周日']){
    await act('demo');await see('#trialPick');
    if(day==='周六')await shot('01c-change');
    await click('#trialPick [data-id="'+day+'"]');await see('#trialResult');
    assert.equal(await page.innerText('#trialCurrent'),day+'下午看展。');
    assert.equal(await page.innerText('#trialOrigin'),'周五下午看展。');
    if(day==='周六'){await shot('01d-sample');await mobile('sample');}
    assert.ok(!fs.readdirSync(data).some(s=>s.startsWith('.sample-')));
  }
  await act('useMine');assert.equal(await page.inputValue('#firstName'),'');assert.equal(received.length,0);
  stages.push('try both dates without model, profile name or residual sample data');
  await click('#firstMore summary');
  await fill('firstName','海风');await fill('firstBio','喜欢航海，回答简洁。');await act('try');await see('#chat');
  await shot('02-offline');await mobile('offline');
  assert.equal(await page.locator('#points button').count(),0);
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await page.evaluate(()=>document.querySelector('#instrument').getAnimations({subtree:true}).length),0);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.setViewportSize({width:390,height:844});await act('rooms','header');await see('aside');await shot('02b-phone-drawer');
  await page.keyboard.press('Escape');assert.ok(await page.locator('#drawer').isHidden());
  await page.setViewportSize({width:1440,height:900});
  await act('add','#samples');await fill('note','项目演示定在周五下午两点。');await act('saveNote');await see('#messages [data-action=proof]');await shot('03-saved');
  await act('proof','#messages');await act('revise','#modal');await fill('note','项目演示改到下周一下午两点。');await act('saveNote');
  await act('new','.room-head');await page.reload();await see('#chat');await idle();
  assert.equal(await page.innerText('#submit'),'查找');
  await fill('question','项目演示');await page.locator('#question').press('Enter');await see('#matches .card');
  assert.equal(await page.locator('#messages .user').count(),0);
  assert.match(await page.locator('#matches').innerText(),/周一/);
  assert.doesNotMatch(await page.locator('#matches').innerText(),/周五/);await shot('04-recall');
  await act('proof','#matches');await see('dialog .history');await shot('05-source');await mobile('source');
  await act('jump','#modal');await see('.selected');stages.push('note, revise, new session, recall, exact source');
  await act('settings','nav');await shot('06-settings');await mobile('settings');
  // Generate a geometric, non-personal image as a file-picker fixture.
  const raster=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=320;canvas.height=400;
    const c=canvas.getContext('2d');c.fillStyle='#9f92d2';c.beginPath();c.arc(160,200,113,0,Math.PI*2);c.fill();
    c.fillStyle='#fff9e6';c.beginPath();c.arc(187,154,35,0,Math.PI*2);c.fill();
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const chooseImage=async()=>{
    const picker=page.waitForEvent('filechooser');await act('chooseArt');
    await (await picker).setFiles({name:'local-only.png',mimeType:'image/png',buffer:Buffer.from(raster,'base64')});
    await see('#portrait');await idle();
    assert.equal(await page.locator('#portrait').evaluate(el=>el.naturalWidth),320);
    assert.match(await page.locator('#portrait').getAttribute('src'),/^blob:/);
    assert.equal(await page.locator('#points button').count(),0);
  };
  await chooseImage();await shot('06b-custom');
  const originalProfile=JSON.parse(fs.readFileSync(path.join(data,'active.json'),'utf8')).id;
  const artFile=path.join(data,'profiles',originalProfile,'display-image.bin');
  assert.equal(fs.readFileSync(artFile).toString('base64'),raster);
  const download=page.waitForEvent('download');await act('export');const file=await download;
  const saved=path.join(data,'sample.json');await file.saveAs(saved);
  const backup=JSON.parse(fs.readFileSync(saved,'utf8'));
  assert.ok(!JSON.stringify(backup).includes(raster.slice(0,100)));
  assert.equal(backup.data.events.length,2);assert.equal(backup.data.character.name,'海风');
  await page.locator('#upload').setInputFiles(saved);
  await see('#modal [data-action=restore]');await act('restore','#modal');await see('#chat');
  assert.ok(await page.locator('#portrait').isHidden());
  assert.equal(await page.locator('#portrait').getAttribute('src'),null);
  assert.equal(await page.locator('#points button').count(),1);
  await act('memory','nav');await shot('07-library');assert.equal(await page.locator('#cards .card').count(),1);
  stages.push('real download, restore to separate root, current view only');
  await act('chat','nav');await act('new','.room-head');
  await act('model','.under');await shot('08-model');await mobile('model');
  assert.equal(await page.locator('#advanced').evaluate(x=>x.open),false);
  await act('studio');assert.match(await page.inputValue('#url'),/:1234/);
  await act('ollama');assert.match(await page.inputValue('#url'),/:11434/);
  await click('#advanced summary');
  await fill('url','http://127.0.0.1:'+endpoint.address().port+'/v1');await act('listModels');assert.equal(await page.locator('#modelName').inputValue(),'本机测试模型');
  await page.locator('#choicesList').selectOption('备用模型');
  assert.equal(await page.inputValue('#modelName'),'备用模型');
  await act('listModels');assert.equal(await page.inputValue('#modelName'),'备用模型');
  models=['本机测试模型'];await act('listModels');
  assert.equal(await page.inputValue('#choicesList'),'');
  await act('listModels');assert.equal(await page.inputValue('#choicesList'),'');
  assert.equal(await page.inputValue('#modelName'),'');
  assert.ok(await page.locator('#saveModel').isHidden());
  assert.equal(received.length,0);
  await page.locator('#choicesList').selectOption('本机测试模型');
  assert.ok(await page.locator('#saveModel').isVisible());
  stages.push('no silent substitution when the previous model disappears');
  await act('saveModel');assert.equal(await page.getAttribute('#status','data-connection'),'untried');
  await fill('question','记住：演示在周一');assert.ok(await page.locator('#remember').isChecked());
  await fill('question','上次说的项目演示，现在定在哪天？');assert.ok(!(await page.locator('#remember').isChecked()));await act('send');
  await see('#messages .trace');assert.equal(await page.getAttribute('#status','data-connection'),'ok');await shot('09-chat');await mobile('chat');
  assert.match(await page.innerText('#messages .trace-text'),/周一/);
  assert.doesNotMatch(await page.innerText('#messages .trace-text'),/周五/);
  await act('rooms','header');await shot('09b-drawer');await fill('roomSearch','上次说的');
  assert.equal(await page.locator('#rooms .room').count(),1);await fill('roomSearch','');
  await act('theme');await shot('09c-day');await act('closeRooms','aside');
  await mobile('chat-day');await act('theme');await click('#points button');
  await see('dialog .history');await act('dismiss');
  assert.equal(received.length,1);assert.equal(received[0].messages.length,2);
  assert.match(received[0].messages[0].content,/海风/);
  assert.match(received[0].messages[0].content,/周一/);
  assert.doesNotMatch(received[0].messages[0].content,/周五/);
  await act('evidence');await see('#modal .history');await shot('10-evidence');await act('dismiss');
  stages.push('localhost model protocol, accepted context, original quote');
  await act('new','.room-head');
  await fill('question','项目演示定在哪天？');await act('review');await see('#chosenRows input:checked');
  assert.equal(received.length,1);await shot('11-review');await mobile('review');
  await act('unpick');await act('confirmQuotes');await see('.trace.quiet');
  assert.equal(received.length,2);assert.doesNotMatch(JSON.stringify(received[1]),/周一|周五/);
  assert.equal(await page.locator('#messages .trace-text').count(),0);
  await act('evidence');assert.match(await page.innerText('#modal'),/没有发出/);await act('dismiss');
  await act('new','.room-head');await fill('question','那件事情到底怎么说的？');
  await act('review');assert.equal(received.length,2);await see('#addQuote');
  await fill('addQuote','演示');await click('#otherRows input');await see('#chosenRows input:checked');
  await act('confirmQuotes');await see('.trace:not(.quiet)');assert.equal(received.length,3);
  assert.match(JSON.stringify(received[2]),/周一/);assert.doesNotMatch(JSON.stringify(received[2]),/周五/);
  stages.push('local review, opt out, explicit alternate selection, separate wire evidence including zero');
  await act('settings','nav');await chooseImage();await act('theme');await act('chat','nav');
  await fill('question','项目演示在哪天');await act('send');await see('#messages .trace');
  assert.equal(received.length,4);assert.ok(!JSON.stringify(received).includes(raster.slice(0,100)));
  await exit();await boot();await see('#messages .trace');
  await see('#portrait');assert.equal(await page.locator('html').getAttribute('data-theme'),'light');
  await act('settings','nav');await act('clearArt');await act('removeArt');await see('#instrument');
  assert.ok(await page.locator('#portrait').isHidden());assert.ok(fs.existsSync(artFile));
  await act('chat','nav');assert.equal(await page.locator('#points button').count(),1);
  stages.push('day and night, motion reduction, room filter, star to revision history, local picture, restart, removal, isolation from model and backup');
  assert.match(await page.locator('#messages').innerText(),/周一/);
  await act('settings','nav');await act('blank');await act('blankConfirm');await see('#welcome');
  assert.equal(await page.inputValue('#firstName'),'');assert.equal(await page.inputValue('#firstBio'),'');
  assert.equal(await page.locator('#points button').count(),0);assert.ok(await page.locator('#portrait').isHidden());
  assert.doesNotMatch(await page.locator('#welcome').innerText(),/海风|项目演示/);
  await fill('firstName','初夏');await act('try');await act('memory','nav');assert.equal(await page.locator('#cards .card').count(),0);
  await act('settings','nav');await fill('name','海与晨星'.repeat(8));await act('savePerson');await act('chat','nav');
  await fill('question','今天的海风很轻。');await act('send');await see('#matches [data-action=noteSearch]');
  await act('noteSearch');assert.equal(await page.inputValue('#note'),'今天的海风很轻。');await act('dismiss','#modal');
  await click('#mode');await fill('note','f'.repeat(150)+' 演示');await act('saveNote');await see('#messages .user');
  for(const [width,height] of [[320,568],[360,720],[768,1024],[901,650],[1024,640],[1366,768],[1920,1080]]){
    await page.setViewportSize({width,height});
    await shot('long-'+width);
    await page.keyboard.press('Control+k');await see('#drawer');
    assert.ok((await page.locator('#roomSearch').evaluate(n=>n===document.activeElement)));
    await shot('drawer-'+width);
    await page.keyboard.press('Escape');assert.ok(await page.locator('#drawer').isHidden());
  }
  await page.setViewportSize({width:1440,height:900});
  stages.push('long names and messages, keyboard drawer, 320 to 1920 px');
  const line='f'.repeat(150)+' 演示';
  await act('new','.room-head');await click('#mode');await fill('note',line);await act('saveNote');
  await act('revise','#messages');await see('#note');assert.match(await page.innerText('#panel'),/一起更正 2 处/);
  await fill('note','演示改到周六');await act('saveNote');await act('memory','nav');
  assert.equal(await page.locator('#cards .card').count(),1);
  await act('proof','#cards');assert.equal(await page.locator('#panel .history').count(),2);await act('dismiss');
  stages.push('one correction covers two copies and preserves both sources');
  await act('settings','nav');await act('select');await act('selectConfirm');await act('memory','nav');
  assert.equal(await page.locator('#cards .card').count(),1);
  await act('settings','nav');
  const imgSelector='#profiles button[data-id="'+originalProfile+'"]';
  if(await page.locator(imgSelector).count()){await click(imgSelector);await act('selectConfirm');}
  await see('#portrait');await exit();
  assert.deepEqual(err,[]);stages.push('process restart, blank data, switch back, exit');
  assert.ok(requests['blob:']>=2);
  const result={passed:true,pages,stages,requests,provider:'local protocol fixture',errors:err};
  fs.writeFileSync(path.join(out,'acceptance.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify(result));
}catch(e){
  console.error('page error count',err.length,err[0]?.slice(0,120),'after',pages.at(-1));
  console.error((await page.locator('#notice,.error,#loading:visible').allTextContents()).join(' ').slice(-250));
  await page.screenshot({path:path.join(out,'error.png')});throw e;
}finally{
  if(child&&child.exitCode===null)child.kill();
  await browser.close();endpoint.closeAllConnections();endpoint.close();
  if(data.startsWith(path.resolve('lab')+path.sep))fs.rmSync(data,{recursive:true,force:true});
}
