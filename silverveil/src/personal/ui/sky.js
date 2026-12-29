'use strict';
// All sky geometry is built locally. User text is never interpolated into SVG.
const sky=(()=>{
  const get=id=>document.getElementById(id);
  let seed=937;
  const rand=()=>((seed=Math.imul(1664525,seed)+1013904223>>>0)/4294967296);
  const range=(n,f)=>Array.from({length:n},(_,i)=>f(i)).join('');
  const pt=(radius,angle)=>[Math.cos(angle*Math.PI/180)*radius,Math.sin(angle*Math.PI/180)*radius];
  const glint=(x,y,s)=>'<path transform="translate('+x+' '+y+') scale('+s+')" d="M0-12Q.8-1 9 0Q.8 1 0 12Q-.8 1-9 0Q-.8-1 0-12" fill="currentColor"/>';
  const dust=(n,w,h)=>range(n,i=>{
    const x=(w*rand()).toFixed(1),y=(h*rand()).toFixed(1);
    const size=(.35+rand()**3*1.25).toFixed(1);
    return '<circle cx="'+x+'" cy="'+y+'" r="'+size+'" opacity="'+(.2+rand()*.7).toFixed(2)+'"/>';
  });
  const field=get('skyfield');
  field.innerHTML='<defs>'+
    '<linearGradient id="trace"><stop stop-color="currentColor" stop-opacity=".6"/><stop offset=".68" stop-color="currentColor" stop-opacity=".05"/><stop offset="1" stop-color="currentColor" stop-opacity=".4"/></linearGradient>'+
    '<linearGradient id="silk"><stop stop-color="currentColor" stop-opacity="0"/><stop offset=".57" stop-color="currentColor" stop-opacity=".55"/><stop offset="1" stop-color="currentColor" stop-opacity=".06"/></linearGradient></defs>'+
    '<g fill="currentColor">'+dust(210,1440,900)+'</g>'+
    '<g fill="none" stroke="url(#trace)" stroke-width=".85">'+
      '<path d="M178 -120C-155 223 -49 778 653 920M-74 172Q222 -124 913 -72"/>'+
      '<path opacity=".55" d="M-220 133Q1140 497 1570 -220M-76 641Q1066 1044 1627 350"/>'+
      '<path opacity=".35" d="M-120 710Q720 1203 1578 574M678 -120Q1250 -72 1500 379"/></g>'+
    '<g class="twinkle">'+[[39,84,1],[62,514,.56],[205,746,.76],[840,153,.52],[1372,746,.8],[627,803,.38],[986,107,.65],[1320,200,.4],[556,231,.5],[92,333,.44]].map(a=>glint(...a)).join('')+'</g>'+
    '<g fill="none" stroke="url(#silk)" class="silk">'+range(38,i=>
      '<path stroke-width=".8" d="M156 '+(966+i*2)+' C785 '+(437+i*8)+' 1080 '+(999-i*8)+' 1710 '+(264+i*9)+'"/>')+'</g>';
  const ticks=range(144,i=>{
    const len=i%12===0?20:i%3===0?10:4;
    return '<path transform="rotate('+(i*2.5)+')" d="M0 -219v'+len+'" stroke-width="'+(len>5?1.2:.8)+'"/>';
  });
  const facets=range(8,i=>{
    const [x,y]=pt(118,i*45-90),[a,b]=pt(31,i*45-67.5),[c,d]=pt(31,i*45-112.5);
    return '<path d="M0 0L'+a+' '+b+' '+x+' '+y+'Z" fill="url(#quartz)" opacity="'+(i%2?.45:.9)+'"/>'+
      '<path d="M0 0L'+c+' '+d+' '+x+' '+y+'Z" fill="url(#quartzBack)" opacity="'+(i%2?.48:.92)+'"/>';
  });
  const planet=(x,y,r)=>'<circle cx="'+x+'" cy="'+y+'" r="'+(r*2.6)+'" fill="url(#shimmer)" opacity=".65"/><circle cx="'+x+'" cy="'+y+'" r="'+r+'" fill="url(#planet)" stroke="var(--pearl)" stroke-width=".6"/>';
  get('instrument').innerHTML='<defs>'+
    '<radialGradient id="shimmer"><stop stop-color="var(--shine)"/><stop offset=".19" stop-color="var(--glow)" stop-opacity=".8"/><stop offset=".65" stop-color="var(--mist)" stop-opacity=".28"/><stop offset="1" stop-color="var(--mist)" stop-opacity="0"/></radialGradient>'+
    '<radialGradient id="planet" cx="30%" cy="20%" r="79%"><stop stop-color="var(--shine)"/><stop offset=".49" stop-color="var(--pearl)"/><stop offset="1" stop-color="var(--violet)"/></radialGradient>'+
    '<linearGradient id="wire" x2=".93" y2=".45"><stop stop-color="currentColor" stop-opacity=".28"/><stop offset=".45" stop-color="var(--shine)"/><stop offset=".85" stop-color="currentColor" stop-opacity=".32"/><stop offset="1" stop-color="currentColor" stop-opacity=".86"/></linearGradient>'+
    '<linearGradient id="quartz" x2=".6" y2="1"><stop stop-color="var(--shine)"/><stop offset=".54" stop-color="var(--pearl)"/><stop offset="1" stop-color="var(--violet)"/></linearGradient>'+
    '<linearGradient id="quartzBack" x1=".9" y1=".9" x2=".1" y2=".1"><stop stop-color="var(--pearl)"/><stop offset=".3" stop-color="var(--glow)"/><stop offset=".88" stop-color="var(--violet)"/></linearGradient>'+
    '</defs>'+
    '<circle r="268" fill="url(#shimmer)" opacity=".47"/>'+
    '<g transform="translate(-296 -288)" fill="currentColor" opacity=".63">'+dust(145,592,572)+'</g>'+
    '<g fill="none" stroke="url(#wire)"><circle r="239" opacity=".61"/><circle r="228" opacity=".69" stroke-width="1.4"/>'+
    '<circle r="200" opacity=".35"/><circle r="174" opacity=".7" stroke-dasharray="1 8" stroke-linecap="round"/>'+
    '<path d="M-267 0H267M0 -272V271" opacity=".45"/>'+
    '<path d="M-14 -232L0-257 14-232 0-212ZM-11 230L0 249 11 230 0 217ZM-246 0l16-8 15 8-15 8ZM246 0l-16-8-15 8 15 8Z"/>'+
    '<path d="M-165 -176A241 241 0 0 1 98 -220A226 226 0 0 0 -165 -176" stroke="none" fill="url(#wire)" opacity=".76"/>'+
    '<path d="M222 60A231 231 0 0 1 50 224" stroke-width="2.4" opacity=".75"/></g>'+
    '<g fill="none" stroke="currentColor" opacity=".55" class="clock-ring">'+ticks+'</g>'+
    '<g class="caustic"><g fill="none" stroke="url(#wire)" stroke-width="1.05">'+
    '<ellipse rx="294" ry="86" transform="rotate(-28)"/><ellipse rx="289" ry="81" transform="rotate(-28)" opacity=".24"/>'+
    '<ellipse rx="252" ry="122" transform="rotate(56)" opacity=".65"/><ellipse rx="209" ry="93" transform="rotate(-62)" opacity=".51"/>'+
    '<circle r="124"/><circle r="117" stroke-dasharray=".5 7" stroke-linecap="round"/>'+
    '<path d="M-105-105 105 105M105-105 -105 105" opacity=".56"/></g>'+
    planet(-233,80,7.5)+planet(238,-160,12)+planet(-136,-154,4)+planet(76,198,4.5)+'</g>'+
    '<g class="twinkle">'+glint(0,-233,1.45)+glint(-181,-139,1.22)+glint(207,96,.84)+glint(-244,0,.6)+glint(0,260,.71)+'</g>'+
    '<g transform="rotate(10)"><g class="breathe"><circle r="143" fill="url(#shimmer)" opacity=".82"/>'+
    '<circle r="77" fill="none" stroke="var(--pearl)" stroke-width=".8" opacity=".78"/>'+
    '<path d="M0-164Q7-8 119 0Q7 8 0 164Q-7 8-119 0Q-7-8 0-164" fill="url(#quartz)" opacity=".84"/>'+
    '<g transform="scale(.69 .83)" opacity=".84">'+facets+'</g>'+
    '<path d="M0-103Q4-5 81 0Q4 5 0 103Q-4 5-81 0Q-4-5 0-103" fill="var(--shine)"/>'+
    '<circle r="40" fill="url(#shimmer)" opacity=".64"/></g></g>';
  // Fixed slots avoid hiding a target behind another on narrow screens.
  const positions=[[-120,-135],[149,-90],[45,169],[-167,44],[76,-157],[167,53],[-81,150],[-22,-173],
    [113,127],[-166,-49],[-27,170],[172,-18]];
  const list=get('points');
  let last='';
  function update(records,show,custom){
    const stage=get('stage');
    stage.hidden=false;
    stage.classList.toggle('art',custom);
    const count=get('starCount');
    count.hidden=!show;
    count.textContent=records.length?'✧　'+records.length+' 条记忆'+(custom?'':'　·　点星星查原话')+'　›':'✧　查看记忆　›';
    count.title=records.length?'打开记忆列表。星仪显示最近的 '+Math.min(positions.length,records.length)+' 条。':'打开记忆列表';
    const top=show&&!custom?records.slice(0,positions.length):[];
    const ids=top.map(e=>e.record_id).join('/');
    if(last===ids)return;
    last=ids;
    list.replaceChildren(...top.map((e,i)=>{
      const [x,y]=positions[i];
      const b=document.createElement('button');
      b.className='memory-point';b.dataset.action='proof';b.dataset.id=e.record_id;
      b.title='查原话 · '+new Date(e.occurred_at).toLocaleDateString('zh-CN')+'\n'+Array.from(e.content).slice(0,60).join('');
      b.setAttribute('aria-label','第 '+(i+1)+' 条记忆，'+b.title);
      b.style.left=(50+x/6)+'%';b.style.top=(50+y/6)+'%';
      return b;
    }));
  }
  return {update};
})();
