/* Novel → EPUB · 主逻辑
 *
 * 流程：分析目录（定位同书章节列表）→ 逐章抓正文（自动合并多分页）→ 打包 EPUB。
 * 几个不起眼但很关键的实现取舍：
 *  1) 正文用 textContent + 手工分段，不用 innerText —— 在 DOMParser 生成的文档里 innerText 不可靠。
 *  2) 一章被拆成多页（/page/N、?page=N）时先合并全部分页，再跳下一章。
 *  3) "下一章"只认章节链接，"下一页"不会被当成下一章。
 *  4) 目录识别会绕开"推荐位 / 排行榜"里属于别的书的章节，单章书也适用。
 *  5) 书名单独解析，不会把页面标题、章节名或站点名当成书名。 */

const $ = id => document.getElementById(id);
let busy = false;
let srcTabId = null;
let srcUrl = '';
let detected = { book: '', toc: '' };
let titleAuto = false;   /* 书名输入框里是不是程序自动填的值（用户手改过就变 false） */
let titleFor = '';       /* 这个自动书名是从哪个网址识别来的（换了书就不能再用） */

function log(msg) {
  const el = $('log');
  el.textContent += '\n' + msg;
  el.scrollTop = el.scrollHeight;
}

/* ================= 书名 / 文件名清洗 ================= */
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const NOISE_TAIL = /(最新章节列表|最新章节|全文阅读|免费阅读|无弹窗|txt下载|TXT下载|全文免费阅读|全集下载|在线阅读|章节目录|目录列表|完整版|全集|全文|小说在线阅读|免费全文阅读|内容简介|作品简介|作品介绍|书籍简介|小说简介|笔趣阁|新笔趣阁|顶点小说)+$/;

/* 章节号规则（全站通用，不针对某个站）：
   中文数字（含大写）、阿拉伯数字、全角数字；「第N章/节/節/话/話/回/卷/篇/集/部/幕」；
   还有「序章 / 楔子 / 番外 / 终章 / 终话」这类不带编号的特别章。 */
const CHAP_NUM = '0-9０-９零〇一二两三四五六七八九十百千万萬壹贰叁肆伍陆柒捌玖拾佰仟';
const CHAP_UNIT = '章节節话話回卷篇集部幕';
const CHAP_ANY_RE = new RegExp('第\\s*[' + CHAP_NUM + ']+\\s*[' + CHAP_UNIT + ']');
const CHAP_HEAD = new RegExp('^第\\s*[' + CHAP_NUM + ']+\\s*[' + CHAP_UNIT + '][\\s:：、.．\\-–—]*');
const CHAP_SPECIAL_RE = /^(?:序章|序幕|楔子|引子|序言|前言|尾声|尾聲|终章|終章|后记|後記|番外篇?|外传|外傳|特别篇|特別篇|最终章|最終章|終話|终话|后日谈|後日談|おまけ|あとがき)(?:[\s:：、.．\-–—]|$|[0-9０-９零一二三四五六七八九十])/;
const CHAP_EN_RE = /^(?:chapter|ch\.?|part|vol\.?|episode|ep\.?)\s*[0-9]+/i;
/* 「内容简介」「翻译信息+下载」这类信息页链接不是章节 */
const INFO_LINK_RE = /(?:内容简介|作品简介|作品介绍|书籍简介|小说简介|内容介绍|作品信息|相关信息|翻譯信息|翻译信息|下載|下载)\s*[+＋]?\s*$/;

function toHalfDigits(s) {
  return String(s || '').replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
}

/* 标题文字像不像章节名（各流程共用同一套规则） */
function isChapterTitle(raw) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  if (CHAP_ANY_RE.test(t) || CHAP_SPECIAL_RE.test(t) || CHAP_EN_RE.test(t)) return true;
  const h = toHalfDigits(t);
  if (/^[0-9]{1,4}(?:\.[0-9]+)?\s*[.、\s]/.test(h)) return true;
  if (/^[0-9]{1,4}(?:\.[0-9]+)?$/.test(h)) return true;
  if (/^[（(【\[]\s*(?:[0-9]{1,4}(?:\.[0-9]+)?|[零〇一二两三四五六七八九十百千]+)\s*[)）】\]]/.test(h)) return true;
  return false;
}

/* 标题里有没有“编号证据”，用于判断一簇链接像不像章节目录 */
function hasChapterNumber(raw) {
  const t = String(raw || '');
  return CHAP_ANY_RE.test(t) || CHAP_EN_RE.test(t) || /[0-9０-９（(【\[]/.test(t);
}

/* 这一段更像站名/广告而不是书名？ */
function looksLikeSiteText(t) {
  const x = String(t || '').trim();
  if (!x) return false;
  if (/(小说网|中文网|阅读网|书屋|书院|文学网|小说网|免费阅读|全文阅读|无弹窗|txt下载|TXT下载|在线阅读|最新章节)/.test(x)) return true;
  if (/^(www\.)?[a-z0-9-]+\.(com|net|org|cc|la|tv|info|me|cn|co)$/i.test(x)) return true;
  return false;
}

/* 这一串像不像章节名？像就不能当书名 */
function looksLikeChapterName(s) {
  const t = String(s || '').trim();
  if (!t) return false;
  return CHAP_HEAD.test(t) || CHAP_SPECIAL_RE.test(t) || CHAP_EN_RE.test(t) || /^[0-9]{1,4}[.、\s]/.test(t) || /^[0-9]{1,4}$/.test(t);
}

/* 把标签页标题、h1、og:title 之类的东西洗成"像书名"的样子 */
function cleanBookName(raw) {
  let s = String(raw || '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';

  /* ① 用分隔符切段，丢掉像站名/广告的段，保留第一个像书名的段 */
  const segs = s.split(/[_|｜]+/).map(x => x.trim()).filter(Boolean);
  if (segs.length > 1) {
    const keep = segs.filter(x => !looksLikeSiteText(x) && !NOISE_TAIL.test(x));
    s = (keep[0] || segs[0]).trim();
  }

  /* ② 去掉 " - 某某小说网" "." 这类尾巴 */
  s = s.replace(/\s*[\-–—]+\s*([^\-–—]{1,24})$/u,
    (m, tail) => (looksLikeSiteText(tail) || NOISE_TAIL.test(tail.replace(/^[\s\-–—]+/, ''))) ? '' : m).trim();

  /* ②' "书名 - 作者 - 站点" 这种，只留第一段 */
  if (/\s+[\-–—]\s+/.test(s)) s = s.split(/\s+[\-–—]\s+/)[0].trim();

  /* ②'' "书名 第123章 xxx" 这种把章节尾巴切掉 */
  s = s.replace(/^(.{2,40}?)\s*第\s*[0-9０-９零〇一二两三四五六七八九十百千万萬壹贰叁肆伍陆柒捌玖拾佰仟]+\s*[章节節话話回卷篇集部幕][\s\S]*$/u, '$1').trim();

  /* ②''' "书名 作者：xxx" 这种把作者尾巴切掉 */
  s = s.replace(/\s*[（(【\[]?\s*作\s*者\s*[:：][\s\S]*$/u, '').trim();

  /* ③ 去掉尾部"最新章节/免费阅读/章节目录"等噪声词 */
  s = s.replace(NOISE_TAIL, '').trim();

  /* ④ 去掉书名后的括注，如（完结）、[精校版] */
  s = s.replace(/\s*[（(【\[「][^）)】\]」』]{0,16}[）)】\]」』]\s*$/u, '').trim();

  /* ⑤ 收尾符号 */
  s = s.replace(/^[\s\-–—_|｜·,，.。:：]+|[\s\-–—_|｜·,，.。:：]+$/gu, '').trim();
  return s;
}

/* 从章节链接的文字里找共同的“书名前缀”：
   「仙童下地狱 第一章 …」「仙童下地狱 第二集」→ 仙童下地狱。
   只在章节链接成片出现时使用（至少 3 条、且同一前缀占绝大多数）。 */
function commonBookPrefix(doc) {
  if (!doc) return '';
  const counts = new Map();
  let total = 0;
  const re = new RegExp('^(.*?)\\s*' + CHAP_ANY_RE.source);
  for (const a of doc.querySelectorAll('a[href]')) {
    const t = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 60) continue;
    const m = t.match(re);
    if (!m) continue;
    const pre = m[1].replace(/[\s\-_|｜·—:：,，.。]+$/g, '').trim();
    if (pre.length < 2 || pre.length > 30) continue;
    if (CHAP_HEAD.test(pre) || looksLikeSiteText(pre)) continue;
    counts.set(pre, (counts.get(pre) || 0) + 1);
    total++;
  }
  if (total < 3) return '';
  let best = '', n = 0;
  for (const [k, c] of counts) if (c > n) { n = c; best = k; }
  return (n >= 3 && n * 5 >= total * 3) ? best : '';
}

/* 从一份文档里找书名（优先级：og:novel:book_name > JSON-LD > 书籍信息区标题 > 章节链接共同前缀 > og:title > h1 > <title>） */
function bookNameFromDoc(doc) {
  if (!doc) return '';
  const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
  const meta = n => {
    const e = doc.querySelector('meta[property="' + n + '"],meta[name="' + n + '"]');
    return e ? clean(e.getAttribute('content')) : '';
  };

  let name = meta('og:novel:book_name') || meta('og:novel:bookname') || meta('book:name')
    || meta('og:book:title');

  if (!name) {
    for (const s of doc.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const j = JSON.parse(s.textContent);
        const arr = Array.isArray(j) ? j : [j];
        for (const x of arr) {
          if (/Book|Novel/i.test(String((x && x['@type']) || '')) && x.name) { name = clean(x.name); break; }
        }
      } catch (_) { }
      if (name) break;
    }
  }

  if (!name) {
    for (const sel of ['#info h1', '.bookname h1', '.book-name', '.bookinfo h1', '.book-info h1',
      '.booktitle', '.book-title', '.novel-title', '#bookname', '.post-title', '.entry-title']) {
      const e = doc.querySelector(sel);
      const t = e ? clean(e.textContent) : '';
      if (t && t.length <= 60 && !looksLikeChapterName(t)) { name = t; break; }
    }
  }

  /* 博客/列表型页面（如按标签分页的站点）：og:title 常常只是站名，
     这时章节链接共同的“书名 + 第N章”前缀比 og:title 可靠 */
  if (!name) name = commonBookPrefix(doc);
  if (!name) name = meta('og:title');
  if (!name) {
    const e = doc.querySelector('h1');
    name = e ? clean(e.textContent) : '';
  }
  if (!name) name = clean(doc.title);
  name = cleanBookName(name);
  return looksLikeChapterName(name) ? '' : name;
}

function sanitize(name, fallback) {
  let s = (name || '').replace(/[\\/:*?"<>|\r\n\t]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '')
    .trim();
  if (WIN_RESERVED.test(s.split('.')[0])) s += '_';
  /* Windows 单个文件名有长度上限，中文按字节算更保险，留足余量 */
  try {
    const enc = new TextEncoder();
    while (s.length > 1 && enc.encode(s).length > 120) s = s.slice(0, -1);
  } catch (_) { }
  s = s.replace(/[. ]+$/g, '').trim();
  if (s.length > 80) s = s.slice(0, 80).trim();
  return s || (fallback || 'book');
}

function absUrl(href, base) {
  try { return new URL(href, base).href; } catch (_) { return ''; }
}

/* 有些站的链接地址放在 data-href / data-url 里 */
function hrefOf(a) {
  return a.getAttribute('href') || a.getAttribute('data-href') || a.getAttribute('data-url') || '';
}

/* 去掉分页后缀，得到"同一章"的基址 */
function chapterBase(u) {
  let s = String(u || '').split('#')[0];
  s = s.replace(/\/page\/\d+\/?$/i, '');
  s = s.replace(/([?&])page=\d+(&|$)/i, (m, p1, p2) => (p2 ? p1 : ''));
  s = s.replace(/[?&]$/, '');
  return s;
}

/* 判断两个地址是不是同一章（只是分页不同） */
function sameChapter(a, b) {
  if (!a || !b) return false;
  const ba = chapterBase(a), bb = chapterBase(b);
  if (ba && bb && ba === bb && a !== b) return true;
  return false;
}

/* ================= 同书判定 =================
   目录页/章节页里常混着"推荐、猜你喜欢、排行榜"里**别的书**的章节链接，
   不筛掉就会把别人的目录抓进来（单章书尤其明显：自己的章节太少，别人的一大堆）。 */
function pathSegsOf(u) {
  try { return new URL(u).pathname.split('/').filter(Boolean); } catch (_) { return []; }
}

function bookKeyOf(u) {
  const segs = pathSegsOf(u);
  const dir = segs.slice(0, -1);                       /* 去掉最后一段（章节页/文件名） */
  let origin = '';
  try { origin = new URL(u).origin; } catch (_) { }
  const num = arr => arr.filter(s => /^\d{3,}$/.test(s));
  return {
    origin,
    dirIds: num(dir),                                   /* 目录里的数字书号，最可靠 */
    allIds: num(segs),                                  /* 路径里任何位置的长数字 */
    stem: segs.slice(0, 2).join('/'),                    /* 没有书号时用前两段路径兜底 */
  };
}

function normUrl(u) {
  try {
    const x = new URL(u);
    return x.origin + x.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  } catch (_) { return String(u || '').replace(/\/+$/, ''); }
}

/* 路径形态提示：各站点习惯不同，这里只做"宽松识别"，不绑定任何具体站点。
   想给常去的站点加提示，改这两个正则即可。 */
const PATH_HINT = {
  /* 书籍详情页（不是章节）：形如 /book/info/xxx、/novel/detail/xxx */
  detail: /\/(?:book|novel|fiction|story)\/(?:info|detail|intro)(?:\/|$)/i,
  /* 章节页常见关键字：只用于打分，不用于排除 */
  chapter: /(?:read|chapter|content|txt)/i,
};

/* 书籍详情页（不是章节） */
function isDetailUrl(u) {
  return PATH_HINT.detail.test(String(u || ''));
}

/* 这一页到底是哪本书：网址里有书号就用它，没有就看页面上章节链接里出现最多的书号 */
function pageBookIds(doc, baseUrl) {
  const own = bookKeyOf(baseUrl).dirIds;
  if (own.length) return own;
  const votes = new Map();
  let sum = 0;
  for (const a of doc.querySelectorAll('a[href]')) {
    const abs = absUrl(hrefOf(a), baseUrl);
    if (!/^https?:/i.test(abs) || isDetailUrl(abs)) continue;
    const k = bookKeyOf(abs);
    if (!k.dirIds.length) continue;                     /* 地址里没有书号段的（分类页、标签页）不算 */
    sum++;
    for (const id of k.dirIds) votes.set(id, (votes.get(id) || 0) + 1);
  }
  let best = '', n = 0;
  for (const [id, c] of votes) if (c > n) { n = c; best = id; }
  /* 一页里至少两处指向同一个书号，才认这个书号（单章书就两条：开始阅读 + 第一章） */
  return sum >= 2 && best ? [best] : [];
}

/* 用书号拼一个"基准地址"，让上游那套同书判定按这个书号过滤。
   只要求"书号出现在非末段路径里"，形态本身无所谓。 */
function refUrlFor(baseUrl, ids) {
  if (!ids || !ids.length) return baseUrl;
  try { return new URL(baseUrl).origin + '/x/' + ids[0] + '/1'; } catch (_) { return baseUrl; }
}

function sameBook(url, base) {
  if (!url || !base) return true;
  const A = bookKeyOf(url), B = bookKeyOf(base);
  if (!A.origin || !B.origin || A.origin !== B.origin) return false;
  /* ① 两边都带书号：书号必须对得上（/x/123456/789 → 123456） */
  if (A.dirIds.length && B.dirIds.length) return A.dirIds.some(x => B.dirIds.indexOf(x) >= 0);
  /* ② 只有一边带书号（常见：目录页 /x/123456/ 配章节页 /x/123456/789） */
  if (A.allIds.length && B.allIds.length) return A.allIds.some(x => B.allIds.indexOf(x) >= 0);
  /* ③ 有一边是书籍详情页（路径里是书名别名、没有书号）：URL 上判不出同不同书，
        先放行，由 pickBookIds 用"页面上出现最多的书号"再收敛 */
  if (isDetailUrl(url) || isDetailUrl(base)) return true;
  /* ④ 其它情况（都是没有书号的路径）：比前两段路径 */
  return A.stem === B.stem;
}

/* 定出"本书的书号"：基准页自带书号就用它；
   基准页没有（详情页只有别名）就取候选链接里出现最多的那个书号。 */
function pickBookIds(list, base) {
  const own = bookKeyOf(base).dirIds;
  if (own.length) return own;
  const votes = new Map();
  for (const it of list) {
    for (const id of bookKeyOf(it.url).dirIds) votes.set(id, (votes.get(id) || 0) + 1);
  }
  let best = 0, win = '';
  for (const [id, n] of votes) if (n > best) { best = n; win = id; }
  return win ? [win] : [];
}

/* 只留本书的条目：带数字书号的必须命中；一个数字书号都没有的，要求路径形态和基准一致 */
function keepSameBook(list, base) {
  const ids = pickBookIds(list, base);
  const stem = bookKeyOf(base).stem;
  return list.filter(it => {
    const k = bookKeyOf(it.url);
    if (!ids.length) return true;
    if (k.dirIds.length) return k.dirIds.some(x => ids.indexOf(x) >= 0);
    return !!stem && k.stem === stem;
  });
}

/* 页面自己声明的书页地址（og:url / canonical），比猜"目录"链接可靠得多 */
function declaredBookUrl(doc, baseUrl) {
  let u = '';
  try {
    const m = doc.querySelector('meta[property="og:url"]') || doc.querySelector('meta[name="og:url"]');
    if (m) u = m.getAttribute('content') || '';
    if (!u) {
      const l = doc.querySelector('link[rel="canonical"]');
      if (l) u = l.getAttribute('href') || '';
    }
  } catch (_) { }
  const abs = absUrl(u, baseUrl);
  /* 有的站 og:url 会多打一个斜杠（https://example.com//x/123456），拼直一下再当抓取目标 */
  return /^https?:/i.test(abs) ? abs.replace(/^([a-z]+:\/\/[^\/?#]+)\/{2,}/i, '$1/') : '';
}

/* ================= 页面内探测 ================= */
async function probe(tabId) {
  if (!tabId) return null;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const CLEAN = s => (s || '').replace(/\s+/g, ' ').trim();
        const NAV = /^(上一章|下一章|上一节|下一节|上一節|下一節|上一话|下一话|上一話|下一話|上一页|下一页|上一頁|下一頁|目录|目錄|章节目录|章節目錄|返回目录|返回目錄|作品目录|作品目錄|全部章节|全部章節|查看目录|查看目錄|章节列表|章節列表|返回书页|返回書頁|书籍详情|書籍詳情|返回|首页|首頁|书架|書架|排行|登录|登錄|注册|注冊|加入书签|加入書籤|推荐本书|推薦本書|投推荐票|投推薦票|尾页|尾頁|末页|末頁|章节目录页|章節目錄頁)$/;
        const meta = n => {
          const e = document.querySelector('meta[property="' + n + '"]')
            || document.querySelector('meta[name="' + n + '"]');
          return e ? CLEAN(e.content) : '';
        };

        let book = meta('og:novel:book_name') || meta('og:novel:bookname') || meta('book:name');
        if (!book) {
          for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
            try {
              const j = JSON.parse(s.textContent);
              const arr = Array.isArray(j) ? j : [j];
              for (const x of arr) {
                if (/Book|Novel/i.test(String((x && x['@type']) || '')) && x.name) { book = CLEAN(x.name); break; }
              }
            } catch (e) { }
            if (book) break;
          }
        }
        if (!book) {
          for (const sel of ['.bookname h1', '.book-name', '#info h1', '.bookinfo h1', '.book-info h1',
            '.booktitle', '.book-title', '.novel-title', '#bookname']) {
            const e = document.querySelector(sel);
            if (e && CLEAN(e.textContent)) { book = CLEAN(e.textContent); break; }
          }
        }

        const SKIP = /^(开始阅读|開始閱讀|从头阅读|從頭閱讀|立即阅读|立即閱讀|继续阅读|繼續閱讀|点击阅读|點擊閱讀|在线阅读|在線閱讀|免费阅读|免費閱讀|最新章节|最新章節|最近更新|简介|簡介|内容简介|內容簡介|评论|評論|投推荐票|投推薦票|加入书架|加入書架|收藏本书|收藏本書|返回|返回顶部|返回頂部)$/;
        /* 注意：注入到页面里的函数拿不到外面的常量，这些规则必须在函数体内再写一遍 */
        const CH_NUM = '0-9０-９零〇一二两三四五六七八九十百千万萬壹贰叁肆伍陆柒捌玖拾佰仟';
        const CH_UNIT = '章节節话話回卷篇集部幕';
        const isChText = t => {
          const s = String(t || '').replace(/\s+/g, ' ').trim();
          if (new RegExp('第\\s*[' + CH_NUM + ']+\\s*[' + CH_UNIT + ']').test(s)) return true;
          if (/^(?:序章|序幕|楔子|引子|序言|前言|尾声|尾聲|终章|終章|后记|後記|番外篇?|外传|外傳|特别篇|特別篇|最终章|最終章|終話|终话|后日谈|後日談|おまけ|あとがき)(?:[\s:：、.．\-–—]|$|[0-9０-９零一二三四五六七八九十])/.test(s)) return true;
          if (/^(?:chapter|ch\.?|part|vol\.?|episode|ep\.?)\s*[0-9]+/i.test(s)) return true;
          const h = s.replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
          return /^[0-9]{1,4}(?:\.[0-9]+)?\s*[.、\s]/.test(h) || /^[0-9]{1,4}(?:\.[0-9]+)?$/.test(h)
            || /^[（(【\[]\s*[0-9]{1,4}(?:\.[0-9]+)?\s*[)）】\]]/.test(h);
        };
        const isInfoLink = t => /(?:内容简介|作品简介|作品介绍|书籍简介|小说简介|内容介绍|作品信息|相关信息|翻譯信息|翻译信息|下載|下载)\s*[+＋]?\s*$/.test(String(t || '').trim());
        const DETAIL_RE = /\/(?:book|novel|fiction|story)\/(?:info|detail|intro)(?:\/|$)/i;

        /* 只认本页这本书的链接：页面里常有"推荐/猜你喜欢/排行榜"里别的书 */
        const segsOf = u => { try { return new URL(u).pathname.split('/').filter(Boolean); } catch (e) { return []; } };
        const numOf = arr => arr.filter(s => /^\d{3,}$/.test(s));
        const hereSegs = segsOf(location.href);
        const hereDirIds = numOf(hereSegs.slice(0, -1));
        const hereAllIds = numOf(hereSegs);
        const hereStem = hereSegs.slice(0, 2).join('/');
        const sameBookHere = u => {
          let x; try { x = new URL(u); } catch (e) { return false; }
          if (x.origin !== location.origin) return false;
          const s = segsOf(u);
          const dirIds = numOf(s.slice(0, -1));
          const allIds = numOf(s);
          if (dirIds.length && hereDirIds.length) return dirIds.some(i => hereDirIds.indexOf(i) >= 0);
          if (allIds.length && hereAllIds.length && allIds.some(i => hereAllIds.indexOf(i) >= 0)) return true;
          const det = v => DETAIL_RE.test(String(v || ''));
          if (det(u) || det(location.href)) return true;   /* 详情页 ↔ 章节页：交给书号聚类判 */
          /* 标签/分类/归档/搜索列表页（例如 /search/label/书名）：列表页自己不带书号，
             章节往往在另一个日期路径下（/2004/03/xxx.html），不能按前两段路径卡死；
             先放行，交给调用方按标题规则和书号投票收敛 */
          if (!hereDirIds.length && !hereAllIds.length) {
            let herePath = '';
            try { herePath = new URL(location.href).pathname; } catch (e) { }
            if (/^\/(?:search\/label|search|label|tag|tags|category|categories|archive|archives|author)\//i.test(herePath)) return true;
          }
          return s.slice(0, 2).join('/') === hereStem;
        };

        const links = [...document.querySelectorAll('a[href]')].map(a => {
          let u = '';
          try { u = new URL(a.getAttribute('href'), location.href).href; } catch (e) { }
          return { u, t: CLEAN(a.textContent) };
        }).filter(x => /^https?:/i.test(x.u) && x.t && x.t.length <= 60
          && sameBookHere(x.u)
          && !NAV.test(x.t.replace(/\s+/g, ''))
          && !isInfoLink(x.t)
          && !SKIP.test(x.t.replace(/\s+/g, '')));

        /* 同一地址可能出现多次（例如「开始阅读」和第1章指向同一页），
           保留更像章节标题的那个，否则第一章会被按钮文案顶掉。 */
        const map = new Map();
        for (const x of links) {
          const prev = map.get(x.u);
          if (!prev) { map.set(x.u, x); continue; }
          if (isChText(x.t) && !isChText(prev.t)) map.set(x.u, x);
        }
        const uniq = [...map.values()];

        const chapLike = uniq.filter(x => isChText(x.t));

        /* 书籍详情页（不是章节）；同时取出页面自己声明的书页地址 og:url / canonical，
           这比"猜哪个链接是目录"可靠得多——推荐位里别的书的详情页不会再被当成目录 */
        const isDetail = u => DETAIL_RE.test(String(u || ''));
        let canon = meta('og:url');
        if (!canon) {
          const l = document.querySelector('link[rel="canonical"]');
          canon = l ? (l.getAttribute('href') || '') : '';
        }
        if (canon) { try { canon = new URL(canon, location.href).href; } catch (e) { canon = ''; } }
        if (canon) canon = canon.replace(/^([a-z]+:\/\/[^\/?#]+)\/{2,}/i, '$1/');   /* 去掉多余的斜杠 */
        const here = location.href.replace(/\/+$/, '');
        const trim = u => String(u || '').replace(/\/+$/, '');

        const chaptersOf = chapLike.filter(x => !isDetail(x.u));

        const tocText = /^(目录|目錄|章节目录|章節目錄|返回目录|返回目錄|作品目录|作品目錄|全部章节|全部章節|查看目录|查看目錄|章节列表|章節列表)$/;
        let tocUrl = '';
        if (canon && isDetail(canon) && trim(canon) !== here) tocUrl = canon;   /* 站点声明的书页 */
        if (!tocUrl) {
          const a = uniq.find(x => tocText.test(x.t.replace(/\s+/g, '')) && trim(x.u) !== here);
          if (a) tocUrl = a.u;
        }

        return {
          book,
          pageUrl: location.href,     /* 探到的到底是哪一页，调用方要核对，防止标签页已经翻到别的书 */
          title: CLEAN(document.title),
          bookUrl: canon || '',
          toc: tocUrl,
          isToc: chaptersOf.length >= 3,
          chapters: chaptersOf.slice(0, 800).map(x => ({ url: x.u, title: x.t }))
        };
      }
    });
    return res && res.result ? res.result : null;
  } catch (e) {
    return null;
  }
}

/* 页面是 JS 渲染的（服务端 HTML 里没链接）时，直接从来源标签页的实时 DOM 里取链接 */
async function tabAnchors(tabId) {
  if (!tabId) return null;
  try {
    const [res] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => [...document.querySelectorAll('a[href]')].slice(0, 3000).map(a => {
        let u = '';
        try { u = new URL(a.getAttribute('href'), location.href).href; } catch (e) { }
        return { u, t: (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60) };
      })
    });
    const list = res && res.result;
    return Array.isArray(list) ? list.filter(x => x && /^https?:/i.test(x.u || '')) : null;
  } catch (_) { return null; }
}

/* 把 {u,t} 列表伪装成 doc，复用同一套章节识别 */
function docFromAnchors(list) {
  const anchors = list.map(x => ({
    getAttribute: n => (n === 'href' ? x.u : null),
    textContent: x.t || ''
  }));
  return {
    title: '',
    querySelector: () => null,
    querySelectorAll: sel => (sel === 'a[href]' ? anchors : []),
  };
}

/* ================= HTTP ================= */
function decodeHtml(buf) {
  const u8 = new TextDecoder('utf-8').decode(buf);
  const head = u8.slice(0, 4000).toLowerCase();
  const tryDec = enc => { try { return new TextDecoder(enc).decode(buf); } catch (_) { return ''; } };
  if (/charset\s*=\s*["']?(gb2312|gbk|gb18030)/.test(head)) return tryDec('gbk') || u8;
  if (/charset\s*=\s*["']?(big5|big5-hkscs)/.test(head)) return tryDec('big5') || u8;
  const bad = (u8.match(/\uFFFD/g) || []).length;
  if (bad > 20) {
    /* 没声明编码又乱码：GBK 和 Big5 各试一次，看谁解出的乱码少就用谁 */
    const g = tryDec('gbk'), b = tryDec('big5');
    const score = s => (s.match(/\uFFFD/g) || []).length;
    if (g && b) return score(b) < score(g) ? b : g;
    if (g) return g;
  }
  return u8;
}

async function fetchFast(url, ms = 12000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, {
      credentials: 'include', cache: 'no-store', signal: ctl.signal,
      headers: { 'Accept': 'text/html,application/xhtml+xml' }
    });
    const buf = await res.arrayBuffer();
    if (!res.ok) {
      let sniff = '';
      try { sniff = new TextDecoder('utf-8').decode(buf.slice(0, 4000)); } catch (_) { }
      const err = new Error('HTTP ' + res.status);
      if (/Just a moment|challenge-platform|cf-mitigated|Attention Required|Access Denied|人机验证|安全验证/i.test(sniff)) err.challenge = true;
      throw err;
    }
    if (buf.byteLength < 500) throw new Error('返回内容过短');
    return new DOMParser().parseFromString(decodeHtml(buf), 'text/html');
  } finally {
    clearTimeout(timer);
  }
}

function waitTabComplete(tabId, ms = 35000) {
  return new Promise(resolve => {
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      clearTimeout(to);
      try { chrome.tabs.onUpdated.removeListener(fn); } catch (_) { }
      resolve(ok);
    };
    const fn = (id, info) => { if (id === tabId && info.status === 'complete') finish(true); };
    const to = setTimeout(() => finish(false), ms);
    chrome.tabs.onUpdated.addListener(fn);
  });
}

/* 备用通道：开一个后台标签页真实加载。
   页面脚本可能把整章全文切页、只留当前页，所以默认优先用标签页里重新请求到的原始 HTML；
   但两种情况下原始 HTML 不可靠，要改用标签页渲染后的 DOM：
   ① 原始响应是“请稍候 / 人机验证”之类的拦截页（等浏览器自己过验证，最多等约 8 秒）；
   ② 原始 HTML 只是空壳、正文是 JS 渲染出来的（渲染后的可见文字明显比原始 HTML 多）。 */
async function fetchViaTab(url) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitTabComplete(tab.id, 35000);
    await new Promise(r => setTimeout(r, 400));

    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const isChal = () => {
          const t = document.title || '';
          if (/Just a moment|Attention Required|Verifying you are human|Checking your browser|请稍候|請稍候|Access denied/i.test(t)) return true;
          if (document.querySelector('#challenge-form, #challenge-running, #challenge-stage, #cf-challenge-running, iframe[src*="challenges.cloudflare.com"]')) return true;
          const h = ((document.documentElement && document.documentElement.outerHTML) || '').slice(0, 8000);
          return /challenge-platform|cf_chl_|cf-chl-|turnstile/i.test(h);
        };
        let guard = 0;
        while (guard < 16 && isChal()) { await new Promise(r => setTimeout(r, 500)); guard++; }
        const domChal = isChal();

        let raw = '';
        try {
          const res = await fetch(location.href, { credentials: 'include', cache: 'no-store' });
          raw = await res.text();
        } catch (e) { }
        const dom = (document.documentElement && document.documentElement.outerHTML) || '';
        const visLen = h => {
          try {
            const d = new DOMParser().parseFromString(h || '', 'text/html');
            d.querySelectorAll('script,style,noscript,template').forEach(n => n.remove());
            return ((d.body && d.body.textContent) || '').replace(/\s+/g, '').length;
          } catch (e) { return 0; }
        };
        const countA = h => ((h || '').match(/<a\b[^>]*\bhref\s*=/gi) || []).length;
        const rawChal = /<title>\s*[^<]*(?:Just a moment|Attention Required|403 Forbidden|Access Denied)/i.test(raw || '')
          || /challenge-platform|cf_chl_opt|cf-chl-/i.test((raw || '').slice(0, 5000));

        if (rawChal || domChal) {
          if (!domChal && visLen(dom) > 300) return { html: dom, blocked: false };
          return { html: raw || dom || '', blocked: true };
        }
        if (!raw || raw.length < 400) return { html: dom || raw || '', blocked: false };

        const rv = visLen(raw), dv = visLen(dom), ra = countA(raw), da = countA(dom);
        const domRicher = (dv > rv * 1.4 + 250) || (ra < 3 && da > ra + 2) || (rv < 150 && dv > 500);
        return { html: (domRicher && dom.length > 500) ? dom : raw, blocked: false };
      }
    });

    const out = r && r.result;
    if (out && out.blocked) {
      const err = new Error('站点拦截（403 或人机验证），浏览器里也没能正常打开');
      err.blocked = true;
      throw err;
    }
    if (!out || !out.html || out.html.length < 500) throw new Error('页面读取失败');
    return new DOMParser().parseFromString(out.html, 'text/html');
  } finally {
    try { await chrome.tabs.remove(tab.id); } catch (_) { }
  }
}

/* 记住哪些站点直连不通，之后直接走浏览器加载，避免每章都白等超时 */
const forceTabHosts = new Set();
/* 浏览器标签页也打不开（403 / 人机验证）的站点：直接报错停下，别一章一章地白开标签页 */
const blockedHosts = new Set();

function hostOf(u) {
  try { return new URL(u).host; } catch (_) { return ''; }
}

async function fetchDoc(url) {
  const host = hostOf(url);
  if (host && blockedHosts.has(host)) {
    const err = new Error('这个站返回 403 或人机验证，无法继续读取');
    err.blocked = true;
    throw err;
  }
  if (host && forceTabHosts.has(host)) {
    try { return await fetchViaTab(url); }
    catch (e) { if (e && e.blocked && host) blockedHosts.add(host); throw e; }
  }
  try {
    return await fetchFast(url, 6000);
  } catch (e) {
    if (host) forceTabHosts.add(host);
    log('    直连不行，这个站后续都改走浏览器加载');
    try { return await fetchViaTab(url); }
    catch (e2) {
      if (e2 && e2.blocked) {
        if (host) blockedHosts.add(host);
        log('    ' + e2.message + '，这个站的后续页面不再尝试');
      }
      throw e2;
    }
  }
}

/* ================= 章节清单 =================
   bookBase：用来判断"这条链接是不是这本书的"（默认用当前页） */
/* 地址形态：数字段一律打码，用来把"同一类章节地址"聚成一簇 */
function urlTemplate(u) {
  try {
    const x = new URL(u);
    return x.origin + x.pathname.replace(/\d+/g, '*');
  } catch (_) { return ''; }
}

/* 标题不带"第N章"的站（例如「书名（1）」「分卷阅读1」「【书名】(3)」）：
   标题文字靠不住，就按"同一个书号下同一类地址"整簇取 */
function clusterChapters(doc, baseUrl, ref) {
  const SKIP = /^(开始阅读|開始閱讀|立即阅读|立即閱讀|在线阅读|在線閱讀|从头阅读|從頭閱讀|最新章节|最新章節|加入书架|加入書架|加入书签|加入書籤|推荐本书|推薦本書|投推荐票|投推薦票|返回目录|返回目錄|目录|目錄|首页|首頁|上一章|下一章|上一页|下一页|上一頁|下一頁|尾页|尾页|末页|末頁)$/;
  const refIds = bookKeyOf(ref).dirIds;
  const self = normUrl(baseUrl);
  /* 整簇时只把“最后一段（章号/文件名）”里的数字当变量，目录里的书号段原样保留：
     不同书号目录下的同名章节文件（/book/3/1.html 与 /book/77/1.html）不能因为末段都带数字就并成一簇 */
  const clusterTpl = u => {
    try {
      const x = new URL(u);
      return x.origin + x.pathname.replace(/[^/]+$/, s => s.replace(/\d+/g, '*'));
    } catch (_) { return ''; }
  };
  const groups = new Map();
  for (const a of doc.querySelectorAll('a[href]')) {
    const raw = hrefOf(a);
    if (!raw || /^(javascript:|#|mailto:)/i.test(raw)) continue;
    const t = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 60 || SKIP.test(t.replace(/\s+/g, '')) || INFO_LINK_RE.test(t)) continue;
    const abs = absUrl(raw, baseUrl);
    if (!/^https?:/i.test(abs) || isDetailUrl(abs)) continue;
    if (normUrl(abs) === self) continue;
    const k = bookKeyOf(abs);
    if (refIds.length && !(k.dirIds.length && k.dirIds.some(x => refIds.indexOf(x) >= 0))) continue;
    const key = k.dirIds.length ? 'id:' + k.dirIds.join('/') : 'tpl:' + clusterTpl(abs);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ url: abs, title: t });
  }

  /* 页面标题里的书名是个好线索：标题里普遍带着它的一簇，优先 */
  const hint = String(doc.title || '').split(/\s*[-_|]\s*/)[0].replace(/[（(].*?[)）]/g, '').trim();
  const score = arr => {
    const hit = hint && hint.length >= 2
      ? arr.filter(x => x.title.indexOf(hint.slice(0, Math.min(6, hint.length))) >= 0).length : 0;
    return (hit * 2 >= arr.length ? 1000 : 0) + arr.length;
  };
  let best = null, bestScore = -1;
  for (const [, arr] of groups) {
    const s = score(arr);
    if (s > bestScore) { bestScore = s; best = arr; }
  }
  if (!best || best.length < 2) return [];
  /* 标题里要有编号证据（阿拉伯数字、中文数字、括号编号、「第N章」都算） */
  const digits = best.filter(x => hasChapterNumber(x.title)).length;
  if (digits * 2 < best.length) return [];

  const out = [], byKey = new Map();
  for (const x of best) {
    const kb = chapterBase(x.url);
    const prev = byKey.get(kb);
    if (prev) {   /* 同一章出现两次（"开始阅读"和第一章同址）：留更像章节标题的那个 */
      if (!hasChapterNumber(prev.title) && hasChapterNumber(x.title)) prev.title = x.title;
      continue;
    }
    const it = { url: x.url, title: x.title };
    byKey.set(kb, it);
    out.push(it);
  }
  return out;
}

function chaptersFromDoc(doc, baseUrl, bookBase, diag, loose) {
  const NAV = /^(上一章|下一章|上一页|下一页|上一节|下一节|上一節|下一節|上一话|下一话|上一話|下一話|上一頁|下一頁|目录|目錄|章节目录|章節目錄|返回目录|返回目錄|作品目录|作品目錄|全部章节|全部章節|查看目录|查看目錄|章节列表|章節列表|返回书页|返回書頁|首页|首頁|书架|書架|排行|登录|登錄|注册|注冊|加入书签|加入書籤|推荐本书|推薦本書|投推荐票|投推薦票|尾页|尾頁|末页|末頁|章节目录页|章節目錄頁)$/;
  const ref = bookBase || baseUrl;
  const self = normUrl(baseUrl);
  const cand = [], seen = new Set();
  /* 只在诊断模式下记原因，正常分析不受影响 */
  const why = (r, t, u) => { if (diag && diag.length < 8) diag.push(r + '：' + String(t || '').slice(0, 16) + ' → ' + String(u || '').slice(0, 62)); };

  for (const a of doc.querySelectorAll('a[href]')) {
    const raw = hrefOf(a);
    if (!raw || /^(javascript:|#|mailto:)/i.test(raw)) continue;

    const t = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (!t || t.length > 60) continue;
    if (NAV.test(t.replace(/\s+/g, ''))) continue;
    if (INFO_LINK_RE.test(t)) { why('是信息页链接不是章节', t, absUrl(raw, baseUrl)); continue; }

    if (!isChapterTitle(t)) { why('文字不像章节', t, absUrl(raw, baseUrl)); continue; }

    const abs = absUrl(raw, baseUrl);
    if (!/^https?:/i.test(abs)) continue;
    if (isDetailUrl(abs) && !loose) { why('是书籍详情页', t, abs); continue; }   /* 书籍详情页不是章节 */
    const n = normUrl(abs);
    if (n === self) { why('就是本页', t, abs); continue; }                    /* 这一页自己（"返回目录"等） */
    if (!loose && !sameBook(abs, ref)) { why('书号对不上', t, abs); continue; } /* 明显是别的书的书号 */

    const key = chapterBase(abs);
    if (seen.has(key)) continue;
    seen.add(key);
    cand.push({ url: abs, title: t });
  }
  /* 书号收敛：目录页是拼音别名、自己不带书号时，靠"页面上出现最多的书号"挑出本书那一批 */
  const strict = keepSameBook(cand, ref);
  /* 标题规则只能捞到一部分（有的章节叫"番外三"、"27.5"、纯人名），
     再按书号/地址形态整簇捞一遍，两份取更全的，别悄悄漏章 */
  const cl = clusterChapters(doc, baseUrl, ref);
  if (cl.length > strict.length) {
    if (diag) diag.push('标题规则 ' + strict.length + ' 章，按书号整簇 ' + cl.length + ' 章，取更全的');
    return cl;
  }
  if (strict.length) return strict;
  return cl.length >= 2 ? cl : strict;
}

/* 起始页本身就是这本书的第一章时，不能因为"排除本页"把它漏掉 */
function prependStartIfChapter(list, start, doc) {
  if (!list.length || !doc) return list;
  if (list.some(x => normUrl(x.url) === normUrl(start))) return list;
  let a, b;
  try { a = new URL(start); b = new URL(list[0].url); } catch (_) { return list; }
  if (a.origin !== b.origin) return list;
  const dir = p => String(p).replace(/[^/]+$/, '');
  if (dir(a.pathname) !== dir(b.pathname)) return list;      /* 目录页/详情页和章节不在同一层，不补 */
  let rawT = '';
  try { const h = doc.querySelector('h1'); rawT = (h && h.textContent) || doc.title || ''; } catch (_) { }
  const t = tidyChapter(String(rawT).replace(/\s+/g, ' ').trim(), '');
  /* 标题里带"第 N 章/节/话"、或者是序章/番外这类特别章，或者和清单里第一条是同一个地址形态，都算章节页 */
  const chapLike = isChapterTitle(t)
    || (urlTemplate(start) && urlTemplate(start) === urlTemplate(list[0].url));
  if (!t || !chapLike) return list;
  return [{ url: start, title: t }].concat(list);
}

function findTocLink(doc, baseUrl) {
  const texts = /^(目录|目錄|章节目录|章節目錄|返回目录|返回目錄|作品目录|作品目錄|全部章节|全部章節|查看目录|查看目錄|章节列表|章節列表|完整目录|完整目錄|查看完整目录|所有章节|所有章節|全部目录|全部目錄|书籍详情|書籍詳情|本书详情|本書詳情|作品详情|作品詳情|返回书页|返回書頁)$/;
  const self = normUrl(baseUrl);
  let detail = '';
  for (const a of doc.querySelectorAll('a[href]')) {
    const t = (a.textContent || '').replace(/\s+/g, '').trim();
    const abs = absUrl(hrefOf(a), baseUrl);
    if (!/^https?:/i.test(abs)) continue;
    if (normUrl(abs) === self) continue;
    if (!sameBook(abs, baseUrl)) continue;   /* 别跳到别的书的目录去 */
    if (texts.test(t) && !isDetailUrl(abs)) return abs;
    if (!detail && texts.test(t)) detail = abs;
    if (!detail && isDetailUrl(abs)) detail = abs;          /* 常见的书籍信息页形态 */
  }
  return detail;
}

/* 两个书名是不是同一本（去掉标点空格后比，允许一方是另一方的子串） */
function sameTitle(a, b) {
  const norm = s => String(s || '')
    .replace(/[\s\-_|｜·,，.。:：!！?？()（）\[\]【】「」『』<>《》]/g, '')
    .toLowerCase();
  const x = norm(a), y = norm(b);
  if (!x || !y) return true;             /* 有一边不知道名字，就不拦 */
  return x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0;
}

/* 收集"可能是这本书目录页"的候选，按可靠度排序：
   ① 页面自己声明的书页（og:url/canonical） ② 文案是"目录/书籍详情"的链接 ③ 详情页形态的链接 */
function tocCandidates(doc, baseUrl) {
  const out = [], seen = new Set();
  const self = normUrl(baseUrl);
  const push = u => {
    const abs = absUrl(u, baseUrl);
    if (!/^https?:/i.test(abs)) return;
    const n = normUrl(abs);
    if (!n || n === self || seen.has(n)) return;
    seen.add(n);
    out.push(abs);
  };
  push(declaredBookUrl(doc, baseUrl));
  const texts = /^(目录|目錄|章节目录|章節目錄|返回目录|返回目錄|作品目录|作品目錄|全部章节|全部章節|查看目录|查看目錄|章节列表|章節列表|完整目录|完整目錄|查看完整目录|所有章节|所有章節|全部目录|全部目錄|书籍详情|書籍詳情|本书详情|本書詳情|作品详情|作品詳情|返回书页|返回書頁)$/;
  for (const a of doc.querySelectorAll('a[href]')) {
    const t = (a.textContent || '').replace(/\s+/g, '').trim();
    const abs = absUrl(hrefOf(a), baseUrl);
    if (!/^https?:/i.test(abs)) continue;
    if (!sameBook(abs, baseUrl)) continue;
    if (texts.test(t) || isDetailUrl(abs)) push(abs);
  }
  return out;
}

/* 目录分页：有些站的目录/标签页很长，拆成好几个列表页，页底挂「下一页」。
   只在“本页已经有成片章节链接”时顺着下一页继续收；收上来的章节还要求同一种地址形态，
   免得把下一页里侧栏推荐的其他书带进来。 */
function isPagerText(t) {
  const s = String(t || '').replace(/\s+/g, '').trim();
  return /^(下一页|下页|下一頁|下頁|next|nextpage|›|»|>)$/i.test(s);
}
/* 列表页"同一页"的判定必须带上查询串：很多站翻页是 ?page=2 / ?start=20，只比路径会当成同一页 */
function pageKey(u) {
  try { const x = new URL(u); return x.origin + x.pathname.replace(/\/+$/, '') + x.search; } catch (_) { return String(u || ''); }
}
function nextTocPageUrl(doc, pageUrl) {
  const self = pageKey(pageUrl);
  let herePath = '';
  try { const u = new URL(pageUrl); herePath = u.origin + u.pathname; } catch (_) { return ''; }
  for (const a of doc.querySelectorAll('a[href]')) {
    const txt = (a.textContent || '').replace(/\s+/g, '').trim();
    if (!isPagerText(txt)) continue;
    const abs = absUrl(hrefOf(a), pageUrl);
    if (!/^https?:/i.test(abs)) continue;
    if (pageKey(abs) === self) continue;
    try {
      const u = new URL(abs);
      if (u.origin + u.pathname !== herePath) continue;   /* 只跟同一列表路径的翻页链接 */
    } catch (_) { continue; }
    return abs;
  }
  return '';
}
function dominantTemplate(list) {
  const cnt = new Map();
  for (const it of list) { const k = urlTemplate(it.url); if (k) cnt.set(k, (cnt.get(k) || 0) + 1); }
  let best = '', n = 0;
  for (const [k, c] of cnt) if (c > n) { n = c; best = k; }
  return { tpl: best, n, total: list.length };
}
async function expandTocByPages(list, pageUrl) {
  if (list.length < 3) return list;
  const out = list.slice();
  const seen = new Set(out.map(x => chapterBase(x.url)));
  const seenPage = new Set([pageKey(pageUrl)]);
  let curUrl = pageUrl, curDoc = null;
  try { curDoc = await fetchDoc(curUrl); } catch (_) { return out; }
  for (let step = 0; step < 30; step++) {
    const next = nextTocPageUrl(curDoc, curUrl);
    if (!next || seenPage.has(pageKey(next))) break;
    seenPage.add(pageKey(next));
    let d;
    try { d = await fetchDoc(next); } catch (_) { break; }
    let got = chaptersFromDoc(d, next, next);
    if (!got.length) got = chaptersFromDoc(d, next, next, null, true);
    if (!got.length) break;
    const dom = dominantTemplate(got);
    if (dom.tpl && dom.n * 5 >= dom.total * 3) got = got.filter(x => urlTemplate(x.url) === dom.tpl);
    let added = 0;
    for (const it of got) {
      const k = chapterBase(it.url);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      out.push(it);
      added++;
    }
    if (!added) break;
    curDoc = d;
    curUrl = next;
  }
  return out;
}

/* ================= 正文提取 ================= */
const COMMON_SELECTORS = [
  /* 有些站把整章全文放在隐藏容器里，页面上的分页是 JS 切的，
     读这个容器就能一次拿到完整一章，不用翻页 */
  '#source', '#chapter-source', '#fulltext', '#full-content',
  /* 明确是正文容器的放前面；通用名 .content 放最后，避免抓到包含侧栏的整页外层 */
  '#chapterContent', '#chapter-content', '#chaptercontent', '#bookContent', '#bookcontent',
  '#contentBox', '#content-box', '#BookText', '#booktext', '#booktxt', '#nr1', '#nr',
  '#txtContent', '#txtcontent', '#htmlContent', '#readContent', '#read-content', '#readcontent',
  '#articleContent', '#article-content', '#chapterText', '#chapter-text', '#novelcontent', '#novel-content',
  '.post-body', '.post-content', '.post-entry', '.post_content', '.entry-content', '.entry-body',
  '.article-content', '.article-body', '.article_content', '.chapter-content', '.chapter_content',
  '.chapter-body', '.chapter-text', '.chapterText', '.read-content', '.readcontent', '.read-content-body',
  '.novel-content', '.novelcontent', '.txt-content', '.txtcontent', '.text-content', '.showtxt', '.txtnav',
  '.contentbox', '.content-box', 'article',
  '#content', '#content1', '.content'
];

const DROP = 'script,style,iframe,noscript,ins,header,footer,nav,form,button,.ad,.ads,.adsbygoogle,.advert,.bottem,.bottem1,.bottem2,.page_chapter,.readpage,.bookname,.bookinfo,.nav,.post-footer,.post-share,.related,.recommend,.comments,#comments,.breadcrumb,.pagination,.pager,.page-nav,.toolbar,.chapter-nav,.nav-tools,.entry-footer,.post-meta';

function pickContent(doc, sel) {
  if (sel) {
    try { const e = doc.querySelector(sel); if (e) return e; } catch (_) { }
  }
  for (const s of COMMON_SELECTORS) {
    try {
      const e = doc.querySelector(s);
      if (e && (e.textContent || '').length > 300) return e;
    } catch (_) { }
  }
  const cands = [...doc.querySelectorAll('div,article,section,td')];
  let best = null, score = 0;
  for (const el of cands) {
    const txt = el.textContent || '';
    if (txt.length < 300) continue;
    const linkLen = [...el.querySelectorAll('a')].reduce((s, a) => s + (a.textContent || '').length, 0);
    const sc = txt.length - linkLen * 6 - el.querySelectorAll('div').length * 15;
    if (sc > score) { score = sc; best = el; }
  }
  return best;
}

/* 正文里混进来的站点广告/导航水词（整行匹配才删，宁可漏删也不误删正文） */
function isJunkPara(s) {
  const t = String(s || '').trim();
  if (!t) return true;
  if (t.length > 120) return false;
  if (/^(?:本章未完|本章尚未|本章还没有|章未完)/.test(t) && /(?:下一页|下一頁|继续|繼續|点击|點擊|未完)/.test(t)) return true;
  if (/^(?:请|請)?(?:点击|點擊|点|點)(?:下一页|下一頁|下页|下頁)/.test(t)) return true;
  if (/^[（(【\[]?\s*本章完\s*[）)】\]]?[。.!！]?$/.test(t)) return true;
  if (/^(?:天才一秒记住|一秒记住|记住本站|請記住本站|请记住本站|请记住本书|请收藏本站|收藏本站|本站网址|本站地址|最新网址|最新地址|手机版阅读网址|手机用户请|移动用户请|为了方便阅读|欢迎来到本站|推荐收藏本站)/.test(t)) return true;
  if (/^(?:https?:\/\/|www\.)\S+$/i.test(t)) return true;
  if (/^(?:上一[章页節节篇]|下一[章页節节篇]|返回目录|返回目錄|目录|目錄|加入书签|加入書籤|推荐本书|推薦本書|投推荐票|投推薦票|章节目录|章節目錄|返回顶部|返回頂部|回到顶部)(?:\s+.*)?$/.test(t)) return true;
  if (/^[（(【\[]?(?:笔趣阁|顶点小说|新笔趣阁|飘天文学|书趣阁|uu看书|UU看书|番茄小说|起点中文网|17k小说网|纵横中文网|笔下文学|铅笔小说|无错小说网)[）)】\]]?[\s.。:：\-—]*(?:www\.)?[a-z0-9.-]*\s*$/i.test(t)) return true;
  return false;
}

/* 把元素转成段落数组：textContent 为准，手动补换行 */
function parasOf(el) {
  const clone = el.cloneNode(true);
  clone.querySelectorAll(DROP).forEach(n => n.remove());
  clone.querySelectorAll('br').forEach(b => b.replaceWith('\n'));
  clone.querySelectorAll('p,div,li,h1,h2,h3,h4,h5,tr,section,article,blockquote')
    .forEach(n => n.append('\n'));

  const raw = clone.textContent || '';
  return raw
    .replace(/\r/g, '')
    .replace(/[\u200b-\u200f\u202a-\u202e\ufeff]/g, '')
    .split('\n')
    .map(s => s.replace(/[ \t\u00a0\u3000]+/g, ' ').trim())
    .filter(s => s && !isJunkPara(s));
}

function extract(doc, sel) {
  const el = pickContent(doc, sel);
  if (!el) return { paras: [] };
  return { paras: parasOf(el) };
}

/* 有些站的正文容器里还带着章节标题，抓完会重复显示一遍：开头的段落和标题一样就去掉 */
function normTitleText(s) {
  return String(s || '').replace(/[\s\u3000]+/g, '')
    .replace(/[，,。.！!？?：:；;、\-—_·"“”'‘’()（）\[\]【】《》「」『』]/g, '');
}
function stripLeadingTitle(paras, title) {
  if (!paras || !paras.length || !title) return paras;
  const t = normTitleText(title);
  if (!t) return paras;
  let i = 0;
  while (i < paras.length && i < 2) {
    const p = normTitleText(paras[i]);
    if (p && (p === t || (p.length >= 4 && t.indexOf(p) >= 0))) i++;
    else break;
  }
  return i ? paras.slice(i) : paras;
}

/* ================= 一章多页合并 ================= */
async function collectChapter(startUrl, sel, onStep) {
  let url = startUrl;
  const paras = [];
  const seen = new Set();
  let pages = 0;

  while (url && pages < 30 && !seen.has(url)) {
    seen.add(url);
    const doc = await fetchDoc(url);
    const p = extract(doc, sel).paras;
    /* 翻页处常常把上一页最后一段再印一遍，连续重复的行只留一条 */
    for (const line of p) {
      if (paras.length && paras[paras.length - 1] === line) continue;
      paras.push(line);
    }
    pages++;

    /* 找同一章的下一页 */
    let next = '';
    for (const a of doc.querySelectorAll('a[href]')) {
      const abs = absUrl(hrefOf(a), url);
      if (!abs || abs === url) continue;
      if (sameChapter(abs, startUrl)) { next = abs; break; }
    }
    if (next && onStep) onStep(pages + 1);
    url = next;
  }
  return { paras, pages };
}

/* ================= 找下一章 ================= */
function findNextChapter(doc, sel, currentUrl) {
  if (sel) {
    try {
      const a = doc.querySelector(sel);
      if (a) {
        const abs = absUrl(hrefOf(a), currentUrl);
        if (/^https?:/i.test(abs) && !sameChapter(abs, currentUrl)) return abs;
      }
    } catch (_) { }
  }

  const items = [...doc.querySelectorAll('a[href]')].map(a => {
    let abs = '';
    try { abs = new URL(hrefOf(a), currentUrl).href; } catch (_) { }
    const cls = typeof a.className === 'string' ? a.className : '';
    return {
      abs,
      text: (a.textContent || '').replace(/\s+/g, ''),
      hint: ((a.id || '') + ' ' + cls + ' ' + (a.rel || '')).toLowerCase()
    };
  }).filter(x => x.abs && /^https?:/i.test(x.abs) && x.abs !== currentUrl
    && !sameChapter(x.abs, currentUrl)
    && sameBook(x.abs, currentUrl));      /* "下一章"也可能链到别的书，别跟过去 */

  let hit = items.find(x => /^下一[章节節话話回]$/.test(x.text) || x.text === '下章');
  if (!hit) hit = items.find(x => /下一[章节節话話回]/.test(x.text) && x.text.length <= 10);
  if (!hit) hit = items.find(x => /next/.test(x.hint) && !/page|pager|pre|prev/.test(x.hint));
  return hit ? hit.abs : '';
}

function tidyChapter(ch, book) {
  let t = (ch || '').replace(/\s+/g, ' ').trim();
  if (book && t.startsWith(book)) {
    t = t.slice(book.length).replace(/^[\s\-_|｜·—:：]+/, '').trim();
  }
  /* 去掉站点后缀，如 "- 小说全集免费在线看" */
  t = t.split(/\s*[-_|｜]\s*小说/)[0].trim();
  return t;
}

/* ================= 分析目录 ================= */
async function analyze() {
  if (busy) return;
  busy = true;
  $('btnAnalyze').disabled = true;
  $('btnRun').disabled = true;
  $('log').textContent = '正在分析…';

  try {
    const start = $('startUrl').value.trim();
    if (!/^https?:/i.test(start)) throw new Error('起始网址无效');

    /* 每次分析都从干净状态开始：上一次记下的目录页/书名/清单绝不能漏到这本书上 */
    detected = { book: '', toc: '', start: start };
    $('chlist').value = '';
    $('meta').textContent = '正在分析…';
    log('起始网址：' + start);

    let list = [];
    let bestBook = '';                       /* 分析过程中找到的最可靠书名 */
    let probeShallow = false;                /* 页面探测到的清单太短，需要再找完整目录核对 */

    /* 1. 源标签页还开着，直接在页面里看 */
    /* 来源标签页仍在起始网址这一页？（网址里带 ?from= 之类的也不算换页） */
    const sameSrc = !!srcTabId && (!srcUrl || normUrl(srcUrl) === normUrl(start));
    if (sameSrc) {
      const info = await probe(srcTabId);
      /* 标签页里的页面必须还是起始网址这一页；翻到同一本书的目录页也能用（多半是站点自己跳的） */
      const moved = !!(info && info.pageUrl && normUrl(info.pageUrl) !== normUrl(start));
      const sameBookTab = !!(info && info.pageUrl && sameBook(info.pageUrl, start)
        && bookKeyOf(info.pageUrl).stem === bookKeyOf(start).stem);
      if (moved && !(sameBookTab && info.isToc)) {
        log('来源标签页已经不在这一页了，忽略页面探测，直接按网址分析');
      } else if (info) {
        if (moved) log('来源标签页跳到了同一本书的目录页，沿用页面里识别到的章节');
        const b = cleanBookName(info.book);
        if (b && !looksLikeChapterName(b)) bestBook = b;
        if (info.toc) { detected.toc = info.toc; log('页面里的目录/书籍页：' + info.toc.slice(0, 90)); }
        if (info.isToc) {
          list = keepSameBook(info.chapters, start);
          log('当前页本身就是目录，识别到 ' + list.length + ' 条');
          /* 页面上还挂着"书籍页/目录页"链接时，去那边核一遍完整目录，别被简版目录框住 */
          if (detected.toc && normUrl(detected.toc) !== normUrl(start)) probeShallow = true;
        } else if (info.chapters && info.chapters.length) {
          /* 章节页里只挂着几章也算线索，后面还有更强的兜底会覆盖它 */
          log('页面里看到 ' + info.chapters.length + ' 个章节链接');
        }
      }
    }

    /* 2. 去目录页 / 书籍信息页取全（先核对这本目录页是不是这本书的） */
    if (!list.length && detected.toc && normUrl(detected.toc) !== normUrl(start)) {
      try {
        const d = await fetchDoc(detected.toc);
        const b = bookNameFromDoc(d);
        const l1 = chaptersFromDoc(d, detected.toc, start);
        const hasStart = l1.some(x => normUrl(x.url) === normUrl(start));
        if (l1.length && (hasStart || !bestBook || !b || sameTitle(b, bestBook))) {
          if (b && !bestBook) bestBook = b;
          list = l1;
          log('从目录页取到 ' + list.length + ' 章');
        } else if (bestBook && b && !sameTitle(b, bestBook)) {
          log('这个目录页是「' + b + '」的，不是这本「' + bestBook + '」，跳过');
        } else if (l1.length) {
          list = l1;
          log('从目录页取到 ' + list.length + ' 章');
        }
      } catch (e) { log('目录页读取失败：' + e.message); }
    }

    /* 3. 兜底：抓起始页（清单可疑偏短时也走这里，多路来源比一比长度） */
    let startDoc = null;
    if (!list.length || probeShallow) {
      log('改用起始页分析…');
      const doc = await fetchDoc(start);
      startDoc = doc;
      const b = bookNameFromDoc(doc);
      if (b && !bestBook) bestBook = b;
      /* 起始页像"书单/分类页"：链接里出现 3 个以上不同的书号，就提醒一句，别把整页文章当成一本书 */
      const keySet = new Set();
      for (const a of doc.querySelectorAll('a[href]')) {
        const abs = absUrl(hrefOf(a), start);
        if (!/^https?:/i.test(abs) || isDetailUrl(abs)) continue;
        const k = bookKeyOf(abs);
        if (k.dirIds.length) keySet.add(k.dirIds.join('/'));
      }
      if (keySet.size >= 3) log('这个页面里有 ' + keySet.size + ' 个不同的书号，像书单/分类页；如果清单不是你要的那本书，请用这本书的章节页或目录页当起始网址');
      const diag = [];
      const anchors = [...doc.querySelectorAll('a[href]')];
      const chish = anchors.filter(a => looksLikeChapterName((a.textContent || '').replace(/\s+/g, ' ').trim())).length;

      /* 这一页属于哪本书：网址里有书号就用，没有就按页面章节链接投票；
         有了它，后面所有"同书判定"都以它为准，别的书的目录再全也不会被当成这本 */
      const ownIds = pageBookIds(doc, start);
      const refBase = refUrlFor(start, ownIds);
      if (ownIds.length && !bookKeyOf(start).dirIds.length) log('按页面上出现最多的书号认定本书为 ' + ownIds[0]);

      /* 各路来源都算一遍，最后取"最长且靠谱"的那一份：
         章节页上只有一个简版目录、真实目录在书籍页上时，不能因为拿到的先就用了它 */
      const pools = [];                                    /* { list, toc, pri, from } */
      const take = (l, from, pri, toc) => { if (l && l.length) pools.push({ list: l, from, pri, toc: toc || '' }); };
      if (probeShallow && list.length) take(list, '当前页', 0, detected.toc);

      const strict = chaptersFromDoc(doc, start, refBase, diag);
      take(strict, '起始页', 0, '');
      if (!strict.length) {
        log('起始页 0 章：整页 ' + anchors.length + ' 个链接，其中 ' + chish + ' 个文字像章节'
          + (diag.length ? '；' + diag.slice(0, 2).join('；') : '（没有更像章节的链接）'));
        take(chaptersFromDoc(doc, start, refBase, null, true), '起始页（放宽书号）', 3, '');
      }

      /* 服务端 HTML 里没有链接（页面靠 JS 渲染）：回到来源标签页，用实时 DOM 再取一次 */
      if (sameSrc) {
        const live = await tabAnchors(srcTabId);
        if (live && live.length) {
          const dLive = docFromAnchors(live);
          const lLive = chaptersFromDoc(dLive, start, refBase).concat();
          const lLive2 = lLive.length ? lLive : chaptersFromDoc(dLive, start, refBase, null, true);
          if (lLive2.length) { log('标签页实时页面里识别到 ' + lLive2.length + ' 章'); take(lLive2, '标签页实时页面', 1, ''); }
        }
      }

      /* 候选目录页（页面探测到的那个 + 页面自己声明的书页 + 文案链接） */
      const startName = bestBook;
      const cands = [];
      const seenCand = new Set();
      const addCand = u => {
        const abs = u && /^https?:/i.test(u) ? u : '';
        if (!abs) return;
        const n = normUrl(abs);
        if (!n || n === normUrl(start) || seenCand.has(n)) return;
        seenCand.add(n);
        cands.push(abs);
      };
      addCand(detected.toc);
      tocCandidates(doc, start).forEach(addCand);
      const candList = cands.slice(0, 5);
      const bestSoFar = pools.reduce((m, p) => Math.max(m, p.list.length), 0);
      if (bestSoFar >= 10) {
        log('本页已经拿到 ' + bestSoFar + ' 章，不再找别的目录页');
      } else if (candList.length) log('候选目录页 ' + candList.length + ' 个，逐个核对是不是这本书');
      let backup = null;
      for (const toc of (bestSoFar >= 10 ? [] : candList)) {
        try {
          const d2 = await fetchDoc(toc);
          const b2 = bookNameFromDoc(d2);
          const l2 = chaptersFromDoc(d2, toc, refBase);
          if (!l2.length) { log('这个目录页没取到本书章节：' + toc.slice(0, 80)); continue; }
          const hasStart = l2.some(x => normUrl(x.url) === normUrl(start));
          if (hasStart || !startName || !b2 || sameTitle(b2, startName)) {
            if (!bestBook && b2) bestBook = b2;
            take(l2, '目录页', 2, toc);
            log('目录页 ' + toc.slice(0, 80) + ' 取到 ' + l2.length + ' 章');
          } else {
            log('「' + b2 + '」的目录书名对不上（这本是「' + startName + '」），先留着');
            if (!backup) backup = { toc, list: l2 };
          }
        } catch (e) { log('目录页读取失败：' + e.message); }
      }

      /* 取章数最多的那份；一样多时按 起始页 → 实时页 → 目录页 → 兜底的顺序 */
      if (pools.length) {
        pools.sort((a, b) => (b.list.length - a.list.length) || (a.pri - b.pri));
        const win = pools[0];
        list = win.list;
        detected.toc = win.toc;
        log('采用「' + win.from + '」的 ' + list.length + ' 章'
          + (pools.length > 1 ? '（其它来源：' + pools.slice(1).map(p => p.from + ' ' + p.list.length + ' 章').join('，') + '）' : ''));
      } else if (backup) {
        list = backup.list;
        detected.toc = backup.toc;
        log('没有更合适的目录页，用这个：' + backup.toc.slice(0, 90) + '（书名可能不符，请核对）');
      }
    }

    /* 目录/标签页分页：列表页很长时会拆成好几页，顺着页底的「下一页」把后面的章节也收进来 */
    if (list.length >= 3) {
      try {
        const ext = await expandTocByPages(list, detected.toc || start);
        if (ext.length > list.length) {
          log('目录还有分页，顺着下一页又收了 ' + (ext.length - list.length) + ' 章');
          list = ext;
        }
      } catch (_) { }
    }

    /* 起始页自己就是第一章（清单是从这一页上取的）时，把这一章补回清单开头 */
    if (list.length) {
      const before = list.length;
      list = prependStartIfChapter(list, start, startDoc);
      if (list.length > before) log('起始网址这一章也算进清单了：' + list[0].title);
    }

    /* 4. 单章书兜底：目录上只有一章、甚至没有目录页，就把起始页当作唯一一章 */
    if (!list.length) {
      try {
        const doc = startDoc || await fetchDoc(start);
        const selC = $('selContent').value.trim();
        /* 只数"本书"的章节链接：推荐位里别人书的章节不能算进来 */
        const chLinks = [...doc.querySelectorAll('a[href]')].filter(a => {
          const t = (a.textContent || '').replace(/\s+/g, ' ').trim();
          const abs = absUrl(hrefOf(a), start);
          return looksLikeChapterName(t) && /^https?:/i.test(abs) && !isDetailUrl(abs);
        }).length;
        if (chLinks < 3 && extract(doc, selC).paras.length) {
          const h1 = doc.querySelector('h1');
          const rawT = ((h1 && h1.textContent) || doc.title || '').replace(/\s+/g, ' ').trim();
          const t = tidyChapter(rawT, bestBook || cleanBookName($('title').value));
          /* 起始页是书籍页时，这一章要用它的阅读页地址，不能拿书籍页当正文 */
          const ids4 = pageBookIds(doc, start);
          let oneUrl = start, oneTitle = t;
          if (isDetailUrl(start)) {
            const cands4 = [...doc.querySelectorAll('a[href]')].map(a => ({
              u: absUrl(hrefOf(a), start),
              t: (a.textContent || '').replace(/\s+/g, ' ').trim(),
            })).filter(x => /^https?:/i.test(x.u) && !isDetailUrl(x.u) && normUrl(x.u) !== normUrl(start)
              && (!ids4.length || bookKeyOf(x.u).dirIds.some(id => ids4.indexOf(id) >= 0)));
            const hit = cands4.find(x => /^(开始阅读|从头阅读|在线阅读|立即阅读)$/.test(x.t))
              || cands4.find(x => looksLikeChapterName(x.t))
              || cands4[0];
            if (hit) { oneUrl = hit.u; oneTitle = hit.t && !/^开始阅读$/.test(hit.t) ? hit.t : (t || '第 1 章'); }
          }
          list = [{ url: oneUrl, title: oneTitle || '第 1 章' }];
          log('这本书只识别到一章，按单章处理：' + oneUrl.slice(0, 80));
        }
      } catch (e) { log('单章判断失败：' + e.message); }
    }

    /* 书名回填：输入框是自动填的（或空着）就换成识别出的书名，用户手写过就不动 */
    if (bestBook) {
      detected.book = bestBook;
      const cur = $('title').value.trim();
      if (titleAuto || !cur) {
        $('title').value = bestBook;
        titleAuto = true;
        titleFor = start;
        if (cleanBookName(cur) !== bestBook) log('书名：' + bestBook);
      }
    } else {
      const guess = cleanBookName($('title').value);
      if (guess && (titleAuto || !$('title').value.trim()) && !looksLikeChapterName(guess)) {
        $('title').value = guess;
        titleAuto = true;
        titleFor = start;
      }
    }

    if (list.length >= 1) {
      $('chlist').value = list.map(x => x.url + ' ' + x.title).join('\n');
      $('meta').textContent = '识别到 ' + list.length + ' 章，可删改后再打包';
      log('已填入 ' + list.length + ' 章');
      log('本次目录页：' + (detected.toc || '（直接用起始网址那一页）') + '｜书名：' + ($('title').value || '未识别'));
    } else {
      $('chlist').value = '';
      $('meta').textContent = '没拿到章节清单，仍可直接打包，会顺着「下一章」抓';
      log('没有识别到目录结构');
    }
  } catch (e) {
    log('分析出错：' + e.message);
  } finally {
    busy = false;
    $('btnAnalyze').disabled = false;
    $('btnRun').disabled = false;
  }
}

/* ================= 保存文件 =================
   注意：Chromium 现在对 blob: 地址的下载不再采用 downloads API 的 filename，
   保存框里会显示 blob 自带的 UUID（4d947e13-...-8ddfd9831384.epub 就是这个）。
   所以改成 <a download>：文件名由 download 属性决定，浏览器一定能拿到正确名字。 */
let lastPacked = null;   /* { blob, fname }，供"另存到指定位置"用 */
let lastSaveResult = null;   /* 'dir' | 'download' | 'pending'，批量模式据此判断这本是否落盘成功 */

function downloadAs(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try { a.remove(); } catch (_) { }
    try { URL.revokeObjectURL(url); } catch (_) { }
  }, 60000);
}

/* 走系统的"另存为"对话框（默认文件名就是我们给的书名） */
async function saveToDialog(blob, name) {
  if (!window.showSaveFilePicker) return 'unsupported';
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName: name,
      types: [{ description: 'EPUB 电子书', accept: { 'application/epub+zip': ['.epub'] } }],
    });
    const w = await handle.createWritable();
    await w.write(blob);
    await w.close();
    log('已保存：' + (handle.name || name));
    $('meta').textContent = '已保存：' + (handle.name || name);
    return 'ok';
  } catch (e) {
    if (e && e.name === 'AbortError') { log('已取消保存'); return 'cancel'; }
    log('系统另存为不可用（' + ((e && e.message) || e) + '）');
    return 'fail';
  }
}

/* ================= 默认保存文件夹（记住一次，以后直接写进去） =================
   下载 API 不能指定绝对路径，所以用 File System Access：
   把用户选的文件夹句柄存进 IndexedDB，下次打包直接往里写，不再走"另存为"。 */
let dirHandle = null;
let pendingSave = null;   /* { blob, fname }：文件夹有了但这次还没授权，等用户点一下 */

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('novel-epub', 1);
    req.onupgradeneeded = () => { try { req.result.createObjectStore('kv'); } catch (_) { } };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('打不开本地配置库'));
  });
}

async function idbSet(k, v) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(v, k);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGet(k) {
  try {
    const db = await idbOpen();
    return await new Promise(resolve => {
      const tx = db.transaction('kv', 'readonly');
      const rq = tx.objectStore('kv').get(k);
      rq.onsuccess = () => resolve(rq.result || null);
      rq.onerror = () => resolve(null);
    });
  } catch (_) { return null; }
}

function folderLabel() {
  $('btnFolder').textContent = '保存位置：' + (dirHandle ? dirHandle.name : '默认下载文件夹');
}

async function pickFolder() {
  if (!window.showDirectoryPicker) { log('这个浏览器不支持选文件夹，继续用默认下载文件夹'); return; }
  try {
    const h = await window.showDirectoryPicker({ mode: 'readwrite', id: 'novel-epub-save' });
    if (!h) return;
    dirHandle = h;
    folderLabel();
    try { await idbSet('dir', h); } catch (e) { log('位置已生效，但没存住（' + e.message + '），下次要重选'); }
    log('保存位置已设为「' + h.name + '」，以后打包完直接存这里');
  } catch (e) {
    if (e && e.name === 'AbortError') { log('已取消选择文件夹'); return; }
    log('选文件夹失败：' + ((e && e.message) || e));
  }
}

/* 往记住的文件夹里写文件。返回 ok / need（要用户点一下授权）/ fail / none */
async function writeToDir(blob, name) {
  if (!dirHandle) return 'none';
  let p = 'prompt';
  try { p = await dirHandle.queryPermission({ mode: 'readwrite' }); } catch (_) { }
  if (p !== 'granted') {
    try { p = await dirHandle.requestPermission({ mode: 'readwrite' }); }
    catch (e) {
      const nm = (e && e.name) || '';
      if (nm === 'NotFoundError') {                 /* 文件夹被删/改名了 */
        dirHandle = null;
        folderLabel();
        log('上次的保存文件夹找不到了，请重新点「保存位置」选一个');
        return 'fail';
      }
      p = 'denied';
    }
  }
  if (p !== 'granted') return 'need';
  try {
    const fh = await dirHandle.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
    return 'ok';
  } catch (e) {
    log('写入文件夹失败：' + ((e && e.message) || e));
    return 'fail';
  }
}

/* ================= 书名解析（多跳一次目录页） ================= */
async function resolveBookName(fromUrl) {
  if (!fromUrl || !/^https?:/i.test(fromUrl)) return '';
  try {
    const d = await fetchDoc(fromUrl);
    let b = bookNameFromDoc(d);
    if (b) return b;
    /* 章节页上没有书名，顺着"目录/书籍信息"链接再去拿一次 */
    const toc = findTocLink(d, fromUrl);
    if (toc) {
      try {
        const d2 = await fetchDoc(toc);
        b = bookNameFromDoc(d2);
        if (b) { if (!detected.toc) detected.toc = toc; return b; }
      } catch (_) { }
    }
  } catch (_) { }
  return '';
}

/* ================= 打包 ================= */
function parseList(text) {
  return text.split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const m = l.match(/^(\S+)\s+(.+)$/);
    if (m) return { url: m[1], title: m[2].trim() };
    return { url: l, title: '' };
  }).filter(x => /^https?:/i.test(x.url));
}

async function run() {
  if (busy) return;
  busy = true;
  $('btnAnalyze').disabled = true;
  $('btnRun').disabled = true;
  $('log').textContent = '开始抓取…';

  try {
    const maxCh = Math.max(1, Math.min(800, parseInt($('count').value, 10) || 200));
    const selC = $('selContent').value.trim();
    const selN = $('selNext').value.trim();
    const author = $('author').value.trim();
    const start = $('startUrl').value.trim();
    if (!/^https?:/i.test(start)) throw new Error('起始网址无效');

    /* 上一本留下的"另存"缓存不能留着，否则这次抓空了还能把上一本再存一遍 */
    lastPacked = null;
    pendingSave = null;
    $('btnSaveAs').style.display = 'none';
    $('btnSaveHere').style.display = 'none';

    /* 只有"这次分析的起始网址"一致时，才敢用分析出来的书名/目录页 */
    const sameRun = detected.start === start;
    const nameSrc = (sameRun && detected.toc) ? detected.toc : start;

    /* 书名：用户手写过就以手写为准；自动填的、或看起来像章节名的，再去目录/书籍页找一次真书名 */
    let rawBook = $('title').value.trim();
    /* 自动填的书名属于别的网址（换了书却没重新分析）→ 不能拿来当这一本的文件名 */
    if (titleAuto && normUrl(titleFor) !== normUrl(start)) rawBook = '';
    if (titleAuto || !rawBook) {
      rawBook = cleanBookName(rawBook);
      if (!rawBook || looksLikeChapterName(rawBook)) {
        const b = await resolveBookName(nameSrc);
        if (b) { rawBook = b; $('title').value = b; titleAuto = true; titleFor = start; log('书名：' + b); }
      }
    }
    let book = sanitize(rawBook, sameRun ? (detected.book || '未命名') : '未命名');
    if ((book === '未命名' || looksLikeChapterName(book)) && sameRun && detected.book) {
      book = sanitize(detected.book, '未命名');
    }

    const chapters = [];
    const seen = new Set();
    const plan = parseList($('chlist').value);

    if (plan.length >= 1) {
      log('按清单抓取，共 ' + plan.length + ' 条（上限 ' + maxCh + '）');
      for (const item of plan) {
        if (chapters.length >= maxCh) break;
        if (seen.has(chapterBase(item.url))) continue;
        seen.add(chapterBase(item.url));

        log('[' + (chapters.length + 1) + '] ' + (item.title || item.url).slice(0, 60));
        try {
          const got = await collectChapter(item.url, selC,
            n => log('    本章第 ' + n + ' 页…'));
          let paras = got.paras, pages = got.pages;
          if (!paras.length) { log('    正文为空，跳过'); continue; }

          let ct = item.title;
          if (!ct) {
            try {
              const d = await fetchDoc(item.url);
              const h1 = d.querySelector('h1');
              ct = tidyChapter(((h1 && h1.textContent) || d.title || ''), book);
            } catch (_) { }
          }
          paras = stripLeadingTitle(paras, ct);
          if (!paras.length) { log('    正文为空，跳过'); continue; }
          chapters.push({ title: ct || ('第 ' + (chapters.length + 1) + ' 章'), paras });
          log('    ✓ ' + paras.length + ' 段' + (pages > 1 ? '（合并 ' + pages + ' 页）' : ''));
        } catch (e) {
          log('    失败：' + e.message);
          if (e && e.blocked) {
            log('    这个站被拦截，停止抓取；已抓到的 ' + chapters.length + ' 章仍会打包');
            break;
          }
        }
        $('meta').textContent = '已抓 ' + chapters.length + ' 章…';
        await new Promise(r => setTimeout(r, 300));
      }
    } else {
      log('没有清单，顺着「下一章」抓');
      let cur = start;
      while (cur && chapters.length < maxCh) {
        if (seen.has(chapterBase(cur))) { log('回到已抓过的章节，停止'); break; }
        seen.add(chapterBase(cur));

        log('[' + (chapters.length + 1) + '] ' + cur.slice(0, 70));
        let doc;
        try { doc = await fetchDoc(cur); }
        catch (e) { log('    抓取失败：' + e.message); break; }

        const h1 = doc.querySelector('h1');
        const first = extract(doc, selC).paras;
        if (!first.length) { log('    正文为空，停止'); break; }

        const got = await collectChapter(cur, selC, n => log('    本章第 ' + n + ' 页…'));
        const ct = tidyChapter(((h1 && h1.textContent) || doc.title || ''), book) || ('第 ' + (chapters.length + 1) + ' 章');
        const paras = stripLeadingTitle(got.paras, ct);
        chapters.push({ title: ct, paras });
        log('    ✓ ' + paras.length + ' 段' + (got.pages > 1 ? '（合并 ' + got.pages + ' 页）' : ''));

        cur = findNextChapter(doc, selN, cur);
        if (!cur) { log('    找不到下一章了'); break; }
        await new Promise(r => setTimeout(r, 300));
      }
    }

    if (!chapters.length) { log('没有抓到任何章节'); return; }

    log('共 ' + chapters.length + ' 章，打包中…');
    const blob = EPUB.build({ title: book, author, chapters });
    const fname = book + '.epub';

    $('meta').textContent = '将保存为：' + fname;
    log('文件名：' + fname + '（' + Math.round(blob.size / 1024) + ' KB）');

    lastPacked = { blob, fname };
    $('btnSaveAs').style.display = '';
    $('btnSaveHere').style.display = 'none';

    /* 设过保存文件夹就直接写进去，不再弹任何框 */
    const r = dirHandle ? await writeToDir(blob, fname) : 'none';
    if (r === 'ok') {
      lastSaveResult = 'dir';
      log('已保存到「' + dirHandle.name + '」：' + fname);
      $('meta').textContent = '完成：' + chapters.length + ' 章 · 已存入「' + dirHandle.name + '」';
    } else if (r === 'none') {
      lastSaveResult = 'download';
      downloadAs(blob, fname);
      log('已交给浏览器下载：' + fname);
      $('meta').textContent = '完成：' + chapters.length + ' 章 · ' + fname;
    } else {
      /* 句柄还在但这次没授权（浏览器重启后权限会重置成"询问"），点一下即可，不用再选文件夹 */
      lastSaveResult = 'pending';
      pendingSave = { blob, fname };
      $('btnSaveHere').style.display = '';
      $('meta').textContent = '完成：' + chapters.length + ' 章 · 点「存入上次的文件夹」保存';
      log('存进「' + dirHandle.name + '」需要点一下「存入上次的文件夹」（每次开浏览器一次）');
    }
  } catch (e) {
    log('出错：' + e.message);
  } finally {
    busy = false;
    $('btnAnalyze').disabled = false;
    $('btnRun').disabled = false;
  }
}

/* ================= 按章节号排序 =================
   站在"标题完全不规范"的立场上认编号：第一章/第1章/第壹章/（12）/12./书名_12/Chapter 7 都认，
   实在认不出来的（番外、序、后记），保持原顺序排到末尾。 */
const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 壹: 1, 二: 2, 贰: 2, 两: 2, 三: 3, 叁: 3, 四: 4, 肆: 4, 五: 5, 伍: 5, 六: 6, 陆: 6, 七: 7, 柒: 7, 八: 8, 捌: 8, 九: 9, 玖: 9 };
const CN_UNIT = { 十: 10, 拾: 10, 百: 100, 佰: 100, 千: 1000, 仟: 1000, 万: 10000, 萬: 10000 };

function cnToNum(s) {
  let total = 0, section = 0, num = 0;
  for (const ch of String(s)) {
    if (CN_DIGIT[ch] !== undefined) { num = CN_DIGIT[ch]; continue; }
    if (CN_UNIT[ch]) {
      const u = CN_UNIT[ch];
      section += (num || 1) * u;
      num = 0;
      if (u >= 10000) { total += section; section = 0; }
      continue;
    }
    return NaN;
  }
  return total + section + num;
}

function chapterNoOf(title, url) {
  const t = String(title || '')
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\s+/g, ' ');
  let m = t.match(/第\s*([0-9]+(?:\.[0-9]+)?|[零〇一壹二贰两叁三肆四伍五陆六柒七捌八玖九十拾百佰千仟万萬]+)\s*[章节節话話回卷篇集部幕]/);
  if (m) {
    const v = /^[0-9]/.test(m[1]) ? Number(m[1]) : cnToNum(m[1]);
    if (!isNaN(v)) return v;
  }
  m = t.match(/[（(【\[]\s*([0-9]+(?:\.[0-9]+)?)\s*[)）】\]]/);
  if (m) return Number(m[1]);
  m = t.match(/^([0-9]+(?:\.[0-9]+)?)\s*[.、,，:：_\-—\s]/) || t.match(/^([0-9]+(?:\.[0-9]+)?)$/);
  if (m) return Number(m[1]);
  m = t.match(/([0-9]+(?:\.[0-9]+)?)\s*$/);
  if (m) return Number(m[1]);
  const all = t.match(/[0-9]+(?:\.[0-9]+)?/g);
  if (all && all.length === 1) return Number(all[0]);
  /* 标题里完全没数字：用网址结尾的章节号（这个站的章节地址就是递增的） */
  const u = String(url || '').match(/([0-9]+)\/?(?:[?#].*)?$/);
  return u ? Number(u[1]) : NaN;
}

function sortChapters() {
  const raw = $('chlist').value.split('\n').map(s => s.trim()).filter(Boolean);
  if (raw.length < 2) { log('清单不到两行，不用排序'); return; }
  const items = raw.map((line, i) => {
    const sp = line.indexOf(' ');
    const url = sp < 0 ? line : line.slice(0, sp);
    const title = sp < 0 ? '' : line.slice(sp + 1).trim();
    return { url, title, i, no: chapterNoOf(title, url) };
  });
  const missing = items.filter(x => isNaN(x.no)).length;
  const dupNo = new Set(), repeated = new Set();
  items.forEach(x => { if (isNaN(x.no)) return; if (dupNo.has(x.no)) repeated.add(x.no); dupNo.add(x.no); });

  items.sort((a, b) => {
    const an = isNaN(a.no), bn = isNaN(b.no);
    if (an && bn) return a.i - b.i;
    if (an) return 1;
    if (bn) return -1;
    return (a.no - b.no) || (a.i - b.i);
  });

  $('chlist').value = items.map(x => (x.title ? x.url + ' ' + x.title : x.url)).join('\n');
  $('meta').textContent = '已按章节号排序 ' + items.length + ' 条，可删改后再打包';
  log('已按章节号重排 ' + items.length + ' 条（认不出编号的 ' + missing + ' 条放在末尾、保持原顺序）');
  if (repeated.size) log('注意：有 ' + repeated.size + ' 个编号在清单里出现了多次（例如第 ' + [...repeated].sort((a, b) => a - b).slice(0, 5).join('、') + ' 章），打包前可先删掉重复的');
}

/* ================= 批量：一次抓多本 =================
   做法：把每本书的网址依次填进"单本模式"的输入框，复用同一套
   analyze() + run()，这样目录识别、正文提取、保存逻辑都只有一份实现，
   批量与单本的结果不会出现两种行为。 */
let batching = false;
let batchStop = false;

/* 从文本框里取网址：每行一个，允许行首带备注；去重并限制 50 本 */
function batchUrlsOf(text) {
  const out = [], seen = new Set();
  for (const line of String(text || '').split('\n')) {
    const u = line.trim().split(/\s+/)[0];
    if (!/^https?:/i.test(u)) continue;
    const n = normUrl(u);
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(u);
  }
  return out.slice(0, 50);
}

/* 确保拿到保存文件夹的写入权限；拿不到就返回 false（批量必须落盘，否则一堆下载框） */
async function ensureDirWritable() {
  if (!dirHandle) return false;
  let p = 'prompt';
  try { p = await dirHandle.queryPermission({ mode: 'readwrite' }); } catch (_) { }
  if (p === 'granted') return true;
  try { p = await dirHandle.requestPermission({ mode: 'readwrite' }); } catch (_) { }
  return p === 'granted';
}

async function batchRun() {
  if (busy || batching) return;
  const urls = batchUrlsOf($('batchUrls').value);
  if (!urls.length) { $('batchStatus').textContent = '清单是空的：每行贴一个起始网址。'; log('批量清单是空的'); return; }

  /* 选文件夹必须在点击手势里调用，先做 */
  if (!dirHandle) {
    log('批量模式先选一个保存文件夹…');
    await pickFolder();
    if (!dirHandle) { $('batchStatus').textContent = '没有选择文件夹，批量未开始。'; log('没有选择文件夹，批量取消'); return; }
  }
  if (!(await ensureDirWritable())) {
    $('batchStatus').textContent = '没拿到文件夹写入权限：点「保存位置」重新授权后再试。';
    log('没有文件夹写入权限，批量取消（批量必须能直接落盘）');
    return;
  }

  batching = true;
  batchStop = false;
  /* analyze()/run() 结束时会自己恢复按钮，批量期间要再压回去 */
  const lockUi = () => { $('btnBatch').disabled = true; $('btnRun').disabled = true; $('btnAnalyze').disabled = true; };
  lockUi();

  const done = [], failed = [];
  try {
    for (let i = 0; i < urls.length; i++) {
      if (batchStop) { log('已停止：后面的 ' + (urls.length - i) + ' 本不再抓'); break; }
      const url = urls[i];
      $('batchStatus').textContent = '第 ' + (i + 1) + '/' + urls.length + ' 本：' + url.slice(0, 68);
      log('');
      log('======== [' + (i + 1) + '/' + urls.length + '] ' + url);

      /* 每本都从干净状态开始：上一本的书名、目录页、清单绝不能带进来 */
      $('startUrl').value = url;
      srcTabId = null;
      srcUrl = '';
      $('title').value = '';
      titleAuto = false;
      titleFor = '';
      $('chlist').value = '';
      detected = { book: '', toc: '', start: '' };
      lastPacked = null;
      pendingSave = null;
      lastSaveResult = null;

      try {
        lockUi();
        await analyze();
        if (!$('chlist').value.trim()) log('这本没识别到目录，改为顺着「下一章」抓');
        lockUi();
        await run();
        lockUi();
        if (lastSaveResult === 'dir' && lastPacked) {
          done.push(lastPacked.fname);
          log('✔ 已存：' + lastPacked.fname);
        } else {
          failed.push(url);
          log('✘ 没存成功：' + url);
        }
      } catch (e) {
        failed.push(url);
        log('✘ 出错：' + e.message);
      }

      $('batchStatus').textContent = '已完成 ' + done.length + ' 本，失败 ' + failed.length + ' 本（继续第 ' + (i + 2) + ' 本…）';
      await new Promise(r => setTimeout(r, 800));
    }
  } finally {
    batching = false;
    $('btnBatch').disabled = false;
    $('btnRun').disabled = false;
    $('btnAnalyze').disabled = false;
  }

  $('meta').textContent = '批量结束：成功 ' + done.length + ' 本，失败 ' + failed.length + ' 本';
  $('batchStatus').textContent = '批量结束：成功 ' + done.length + ' 本，失败 ' + failed.length + ' 本'
    + (failed.length ? '（失败清单见日志）' : '');
  log('');
  log('======== 批量结果 ========');
  log('成功 ' + done.length + ' 本：' + (done.join('、') || '无'));
  if (failed.length) log('失败 ' + failed.length + ' 本：\n' + failed.join('\n'));
}

$('btnAnalyze').addEventListener('click', analyze);
$('btnRun').addEventListener('click', run);

$('btnSort').addEventListener('click', () => {
  try { sortChapters(); } catch (e) { log('排序失败：' + e.message); }
});

/* 另存到指定位置：走系统"另存为"对话框，默认文件名就是书名 */
$('btnSaveAs').addEventListener('click', async () => {
  if (!lastPacked) return;
  const r = await saveToDialog(lastPacked.blob, lastPacked.fname);
  if (r === 'unsupported' || r === 'fail') {
    downloadAs(lastPacked.blob, lastPacked.fname);
    log('改用浏览器下载：' + lastPacked.fname);
  }
});

/* 选/换默认保存文件夹 */
$('btnFolder').addEventListener('click', pickFolder);

/* 批量：一次多本；停止只在两本之间生效，当前这本会抓完 */
$('btnBatch').addEventListener('click', () => { batchRun().catch(e => log('批量出错：' + e.message)); });
$('btnBatchStop').addEventListener('click', () => {
  batchStop = true;
  $('batchStatus').textContent = '已请求停止：当前这本抓完就停。';
  log('批量：已请求停止（当前这本会抓完）');
});

/* 文件夹记住了但这次还没授权：点一下写进去 */
$('btnSaveHere').addEventListener('click', async () => {
  if (!pendingSave) return;
  const r = await writeToDir(pendingSave.blob, pendingSave.fname);
  if (r === 'ok') {
    log('已保存到「' + dirHandle.name + '」：' + pendingSave.fname);
    $('meta').textContent = '已存入「' + dirHandle.name + '」：' + pendingSave.fname;
    $('btnSaveHere').style.display = 'none';
    pendingSave = null;
  } else if (r === 'need') {
    log('还没拿到文件夹写入权限，请再点一次');
  } else {
    downloadAs(pendingSave.blob, pendingSave.fname);
    log('写入文件夹失败，改用浏览器下载：' + pendingSave.fname);
    $('meta').textContent = '已改用浏览器下载：' + pendingSave.fname;
    $('btnSaveHere').style.display = 'none';
  }
});

/* 书名一旦被手改，就不再让程序覆盖 */
$('title').addEventListener('input', () => { titleAuto = false; });

/* ================= 初始化 ================= */
(async () => {
  const V = chrome.runtime.getManifest();
  $('ver').textContent = ' · v' + V.version;
  log('扩展 v' + V.version + ' 已载入');

  /* 取回上次记住的保存文件夹 */
  if (!window.showDirectoryPicker) {
    try { $('btnFolder').style.display = 'none'; } catch (_) { }
  } else {
    const h = await idbGet('dir');
    if (h && h.name) {
      dirHandle = h;
      folderLabel();
      let p = 'prompt';
      try { p = await h.queryPermission({ mode: 'readwrite' }); } catch (_) { }
      log('保存位置：' + h.name + (p === 'granted' ? '' : '（本次第一次保存点一下授权就行，不用重选）'));
    } else {
      folderLabel();
    }
  }

  const { lastTab } = await chrome.storage.local.get('lastTab');
  if (lastTab && lastTab.url) {
    $('startUrl').value = lastTab.url;
    srcUrl = lastTab.url;
    srcTabId = lastTab.id;
    if (lastTab.title) {
      $('title').value = cleanBookName(lastTab.title) || lastTab.title;
      titleAuto = true;
      titleFor = lastTab.url;
    }

    log('来源页面：' + lastTab.url.slice(0, 100));
    const info = await probe(lastTab.id);
    if (info) {
      const b = cleanBookName(info.book);
      if (b && !looksLikeChapterName(b)) { $('title').value = b; titleAuto = true; titleFor = lastTab.url; log('书名：' + b); }
      if (info.toc) { detected.toc = info.toc; log('发现目录页，分析时会用它'); }
      if (info.isToc) log('这个页面看起来就是章节目录');
    }
  } else {
    log('没有拿到来源页面，请手动把章节页网址粘到上面。');
  }
})();



