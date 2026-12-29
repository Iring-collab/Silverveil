// 会话存储 —— 写入即索引。
//
// 目录结构：
//   data/sessions/<sessionId>/
//       frames.jsonl     每行一帧（裸文本，不压缩）
//       index.jsonl      每行一条索引（seq / type / t / text）
//
// ★ 索引与写入在同一次调用里完成 —— 这是解耦后的核心约定：
//   索引不再依赖压缩，压缩变成纯可选的后处理。

import fs from 'node:fs';
import { sessionOptions } from './session-options.mjs';
import path from 'node:path';
import { FRAME, newSessionId, nowMs, sessionHeader, extractText } from './frame.mjs';
import { StringDecoder } from 'node:string_decoder';
import { withIdleSnapshot, appendIdlePair, IDLE_MAX_APPEND_BYTES } from './idle-snapshot.mjs';
import { span as spanSync } from '../util/sync-timer.mjs';

/**
 * 把一个查询切成检索单元。
 * ★ 为什么不只用整串：中文没有空格，一个问句很少逐字出现在历史里。
 *   「传输层那件事」必须能搜到「传输层拆分这件事」—— 所以要切。
 *   · 中文：连续的汉字按 2-gram 切（「传输层拆分」→ 传输/输层/层拆/拆分）
 *   · 英文数字：按词切（长度 ≥2 才留，避免 a / is 这种）
 */
/**
 * 一行的小写文本：**按需算，算完记住**。
 *
 * ★★ 2026-11-17（阶段 1）：建库时对 245,576 行各做一次 toLowerCase 是 cache 段的大头
 *   （实测 cache 段 2.6~4.3 秒）。而小写只在 search() 里用得到 ——
 *   启动时把整库都小写一遍，等于给每一行都付一次「也许永远不检索」的成本。
 *   现在只在真正检索到这一行时才小写，并写回 r.tl 记住。
 *   代价：某个会话第一次被搜时多一次小写；换来的是启动时不做 24 万次无用功。
 */
function tlOf(row) {
  if (row.tl === null || row.tl === undefined) row.tl = String(row.text || '').toLowerCase();
  return row.tl;
}

export function tokenize(text) {
  const src = String(text || '').toLowerCase();
  const out = new Set();
  const runs = src.match(/[\u4e00-\u9fa5]+|[a-z0-9_]+/g) || [];
  for (const r of runs) {
    if (/^[\u4e00-\u9fa5]+$/.test(r)) {
      if (r.length === 1) { out.add(r); continue; }
      for (let i = 0; i + 2 <= r.length; i++) out.add(r.slice(i, i + 2));
    } else if (r.length >= 2) {
      out.add(r);
    }
  }
  return [...out];
}

/**
 * 只读文件第一行（最多读 4KB）。
 * ★ 不要用 readFileSync().split('\n')[0] —— 那是把整个文件读进内存。
 *   会话文件可以到 300MB+，一次 list 就废了。
 */
function readFirstLine(fp) {
  let fd;
  try {
    fd = fs.openSync(fp, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    if (n <= 0) return '';
    const s = buf.subarray(0, n).toString('utf8');
    const i = s.indexOf('\n');
    return i >= 0 ? s.slice(0, i) : s;
  } catch { return ''; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

/**
 * 读文件第一行（最多 4KB），**顺带把 stat 一起带回来**。
 *
 * ★★ 2026-11-17（阶段 1）：为什么不是「existsSync + open/read/close + statSync」。
 *   原来 #metaOf 每个会话要 5 次系统调用（1408 个会话 ≈ 7000 次），
 *   实测 list 段占索引建库的 2.3~5.6 秒，是最大的一块之一。
 *   现在从**同一个 fd** 上 fstatSync 拿 size/mtime，并且不再单独 existsSync
 *   （文件不在时 openSync 直接抛，try/catch 已经兜住了）—— 5 次降到 3 次。
 *
 * @returns {{line:string,size:number,mtimeMs:number}|null} 读不出来 → null
 */
function readFirstLineWithStat(fp) {
  let fd;
  try {
    fd = fs.openSync(fp, 'r');
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, 4096, 0);
    const st = fs.fstatSync(fd);
    if (n <= 0) return { line: '', size: st.size, mtimeMs: st.mtimeMs };
    const str = buf.subarray(0, n).toString('utf8');
    const i = str.indexOf('\n');
    return { line: i >= 0 ? str.slice(0, i) : str, size: st.size, mtimeMs: st.mtimeMs };
  } catch { return null; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

/**
 * 让出事件循环一次，让排队中的 I/O（HTTP 请求 / 定时器）先跑完它们的回调。
 * ★ setImmediate 走 libuv 的 check 阶段：让出一次几十微秒；setTimeout(0) 在 Windows
 *   上有 ~1ms 的定时器粒度，几百次让出就是几百毫秒 —— 所以优先用前者。
 */
function yieldToLoop() {
  return new Promise((resolve) => {
    if (typeof setImmediate === 'function') setImmediate(resolve);
    else setTimeout(resolve, 0);
  });
}

/** 清单缓存格式版本。v2 = 含 lastT（末帧真实时间），v1 及更早不采信。 */
const META_CACHE_VERSION = 2;

/** 读末帧窗口：起始 64KB，不够就 ×4 扩大，上限 4MB。 */
const TAIL_WINDOW_START = 64 * 1024;
const TAIL_WINDOW_MAX = 4 * 1024 * 1024;

/**
 * 读 frames.jsonl 里**最后一个含 t 的帧**的 t（毫秒）。读不出来 → 0。
 *
 * ★★ 2026-12-11：会话列表的排序键从「文件 mtime」换成这个。
 *   起因：ATLAS 记忆治理的 frames pass 会原地重写 frames.jsonl（tmp + rename），
 *   文件 mtime 因此被刷成"处理时刻"。2026-12-11 11:39 那一次重写了 1133 个会话，
 *   它们的 mtime 全变成 11:39，整批跳到会话列表顶部、彼此按处理顺序乱排。
 *   而帧内的 t 是写入时定下的原始时间：折叠是 `{...frame, content: refText}`
 *   展开替换，不增删帧、不改 t —— 所以 t 才是可信的"最后活动时间"。
 *
 * ★ 只读文件尾部，绝不 readFileSync 整个文件：最大的会话有 19.6MB，
 *   全量读会把 list 从 130ms 拖到几秒。
 * ★ 末行可能是写到一半的半截 JSON（进程被杀/正在追加），解析失败就往前找，
 *   不能因此把整个会话判成"没有时间"。
 */
function readLastFrameT(fp, activity = null) {
  let fd;
  try {
    fd = fs.openSync(fp, 'r');
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return 0;
    let win = Math.min(TAIL_WINDOW_START, size);
    for (;;) {
      const start = size - win;
      const buf = Buffer.allocUnsafe(win);
      const n = fs.readSync(fd, buf, 0, win, start);
      const lines = buf.subarray(0, n).toString('utf8').split('\n');
      // 窗口没覆盖到文件开头时，第一行是被截断的半行 —— 丢掉，别拿它当帧
      if (start > 0 && lines.length > 1) lines.shift();
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const frame = JSON.parse(line);
          const t = Number(frame.t);
          // Keep the prior listing time on cold rebuilds too. Do not rewind
          // the physical file clock, which is needed for change detection.
          if (activity && frame.maintenance === 'idle-checkpoint' &&
              ((frame.type === 'summary' && frame.kind === 'native-checkpoint') ||
               (frame.type === FRAME.EVENT && frame.kind === 'huanqi-native-compact')) &&
              Number.isFinite(t) && t > 0 && Number.isFinite(frame.activityMtimeMs) &&
              frame.activityMtimeMs > 0) activity.mtime = frame.activityMtimeMs;
          if (Number.isFinite(t) && t > 0) return t;
        } catch { /* 半截行，继续往前找 */ }
      }
      if (start <= 0 || win >= TAIL_WINDOW_MAX) return 0;
      win = Math.min(win * 4, TAIL_WINDOW_MAX);
    }
  } catch { return 0; }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

/**
 * 会话列表排序键：末帧 t 优先，其次文件 mtime，最后 createdAt。
 * 三级回退是为了让没有 lastT 的旧条目（旧缓存 / 读不出的文件）仍能稳定排序，
 * 不至于因为缺字段全挤到末尾。
 */
function sessionSortKey(m) {
  if (!m) return 0;
  const lt = Number(m.lastT || 0);
  if (lt > 0) return lt;
  const mt = Number(m.mtime || 0);
  if (mt > 0) return mt;
  return Number(m.createdAt || 0);
}

// Only the live, single-use continuity writer opts in. No reopening for write,
// no claim replay, no rollback or truncation of bytes that may belong to another writer.
function writeClaim233(fd, file, line) {
  const fail = () => { throw new Error('continuity frame write unconfirmed'); };
  const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs &&
    a.uid === b.uid && a.gid === b.gid && a.mode === b.mode && b.nlink === 1n && b.isFile();
  const same = (a, b) => sameFile(a, b) && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
  const state = () => {
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.ino || st.nlink !== 1n || !same(st, fs.lstatSync(file, { bigint: true }))) fail();
    return st;
  };
  // New rooms are normally tiny. Large or unreadable prefixes allow one write only.
  const readPrefix = (st) => {
    if (st.size > 1048576n) return null;
    let reader;
    try {
      reader = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      if (!same(st, fs.fstatSync(reader, { bigint: true }))) return null;
      const b = Buffer.alloc(Number(st.size));
      if (b.length && fs.readSync(reader, b, 0, b.length, 0) !== b.length) return null;
      return same(st, fs.fstatSync(reader, { bigint: true })) ? b : null;
    } catch { return null; }
    finally { if (reader !== undefined) fs.closeSync(reader); }
  };
  const data = Buffer.from(line, 'utf8');
  const before = state();
  const prefix = readPrefix(before);
  if (!same(before, state())) fail();
  let n;
  try {
    n = fs.writeSync(fd, data, 0, data.length, null);
  } catch (e) {
    if (e?.code !== 'EINTR' && e?.code !== 'ENOSPC') throw e;
    n = 0;
  }
  if (!Number.isSafeInteger(n) || n < 0 || n > data.length) fail();
  const after = state();
  if (!sameFile(before, after) || after.size !== before.size + BigInt(n)) fail();
  if (n === data.length) return;
  if (!prefix || (n === 0 && !same(before, after))) fail();
  const now = readPrefix(after);
  if (!now || !now.subarray(0, prefix.length).equals(prefix) ||
      !now.subarray(prefix.length).equals(data.subarray(0, n)) || !same(after, state())) fail();

  // Only the missing suffix on the same open descriptor, at most once.
  if (fs.writeSync(fd, data, n, data.length - n, null) !== data.length - n) fail();
  const end = state();
  if (!sameFile(after, end) || end.size !== before.size + BigInt(data.length)) fail();
}

// A writer that stopped mid-line must not make the next valid JSON record part
// of that line. Inspect only the final byte when first opening a nonempty file.
function separateLine233(fd, file, st) {
  if (st.size === 0n || !st.isFile() || !st.ino || st.nlink !== 1n) return;
  let reader;
  try {
    reader = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    // Preserve the existing writer on write-only paths. Never widen access.
    if (e?.code === 'EACCES' || e?.code === 'EPERM' || e?.code === 'ELOOP') return;
    throw e;
  }
  try {
    const same = (s) => s.dev === st.dev && s.ino === st.ino && s.nlink === 1n && s.isFile() &&
      s.size === st.size && s.mtimeNs === st.mtimeNs && s.ctimeNs === st.ctimeNs;
    const last = Buffer.alloc(1);
    if (!same(fs.fstatSync(reader, { bigint: true })) ||
        fs.readSync(reader, last, 0, 1, st.size - 1n) !== 1) throw new Error('session tail unavailable');
    if (!same(fs.fstatSync(fd, { bigint: true })) ||
        !same(fs.lstatSync(file, { bigint: true }))) throw new Error('session tail changed');
    if (last[0] === 10) return;
    if (fs.writeSync(fd, '\n') !== 1) throw new Error('session separator write unconfirmed');
  } finally { fs.closeSync(reader); }
}

export class SessionStore {
  constructor(dataDir) {
    this.root = path.join(dataDir, 'sessions');
    /** 归档会话目录（按需懒建，只读模式不写盘） */
    this.archiveRoot = path.join(dataDir, 'sessions-archive');
    /** 数据目录（清单缓存放这儿，与 _index.cache 做邻居） */
    this.dataDir = dataDir;
    fs.mkdirSync(this.root, { recursive: true });
    this.cache = new Map();
    /** 会话缓存上限 —— 条数与字节双限：避免大会话（100MB~347MB）长期滞留把 V8 堆撑爆 */
    this.maxCache = 64;
    this.maxCacheBytes = 64 * 1024 * 1024;
    this.maxCacheItemBytes = 16 * 1024 * 1024;
    /** 文件句柄缓存 —— 键 'id:frames' / 'id:index'，值 { fd, used } */
    this.fds = new Map();
    this.maxFds = 128;
    /**
     * 内存检索索引 —— Map<sessionId, Array<{seq,t,type,text,tl}>>
     * ★ 为什么要有：不做的时候，一次 searchAll 要读 1006 个 index.jsonl、
     *   解析 16 万行 JSON，实测 11-20 秒。宿主等不起。
     * ★ 存两份：text 原文 + tl 小写。检索只碰 tl，返回用 text。
     */
    this.ix = new Map();
    this.ixBuilt = false;
    this.listCache = null;
    this.listAt = 0;
    /** 会话清单缓存的形状戳（见 #rootStamp）—— 对不上就重扫 */
    this.metaStamp = null;
    /**
     * 索引缓存文件 —— 把 1007 个 index.jsonl 拼成一个大文件，启动读一次。
     * ★ 实测：逐目录读 1006 个文件 + 15 万次 JSON.parse = 6.9 秒；
     *   读一个 71MB 的分隔符文件 = 0.65 秒。差 10 倍。
     * ★ 用 \u0001 分隔而不是 JSON —— JSON.parse 15 万次是大头。
     * ★ 指纹文件 _index.fp 记每个会话 index.jsonl 的 size:mtime，
     *   启动比对，变了的会话重读（只重读那几个）。
     */
    this.cacheFile = path.join(dataDir, '_index.cache');
    this.fpFile = path.join(dataDir, '_index.fp');
    this.ixDirty = false;
    /**
     * 建库令牌 —— 分片建库（buildIndexAsync）每让出一次就回头看一眼它。
     * ★ 为什么需要：分片期间事件循环是活的，任何一次检索都可能走同步 buildIndex
     *   抢先把库建完。**后动手的那个赢**：先动手的分片版看见令牌变了就放弃自己的暂存，
     *   不重复干一遍（3 秒的活干两遍，正是这次要消灭的那种浪费）。
     */
    this.ixBuildToken = 0;
    /** 写索引计数器 —— 分片写缓存期间若它变了，说明有新帧进来，就不许把 dirty 清掉 */
    this.ixRev = 0;
    /** 正在跑的分片建库 Promise（或 null）—— 同时只允许一路 */
    this.ixBuilding = null;
    /** 每帧追加时，把这个会话标脏 */
    this.dirtySessions = new Set();
    /** 原生 Rust 内核客户端（可选）：挂载后实时同步追加行并跳过沉重的 JS 堆全量索引。 */
    this.kernel = null;
    /** 2026-12-09：append() 实时刷新会话 mtime/bytes，避免子目录写入不改父目录 mtime 导致列表陈旧或会话蒸发 */
    this._liveMetaPatch = new Map();
  }

  attachKernel(kernel) {
    this.kernel = kernel || null;
  }

  dir(id) { return path.join(this.root, id); }

  /** 新建会话（写帧 0） */
  /**
   * 建一个会话容器。
   * ★ id 可选：挂载模式下宿主要用**它自己的**会话 id 跟我们对应。
   *   不给就直接按时间戳造一个。
   *   给了但已经存在 → 返回已存在的那个（不覆盖）。
   */
  create(cwd, preset, opts) {
    const o = opts || {};
    const id = o.id ? String(o.id) : newSessionId(o.prefix || 's_');

    const existing = this.load(id);
    if (existing) return existing.header;

    const d = this.dir(id);
    fs.mkdirSync(d, { recursive: true });

    const headerExtra = (o.origin || o.parentSessionId || o.role)
      ? {
          ...(o.origin ? { origin: String(o.origin) } : {}),
          ...(o.parentSessionId ? { parentSessionId: String(o.parentSessionId) } : {}),
          ...(o.role ? { role: String(o.role) } : {}),
        }
      : null;
    const header = sessionHeader(id, cwd, preset || null, headerExtra);
    const headerLine = JSON.stringify(header) + '\n';
    fs.writeFileSync(path.join(d, 'frames.jsonl'), headerLine, 'utf8');
    fs.writeFileSync(path.join(d, 'index.jsonl'), '', 'utf8');

    this.cache.set(id, { header, frames: [header], nextSeq: 1, stamp: this.#stamp(id) });
    this._liveMetaPatch.set(id, { mtime: header.t || Date.now(), bytes: Buffer.byteLength(headerLine, 'utf8') });
    this.listCache = null;
    this.listAt = 0;
    this.metaStamp = null;
    return header;
  }

  /** 列出现有会话（读每个目录的 frames.jsonl 第一行即可） */
  /**
   * 列出所有会话。
   * ★ 有缓存 —— 每次调用要 readdir + 对每个会话读 frames.jsonl 第一行 + stat，
   *   1006 个会话实测 7 秒。检索路径上每次调它，等于每次查询都重扫一遍磁盘。
   *   缓存 TTL 5 秒：刚建的会话 5 秒内可能看不到，但检索都是往回看，够用。
   */
  list(opts) {
    const now = Date.now();
    // ★ 5 秒 → 30 秒（2026-11-07）。理由：1006 个会话重读首行是 1.26 秒，
    //   而会话列表 30 秒才可能变一次。5 秒的 TTL 意味着「几乎每次访问都要重算」，
    //   那不是缓存，那是摆设。
    if (!(opts && opts.fresh) && this.listCache && now - this.listAt < 30000) return this.mergeMetaList(this.listCache);

    // ★★ 2026-11-17（阶段 1）：先试**磁盘清单**。
    //   #metaOf 每个会话要 1 次 open + 1 次 read + 1 次 fstat，1,408 个 ≈ 2.0 秒。
    //   而这一千多个会话的元信息 99.9% 的时候一个字都没变。
    //   清单缓存（_sessions.meta.jsonl，约 300KB）实测读+解析 ~25ms。
    //
    //   ★ 判据：**只认 data/sessions 这一层目录自己的 mtime 与条目数**。
    //     新建会话会改动父目录的 mtime；这比「每 30 秒重算一次」便宜，也比
    //     「一次都不算」可靠。★ 它不保证单个会话的 mtime 是新的 ——
    //     但 mtime 只用来**排序**（最近的在前面），不参与任何正确性判定：
    //     索引指纹走的是 stat 段，独立算。
    const stamp = this.#rootStamp();
    if (!(opts && opts.fresh) && stamp && this.metaStamp === stamp && this.listCache) {
      this.listAt = now;
      return this.mergeMetaList(this.listCache);
    }
    const cached = this.#loadMetaCache(stamp);
    if (cached && !(opts && opts.fresh)) {
      this.listCache = cached;
      this.listAt = now;
      this.metaStamp = stamp;
      return this.mergeMetaList(cached);
    }

    const out = [];
    for (const name of fs.readdirSync(this.root)) {
      const m = this.#metaOf(name);
      if (m) out.push(m);
    }
    out.sort((a, b) => sessionSortKey(b) - sessionSortKey(a));
    this.listCache = out;
    this.listAt = now;
    this.metaStamp = stamp;
    this.#saveMetaCache(out, stamp);
    return this.mergeMetaList(out);
  }

  #userMetaFile() {
    return path.join(this.dataDir || path.dirname(this.root), 'sessions-meta.json');
  }

  getMetaMap() {
    if (this._userMetaCache) return this._userMetaCache;
    try {
      const f = this.#userMetaFile();
      if (fs.existsSync(f)) {
        const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          this._userMetaCache = parsed;
          return parsed;
        }
      }
    } catch { /* ignore broken meta */ }
    this._userMetaCache = {};
    return this._userMetaCache;
  }

  #saveMetaMap(map) {
    this._userMetaCache = map;
    const f = this.#userMetaFile();
    const tmp = f + '.tmp.' + process.pid;
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, f);
    } catch {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  mergeMetaList(list) {
    if (!Array.isArray(list)) return [];
    const map = this.getMetaMap();
    const merged = list.map((item) => {
      if (!item || !item.id) return item;
      const lp = this._liveMetaPatch ? this._liveMetaPatch.get(item.id) : null;
      const baseItem = lp
        ? {
            ...item,
            mtime: Math.max(Number(item.mtime || 0), Number(lp.mtime || 0)),
            lastT: Math.max(Number(item.lastT || 0), Number(lp.lastT || 0)),
            bytes: Math.max(Number(item.bytes || 0), Number(lp.bytes || 0)),
          }
        : item;
      const m = Object.prototype.hasOwnProperty.call(map, baseItem.id) ? map[baseItem.id] : null;
      if (!m || typeof m !== 'object') return baseItem;
      const mc = m.modelConfig && typeof m.modelConfig === 'object' && (m.modelConfig.provider || m.modelConfig.model)
        ? {
            provider: String(m.modelConfig.provider || ''),
            model: String(m.modelConfig.model || ''),
            ...(m.modelConfig.reasoningEffort ? { reasoningEffort: String(m.modelConfig.reasoningEffort) } : {}),
            ...(m.modelConfig.updatedAt ? { updatedAt: String(m.modelConfig.updatedAt) } : {}),
          }
        : null;
      return {
        ...baseItem,
        ...(m.title ? { title: m.title } : {}),
        ...(m.titleManual ? { titleManual: true } : {}),
        ...(m.titleSource ? { titleSource: String(m.titleSource) } : {}),
        pinned: Boolean(m.pinned),
        ...(m.projectId ? { projectId: String(m.projectId) } : {}),
        ...(mc ? { modelConfig: mc } : {}),
      };
    });
    merged.sort((a, b) => {
      const pa = a && a.pinned ? 1 : 0;
      const pb = b && b.pinned ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return sessionSortKey(b) - sessionSortKey(a);
    });
    return merged;
  }

  getSessionModelConfig(id) {
    const sid = String(id || '').trim();
    if (!sid) return null;
    const map = this.getMetaMap();
    const m = Object.prototype.hasOwnProperty.call(map, sid) ? map[sid] : null;
    if (!m || typeof m !== 'object' || !m.modelConfig || typeof m.modelConfig !== 'object') return null;
    const provider = String(m.modelConfig.provider || '').trim();
    const model = String(m.modelConfig.model || '').trim();
    const reasoningEffort = String(m.modelConfig.reasoningEffort || '').trim();
    const rawMode = String(m.modelConfig.behaviorMode || '').trim().toLowerCase();
    const behaviorMode = (rawMode === 'normal' || rawMode === 'plan' || rawMode === 'continuous') ? rawMode : '';
    if (!provider && !model && !reasoningEffort && !behaviorMode) return null;
    return {
      provider,
      model,
      reasoningEffort,
      ...(behaviorMode ? { behaviorMode } : {}),
      updatedAt: m.modelConfig.updatedAt ? String(m.modelConfig.updatedAt) : null,
    };
  }

  setSessionModelConfig(id, cfg) {
    const sid = String(id || '').trim();
    if (!sid) return null;
    if (!/^[\w-]+$/.test(sid)) return null;
    const map = { ...this.getMetaMap() };
    const prev = (Object.prototype.hasOwnProperty.call(map, sid) && map[sid] && typeof map[sid] === 'object')
      ? { ...map[sid] }
      : {};
    if (!cfg || typeof cfg !== 'object') {
      delete prev.modelConfig;
    } else {
      const prevMc = (prev.modelConfig && typeof prev.modelConfig === 'object') ? prev.modelConfig : {};
      const provider = cfg.provider !== undefined ? String(cfg.provider || '').trim() : String(prevMc.provider || '').trim();
      const model = cfg.model !== undefined ? String(cfg.model || '').trim() : String(prevMc.model || '').trim();
      const reasoningEffort = cfg.reasoningEffort !== undefined ? String(cfg.reasoningEffort || '').trim() : String(prevMc.reasoningEffort || '').trim();
      let behaviorMode = '';
      if (cfg.behaviorMode !== undefined) {
        const bm = String(cfg.behaviorMode || '').trim().toLowerCase();
        behaviorMode = (bm === 'normal' || bm === 'plan' || bm === 'continuous') ? bm : '';
      } else {
        const pm = String(prevMc.behaviorMode || '').trim().toLowerCase();
        behaviorMode = (pm === 'normal' || pm === 'plan' || pm === 'continuous') ? pm : '';
      }
      if (!provider && !model && !reasoningEffort && !behaviorMode) {
        delete prev.modelConfig;
      } else {
        prev.modelConfig = {
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(behaviorMode ? { behaviorMode } : {}),
          updatedAt: cfg.updatedAt ? String(cfg.updatedAt) : new Date().toISOString(),
        };
      }
    }
    prev.updatedAt = Date.now();
    if (!prev.title && !prev.pinned && !prev.modelConfig && !prev.projectId) {
      delete map[sid];
    } else {
      map[sid] = prev;
    }
    this.#saveMetaMap(map);
    this.#invalidateSessionCaches(sid);
    return prev.modelConfig ? { ...prev.modelConfig } : null;
  }

  getExplicitSessionBehaviorMode(id) {
    const mc = this.getSessionModelConfig(id);
    const m = mc && mc.behaviorMode ? String(mc.behaviorMode).trim().toLowerCase() : '';
    return (m === 'normal' || m === 'plan' || m === 'continuous') ? m : null;
  }

  getSessionBehaviorMode(id, fallback = 'normal') {
    const exp = this.getExplicitSessionBehaviorMode(id);
    return exp || fallback;
  }

  setSessionBehaviorMode(id, mode) {
    const sid = String(id || '').trim();
    if (!sid || !/^[\w-]+$/.test(sid)) return null;
    const raw = String(mode ?? '').trim().toLowerCase();
    if (!raw || raw === 'auto') {
      this.setSessionModelConfig(sid, { behaviorMode: '' });
      return null;
    }
    const norm = (raw === 'normal' || raw === 'plan' || raw === 'continuous') ? raw : 'normal';
    this.setSessionModelConfig(sid, { behaviorMode: norm });
    return norm;
  }

  getMeta(id) {
    const sid = String(id || '').trim();
    if (!sid) return null;
    const map = this.getMetaMap();
    const m = Object.prototype.hasOwnProperty.call(map, sid) ? map[sid] : null;
    if (!m || typeof m !== 'object') return null;
    return {
      id: sid,
      title: m.title || null,
      pinned: Boolean(m.pinned),
      titleManual: Boolean(m.titleManual),
      titleSource: m.titleSource ? String(m.titleSource) : null,
      projectId: m.projectId ? String(m.projectId) : null,
      ...(m.modelConfig ? { modelConfig: { ...m.modelConfig } } : {}),
    };
  }

  setMeta(id, patch = {}) {
    const sid = String(id || '').trim();
    if (!/^[\w-]+$/.test(sid)) {
      const err = new Error('非法会话 ID');
      err.code = 'INVALID_SESSION_ID';
      throw err;
    }
    const map = { ...this.getMetaMap() };
    const prev = (Object.prototype.hasOwnProperty.call(map, sid) && map[sid] && typeof map[sid] === 'object')
      ? { ...map[sid] }
      : {};
    if (patch.title !== undefined) {
      const clean = String(patch.title == null ? '' : patch.title).replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
      if (clean) {
        prev.title = clean;
      } else {
        delete prev.title;
        delete prev.titleManual;
        delete prev.titleSource;
      }
    }
    if (patch.titleManual !== undefined) {
      if (patch.titleManual && prev.title) prev.titleManual = true;
      else delete prev.titleManual;
    }
    if (patch.titleSource !== undefined) {
      const cleanSrc = String(patch.titleSource || '').trim().slice(0, 40);
      if (cleanSrc && prev.title) prev.titleSource = cleanSrc;
      else delete prev.titleSource;
    }
    if (patch.pinned !== undefined) {
      if (patch.pinned) prev.pinned = true;
      else delete prev.pinned;
    }
    if (patch.projectId !== undefined) {
      const cleanPid = String(patch.projectId == null ? '' : patch.projectId).trim();
      if (!cleanPid) {
        delete prev.projectId;
      } else {
        if (!/^proj_[a-z0-9_-]{4,40}$/.test(cleanPid)) {
          const err = new Error('非法项目 ID');
          err.code = 'INVALID_PROJECT_ID';
          throw err;
        }
        prev.projectId = cleanPid;
      }
    }
    if (patch.modelConfig !== undefined) {
      if (!patch.modelConfig || typeof patch.modelConfig !== 'object') {
        delete prev.modelConfig;
      } else {
        const provider = String(patch.modelConfig.provider || '').trim();
        const model = String(patch.modelConfig.model || '').trim();
        const reasoningEffort = String(patch.modelConfig.reasoningEffort || '').trim();
        if (!provider && !model && !reasoningEffort) {
          delete prev.modelConfig;
        } else {
          prev.modelConfig = {
            provider,
            model,
            ...(reasoningEffort ? { reasoningEffort } : {}),
            updatedAt: patch.modelConfig.updatedAt ? String(patch.modelConfig.updatedAt) : new Date().toISOString(),
          };
        }
      }
    }
    prev.updatedAt = Date.now();
    if (!prev.title && !prev.pinned && !prev.modelConfig && !prev.projectId) {
      delete map[sid];
    } else {
      map[sid] = prev;
    }
    this.#saveMetaMap(map);
    this.#invalidateSessionCaches(sid);
    return {
      id: sid,
      title: prev.title || null,
      pinned: Boolean(prev.pinned),
      projectId: prev.projectId || null,
      ...(prev.titleManual ? { titleManual: true } : {}),
      ...(prev.titleSource ? { titleSource: prev.titleSource } : {}),
      ...(prev.modelConfig ? { modelConfig: { ...prev.modelConfig } } : {}),
    };
  }

  clearProjectFromMeta(projectId) {
    const targetPid = String(projectId || '').trim();
    if (!targetPid) return 0;
    const map = { ...this.getMetaMap() };
    const touched = [];
    for (const [sid, entry] of Object.entries(map)) {
      if (!entry || typeof entry !== 'object') continue;
      if (String(entry.projectId || '') === targetPid) {
        const next = { ...entry };
        delete next.projectId;
        if (!next.title && !next.pinned && !next.modelConfig && !next.projectId) {
          delete map[sid];
        } else {
          next.updatedAt = Date.now();
          map[sid] = next;
        }
        touched.push(sid);
      }
    }
    if (touched.length > 0) {
      this.#saveMetaMap(map);
      for (const sid of touched) {
        this.#invalidateSessionCaches(sid);
      }
    }
    return touched.length;
  }

  fork(id, opts = {}) {
    const { sid, targetAbs: srcDir } = this.#resolveSafeSessionDir(this.root, id);
    if (!fs.existsSync(srcDir)) return null;
    const loaded = this.load(sid);
    if (!loaded) return null;
    const upToSeq = opts.upToSeq != null && Number.isFinite(Number(opts.upToSeq))
      ? Number(opts.upToSeq)
      : null;
    const header = loaded.header || {};
    const created = this.create(header.cwd || this.defaultCwd || process.cwd(), header.preset || null);
    const newId = created.id;
    const frames = Array.isArray(loaded.frames) ? loaded.frames : [];
    for (const f of frames) {
      if (!f || typeof f !== 'object') continue;
      if (upToSeq !== null && Number.isFinite(Number(f.seq)) && Number(f.seq) > upToSeq) break;
      this.#appendFrame(newId, { ...f });
    }
    const map = this.getMetaMap();
    const srcMeta = this.getMeta(id);
    const baseTitle = String(opts.title || (map[sid] && map[sid].title) || header.title || sid.slice(-6)).trim();
    const forkTitle = (baseTitle + ' (分支)').slice(0, 80);
    this.setMeta(newId, {
      title: forkTitle,
      ...(srcMeta && srcMeta.projectId ? { projectId: srcMeta.projectId } : {}),
    });
    return {
      ...created,
      title: forkTitle,
      forkedFrom: sid,
      upToSeq,
      ...(srcMeta && srcMeta.projectId ? { projectId: srcMeta.projectId } : {}),
    };
  }

  /**
   * 就地回退：删掉 seq >= upToSeq 的全部帧，把会话截断到这条发言之前。
   *
   * ★ 2026-12-11 新增。给「刚发出去发现打错」用 —— 就地改，**不新建会话**。
   *   fork 保留原会话另开一条。rewind 仅用于撤回最后一条用户帧。
   *   如果目标之后还有用户帧，必须拒绝操作，避免误删后续历史。
   *
   * ★ 为什么必须先 closeSession()：
   *   #wfd() 以 'a' 模式缓存了 fd。若直接 rename 换掉文件，旧 fd 仍指向旧 inode，
   *   之后所有 append 都会写进一个已经被移走的文件 —— 帧静默丢失。
   *
   * ★ 为什么必须备份：
   *   frames.jsonl 本来是只追加的，这是本项目第一次做破坏性截断。
   *   截断前留一份可回退的原文，是这条路径唯一的兜底。
   *
   * @param {string} id 会话 id
   * @param {object} [opts]
   * @param {number} [opts.upToSeq] 要撤回的那条 USER 帧的 seq；不传则自动取最后一条
   * @returns {{ok:true, sessionId:string, removed:number, kept:number, backup:string}|null}
   */
  rewind(id, opts = {}) {
    const { sid, targetAbs: dir } = this.#resolveSafeSessionDir(this.root, id);
    if (!fs.existsSync(dir)) return null;
    const loaded = this.load(sid);
    if (!loaded) return null;

    const frames = (Array.isArray(loaded.frames) ? loaded.frames : [])
      .filter((f) => f && typeof f === 'object');

    // 没指定 seq → 自动取最后一条 USER 帧（前端不必知道 seq，也就没法乱指）
    let targetSeq = Number(opts.upToSeq);
    if (!Number.isFinite(targetSeq)) {
      const lastUser = [...frames].reverse().find((f) => f.type === FRAME.USER);
      if (!lastUser) {
        const err = new Error('撤回失败：这个会话里没有你的发言');
        err.code = 'REWIND_NO_USER'; throw err;
      }
      targetSeq = Number(lastUser.seq);
    }

    const target = frames.find((f) => Number(f.seq) === targetSeq);
    if (!target) {
      const err = new Error('撤回失败：找不到 seq=' + targetSeq + ' 的帧');
      err.code = 'REWIND_NO_TARGET'; throw err;
    }
    if (target.type !== FRAME.USER) {
      const err = new Error('撤回失败：只能撤回你自己的发言（目标是 ' + target.type + '）');
      err.code = 'REWIND_NOT_USER'; throw err;
    }
    // ★ 闸门：这条之后不许再有别的 USER 帧 —— 否则撤回等于删掉中间历史。
    const laterUser = frames.find((f) => Number(f.seq) > targetSeq && f.type === FRAME.USER);
    if (laterUser) {
      const err = new Error('撤回失败：这条之后还有更晚的发言（seq=' + laterUser.seq + '），只能撤回最后一条');
      err.code = 'REWIND_NOT_LAST_USER'; throw err;
    }

    const keep = frames.filter((f) => Number(f.seq) < targetSeq);
    if (!keep.length) {
      const err = new Error('撤回失败：没有可保留的帧');
      err.code = 'REWIND_EMPTY'; throw err;
    }

    // ── 备份：截断前留原文，出问题能捞回来 ──
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const bakDir = path.join(dir, 'rewind-backup-' + ts);
    try {
      fs.mkdirSync(bakDir, { recursive: true });
      for (const name of ['frames.jsonl', 'index.jsonl']) {
        const src = path.join(dir, name);
        if (fs.existsSync(src)) fs.copyFileSync(src, path.join(bakDir, name));
      }
    } catch (e) {
      const err = new Error('撤回失败：备份没写成，不敢动原文件（' + String((e && e.message) || e) + '）');
      err.code = 'REWIND_BACKUP_FAILED'; throw err;
    }

    // ── 必须先关句柄：否则 rename 后旧 fd 还在往旧 inode 写 ──
    this.closeSession(sid);

    const writeAtomic = (file, lines) => {
      const tmp = file + '.rewind-tmp';
      const fd = fs.openSync(tmp, 'w');
      try {
        let buf = '';
        for (const ln of lines) {
          buf += ln + '\n';
          if (buf.length >= 4 * 1048576) { fs.writeSync(fd, buf); buf = ''; }
        }
        if (buf.length) fs.writeSync(fd, buf);
      } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
      fs.renameSync(tmp, file);
    };

    writeAtomic(path.join(dir, 'frames.jsonl'), keep.map((f) => JSON.stringify(f)));

    // index.jsonl 同步重建（格式与 #appendFrame 一致，同样截断 500 字）
    const idxLines = [];
    for (const f of keep) {
      const full = extractText(f);
      const text = full && full.length > 500 ? full.slice(0, 500) : full;
      if (text) idxLines.push(JSON.stringify({ seq: f.seq, t: f.t, type: f.type, text }));
    }
    writeAtomic(path.join(dir, 'index.jsonl'), idxLines);

    // ── 内存索引：就地滤掉被删的行，别整段丢弃 ──
    //   ★ 不能走 #invalidateSessionCaches：它 this.ix.delete(sid) 会把整个会话的
    //     索引行清空，而 _index.cache 的 fp 只在 index.jsonl 变化时才重读 ——
    //     中间那段时间检索会看不到这个会话的**历史**帧。
    if (this.ixBuilt) {
      const rows = this.ix.get(sid);
      if (Array.isArray(rows)) this.ix.set(sid, rows.filter((r) => Number(r.seq) < targetSeq));
      this.ixDirty = true;
      this.ixRev = (this.ixRev || 0) + 1;
    }
    this.cache.delete(sid);
    this.listCache = null;
    this.listAt = 0;
    this.metaStamp = null;

    // 清单上的「最后活动时间」跟着回退，否则列表会停在被删的那一帧
    const lastKept = keep[keep.length - 1];
    try {
      const st = fs.statSync(path.join(dir, 'frames.jsonl'));
      this._liveMetaPatch.set(sid, { mtime: st.mtimeMs, lastT: lastKept.t, bytes: st.size });
    } catch { /* 拿不到就算了，下次扫描会自己纠正 */ }

    return { ok: true, sessionId: sid, removed: frames.length - keep.length, kept: keep.length, fromSeq: targetSeq, backup: bakDir };
  }

  /** data/sessions 这一层目录的「形状戳」：条目数 + 自己的 mtime。变了就说明有人新建/删了会话。 */
  #rootStamp() {
    try {
      const st = fs.statSync(this.root);
      const names = fs.readdirSync(this.root);
      return names.length + '@' + Math.round(st.mtimeMs);
    } catch { return null; }
  }

  #metaCacheFile() { return path.join(this.dataDir || path.dirname(this.root), '_sessions.meta.jsonl'); }

  /** 读清单缓存。戳对不上 / 文件不在 / 读坏 → null（回落到逐目录扫）。 */
  #loadMetaCache(stamp) {
    if (!stamp) return null;
    try {
      const f = this.#metaCacheFile();
      const text = fs.readFileSync(f, 'utf8');
      const nl = text.indexOf('\n');
      if (nl < 0) return null;
      const head = JSON.parse(text.slice(0, nl));
      if (!head || head.stamp !== stamp || !Number.isFinite(head.n)) return null;
      // ★ 2026-12-11：v2 才有 lastT。v1 缓存的排序值是污染过的 mtime，必须丢弃重建。
      if (head.v !== META_CACHE_VERSION) return null;
      const out = [];
      let pos = nl + 1;
      const n = text.length;
      while (pos < n) {
        const e = text.indexOf('\n', pos);
        const end = e < 0 ? n : e;
        if (end > pos) { try { out.push(JSON.parse(text.slice(pos, end))); } catch { /* 坏行跳过 */ } }
        pos = e < 0 ? n : e + 1;
      }
      // 条数对不上 = 文件被写了一半 → 不采信
      if (out.length !== head.n) return null;
      return out;
    } catch { return null; }
  }

  /**
   * 写清单缓存。写不了不影响正确性 —— 下次照旧逐目录扫。
   *
   * ★ 2026-11-17：这里原本用 setImmediate + promises 异步写，结果实测**一次都没写成**
   *   （文件不存在）—— 因为进程可能在下一拍之前就退出了。清单约 300KB，
   *   同步写实测几毫秒，远低于 200ms 的阻塞红线；**确定性比这几毫秒值钱**。
   */
  #saveMetaCache(metas, stamp) {
    if (!stamp || process.env.AGENT_SOUL_READONLY === '1') return;
    return spanSync('store:#saveMetaCache', () => this.#saveMetaCacheInner(metas, stamp));
  }

  #saveMetaCacheInner(metas, stamp) {
    if (!stamp) return;
    try {
      const f = this.#metaCacheFile();
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const head = JSON.stringify({ v: META_CACHE_VERSION, stamp, n: metas.length, at: new Date().toISOString() });
      const body = metas.map((m) => JSON.stringify(m)).join('\n');
      fs.writeFileSync(f, head + '\n' + body, 'utf8');
    } catch { /* 写不了就下次再扫 —— 不 throw */ }
  }

  /** 会话目录 → 一条 meta。不是会话目录 / 坏目录 → null。list 与 buildIndex* 共用一份判定。 */
  #metaOf(name) {
    const f = path.join(this.root, name, 'frames.jsonl');
    // ★ 2026-11-17（阶段 1）：一次 open + 一次 read + 一次 fstat，取代原来的
    //   existsSync + open/read/close + statSync（每个会话少两次系统调用）。
    const got = readFirstLineWithStat(f);
    if (!got || !got.line) return null;
    try {
      // ★ 只读头部 4KB —— 原来写的是 readFileSync(f) 然后取第一行，
      //   那是**读整个文件**。实测：1006 个会话 list 一次 6.3 秒，
      //   因为其中一个会话是 308MB。改成只读头 4KB 后掉到 130ms。
      const h = JSON.parse(got.line);
      if (h.type !== FRAME.SESSION) return null;
      const activity = {};
      const lastT = readLastFrameT(f, activity);
      return {
        id: h.id,
        cwd: h.cwd,
        persona: h.persona,
        createdAt: h.t,
        mtime: activity.mtime ?? got.mtimeMs,
        // ★ 2026-12-11：列表排序改用末帧 t（真实活动时间），mtime 只作回退。
        lastT,
        bytes: got.size,
        ...(h.origin ? { origin: String(h.origin) } : {}),
        ...(h.parentSessionId ? { parentSessionId: String(h.parentSessionId) } : {}),
        ...(h.role ? { role: String(h.role) } : {}),
      };
    } catch { return null; }
  }

  /** 每个会话 index.jsonl 的指纹 size:mtime。缺失记 '0:0'。 */
  #fpNow(metas) {
    const now = {};
    for (const m of metas) {
      try { const st = fs.statSync(path.join(this.dir(m.id), 'index.jsonl')); now[m.id] = st.size + ':' + st.mtimeMs; }
      catch { now[m.id] = '0:0'; }
    }
    return now;
  }

  /**
   * 分块读一个大文本文件。
   *
   * ★★ 2026-11-17（阶段 1）：为什么不是 readFile(path, 'utf8')。
   *   readFile 本身的 I/O 确实是异步的，但那 123.7MB 的 **UTF-8 → UTF-16 解码
   *   是在主线程上一口气做完的**。实测这一下就是 2 秒级的单次阻塞 ——
   *   正好对上 loop-stall.log 里每 30~90 秒一条 2.0~2.5s 的形态。
   *
   *   而它的后果不是「慢」，是**级联**：事件循环停 2 秒 → /api/health 不应答 →
   *   bridge keeper 连续 2 次 miss → 拉起第二个 core → 两个 core 抢同一份
   *   _index.cache 与同一个端口 → 多写者环境 + IO 重载。
   *   所以这里改的不是性能指标，是**那条级联的起点**。
   *
   * ★ 8MB 一块：单块解码实测 < 20ms，远低于 200ms 的阻塞红线。
   *   块与块之间 setImmediate 让出一拍，HTTP 与定时器就有机会插进来。
   */
  async #readTextChunked(file, chunkBytes) {
    const fh = await fs.promises.open(file, 'r');
    try {
      const decoder = new StringDecoder('utf8');
      const size = chunkBytes > 0 ? chunkBytes : 8 * 1024 * 1024;
      const parts = [];
      for (;;) {
        const buf = Buffer.allocUnsafe(size);
        const rd = await fh.read(buf, 0, size, null);
        const n = rd && Number.isFinite(rd.bytesRead) ? rd.bytesRead : 0;
        if (n === 0) break;
        parts.push(decoder.write(buf.subarray(0, n)));
        await new Promise((r) => setImmediate(r));
      }
      parts.push(decoder.end());
      return parts.join('');
    } finally {
      try { await fh.close(); } catch { /* ignore */ }
    }
  }

  /** 缓存文件的一行 → 字段。坏行 → null（当它不存在）。 */
  #splitCacheLine(line) {
    const p = line.split('\u0001');
    if (p.length < 5) return null;
    return { sid: p[0], seq: Number(p[1]), t: Number(p[2]), type: p[3], text: p[4] };
  }

  /**
   * 逐行流式读一个大文本文件：**不把整份内容拼成一个字符串**。
   *
   * ★★ 2026-11-17（阶段 1）：为什么还要再改一版。
   *   #readTextChunked 已经把「一次性解码」拆成 8MB 一块，MAXBLOCK 从 2.3s 降到 ~150ms。
   *   但它最后仍然 parts.join('') —— 123.7MB 的 UTF-8 解码成 **111M 个 UTF-16 字符**，
   *   拼成一整串要一次内存分配 + 一次全量拷贝。实测这一步与「读」和「解析」同量级。
   *   而下游只做一件事：按 '\n' 切行、逐行解析。**整串留到最后那一刻完全没有用处。**
   *
   *   现在：块 → 解码 → 切出完整行 → 立刻交给 onLine → 丢掉。只保留跨块的那半行。
   *   峰值内存从「一个 111M 字符的串 + 245k 行的索引」降到「一个 8MB 块 + 半行 + 索引」。
   *
   * @param {string} file
   * @param {(line:string)=>void} onLine   每一条完整行（不含换行符）
   * @param {number} chunkBytes
   */
  async #scanTextLines(file, onLine, chunkBytes) {
    const fh = await fs.promises.open(file, 'r');
    const decoder = new StringDecoder('utf8');
    const size = chunkBytes > 0 ? chunkBytes : 8 * 1024 * 1024;
    let rest = '';
    let blocks = 0;
    try {
      for (;;) {
        const buf = Buffer.allocUnsafe(size);
        const rd = await fh.read(buf, 0, size, null);
        const n = rd && Number.isFinite(rd.bytesRead) ? rd.bytesRead : 0;
        if (n === 0) break;
        let text = decoder.write(buf.subarray(0, n));
        if (rest) { text = rest + text; rest = ''; }
        let pos = 0;
        for (;;) {
          const nl = text.indexOf('\n', pos);
          if (nl < 0) break;
          if (nl > pos) onLine(text.slice(pos, nl));
          pos = nl + 1;
        }
        // 剩下的半行留到下一块；★ 不能用 slice 长期持有大串，这里已经足够短
        if (pos < text.length) rest = text.slice(pos);
        blocks++;
      }
      const tail = decoder.end();
      if (tail) rest += tail;
      if (rest) onLine(rest);
      return blocks;
    } finally {
      try { await fh.close(); } catch { /* ignore */ }
    }
  }

  /**
   * 缓存行的**就地**解析：用 indexOf 找 4 个分隔符，不 split 出中间数组。
   *
   * ★★ 2026-11-17（阶段 1）实测（123.7MB / 248,537 行，同一台机器）：
   *     line.split('\u0001')  601 ms   ← 每行都建一个 5 元素的数组
   *     indexOf 逐段切         219 ms   ← 不建中间数组
   *   差 382ms，纯属白付。行格式是固定的 5 段，用不着通用 split。
   *
   * @returns {{sid:string,seq:number,t:number,type:string,text:string}|null}
   */
  #parseCacheLineFast(line) {
    const end = line.length;
    const a = line.indexOf('\u0001');
    if (a <= 0) return null;
    const b = line.indexOf('\u0001', a + 1);
    if (b < 0) return null;
    const c = line.indexOf('\u0001', b + 1);
    if (c < 0) return null;
    const d = line.indexOf('\u0001', c + 1);
    if (d < 0 || d > end) return null;
    return {
      sid: line.slice(0, a),
      seq: Number(line.slice(a + 1, b)),
      t: Number(line.slice(b + 1, c)),
      type: line.slice(c + 1, d),
      text: line.slice(d + 1),
    };
  }

  /**
   * 建内存索引（懒建，第一次检索时触发）。
   * ★ 只读 index.jsonl，不碰 frames.jsonl —— 后者体积大得多。
   * ★★ 这是**同步**版：整块跑完，跑的那几秒里事件循环是死的。
   *   启动期请用 buildIndexAsync —— 否则关窗请求（POST /api/shutdown）
   *   在这几秒里根本进不来，壳等不到就强杀，索引缓存跟着一起没写，
   *   下次启动又是全量重建。这条闭环就是「关了再开还是慢」的真身。
   */
  buildIndex() {
    if (this.ixBuilt) return this.ix.size;
    this.ixBuildToken++;      // ★ 抢跑：正在分片建库的那一路看见令牌变了会让步
    this.ix.clear();

    const metas = this.list();
    const now = this.#fpNow(metas);

    // ① 试缓存
    let fp = null;
    try { fp = JSON.parse(fs.readFileSync(this.fpFile, 'utf8')); } catch {}
    if (fp && fs.existsSync(this.cacheFile)) {
      const t = Date.now();
      try {
        const buf = fs.readFileSync(this.cacheFile, 'utf8');
        let same = 0;
        for (const line of buf.split('\n')) {
          if (!line) continue;
          const r = this.#splitCacheLine(line);
          if (!r) continue;
          if (fp[r.sid] !== now[r.sid]) continue;   // 变过的会话，这行不可信
          let a = this.ix.get(r.sid);
          if (!a) { a = []; this.ix.set(r.sid, a); }
          a.push({ seq: r.seq, t: r.t, type: r.type, text: r.text, tl: null });
          same++;
        }
        // 只重读变过 / 没出现过的会话
        // ★ 不要加 !this.ix.has(m.id)：空会话（0 帧）在缓存里本来就没有行，
        //   那会把 446 个空会话全判成「没出现过」而重读一遍。
        const need = metas.filter(m => fp[m.id] !== now[m.id]);
        for (const m of need) this.#readOne(m.id);
        // 缓存里没有的会话（空索引）也要建空数组，不然 searchAll 遍历不到
        for (const m of metas) if (!this.ix.has(m.id)) this.ix.set(m.id, []);
        this.ixBuilt = true;
        this.ixCacheMs = Date.now() - t;
        this.ixReused = same;
        this.ixReindexed = need.length;
        return this.ix.size;
      } catch { this.ix.clear(); }
    }

    // ② 全量建
    for (const m of metas) this.#readOne(m.id);
    this.ixBuilt = true;
    this.ixCacheMs = 0;
    this.ixReused = 0;
    this.ixReindexed = metas.length;
    // ★ 全量建完之后不立刻写缓存 —— 71MB 要 4 秒，会拖慢首次启动。
    //   标脏，等进程退出时 closeAll / saveIndexCache 再写。
    this.ixDirty = true;
    return this.ix.size;
  }

  /**
   * 分片版 buildIndex —— **同样的输入产出同样的索引**，只是在项与项之间让出事件循环。
   *
   * ★ 为什么必须有它（2026-11-10 实证）：
   *   data/shutdown.log 里有一行 {reason:"shell:timeout", graceful:false, httpDrained:false}。
   *   链子是这样的：首次启动 → 同步 buildIndex 读 84MB 缓存 / 扫 1000+ 会话，
   *   事件循环被占住 3–40 秒 → 用户这时候关窗口 → 壳 POST /api/shutdown，
   *   但 HTTP 处理不到 → 壳 10 秒超时 → TerminateProcess → closeAll() 与
   *   saveIndexCache() 都没执行 → 下次启动还是全量重建。
   *   **慢导致了关窗失败，关窗失败又导致了下次还慢。**
   *
   * ★ 只让出、不改语义：步骤顺序、指纹判定、行的构造方式与同步版逐条对应，
   *   「哪些会话重读」「哪些行采用」「末尾补空数组」一字不差。
   *
   * ★ 为什么用 setImmediate 而不是 setTimeout(0)：setImmediate 走 check 阶段，
   *   让出一次只花几十微秒；Windows 上 setTimeout(0) 有 ~1ms 的定时器粒度，
   *   几百次让出就是几百毫秒。
   *
   * @param {object} [opts]
   * @param {number} [opts.yieldMs=8] 攒够多少毫秒的活就让出一次
   * @returns {Promise<{size:number, aborted:boolean, yields:number, phases:object}>}
   */
  async buildIndexAsync(opts) {
    const o = opts || {};
    const yieldMs = Number(o.yieldMs) > 0 ? Number(o.yieldMs) : 8;
    if (this.ixBuilt) return { size: this.ix.size, aborted: false, yields: 0, phases: {} };
    if (this.ixBuilding) return this.ixBuilding;   // 同时只允许一路在分片建
    if (!o.force && this.kernel && typeof this.kernel.isReady === 'function' && this.kernel.isReady()) {
      return { size: 0, delegatedToRust: true, yields: 0, phases: {} };
    }

    const run = (async () => {
      const token = ++this.ixBuildToken;
      const t0 = Date.now();
      const phases = {};
      let yields = 0;
      let last = Date.now();

      // 让出一次；返回 false 表示「该放弃了」（有同步建库抢先建完）
      // ★★ 2026-11-17 修一个记账 bug：原来 last 是跨 phase 共享的，
      //   于是「stat 段」的耗时会把 cache 段尾部算进来，而 readOne 段（只有 4 个会话）
      //   被算成 2,026ms —— 那不是它慢，是账记串了。
      //   现在的口径：每段自己记（段结束时间 − 段开始时间），让出的时间不再重复计入。
      //   ★ 留着 yields 与 last 只为控制让出节奏，不再当计时器。
      const pace = async (phase) => {
        if (Date.now() - last < yieldMs) return true;
        await yieldToLoop();
        yields++;
        last = Date.now();
        return this.ixBuildToken === token && !this.ixBuilt;
      };
      const stop = (why) => ({ size: this.ix.size, aborted: true, yields, phases, why });

      // ★ 暂存 —— 中途有同步 buildIndex 抢跑时，它建它自己的 this.ix，
      //   我们这份没人看见过的半成品直接丢掉即可：谁也不会读到「半个索引」。
      const ix = new Map();

      // ① 会话清单
      // ★★ 2026-11-17（阶段 1）：这里原来自己**又扫一遍目录**，不经过 list() 的清单缓存 ——
      //   于是「已经算好的清单」在建库时白算第二次。现在三级：内存 → 磁盘清单 → 逐目录扫。
      let tp = Date.now();
      let metas;
      const stamp = this.#rootStamp();
      const fromMem = (!o.fresh && this.listCache && Date.now() - this.listAt < 30000) ? this.listCache : null;
      if (fromMem) metas = fromMem;
      else {
        const fromDisk = (!o.fresh && stamp && this.metaStamp === stamp && this.listCache)
          ? this.listCache
          : this.#loadMetaCache(stamp);
        if (fromDisk) {
          metas = fromDisk;
          this.listCache = metas;
          this.listAt = Date.now();
          this.metaStamp = stamp;
        } else {
          metas = [];
          let seen = 0;
          for (const name of fs.readdirSync(this.root)) {
            const m = this.#metaOf(name);
            if (m) metas.push(m);
            if ((++seen & 31) === 0 && !(await pace('list'))) return stop('list');
          }
          metas.sort((a, b) => sessionSortKey(b) - sessionSortKey(a));
          this.listCache = metas;
          this.listAt = Date.now();
          this.metaStamp = stamp;
          this.#saveMetaCache(metas, stamp);
        }
      }
      phases.scan = Date.now() - tp;

      // ② 指纹
      // ★★ 2026-11-17（阶段 1）：逐个 statSync 在 1,408 个会话上是 869ms。
      //   实测同一批（3,810 个文件）逐个 await 2,695ms / Promise.all 一次性 924ms /
      //   **分批 64 并发 985ms** —— 分批既省 1.7 秒，又不会一次性把 1,408 个请求
      //   全压给 libuv（那样峰值内存与 fd 都会跳）。
      //   ★ 为什么用 stat 而不从清单缓存里拿：mtime 会变（会话还在写），
      //     而这条指纹是**唯一**判定「这个会话的索引要不要重读」的依据。缓存它 = 漏读新帧。
      tp = Date.now();
      const now = {};
      {
        const BATCH = 64;
        for (let base = 0; base < metas.length; base += BATCH) {
          const slice = metas.slice(base, base + BATCH);
          const got = await Promise.all(slice.map(async (m) => {
            try {
              const st = await fs.promises.stat(path.join(this.dir(m.id), 'index.jsonl'));
              return st.size + ':' + st.mtimeMs;
            } catch { return '0:0'; }
          }));
          for (let j = 0; j < slice.length; j++) now[slice[j].id] = got[j];
          if (!(await pace('stat'))) return stop('stat');
        }
      }
      phases.stat = Date.now() - tp;

      // ③ 试缓存
      tp = Date.now();
      let fp = null;
      try { fp = JSON.parse(fs.readFileSync(this.fpFile, 'utf8')); } catch {}
      if (fp && fs.existsSync(this.cacheFile)) {
        let same = 0, k = 0, aborted = false;
        // ★★ 2026-11-17（阶段 1）：逐行流式，不再把 111M 字符拼成一整串（理由见 #scanTextLines）。
        //   顺带：这里原来又做了一次 text.toLowerCase() —— 24.5 万行。
        //   建库时的小写是白费的（只有检索时才用），已经改成 tl: null 按需算，
        //   但这一处上一轮的正则漏了它。现在一并修掉。
        const __t0 = Date.now();
        try {
          await this.#scanTextLines(this.cacheFile, (line) => {
            if (!line) return;
            const r = this.#parseCacheLineFast(line);
            if (r && fp[r.sid] === now[r.sid]) {
              let a = ix.get(r.sid);
              if (!a) { a = []; ix.set(r.sid, a); }
              a.push({ seq: r.seq, t: r.t, type: r.type, text: r.text, tl: null });
              same++;
            }
            k++;
          }, 8 * 1024 * 1024);
        } catch { same = -1; }
        if (same >= 0) {
          // ★ 桩：本段超过 200ms 就记一笔（sync-timer 的 span 自己判阈值，
          //   这里包一个空函数只为把「一段结束了」告诉它 —— 实测口径见 sync-spans.log）
          if (Date.now() - __t0 >= 200) spanSync('store:buildIndex:cache(measured)', () => { /* 已量过，这里只落一行 */ });
          phases.cache = Date.now() - tp;

          // ④ 只重读变过 / 没出现过的会话
          tp = Date.now();
          const need = metas.filter(m => fp[m.id] !== now[m.id]);
          let rd = 0;
          for (const m of need) {
            const ok = await this.#readOneAsync(m.id, ix, pace);
            if (ok === false) return stop('reread');
            if ((++rd & 15) === 0 && !(await pace('reread'))) return stop('reread');
          }
          phases.reread = Date.now() - tp;

          for (const m of metas) if (!ix.has(m.id)) ix.set(m.id, []);
          if (this.ixBuildToken !== token) return stop('raced');   // 中途有人同步建完了
          this.ix = ix;
          this.ixBuilt = true;
          this.ixCacheMs = Date.now() - t0;
          this.ixReused = same;
          this.ixReindexed = need.length;
          return { size: this.ix.size, aborted: false, yields, phases };
        }
      }

      // ⑤ 全量建
      tp = Date.now();
      let fd = 0;
      for (const m of metas) {
        const ok = await this.#readOneAsync(m.id, ix, pace);
        if (ok === false) return stop('full');
        if ((++fd & 15) === 0 && !(await pace('full'))) return stop('full');
      }
      phases.full = Date.now() - tp;
      if (this.ixBuildToken !== token) return stop('raced');
      this.ix = ix;
      this.ixBuilt = true;
      this.ixCacheMs = 0;
      this.ixReused = 0;
      this.ixReindexed = metas.length;
      this.ixDirty = true;
      return { size: this.ix.size, aborted: false, yields, phases };
    })();

    this.ixBuilding = run;
    try { return await run; } finally { this.ixBuilding = null; }
  }

  /** 读一个会话的 index.jsonl 进内存（同步）。target 缺省 this.ix —— 分片版传暂存表。 */
  #readOne(id, target) {
    const rows = [];
    const f = path.join(this.dir(id), 'index.jsonl');
    try {
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const r = JSON.parse(line);
          const txt = String(r.text || '');
          rows.push({ seq: r.seq, t: r.t, type: r.type, text: txt, tl: null });
        } catch { /* skip */ }
      }
    } catch { /* 没有索引文件 */ }
    (target || this.ix).set(id, rows);
  }

  /** 分片版 #readOne：读文件走异步 I/O，解析按块让出。checkpoint 返回 false → 放弃。 */
  async #readOneAsync(id, target, checkpoint) {
    const f = path.join(this.dir(id), 'index.jsonl');
    const rows = [];
    let txt = null;
    // ★★ 2026-11-17（阶段 1）：慢读留痕。
    //   loop-stall.log 里启动后稳定出现一条 1,300~1,400ms 的阻塞，而它就是建库期。
    //   嫌疑是「某个大会话的 index.jsonl 一次性解码」。这条日志极便宜，
    //   而且能在下一次复现时**直接指名道姓**，不用再猜。
    //   ★ 只记 >500ms 的，正常读一个 index.jsonl 是 1~20ms，不会刷屏。
    const tRead = Date.now();
    try { txt = await fs.promises.readFile(f, 'utf8'); } catch { txt = null; }
    const readMs = Date.now() - tRead;
    if (readMs > 500) {
      try {
        const sz = txt == null ? 0 : txt.length;
        this.slowReads = this.slowReads || [];
        this.slowReads.push({ id, ms: readMs, chars: sz, at: new Date().toISOString() });
        if (this.slowReads.length > 50) this.slowReads.shift();
        if (typeof console !== 'undefined' && console.warn) {
          console.warn('[索引] 慢读 ' + id.slice(0, 20) + ' ' + readMs + 'ms · ' + (sz / 1048576).toFixed(1) + 'MB');
        }
      } catch { /* 记账失败不影响建库 */ }
    }
    if (txt != null) {
      let pos = 0;
      const n = txt.length;
      let k = 0;
      while (pos < n) {
        const nl = txt.indexOf('\n', pos);
        const end = nl < 0 ? n : nl;
        const line = end > pos ? txt.slice(pos, end) : '';
        pos = nl < 0 ? n : nl + 1;
        if (!line) continue;
        try {
          const r = JSON.parse(line);
          const t = String(r.text || '');
          rows.push({ seq: r.seq, t: r.t, type: r.type, text: t, tl: null });
        } catch { /* skip */ }
        if ((++k & 255) === 0 && checkpoint) { if (!(await checkpoint('readOne'))) return false; }
      }
    }
    target.set(id, rows);
    return true;
  }

  /** 缓存文件里的一行 —— 同步版与分片版共用，保证两边字节一致 */
  #cacheLine(id, r) {
    return [id, r.seq, r.t, r.type, String(r.text || '').replace(/[\n\r\u0001]/g, ' ')].join('\u0001');
  }

  /** 落盘索引缓存（脏的时候才写） */
  #saveIndex() {
    return spanSync('store:#saveIndex', () => this.#saveIndexInner());
  }

  #saveIndexInner() {
    const metas = this.list();
    const fp = {};
    let rowsOut = 0;
    // 2026-11-17 (stage 1): stream the write, do not build one giant string.
    //
    // Measured on 250,898 rows / 107.1M chars, same machine:
    //   build parts array   519 ms
    //   parts.join()        149 ms   <- one 107M-char allocation + full copy
    //   writeFileSync       489 ms
    // The first two (668 ms) are pure CPU inside the event loop; fs-watch
    // cannot see them (not fs calls) - that is half of the 1,473 ms stall
    // recorded in loop-stall.log.
    //
    // Now: accumulate 4MB, write it, continue. Same total time, but the
    // longest continuous occupancy drops from 668 ms to tens of ms, and peak
    // memory drops from a 107M-char string to one 4MB buffer.
    // Byte output is identical (rows joined by newline, no trailing newline).
    try {
      const fd = fs.openSync(this.cacheFile, 'w');
      try {
        const CHUNK = 4 * 1024 * 1024;
        let buf = '';
        let first = true;
        for (const m of metas) {
          const f = path.join(this.dir(m.id), 'index.jsonl');
          try { const st = fs.statSync(f); fp[m.id] = st.size + ':' + st.mtimeMs; } catch { fp[m.id] = '0:0'; }
          const rows = this.ix.get(m.id) || [];
          for (const r of rows) {
            buf += (first ? '' : "\n") + this.#cacheLine(m.id, r);
            first = false;
            rowsOut++;
            if (buf.length >= CHUNK) { fs.writeSync(fd, buf); buf = ''; }
          }
        }
        if (buf.length) fs.writeSync(fd, buf);
      } finally {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      fs.writeFileSync(this.fpFile, JSON.stringify(fp), 'utf8');
      this.ixDirty = false;
      return rowsOut;
    } catch (e) {
      return 0;
    }
  }
  /**
   * 分片版 saveIndexCache —— **产物与同步版逐字节一致**，只是不占住事件循环。
   *
   * ★ 为什么需要它：启动期 warmup 在「建完索引」之后要写一次缓存（这是下次启动快的
   *   唯一保证）。实测 320k 行 / 98MB，同步写要 2–4 秒 —— 用户正好在这几秒里关窗的话，
   *   POST /api/shutdown 又进不来。把「建库」修好只解决一半：写缓存是同一条路上的另一半。
   *
   * ★ 与同步版的差别只有两处：① 行是分批拼的；② 文件用异步 fd 分批写。
   *   行的格式、行的顺序、fp 的序列化方式全都一样。验收办法：两边对同一份数据各跑一遍，
   *   _index.cache 与 _index.fp 的 sha256 必须相同。
   *
   * @param {object} [opts]
   * @param {number} [opts.yieldMs=8] 攒够多少毫秒就让出一次
   * @param {number} [opts.chunkBytes=4194304] 每次写多少字节
   * @returns {Promise<number>} 写出的行数（0 = 没写）
   */
  async saveIndexCacheAsync(opts) {
    const o = opts || {};
    if (!this.ixBuilt || !this.ixDirty) return 0;
    // ★★ 2026-11-17：内容没变就别写那 124MB
    const stamp = this.#ixContentStamp();
    if (this.#savedStamp() === stamp) {
      this.ixDirty = false;
      return 0;
    }
    const yieldMs = Number(o.yieldMs) > 0 ? Number(o.yieldMs) : 8;
    const chunkBytes = Number(o.chunkBytes) > 0 ? Number(o.chunkBytes) : 4194304;

    const revAtStart = this.ixRev || 0;
    let last = Date.now();
    const pace = async () => {
      if (Date.now() - last < yieldMs) return;
      await yieldToLoop();
      last = Date.now();
    };

    const metas = this.list();
    const fp = {};
    let fh = null;
    try {
      fh = await fs.promises.open(this.cacheFile, 'w');
      let buf = '';
      let first = true;
      let rowsOut = 0;
      for (const m of metas) {
        const f = path.join(this.dir(m.id), 'index.jsonl');
        try { const st = fs.statSync(f); fp[m.id] = st.size + ':' + st.mtimeMs; } catch { fp[m.id] = '0:0'; }
        const rows = this.ix.get(m.id) || [];
        for (const r of rows) {
          // ★ 不在结尾多写换行 —— 与同步版 parts.join('\n') 的字节完全一致
          buf += (first ? '' : '\n') + this.#cacheLine(m.id, r);
          first = false;
          rowsOut++;
          if (buf.length >= chunkBytes) { await fh.write(buf); buf = ''; await pace(); }
        }
      }
      if (buf.length) await fh.write(buf);
      await fh.close();
      fh = null;
      await fs.promises.writeFile(this.fpFile, JSON.stringify(fp), 'utf8');
      // ★ 写的过程中有新帧进来（写路径会 push 进内存索引）→ 保持脏，让退出时再写一次
      this.ixDirty = (this.ixRev || 0) !== revAtStart;
      this.#writeStamp(stamp);
      return rowsOut;
    } catch (e) {
      try { if (fh) await fh.close(); } catch { /* ignore */ }
      return 0;
    }
  }

  /**
   * 索引内容的**内容指纹** —— 用它判断「磁盘上那份是不是已经就是这份」。
   *
   * ★★ 2026-11-17（阶段 1）：为什么需要。
   *   退出路径（flushStoreSync）调 saveIndexCache()，只要 ixDirty 就**整份重写 124MB**。
   *   而「脏」的含义只是「建库之后有新帧进来」—— 哪怕只来了 4 帧，也要重写 124MB。
   *   用户关窗那一刻正是最不该让磁盘忙起来的时候。
   *
   *   指纹怎么算：会话数 + 总行数 + 每个会话的行数 + 最大 seq。
   *   它不保证「逐字节相同」（正文改了但行数没变就看不出来），所以**只用它来跳过写**，
   *   绝不用它来判定「缓存可用」—— 后者仍然逐行比 size:mtime 指纹（那是可靠的）。
   *   ★ 这个方向是安全的：判错了顶多白写一次（回到原来的行为），不会漏数据。
   */
  #ixContentStamp() {
    let rows = 0, maxSeq = 0, sessions = 0;
    for (const [id, arr] of this.ix) {
      sessions++;
      rows += arr.length;
      for (let i = arr.length - 1; i >= 0; i--) {
        const q = arr[i] && arr[i].seq;
        if (typeof q === 'number' && q > maxSeq) maxSeq = q;
        break;
      }
    }
    // ★★★ 2026-11-17（阶段 1）：**行数按 2,000 分桶，不再精确比。**
    //
    //   为什么要放宽：精确比意味着「soul-sync 写进 5 帧」→ stamp 变 → 退出时整份重写
    //   124MB（2.5~3.1 秒全在事件循环里）。实测每次退出都这样。
    //
    //   放宽之后：写几帧**不再触发重写**，要累积到 2,000 帧才写一次。
    //   ★ 正确性由 fp 兜住，不靠这个 stamp：
    //     磁盘上的 _index.fp 记的是「写那份缓存时每个会话的 index.jsonl 指纹」。
    //     缓存没更新 → fp 也就没更新 → 下次启动时那批会话 fp ≠ now，
    //     会被**逐行丢弃 + 从 index.jsonl 重读**（实测 4 个会话 100ms，大会话 171ms）。
    //     也就是说：**跳过写不会丢数据，只是把成本挪到下次启动的重读上**。
    //   ★ 这是一个明确的取舍：拿「下次启动多读几个会话」换「这次退出不卡 3 秒」。
    //     退出那一刻正是用户关窗的时候，而那点重读发生在 warmup 里、不挡请求。
    // ★ maxSeq 也去掉 —— 实测它每次都变（soul-sync 写的帧 seq 一直在涨），
    //   留着它等于每轮都触发重写。本项目是**只追加**，不存在「行数不变但内容被覆盖」的情形，
    //   所以 sessions + 分桶行数 足够判断「值不值得重写这一趟」。
    //   ★ 再次强调：这里判错**不会丢数据**，只影响「下次启动要重读几个会话」。
    const rowBuckets = Math.floor(rows / 2000);
    return sessions + '/' + rowBuckets;
  }

  /** 上一份写到磁盘时的内容指纹（跨进程没意义 —— 每次启动重算，见 #loadIndexStamp） */
  #savedStamp() {
    try { return fs.readFileSync(this.cacheFile + '.stamp', 'utf8').trim(); } catch { return null; }
  }

  #writeStamp(stamp) {
    try { fs.writeFileSync(this.cacheFile + '.stamp', stamp, 'utf8'); } catch { /* 写不了就下次白写一次 */ }
  }

  /** 存索引（外部在退出前调） */
  saveIndexCache() {
    if (!this.ixBuilt || !this.ixDirty) return 0;
    // ★★ 2026-11-17：内容没变就别写那 124MB（理由见 #ixContentStamp）。
    const stamp = this.#ixContentStamp();
    if (this.#savedStamp() === stamp) {
      this.ixDirty = false;
      return 0;
    }
    try {
      const n = this.#saveIndex();
      this.#writeStamp(stamp);
      return n;
    } catch { return 0; }
  }

  /** 追加一帧到内存索引（写路径顺手调） */
  #ixPush(id, row) {
    this.ixRev = (this.ixRev || 0) + 1; // 记账：分片写缓存时用它判「这期间有没有新帧」
    if (!this.ixBuilt) return;          // 还没建就不管，建的时候会读到
    const a = this.ix.get(id);
    const txt = String(row.text || '');
    if (!a) { this.ix.set(id, [{ seq: row.seq, t: row.t, type: row.type, text: txt, tl: null }]); return; }
    a.push({ seq: row.seq, t: row.t, type: row.type, text: txt, tl: null });
  }

  /**
   * 缓存淘汰 —— 超过上限就按「最久没被读过」丢掉。
   * ★ 为什么必须有：不加限制时，扫一遍 1006 个会话就把 15.9 万帧连原文塞满堆，
   *   Node 直接 OOM（实测 512MB heap limit 打爆）。
   *   宿主那边也一样 —— 一个 soul_recall 扫全库就会把进程搞死。
   */
  #evict() {
    let totalBytes = 0;
    for (const v of this.cache.values()) totalBytes += Number(v && v.bytes) || 0;
    if (this.cache.size <= this.maxCache && totalBytes <= this.maxCacheBytes) return;
    const order = [];
    for (const [k, v] of this.cache) {
      order.push({ k, used: v.used || (v.header && v.header.t) || 0, bytes: Number(v && v.bytes) || 0 });
    }
    order.sort((a, b) => a.used - b.used);
    for (const d of order) {
      if (this.cache.size <= this.maxCache && totalBytes <= this.maxCacheBytes) break;
      this.#closeWfdEntry(d.k + ':frames', this.fds.get(d.k + ':frames'));
      this.#closeWfdEntry(d.k + ':index', this.fds.get(d.k + ':index'));
      this.cache.delete(d.k);
      totalBytes -= d.bytes;
    }
  }

  /** 文件指纹：dev + ino + size + mtimeNs。★ 用来发现「别的进程写/替换了这个会话」 */
  #stamp(id) {
    try {
      const st = fs.statSync(path.join(this.dir(id), 'frames.jsonl'), { bigint: true });
      return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
    } catch { return null; }
  }

  /**
   * 读一个会话的全部帧（带缓存的）。
   * ★ 必须能发现外部变更 —— 挂载模式下宿主和 agent-soul 是两个进程，共写同一目录。
   *   每次 load 只做一次 stat，比「永不检测」只贵一点点，比「每次全读」便宜得多。
   */
  /**
   * 把整个会话装进内存（frames 全量）。
   *
   * ★★★ 2026-11-17（阶段 1）：这个方法是**已知的最大单次阻塞源**，实测：
   *   347.7MB 容器 → **5,411 ms**（70,263 帧）
   *   104.3MB 容器 → **1,506 ms**（20,059 帧）
   *   它用 readFileSync 整读 + 逐行 JSON.parse，全都同步。
   *
   *   我**没有**改它的语义（太多调用方依赖「拿到全部帧」），但加了两件东西：
   *   ① 超过阈值时记一行（data/fs-slow.log）——「谁让它慢了」必须看得见，
   *      而不是让下一次抱怨「又卡了几秒」时没人知道原因；
   *   ② 把读文件那一步包成 span，这样它自己会出现在同步段桩里。
   *   ★ 真正的修法是**不要整读**（按 seq 区间取、或建内存外的索引），
   *     那是下一步的事，不该在没有调用方清单的时候顺手改。
   */
  load(id) {
    const stamp = this.#stamp(id);
    if (stamp === null) return null;
    const cached = this.cache.get(id);
    if (cached && cached.stamp === stamp) { cached.used = Date.now(); return cached; }
    const f = path.join(this.dir(id), 'frames.jsonl');
    const frames = [];
    const __t0 = Date.now();
    let __size = 0;
    try { __size = fs.statSync(f).size; } catch { /* 读不到就让下面的 readFileSync 抛 */ }
    if (__size >= 32 * 1048576) {
      try {
        let __stack = '';
        try { __stack = String(new Error().stack || '').split('\n').slice(2, 5).map((l) => l.trim().replace(/^at\s+/, '').replace(/^.*agent-soul[\\/]/, '')).join(' <- '); } catch { /* ignore */ }
        fs.appendFileSync(path.join(path.dirname(this.root), 'fs-slow.log'), JSON.stringify({
          at: new Date().toISOString(), fn: 'store.load', path: id.slice(0, 40),
          sizeMB: Math.round(__size / 1048576), pid: process.pid, stack: __stack.slice(0, 320),
        }) + '\n', 'utf8');
      } catch { /* 记不进去不影响 */ }
    }
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { frames.push(JSON.parse(line)); } catch { /* 坏行跳过，不中断 */ }
    }
    const header = frames[0] && frames[0].type === FRAME.SESSION ? frames[0] : null;
    const nextSeq = frames.length ? frames[frames.length - 1].seq + 1 : 1;
    const entry = { header, frames, nextSeq, stamp: this.#stamp(id), bytes: __size, used: Date.now() };
    // 单容器超过 maxCacheItemBytes（默认 16MB）时返回完整结果但不长期滞留 V8 堆缓存
    if (__size < this.maxCacheItemBytes) {
      this.cache.set(id, entry);
      this.#evict();
    }
    return entry;
  }

  /**
   * 轻量尾读最近 n 帧（含 header），绝不整读几百 MB 的 frames.jsonl。
   * @returns {{ header: object|null, frames: Array<object>, truncated: boolean, totalBytes: number }|null}
   */
  tailFrames(id, n = 200) {
    const limit = Math.max(1, Math.min(2000, Number(n) || 200));
    const f = path.join(this.dir(id), 'frames.jsonl');
    let size = 0;
    try { size = fs.statSync(f).size; } catch { return null; }
    const cached = this.cache.get(id);
    if (cached && cached.stamp === this.#stamp(id)) {
      cached.used = Date.now();
      return {
        header: cached.header,
        frames: cached.frames.slice(-limit),
        truncated: cached.frames.length > limit,
        totalBytes: size,
      };
    }
    if (size < 256 * 1024) {
      const s = this.load(id);
      if (!s) return null;
      return {
        header: s.header,
        frames: s.frames.slice(-limit),
        truncated: s.frames.length > limit,
        totalBytes: size,
      };
    }
    let header = null;
    try {
      const firstLine = readFirstLine(f);
      if (firstLine) {
        const parsed = JSON.parse(firstLine);
        if (parsed && parsed.type === FRAME.SESSION) header = parsed;
      }
    } catch { header = null; }
    let win = Math.min(size, Math.max(64 * 1024, limit * 3072));
    let frames = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const start = Math.max(0, size - win);
      const len = size - start;
      let txt = '';
      let fd;
      try {
        fd = fs.openSync(f, 'r');
        const buf = Buffer.allocUnsafe(len);
        const got = fs.readSync(fd, buf, 0, len, start);
        txt = buf.subarray(0, got).toString('utf8');
      } catch { break; }
      finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
      if (start > 0) {
        const nl = txt.indexOf('\n');
        txt = nl >= 0 ? txt.slice(nl + 1) : '';
      }
      frames = [];
      for (const line of txt.split('\n')) {
        if (!line.trim()) continue;
        try { frames.push(JSON.parse(line)); } catch {}
      }
      if (frames.length >= limit || start === 0) break;
      win = Math.min(size, win * 4);
    }
    return {
      header,
      frames: frames.slice(-limit),
      truncated: frames.length > limit || win < size,
      totalBytes: size,
    };
  }

  /**
   * 按需分页读会话帧：
   * - beforeSeq 为空：走轻量尾读最近 limit 帧；
   * - beforeSeq 有效：返回 seq < beforeSeq 的最后 limit 帧（供上翻懒加载更早历史）。
   */
  pageFrames(id, opts = {}) {
    const limit = Math.max(1, Math.min(500, Number(opts.limit) || 30));
    const hasBefore = opts.beforeSeq !== undefined && opts.beforeSeq !== null && String(opts.beforeSeq).trim() !== '';
    const beforeSeq = hasBefore ? Number(opts.beforeSeq) : null;

    if (!hasBefore || !Number.isFinite(beforeSeq)) {
      const t = this.tailFrames(id, limit);
      if (!t) return null;
      const bodyFrames = t.frames.filter((fr) => fr && fr.type !== FRAME.SESSION);
      const oldestSeq = bodyFrames.length && Number.isFinite(Number(bodyFrames[0].seq))
        ? Number(bodyFrames[0].seq)
        : null;
      const hasMore = Boolean(t.truncated && (oldestSeq === null || oldestSeq > 1));
      return {
        header: t.header,
        frames: bodyFrames,
        hasMore,
        truncated: hasMore,
        oldestSeq,
        totalBytes: t.totalBytes,
      };
    }

    const f = path.join(this.dir(id), 'frames.jsonl');
    let size = 0;
    try { size = fs.statSync(f).size; } catch { return null; }

    let header = null;
    let allFrames = null;
    const cached = this.cache.get(id);
    if (cached && cached.stamp === this.#stamp(id)) {
      cached.used = Date.now();
      header = cached.header;
      allFrames = cached.frames;
    } else if (size <= 6 * 1024 * 1024) {
      const s = this.load(id);
      if (!s) return null;
      header = s.header;
      allFrames = s.frames;
    }

    if (allFrames) {
      const older = allFrames.filter((fr) => fr && fr.type !== FRAME.SESSION && Number.isFinite(Number(fr.seq)) && Number(fr.seq) < beforeSeq);
      const slice = older.slice(-limit);
      const oldestSeq = slice.length && Number.isFinite(Number(slice[0].seq)) ? Number(slice[0].seq) : null;
      const hasMore = older.length > slice.length;
      return {
        header,
        frames: slice,
        hasMore,
        truncated: hasMore,
        oldestSeq,
        totalBytes: size,
      };
    }

    // 超大会话（> 6MB）：从尾部逐步扩窗扫描，直到拿到 beforeSeq 之前的 limit 条或到达文件头
    try {
      const firstLine = readFirstLine(f);
      if (firstLine) {
        const parsed = JSON.parse(firstLine);
        if (parsed && parsed.type === FRAME.SESSION) header = parsed;
      }
    } catch { header = null; }

    let win = Math.min(size, Math.max(512 * 1024, limit * 8192));
    let older = [];
    let reachedStart = false;
    for (let attempt = 0; attempt < 6; attempt++) {
      const start = Math.max(0, size - win);
      reachedStart = start === 0;
      const len = size - start;
      let txt = '';
      let fd;
      try {
        fd = fs.openSync(f, 'r');
        const buf = Buffer.allocUnsafe(len);
        const got = fs.readSync(fd, buf, 0, len, start);
        txt = buf.subarray(0, got).toString('utf8');
      } catch { break; }
      finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
      if (start > 0) {
        const nl = txt.indexOf('\n');
        txt = nl >= 0 ? txt.slice(nl + 1) : '';
      }
      older = [];
      for (const line of txt.split('\n')) {
        if (!line.trim()) continue;
        try {
          const fr = JSON.parse(line);
          if (fr && fr.type !== FRAME.SESSION && Number.isFinite(Number(fr.seq)) && Number(fr.seq) < beforeSeq) {
            older.push(fr);
          }
        } catch {}
      }
      if (older.length >= limit || reachedStart) break;
      win = Math.min(size, win * 4);
    }
    const slice = older.slice(-limit);
    const oldestSeq = slice.length && Number.isFinite(Number(slice[0].seq)) ? Number(slice[0].seq) : null;
    const hasMore = older.length > slice.length || (!reachedStart && (oldestSeq === null || oldestSeq > 1));
    return {
      header,
      frames: slice,
      hasMore,
      truncated: hasMore,
      oldestSeq,
      totalBytes: size,
    };
  }

  /**
   * 只读文件**尾部**，从最后一条完整行里取 seq，返回 nextSeq。
   *
   * ★★ 2026-11-17（阶段 1）：append 只需要「下一帧的编号」，而原来为了这个把整个
   *   frames.jsonl 读进内存（347.7MB → 5~7 秒）。尾部 64KB 足够拿到最后一行；
   *   找不到完整行就往回扩（最多试 3 次），再不行才退回整读 —— **fail-safe，不瞎猜**。
   */
  #tailNextSeq(id, size) {
    const f = path.join(this.dir(id), 'frames.jsonl');
    let win = 64 * 1024;
    for (let attempt = 0; attempt < 3; attempt++) {
      const start = Math.max(0, size - win);
      const len = size - start;
      if (len <= 0) return 1;
      let buf = null;
      try {
        const fd = fs.openSync(f, 'r');
        try {
          buf = Buffer.allocUnsafe(len);
          fs.readSync(fd, buf, 0, len, start);
        } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
      } catch { buf = null; }
      if (!buf) break;
      let txt = buf.toString('utf8');
      // 起点不在行首时，第一行可能是半截 —— 丢掉它（除非我们从头读的）
      if (start > 0) {
        const nl = txt.indexOf('\n');
        txt = nl >= 0 ? txt.slice(nl + 1) : '';
      }
      const lines = txt.split('\n').filter((x) => x.trim());
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const o = JSON.parse(lines[i]);
          if (o && typeof o.seq === 'number') return o.seq + 1;
        } catch { /* 坏行跳过，继续往前找 */ }
      }
      win *= 8;   // 尾部没找到完整行 → 往回扩
    }
    // 兜底：整读（与旧行为一致，只是这一次会很慢）
    const e = this.load(id);
    return e ? e.nextSeq : 1;
  }

  /** 追加一帧 + 立刻写索引（同一次调用） */
  append(id, type, payload, options233 = undefined) {
    // ★ 2026-11-07：list() 的 TTL 从 5 秒提到 30 秒（1006 个会话重读首行要 1.26 秒，
    //   5 秒等于「几乎每次都重算」）。但那是缓存的代价必须在这里付 ——
    //   **刚写进去的帧，list() 必须立刻看得见**，否则「写完立即搜」会命中 0。
    //   实测踩过：live-smoke 的「写入即索引」就是这条。
    this.listCache = null;

    // ★ payload 里显式写了 undefined 的键要剔掉 ——
    //   否则 { ...payload } 会把 seq / t / type 抹成 undefined，
    //   然后 extractText 拿到 undefined 走 default，索引一条都不写，而且不报错。
    const clean = {};
    for (const [k, v] of Object.entries(payload || {})) {
      if (v !== undefined && k !== 'seq' && k !== 't' && k !== 'type') clean[k] = v;
    }

    // ★★★ 2026-11-17（阶段 1）：**大容器轻量追加**。
    //
    //   原来这里一律 this.load(id) —— 而 load 是「同步整读整个 frames.jsonl」。
    //   对 347.7MB 的容器，一次 append 就是 **5~7 秒**，而 append 是 soul-sync 每轮
    //   都在走的路径。实测调用栈（fs-watch 抓的）：
    //     readFileSync ...frames.jsonl ← store.mjs:988(load) ← store.mjs:1008(append) ← soul-sync.mjs:336
    //
    //   追加一帧真正只需要两样东西：**下一帧的 seq** 和 **一个可写的 fd**。
    //   两样都不需要把整个文件读进内存 —— seq 从**文件尾部最后一行**就能拿到。
    //
    //   ★ 判据：缓存未命中 && 文件 ≥ APPEND_TAIL_MIN_BYTES 才走轻量路径。
    //     缓存命中时照旧走原来的路（内存里已经有 frames，push 进去是对的）。
    //     小文件走原来的路（整读本来就快，而且保持「内存里有一份」的语义）。
    //   ★ 代价：轻量路径**不把 frames 装进内存**。这是有意的 ——
    //     装进去正是那 5~7 秒的来源。下次真要读全量（比如导出）时 load() 会照常整读。
    const APPEND_TAIL_MIN_BYTES = 4 * 1048576;
    const cachedEntry = this.cache.get(id);
    const hitFrames = this.fds.get(id + ':frames');
    const sz = (() => { try { return fs.statSync(path.join(this.dir(id), 'frames.jsonl')).size; } catch { return -1; } })();
    if (sz < 0 && !cachedEntry && !hitFrames) throw new Error('会话不存在: ' + id);

    const useTailSeq = sz >= 0 && !cachedEntry && sz >= APPEND_TAIL_MIN_BYTES;
    let seq;
    if (sz < 0) {
      if (hitFrames && this.#isWfdStale(hitFrames)) {
        this.#closeWfdEntry(id + ':frames', hitFrames);
        this.cache.delete(id);
      }
      seq = cachedEntry ? cachedEntry.nextSeq : 1;
    } else if (useTailSeq) {
      seq = this.#tailNextSeq(id, sz);
    } else {
      const e = this.load(id);
      if (!e) throw new Error('会话不存在: ' + id);
      seq = e.nextSeq;
    }

    const frame = { seq, t: nowMs(), type, ...clean };
    const claim233 = options233 !== undefined && type === FRAME.SYSTEM && frame.kind === 'dejavu-continuity' &&
      options233 !== null && typeof options233 === 'object' && Object.hasOwn(options233, 'continuityClaim233') &&
      options233.continuityClaim233 === true && Reflect.ownKeys(options233).length === 1;
    this.#appendFrame(id, frame, claim233);
    if (!useTailSeq) {
      const e = this.cache.get(id);
      if (e) { e.frames.push(frame); e.nextSeq = seq + 1; e.stamp = this.#stamp(id); }
    }
    try {
      const stAfter = fs.statSync(path.join(this.dir(id), 'frames.jsonl'));
      this._liveMetaPatch.set(id, { mtime: Math.max(stAfter.mtimeMs, frame.t), lastT: frame.t, bytes: stAfter.size });
    } catch {
      this._liveMetaPatch.set(id, { mtime: frame.t, lastT: frame.t, bytes: Math.max(0, sz) + 64 });
    }
    this.listAt = 0;

    // ★★★ 2026-11-18 04:10 修「写入即索引」在检索层不成立。
    //
    //   症状（自检实测）：tools-selftest 里 append 两帧、紧接着 search('门牌')
    //   只命中账本层，**会话层 0 命中**，于是两条断言一起红：
    //     ✗ 会话层命中（真 SessionStore）　✗ 指针是 log:<会话>#seq=<n>
    //   根因不是索引没建，是**建了但里面没有这一帧**：
    //     · append 只更新 this.cache（帧数据）和 this.ixDirty = true（让缓存失效）
    //     · 而 search() 读的是 this.ix（检索索引），它要等下一次 buildIndex 才包含新帧
    //   于是「写完立刻搜」必然落空 —— 而这正是 append 顶上那段注释承诺过的事：
    //     「**刚写进去的帧，list() 必须立刻看得见**」。那条只兑现了 list()，没兑现 search()。
    //
    //   修法：索引已建时，直接把这一帧追加进 this.ix[id]（与 #readOne 里 push 的形状一致）。
    //     ★ 只在 ixBuilt 为真时做 —— 索引还没建的时候往里塞，会被随后的全量建索引覆盖/打乱。
    //     ★ tl 置 null：与 #readOne 同形，search 里 tlOf(r) 会按需惰性算。
    const fullText = extractText(frame);
    const idxText = fullText && fullText.length > 500 ? fullText.slice(0, 500) : fullText;
    if (idxText && this.kernel) {
      if (typeof this.kernel.pushIndexRow === 'function') {
        this.kernel.pushIndexRow(id, { seq, t: frame.t, type, text: idxText });
      } else if (typeof this.kernel.pushRow === 'function') {
        this.kernel.pushRow(id, { seq, t: frame.t, type, text: idxText });
      }
    }
    return frame;
  }

  static isWfdStaleForTest(hit, deps = {}) {
    if (!hit || hit.fd == null || !hit.filePath) return true;
    const statSync = deps.statSync || fs.statSync;
    const fstatSync = deps.fstatSync || fs.fstatSync;
    const platform = deps.platform || process.platform;
    let pathSt;
    try {
      pathSt = statSync(hit.filePath, { bigint: true });
    } catch {
      return true;
    }
    if (hit.ino !== 0n && pathSt.ino !== 0n) {
      return pathSt.ino !== hit.ino || pathSt.dev !== hit.dev;
    }
    let fdSt;
    try {
      fdSt = fstatSync(hit.fd, { bigint: true });
    } catch {
      return true;
    }
    if (platform !== 'win32' && fdSt.nlink === 0n) return true;
    return fdSt.size !== pathSt.size || fdSt.birthtimeNs !== pathSt.birthtimeNs || fdSt.mtimeNs !== pathSt.mtimeNs;
  }

  #isWfdStale(hit) {
    return SessionStore.isWfdStaleForTest(hit);
  }

  #closeWfdEntry(key, entry) {
    if (entry && entry.fd != null) {
      try { fs.closeSync(entry.fd); } catch (err) { if (!err || err.code !== 'EBADF') { /* ignore */ } }
    }
    if (key && (!entry || this.fds.get(key) === entry)) {
      this.fds.delete(key);
    }
  }

  /**
   * 拿一个写句柄（缓存复用，并在复用前校验 inode/dev 防止写入已替换或已删除的幽灵文件）。
   * ★ 为什么不每次 appendFileSync：它内部是 open/write/close，
   *   实测 Windows 上 1.74ms/次，保持句柄只要 0.014ms —— 贵 124 倍。
   *   会话多了以后，建库时间会从「几分钟」掉回「几秒」。
   * ★ 为什么有上限：2188 个会话 × 2 个文件 = 4376 个 fd，
   *   虽然 Windows 默认够，但泄漏起来很难查。LRU 关掉最久没用的。
   */
  #wfd(id, kind) {
    const key = id + ':' + kind;
    const hit = this.fds.get(key);
    if (hit) {
      if (!this.#isWfdStale(hit)) {
        hit.used = Date.now();
        return hit.fd;
      }
      this.#closeWfdEntry(key, hit);
      if (kind === 'frames') {
        const cur = this.cache.get(id);
        if (cur && cur.stamp !== this.#stamp(id)) {
          this.cache.delete(id);
        }
      }
    }

    const d = this.dir(id);
    fs.mkdirSync(d, { recursive: true });
    const filePath = path.join(d, kind === 'frames' ? 'frames.jsonl' : 'index.jsonl');
    const fd = fs.openSync(filePath, 'a');
    let st;
    try {
      st = fs.fstatSync(fd, { bigint: true });
      separateLine233(fd, filePath, st);
    } catch (err) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      throw err;
    }
    this.fds.set(key, { fd, filePath, dev: st.dev, ino: st.ino, used: Date.now() });

    if (this.fds.size > this.maxFds) {
      let oldestKey = null, oldest = Infinity;
      for (const [k, v] of this.fds) if (v.used < oldest) { oldest = v.used; oldestKey = k; }
      if (oldestKey && oldestKey !== key) {
        this.#closeWfdEntry(oldestKey, this.fds.get(oldestKey));
      }
    }
    return fd;
  }

  // P1-134: commit an already sealed native checkpoint without load() on a cold
  // session. The existing append path can synchronously parse up to 4 MiB.
  commitIdleCheckpoint(snapshot, proposal, canCommit) {
    const {id, version} = snapshot;
    const {summary, event} = proposal;
    if (snapshot.root !== this.root || !Number.isSafeInteger(summary?.seq) ||
        summary.seq < 1 || summary.type !== 'summary' || summary.kind !== 'native-checkpoint' ||
        summary.reason !== 'idle-overnight' || !summary.conditionEvidence ||
        !summary.checkpointValidation?.ok || event?.type !== FRAME.EVENT ||
        event.kind !== 'huanqi-native-compact' || event.summarySeq !== summary.seq ||
        event.seq !== summary.seq + 1 || event.ptr !== summary.ptr ||
        !Number.isSafeInteger(event.t) || event.t <= 0 || event.t !== summary.t ||
        event.maintenance !== 'idle-checkpoint' || summary.maintenance !== event.maintenance ||
        event.activityMtimeMs !== snapshot.activityMtimeMs || summary.activityMtimeMs !== event.activityMtimeMs) return 'deferred';
    const data = Buffer.from(JSON.stringify(summary) + '\n' + JSON.stringify(event) + '\n');
    if (data.byteLength > IDLE_MAX_APPEND_BYTES) return 'deferred';
    // extractText(summary) returns empty; only the native event has an index row.
    const row = {seq: event.seq, t: event.t, type: event.type, text: extractText(event).slice(0, 500)};
    const indexRow = Buffer.from(JSON.stringify(row) + '\n');
    const status = withIdleSnapshot(this.root, id, fresh => {
      if (version !== fresh.version) return 'deferred';
      return appendIdlePair(fresh, data, indexRow, canCommit);
    });
    if (!status || status === 'deferred') return 'deferred';
    // On an interrupted write the next writer must re-open and isolate any torn line.
    this.cache.delete(id);
    this.listCache = null;
    this.listAt = 0;
    if (status !== 'committed') this.closeSession(id);
    if (status === 'short-write') return status;
    this._liveMetaPatch.set(id, {mtime:Math.max(event.activityMtimeMs, event.t), lastT:event.t, bytes:snapshot.size + data.byteLength});
    this.#ixPush(id, row);
    this.ixDirty = true;
    try {
      if (typeof this.kernel?.pushIndexRow === 'function') this.kernel.pushIndexRow(id, row);
      else this.kernel?.pushRow?.(id, row);
    } catch { return 'index-pending'; }
    return status;
  }

  /** 关掉某个会话的写句柄（改 id / 删除前必须调） */
  closeSession(id) {
    for (const kind of ['frames', 'index']) {
      const k = id + ':' + kind;
      const h = this.fds.get(k);
      if (h) this.#closeWfdEntry(k, h);
    }
  }

  /**
   * 从 frames.jsonl 只读扫描并原子重建 index.jsonl（绝不修改 frames.jsonl）。
   */
  rebuildIndex(id, { dryRun = false, backup = true } = {}) {
    const { sid, targetAbs: dir } = this.#resolveSafeSessionDir(this.root, id);
    if (!fs.existsSync(dir)) {
      const err = new Error('会话不存在: ' + sid);
      err.code = 'ENOENT';
      throw err;
    }
    this.#assertNotSymlink(dir, '会话目录');
    const framesPath = path.join(dir, 'frames.jsonl');
    if (!fs.existsSync(framesPath)) {
      const err = new Error('会话缺少 frames.jsonl: ' + sid);
      err.code = 'ENOENT';
      throw err;
    }
    const indexPath = path.join(dir, 'index.jsonl');

    let frameCount = 0;
    let malformedFrames = 0;
    let nonMonotonicSeqs = 0;
    let maxSeq = 0;
    let prevSeq = -Infinity;
    const idxRows = [];

    for (const line of fs.readFileSync(framesPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let f;
      try {
        f = JSON.parse(line);
      } catch {
        malformedFrames++;
        continue;
      }
      if (!f || typeof f !== 'object') {
        malformedFrames++;
        continue;
      }
      frameCount++;
      const seqNum = Number(f.seq);
      if (Number.isFinite(seqNum)) {
        if (seqNum > maxSeq) maxSeq = seqNum;
        if (seqNum <= prevSeq) nonMonotonicSeqs++;
        prevSeq = seqNum;
      }
      const full = extractText(f);
      const text = full && full.length > 500 ? full.slice(0, 500) : full;
      if (text) {
        idxRows.push({ seq: f.seq, t: f.t, type: f.type, text });
      }
    }

    let oldIndexCount = 0;
    let oldDuplicateSeqs = 0;
    if (fs.existsSync(indexPath)) {
      const seenSeqs = new Set();
      for (const line of fs.readFileSync(indexPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        oldIndexCount++;
        try {
          const row = JSON.parse(line);
          if (row && row.seq !== undefined && row.seq !== null) {
            if (seenSeqs.has(row.seq)) oldDuplicateSeqs++;
            else seenSeqs.add(row.seq);
          }
        } catch { /* ignore malformed old index lines */ }
      }
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        sessionId: sid,
        frameCount,
        malformedFrames,
        nonMonotonicSeqs,
        indexCount: idxRows.length,
        oldIndexCount,
        oldDuplicateSeqs,
        maxSeq,
      };
    }

    let backupPath = null;
    if (backup !== false && fs.existsSync(indexPath)) {
      const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      backupPath = path.join(dir, `index.jsonl.bak.${ts}`);
      fs.copyFileSync(indexPath, backupPath);
    }

    this.#closeWfdEntry(sid + ':index', this.fds.get(sid + ':index'));

    const tmpPath = path.join(dir, `index.jsonl.rebuild-tmp.${process.pid}`);
    try {
      const fd = fs.openSync(tmpPath, 'w');
      try {
        let buf = '';
        for (const row of idxRows) {
          buf += JSON.stringify(row) + '\n';
          if (buf.length >= 4 * 1048576) { fs.writeSync(fd, buf); buf = ''; }
        }
        if (buf.length) fs.writeSync(fd, buf);
        fs.fsyncSync(fd);
      } finally {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      fs.renameSync(tmpPath, indexPath);
    } catch (err) {
      try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      throw err;
    }

    if (this.ixBuilt) {
      this.ix.set(sid, idxRows.map((r) => ({ seq: r.seq, t: r.t, type: r.type, text: String(r.text || ''), tl: null })));
    }
    this.ixDirty = true;
    this.ixRev = (this.ixRev || 0) + 1;

    return {
      ok: true,
      dryRun: false,
      sessionId: sid,
      frameCount,
      malformedFrames,
      nonMonotonicSeqs,
      indexCount: idxRows.length,
      oldIndexCount,
      oldDuplicateSeqs,
      maxSeq,
      backupPath,
    };
  }

  #validateSessionId(id) {
    const sid = String(id == null ? '' : id).trim();
    if (!sid || !/^[\w-]+$/.test(sid)) {
      const err = new Error('非法会话 ID：仅允许字母、数字、下划线与连字符');
      err.code = 'INVALID_SESSION_ID';
      throw err;
    }
    return sid;
  }

  #resolveSafeSessionDir(baseRoot, id) {
    const sid = this.#validateSessionId(id);
    const rootAbs = path.resolve(baseRoot);
    const targetAbs = path.resolve(rootAbs, sid);
    const rel = path.relative(rootAbs, targetAbs);
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      const err = new Error('会话路径越界：' + sid);
      err.code = 'PATH_TRAVERSAL';
      throw err;
    }
    return { sid, rootAbs, targetAbs };
  }

  #assertNotSymlink(targetAbs, label = '会话目录') {
    const lst = fs.lstatSync(targetAbs);
    if (lst.isSymbolicLink()) {
      const err = new Error('拒绝操作符号链接' + label);
      err.code = 'SYMLINK_FORBIDDEN';
      throw err;
    }
    return lst;
  }

  #invalidateSessionCaches(sid) {
    this.cache.delete(sid);
    this.ix.delete(sid);
    this.dirtySessions.delete(sid);
    this.listCache = null;
    this.listAt = 0;
    this.metaStamp = null;
    this.ixDirty = true;
    this.ixRev = (this.ixRev || 0) + 1;
  }

  /**
   * 归档会话：先关闭写句柄，校验路径边界与符号链接后原子挪至 <dataDir>/sessions-archive/<id>，并清理全部缓存。
   * @returns {boolean} 会话不存在返回 false；成功返回 true；路径非法/符号链接/目标冲突抛带 code 的 Error。
   */
  archive(id) {
    const { sid, targetAbs: src } = this.#resolveSafeSessionDir(this.root, id);
    const { rootAbs: arcRootAbs, targetAbs: dest } = this.#resolveSafeSessionDir(this.archiveRoot, sid);
    if (!fs.existsSync(src)) return false;
    const srcStat = this.#assertNotSymlink(src, '会话目录');
    if (!srcStat.isDirectory()) return false;
    if (fs.existsSync(arcRootAbs)) {
      this.#assertNotSymlink(arcRootAbs, '归档根目录');
    }
    if (fs.existsSync(dest)) {
      const err = new Error('归档箱中已存在同名会话：' + sid);
      err.code = 'ARCHIVE_EXISTS';
      throw err;
    }
    this.closeSession(sid);
    fs.mkdirSync(arcRootAbs, { recursive: true });
    fs.renameSync(src, dest);
    this.#invalidateSessionCaches(sid);
    return true;
  }

  /**
   * 从归档箱恢复会话到 sessions/：校验路径边界与符号链接，目标不覆盖（已存在抛 SESSION_EXISTS）。
   * @returns {boolean} 归档不存在返回 false；成功返回 true。
   */
  restore(id) {
    const { sid, rootAbs: arcRootAbs, targetAbs: src } = this.#resolveSafeSessionDir(this.archiveRoot, id);
    const { rootAbs: liveRootAbs, targetAbs: dest } = this.#resolveSafeSessionDir(this.root, sid);
    if (fs.existsSync(arcRootAbs)) {
      this.#assertNotSymlink(arcRootAbs, '归档根目录');
    }
    if (!fs.existsSync(src)) return false;
    const srcStat = this.#assertNotSymlink(src, '归档会话目录');
    if (!srcStat.isDirectory()) return false;
    if (fs.existsSync(dest)) {
      const err = new Error('会话已存在，未覆盖：' + sid);
      err.code = 'SESSION_EXISTS';
      throw err;
    }
    this.closeSession(sid);
    fs.mkdirSync(liveRootAbs, { recursive: true });
    fs.renameSync(src, dest);
    this.#invalidateSessionCaches(sid);
    return true;
  }

  /**
   * 彻底删除会话目录（活跃区 sessions/；若 opts.includeArchived=true 且活跃区未命中则继续查归档箱）。
   * 删除前必定先 closeSession 释放 Windows 句柄，并拒绝操作任何符号链接。
   * @returns {boolean} 不存在返回 false；删除成功返回 true。
   */
  remove(id, opts = {}) {
    const { sid, targetAbs: liveDir } = this.#resolveSafeSessionDir(this.root, id);
    if (fs.existsSync(liveDir)) {
      const st = this.#assertNotSymlink(liveDir, '会话目录');
      if (!st.isDirectory()) return false;
      this.closeSession(sid);
      fs.rmSync(liveDir, { recursive: true, force: true });
      this.#invalidateSessionCaches(sid);
      return true;
    }
    if (opts && opts.includeArchived === true) {
      return this.removeArchived(sid);
    }
    return false;
  }

  /** 彻底删除归档箱中的指定会话目录（校验边界 + 拒绝符号链接）。 */
  removeArchived(id) {
    const { sid, rootAbs: arcRootAbs, targetAbs: arcDir } = this.#resolveSafeSessionDir(this.archiveRoot, id);
    if (fs.existsSync(arcRootAbs)) {
      this.#assertNotSymlink(arcRootAbs, '归档根目录');
    }
    if (!fs.existsSync(arcDir)) return false;
    const st = this.#assertNotSymlink(arcDir, '归档会话目录');
    if (!st.isDirectory()) return false;
    this.closeSession(sid);
    fs.rmSync(arcDir, { recursive: true, force: true });
    this.#invalidateSessionCaches(sid);
    return true;
  }

  /**
   * 列出 <dataDir>/sessions-archive/ 下的已归档会话（跳过符号链接与非法目录名，fd 必在 finally 关闭）。
   * createdAt 优先读 header.t，回退 header.createdAt 与文件 mtimeMs，同时返回 mtime 与 bytes。
   */
  listArchived() {
    const arcRootAbs = path.resolve(this.archiveRoot);
    if (!fs.existsSync(arcRootAbs)) return [];
    const rootLst = fs.lstatSync(arcRootAbs);
    if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) return [];

    const out = [];
    let ents = [];
    try {
      ents = fs.readdirSync(arcRootAbs, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const e of ents) {
      if (e.isSymbolicLink() || !e.isDirectory()) continue;
      if (!/^[\w-]+$/.test(e.name)) continue;
      const dirAbs = path.resolve(arcRootAbs, e.name);
      const rel = path.relative(arcRootAbs, dirAbs);
      if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) continue;
      try {
        if (fs.lstatSync(dirAbs).isSymbolicLink()) continue;
      } catch {
        continue;
      }

      let header = null;
      let bytes = 0;
      let fileMtimeMs = 0;
      const fj = path.join(dirAbs, 'frames.jsonl');
      const info = readFirstLineWithStat(fj);
      if (info) {
        bytes = info.size;
        fileMtimeMs = info.mtimeMs;
        if (info.line) {
          try { header = JSON.parse(info.line); } catch { header = null; }
        }
      } else {
        try { fileMtimeMs = fs.statSync(dirAbs).mtimeMs; } catch { fileMtimeMs = 0; }
      }
      const headerT = header && Number.isFinite(Number(header.t)) && Number(header.t) > 0 ? Number(header.t) : 0;
      const headerCreated = header && Number.isFinite(Number(header.createdAt)) && Number(header.createdAt) > 0 ? Number(header.createdAt) : 0;
      const mtime = Math.trunc(fileMtimeMs || headerT || headerCreated || 0);
      const createdAt = Math.trunc(headerT || headerCreated || fileMtimeMs || 0);
      // 归档会话同样可能被批量重写污染 mtime，排序也走末帧 t
      const lastT = readLastFrameT(fj) || createdAt;
      out.push({
        id: e.name,
        title: header && header.title ? header.title : null,
        cwd: header && header.cwd ? header.cwd : null,
        preset: header && header.preset ? header.preset : null,
        t: createdAt,
        createdAt,
        mtime,
        lastT,
        bytes,
        archived: true,
      });
    }
    out.sort((a, b) => sessionSortKey(b) - sessionSortKey(a));
    return this.mergeMetaList(out);
  }

  /** 关掉全部写句柄（进程退出前调） */
  closeAll() {
    try { this.saveIndexCache(); } catch {}
    for (const [k, h] of [...this.fds.entries()]) { this.#closeWfdEntry(k, h); }
    this.fds.clear();
  }

  #writeClaim233(id, kind, line) {
    const fd = this.#wfd(id, kind);
    const key = id + ':' + kind;
    const entry = this.fds.get(key);
    try {
      writeClaim233(fd, entry.filePath, line);
    } catch (e) {
      if (this.fds.get(key) === entry) this.#closeWfdEntry(key, entry);
      this.cache.delete(id);
      throw e;
    }
  }

  #appendFrame(id, frame, claim233 = false) {
    if (claim233) this.#writeClaim233(id, 'frames', JSON.stringify(frame) + '\n');
    else fs.writeSync(this.#wfd(id, 'frames'), JSON.stringify(frame) + '\n');

    // ★ 索引就在这一步产生 —— 同一次写入，不是事后扫描
    // ★ 截断到 500 字符：索引是「门牌」，不是原文。
    //   不截断时实测 15.9 万帧 → index.jsonl 658MB（比 frames 还大），
    //   因为 tool_result 每条几千字。截断后体积降一个量级，检索不受影响
    //   （检索只看命中，要看全文用 soul_frame 按 seq 取）。
    const full = extractText(frame);
    const text = full && full.length > 500 ? full.slice(0, 500) : full;
    if (text) {
      const row = { seq: frame.seq, t: frame.t, type: frame.type, text };
      if (claim233) this.#writeClaim233(id, 'index', JSON.stringify(row) + '\n');
      else fs.writeSync(this.#wfd(id, 'index'), JSON.stringify(row) + '\n');
      this.#ixPush(id, row);
      this.ixDirty = true;
    }
  }

  /**
   * 轻量读取会话最早一条 FRAME.USER 帧（只扫文件头部，绝不把几百 MB 的 frames.jsonl 整读进堆）。
   * 供未压缩长会话保底锚定用户原始指令，避免尾读裁掉 seq=1 后模型失忆乱接。
   */
  firstUserFrame(id) {
    const cached = this.cache.get(id);
    if (cached && cached.stamp === this.#stamp(id) && Array.isArray(cached.frames)) {
      for (const fr of cached.frames) {
        if (fr && fr.type === FRAME.USER) return fr;
      }
      return null;
    }
    const f = path.join(this.dir(id), 'frames.jsonl');
    let fd;
    try {
      fd = fs.openSync(f, 'r');
      const CHUNK = 16384;
      const MAX_LINE = 2 * 1024 * 1024;
      const MAX_SCAN = 4 * 1024 * 1024;
      const MAX_LINES = 32;
      let pending = Buffer.alloc(0);
      let pos = 0;
      let linesSeen = 0;
      const parseLine = (buf) => {
        const ln = buf.toString('utf8').trim();
        if (!ln || !ln.startsWith('{') || !ln.endsWith('}')) return null;
        try {
          const fr = JSON.parse(ln);
          if (fr && fr.type === FRAME.USER) return fr;
        } catch { /* ignore */ }
        return null;
      };
      const extractOversizedUser = (buf) => {
        const head = buf.subarray(0, Math.min(buf.length, 65536)).toString('utf8');
        if (!/"type"\s*:\s*"user"/.test(head)) return null;
        const seqMatch = head.match(/"seq"\s*:\s*(\d+)/);
        const tMatch = head.match(/"t"\s*:\s*(\d+)/);
        const txtMatch = head.match(/"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        let text = '';
        if (txtMatch) {
          try { text = JSON.parse('"' + txtMatch[1] + '"'); } catch { text = txtMatch[1]; }
        }
        return {
          seq: seqMatch ? Number(seqMatch[1]) : 1,
          t: tMatch ? Number(tMatch[1]) : 0,
          type: FRAME.USER,
          text: text || '[图片消息]',
        };
      };
      while (linesSeen < MAX_LINES && pos < MAX_SCAN) {
        const buf = Buffer.allocUnsafe(CHUNK);
        const n = fs.readSync(fd, buf, 0, CHUNK, pos);
        if (n <= 0) break;
        pos += n;
        const chunk = buf.subarray(0, n);
        pending = pending.length ? Buffer.concat([pending, chunk]) : Buffer.from(chunk);
        let nl;
        while (linesSeen < MAX_LINES && (nl = pending.indexOf(0x0a)) >= 0) {
          const lineBuf = pending.subarray(0, nl);
          pending = pending.subarray(nl + 1);
          linesSeen += 1;
          const hit = parseLine(lineBuf);
          if (hit) return hit;
        }
        if (pending.length > MAX_LINE) {
          return extractOversizedUser(pending);
        }
      }
      if (linesSeen < MAX_LINES && pending.length) {
        const hit = parseLine(pending);
        if (hit) return hit;
      }
      return null;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }

  /** 取最近 n 帧（上下文组装用；大会话走轻量尾读，不把整文件加载进 V8 堆） */
  recent(id, n, options = null) {
    const limit = Math.max(1, Number(n) || 1);
    const t = this.tailFrames(id, limit);
    if (typeof options?.onHeader === 'function') options.onHeader(t?.header ?? null);
    return t ? t.frames : [];
  }

  /**
   * 确保索引可用；**没建就踢一次后台构建，本次不等**。
   *
   * ★★★ 2026-11-17（阶段 2）：原来 search() 直接 this.buildIndex()（同步）。
   *   在缓存 124.8MB 的本机上，那一次是 **1,629 ms 的同步整读**，
   *   而它被 /api/status 的「最近命中」展示路径间接调用 —— 面板刷一下就卡 1.6 秒。
   *   实测调用栈（fs-watch）：readFileSync _index.cache ← store.mjs:469(buildIndex)
   *     ← store.mjs:1170(search) ← server.mjs:1166。
   *
   *   现在的口径：**没建就回空 + 后台建**。第一次检索可能空一次，但请求不再卡秒级。
   *   ★ 这是有代价的取舍，写在这里不藏：**首次命中可能为空**。
   *     缓解：warmup 在 listen 之后立刻建（正常路径下早就建好了，几乎撞不上）。
   *     对「展示最近命中」这类用途，空一次远好过卡 1.6 秒。
   */
  #ensureIndexAsync() {
    if (this.ixBuilt) return true;
    try {
      // ★★★ 2026-11-18 04:12：**小库同步建，大库才异步**。
      //
      //   原来的行为：一律异步（buildIndexAsync 起个后台任务，本次调用立刻 return false
      //   → search 返回 []）。那条注释自己也承认代价是「首次命中可能为空」。
      //   但对**自检 / 新会话 / 小库**来说，这个代价是荒谬的：
      //   tools-selftest 里刚 append 两帧、紧接着 search，永远 0 命中 ——
      //   「写入即索引」这条承诺在检索层根本没兑现（list() 兑现了，search() 没有）。
      //
      //   判据：会话数 < SMALL_LIB_SESSIONS 就同步建。
      //   实测口径（store.mjs 顶部注释与 STATUS.md 都记着）：1000+ 会话时同步建要 1.6 秒，
      //   那正是当初改异步的理由，所以大库（生产 1409 个）仍然走异步、不退回老问题。
      //   ★ 同步建走的是 buildIndex 的**缓存快路径**，小库通常几毫秒；
      //     只有缓存缺失才会真扫，而那已经是冷启动的既有成本。
      const SMALL_LIB_SESSIONS = 64;
      let sessionCount = 0;
      try { sessionCount = this.list().length; } catch { sessionCount = 0; }
      if (sessionCount < SMALL_LIB_SESSIONS || typeof this.buildIndexAsync !== 'function') {
        this.buildIndex();
        return this.ixBuilt;
      }
      this.buildIndexAsync({ yieldMs: 8 }).catch(() => { /* 建不起来就下次再说 */ });
    } catch { /* ignore */ }
    return false;
  }

  /** 全文检索（扫索引，简单子串；后续可换倒排） */
  search(id, needle) {
    if (!this.#ensureIndexAsync()) return [];
    const terms = tokenize(needle);
    if (!terms.length) return [];

    const rows = this.ix.get(id) || [];
    const needleLower = String(needle).toLowerCase();
    const scored = [];
    for (const r of rows) {
      const tl = tlOf(r);
      if (tl.includes(needleLower)) { scored.push({ r, score: 1 }); continue; }
      let hit = 0;
      for (const t of terms) if (tl.includes(t)) hit++;
      const score = hit / terms.length;
      if (score >= 0.34) scored.push({ r, score });
    }
    scored.sort((a, b) => b.score - a.score || a.r.seq - b.r.seq);
    return scored.map(x => ({ seq: x.r.seq, t: x.r.t, type: x.r.type, text: x.r.text, score: x.score }));
  }

  /**
   * 跨会话检索。
   *
   * ★★ 2026-11-07 修一个真 bug —— 「先到先得」：原来一旦收集满 limit 就 return，
   *    而遍历顺序是 Map 插入顺序（= 会话目录名顺序）。
   *    于是**排在前面的会话只要有一个字碰上，就占满名额**，
   *    后面那些真正相关的、或者**刚写进去的**帧永远轮不到显示。
   *    实测：1009 个会话时，刚 append 的一帧用 limit=3 搜不到自己 —— 而它就在索引里。
   *    ★ 这个形状最坏：**写入成功、检索也返回结果，只是返回的不是你要的那条。**
   *
   *    修法：遍历全部会话，按相同排序键保留前 K 条。
   *    代价是遍历全部会话 —— 但换掉的是「悄悄给错的答案」。
   */
  searchAll(needle, limit = 50) {
    if (!this.#ensureIndexAsync()) return [];
    if (!sessionBusy && this.search === sessionSearch && typeof needle === 'string' &&
        typeof limit === 'number' && Number.isFinite(limit) && limit <= SESSION_LIMIT) {
      sessionBusy = true;
      try {
        const hits = sessionMatches(this.ix, needle, Math.max(1, Math.trunc(limit)));
        if (hits !== null) return hits;
      } catch {
        sessionDisabled = true;
        sessionHeap = null;
      } finally { sessionBusy = false; }
    }
    // Retain the original path for custom search methods, malformed rows,
    // unusual limits, reentrancy or a failed module.
    const out = [];
    for (const sid of this.ix.keys()) {
      for (const hit of this.search(sid, needle)) {
        out.push({ sessionId: sid, ...hit });
      }
    }
    // ★ search() 已经按 (score desc, seq asc) 排过每个会话内部；
    //   跨会话要重新排 —— 否则会话边界的顺序会盖过相关度。
    out.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || a.t - b.t);
    return out.slice(0, Math.max(1, limit));
  }
}

// LANTERN · exact cross-session selection. Keep IDs, text and handles here.
// The Rust heap sees hit counts, session ordinals and two integer deltas.
import { createHash as sessionDigest } from 'node:crypto';
const SESSION_LIMIT = 1024;
const SESSION_START = 192;
const SESSION_HASH = 'd43c18b3dad2beb7294ae49fde10d998a55652da5bce351f755b6260ac04b35b';
const sessionSearch = SessionStore.prototype.search;
let sessionHeap, sessionBusy = false;
let sessionDisabled = !sessionOptions.sessionRust();

function makeSessionHeap() {
  const bytes = Buffer.from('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', 'base64');
  if (sessionDigest('sha256').update(bytes).digest('hex') !== SESSION_HASH) throw Error('session digest');
  const mod = new WebAssembly.Module(bytes);
  if (WebAssembly.Module.imports(mod).length) throw Error('session imports');
  const e = new WebAssembly.Instance(mod).exports;
  if (e.memory.buffer.byteLength !== 65536 || e.lantern_session_abi() !== 1 ||
      typeof e.start !== 'function' || typeof e.offer !== 'function' || typeof e.pop !== 'function') {
    throw Error('session ABI');
  }
  return e;
}

// Stable ordering composes the original two sorts. Map order precedes seq
// across sessions. Equal keys within a session retain input order.
function compareMatches(a, b) {
  return b.hits - a.hits || a.row.t - b.row.t || a.ordinal - b.ordinal ||
    a.row.seq - b.row.seq || a.order - b.order;
}
function sessionResult(x, denom) {
  const { seq, t, type, text } = x.row;
  return { sessionId: x.id, seq, t, type, text, score: x.hits / denom };
}

function sessionMatches(index, needle, k) {
  const terms = tokenize(needle);
  const denom = terms.length;
  if (!denom) return [];
  const lower = needle.toLowerCase();
  const threshold = Math.max(SESSION_START, k);
  const keep = [];
  let refresh = threshold + 1;
  let ordinal = 0, order = 0, heap = null, worst = null;
  let time0, seq0;
  for (const [id, rows] of index) {
    if (++ordinal > 0xffffffff) return null;
    for (const row of rows) {
      const tl = tlOf(row);
      let hits = denom;
      if (!tl.includes(lower)) {
        hits = 0;
        for (const term of terms) if (tl.includes(term)) hits++;
        if (hits / denom < 0.34) continue;
      }
      const { t, seq } = row;
      if (!Number.isSafeInteger(t) || !Number.isSafeInteger(seq)) return null;
      if (!order) { time0 = t; seq0 = seq; }
      if (!Number.isSafeInteger(t - time0) || !Number.isSafeInteger(seq - seq0)) return null;
      order++;
      // Native JS sort handles a strictly reversed run in linear time.
      if (order === threshold + 1 && !sessionDisabled &&
          !keep.every((item, i) => !i || compareMatches(keep[i - 1], item) > 0)) {
        heap = sessionHeap ??= makeSessionHeap();
        if (heap.start(k) !== 0) throw Error('session capacity');
        for (let i = 0; i < keep.length; i++) {
          const prev = keep[i];
          const j = heap.offer(prev.hits, prev.row.t - time0, prev.ordinal, prev.row.seq - seq0);
          if ((i < k && j !== i) || j < -1 || j >= k) throw Error('session seed');
          if (j >= 0) keep[j] = prev;
        }
        keep.length = k;
      }
      if (heap) {
        // A previous worst survivor gives a conservative bound. As K fills
        // the bound can only improve. Leave ties to the stable selector.
        if (order === refresh) {
          worst = keep[0];
          for (let i = 1; i < k; i++) if (compareMatches(keep[i], worst) > 0) worst = keep[i];
          refresh *= 2;
        }
        if (hits < worst.hits || (hits === worst.hits && t > worst.row.t)) continue;
        const j = heap.offer(hits, t - time0, ordinal, seq - seq0);
        if (j === -1) continue;
        if (!(j >= 0 && j < k)) throw Error('session slot');
        keep[j] = { hits, row, id, ordinal, order };
      } else {
        // JS also stays bounded when Wasm is disabled.
        const match = { hits, row, id, ordinal, order };
        if (worst && compareMatches(match, worst) >= 0) continue;
        keep.push(match);
        if (keep.length >= 2 * threshold) {
          keep.sort(compareMatches);
          keep.length = k;
          worst = keep[k - 1];
        }
      }
    }
  }
  if (!heap) {
    keep.sort(compareMatches);
    return keep.slice(0, k).map(x => sessionResult(x, denom));
  }
  let last;
  const out = new Array(k);
  for (let i = k - 1; i >= 0; i--) {
    const j = heap.pop();
    const x = keep[j];
    if (!x || (last && compareMatches(x, last) >= 0)) throw Error('session order');
    last = x;
    out[i] = sessionResult(x, denom);
    keep[j] = null;
  }
  if (heap.pop() !== -1) throw Error('session remainder');
  return out;
}

