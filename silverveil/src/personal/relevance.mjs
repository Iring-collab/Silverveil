// Query-time ranking over ATLAS's verified current view, not a second index.
// A saved phrase can be shorter than the question. Shared question stems
// ("我喜欢什么…") provide no evidence that two topics are related.
const wordBreaker=new Intl.Segmenter('zh-CN',{granularity:'word'});
const normalize=s=>s.normalize('NFKC').toLowerCase().trim().replace(/\s+/gu,' ');
const stop=new Set(('我 我家 我的 我们 咱们 你 你的 你们 他们 她的 他的 他 她 它 它的 自己 这个 那个 这次 那次 上回 '+
  '什么 哪个 哪 多少 哪些 哪里 哪儿 怎样 怎么 如何 为什么 为啥 啥 什么样 什么时候 多久 几 点 分 天 种 趟 个 件 '+
  '上次 之前 以前 原来 最后 最终 现在 当初 一般 最近 平时 后来 重新 已经 说 说过 之前 提到 提过 说好 说的 约好 约定 安排 记住 记得 记忆 记录 还记得 还 '+
  '告诉 告诉我 帮 帮我 请 请问 问 想 知道 能 可以 需要 应该 是否 确定 定在 定 改为 改成 改 到 哪天 时间 日期 '+
  '是 的 在 了 有 和 或 及 吗 呢 嘛 啊 吧 去 不 就 也 跟 那 这 都 再 会 叫 喜欢 喜爱的 最爱 偏好 常用 常 大概 '+
  '不要 要不要 一点 一些 很多 一下 一样 一直 还是 还有 可能 几号 哪里 哪家 哪种 怎么样 直接 多大 大小 带点 时候 过去 过来 '+
  '请帮 来着 说了 再说 事情 有没有 能不能 可不可以 那边 想想 该去 我想 我要 我在 的话 的是 关于 曾经 知道 想起 提醒 提醒我 '+
  'a an the is are can you my i what when which where do did it me of to remember was we have for').split(' '));
const weak=new Set('吃 喝 用 看 坐 想要 爱 去 做 买 带 读 选 穿 叫 听 约 不吃 要 吗 名字 口味 时候 几点'.split(' '));
// Place, participant and occasion are useful context, but are rarely
// enough on their own to resolve a question about a different object.
const setting=/^(?:爸爸|妈妈|爸妈|家人|朋友|同事|哥哥|姐姐|弟弟|妹妹|生日|周末|节日|学校|公司|公园|车站|机场|附近|中心|门口|位置|地方|地址|地点|时间|名称|.*[街路站馆店园场])$/u;
const functional=/^(?:前|后|再|给|要|该|号|点|事|家|哪|那|这|多|少|好|拿|带|得|合|想|时|次|些|上|下|啦|呀|都|嘛|着|去|来|回|过|也|用|还|很|可|往|从)$/u;
const schedule=/^(?:周[一二三四五六日末天]|星期.|平日|工作日|早上|晚上|下午|上午|傍晚|中午|早晨|每天|每月|每年|每周|早晚|一早|下班|上班|每次|通常|一般|平常|经常|习惯|最喜欢|偏爱|喜欢的|常常|总是|经常会|常去|习惯于|常常会|倾向于)$/u;
function topics(q){
  const tokens=new Set(),unigrams=new Set(),times=new Set();
  let previous='';
  for(const t of wordBreaker.segment(q)){
    const raw=t.segment;
    const word=raw.length>1?raw.replace(/[了着]$/u,'').replace(/^过(?=.{2})/u,''):raw;
    if(!t.isWordLike||stop.has(raw)||stop.has(word)||functional.test(word)||/^[前后](?:来|去|到)$/.test(word)){previous='';continue;}
    if(schedule.test(word)){times.add(word);previous='';continue;}
    if(word.length>1&&!weak.has(word))tokens.add(word);
    if(word.length===1&&!weak.has(word))unigrams.add(word);
    if(previous&&word.length===1&&previous.length===1&&!/[\p{Number}]/u.test(previous+word))tokens.add(previous+word);
    previous=word;
  }
  // Addressing the speaker and asking about some other name ("我的猫…")
  // must not silently substitute for each other.
  const address=/(称呼我|叫我什么|我叫(什么|啥)|我的(昵称|名字)|怎么叫我)/u.test(q);
  if(address)for(const word of ['称呼','昵称','叫我'])tokens.add(word);
  if(/读.{0,5}书|书籍|读物/u.test(q))for(const word of ['小说','读书','书籍','读物'])tokens.add(word);
  if(!tokens.size)for(const word of unigrams)tokens.add(word);
  return Array.from(tokens.size?tokens:times).slice(0,40);
}

// Two similar descriptions can point at entirely different objects. Look
// for an incompatible qualifier around a shared phrase. Manual search
// deliberately stays broad, so the user can always inspect both quotes.
function conflictingSubject(q,body,anchors,shared,words){
  const missing=anchors.filter(a=>a.length>=2&&!shared.includes(a));
  if(!missing.length)return false;
  for(const term of missing){
    for(const common of shared){
      if(common.length<2)continue;
      const pos=body.indexOf(common);
      // Allow a short name whose characters occur in order in the long name.
      const prefix=body.slice(Math.max(0,pos-8),pos);
      const short=term.length===2&&prefix.includes(term[0])&&prefix.slice(prefix.indexOf(term[0])+1).includes(term[1]);
      if(words.has(term)&&q.includes(term+common)&&pos>=2&&!short&&q.indexOf(term)<3)return true;
      for(const [left,right] of [[term,common],[common,term]]){
        if(!q.includes(left+'的'+right))continue;
        if(shared.length<=2&&(left===term?body.includes('的'+common):body.includes(common+'的')))return true;
      }
    }
  }
  return shared.length===1&&shared[0].length<3&&missing.some(term=>term.length>=3);
}

export function rankMatches(view,hits,query,manual=false){
  const q=normalize(query.slice(0,1200));
  if(!q)return [];
  const anchors=topics(q);
  // A literal match of a standalone filler word is useful only when
  // someone explicitly searched for it.
  if(!manual&&!anchors.length)return [];
  const index=new Map(hits.flatMap((ids,i)=>ids.map(id=>[id,i])));
  const valid=new Set(view.active);
  const groups=new Map();
  const candidates=[];
  // Materialization already validates all active rows. Exact spans recover
  // short topics that a whole-question bigram threshold can legitimately miss.
  for(const row of view.events){
    if(!valid.has(row.record_id))continue;
    const content=normalize(row.content);
    const prior=groups.get(content);
    if(!prior||row.recorded_at>prior.recorded_at)groups.set(content,row);
  }
  for(const [body,row] of groups){
    const direct=body.includes(q);
    const shared=anchors.filter(a=>body.includes(a));
    if(!direct&&!shared.length)continue;
    const rank=index.get(row.record_id);
    let score=direct?32:0;
    for(const a of shared)score+=Math.min(a.length,5);
    if(rank!==undefined)score+=.5;
    if(!manual&&q.length===1&&!direct)continue;
    // Avoid sending unrelated records matched only on a generic short word.
    if(!direct&&!manual&&shared.length===1&&shared[0].length===1
      && (rank===undefined&&anchors.length>1))continue;
    candidates.push({row,body,score,shared,direct});
  }
  candidates.sort((a,b)=>b.score-a.score||b.row.recorded_at.localeCompare(a.row.recorded_at)||b.row.record_id.localeCompare(a.row.record_id));
  const best=candidates[0]?.score||0;
  if(manual)return candidates.slice(0,100).map(c=>c.row);
  const result=candidates.filter(c=>c.score>=best*.68);
  if(!result.length||result[0].direct)return result.slice(0,8).map(c=>c.row);
  // If several unrelated records match only the same fragment while the
  // distinct subject is missing, don't forward their text to a provider.
  const words=new Set(Array.from(wordBreaker.segment(q),w=>w.segment));
  const counts=new Map();
  for(const c of result)for(const key of c.shared)counts.set(key,(counts.get(key)||0)+1);
  return result.filter(c=>{
    if(conflictingSubject(q,c.body,anchors,c.shared,words))return false;
    const independent=c.shared.some(token=>counts.get(token)===1);
    const coverage=c.shared.reduce((n,a)=>n+a.length,0)/anchors.reduce((n,a)=>n+a.length,0);
    if(!independent&&coverage<.99)return false;
    if(coverage<.3 && c.shared.every(a=>a.length===1))return false;
    if(coverage<.85 && c.shared.every(a=>setting.test(a)||/^[\p{Script=Han}](?:完|好|过|到|开|走|来)$/u.test(a))
      && anchors.some(a=>!c.shared.includes(a)&&!setting.test(a)))return false;
    return true;
  }).slice(0,8).map(c=>c.row);
}
