/* ============================================================
   四六级词汇刷词器 —— 应用逻辑（v2：客观判分）
   零依赖 ES 模块。进度存 localStorage。

   为什么改成客观判分
   ------------------
   v1 是「看英文 → 翻出中文 → 自己打分」。那是**再认**：看到答案才觉得
   "这个我会"。熟悉感不等于回忆，而且你没法证伪自己 —— 自评几乎永不失败。

   v2 的判分逻辑（本文件的核心，写在最前面以便审阅）
   ------------------------------------------------
   ① 档位判定（`gradeOf`）
        答错                        → 不认识(0)
        拼写题答对                  → 认识(2)   ← 能整词打对是硬证据，打字慢不算不会
        选择题答对，但本轮这个词答错过 → 模糊(1)   ← 防「刚看完答案就当自己会」
        选择题答对，但答得超时        → 模糊(1)   ← 防「犹豫着排除到最后一个」
        其余答对                    → 认识(2)
   ② 成绩单（卡片上的 a/c/k/fd/ld/ms）与排期**分开记**：排期管"什么时候再问"，
      成绩单管"给你看证据"。
   ③ 「记住了」是**硬判据**：连对 ≥3 次 **且** 这 3 次跨了至少两天。
      单次答对不算 —— 4 选 1 本来就有 25% 蒙对率。
   ④ 新词第一次只「教」不「考」：从没见过的词让你 4 选 1 是纯蒙，测不出东西。
   ============================================================ */

const DAY = 86400000;
/*
 * 多词库存储模型（2.0.0 重构）
 * ------------------------------------------------
 *   cvt:v2:book:<id>:progress   每本词库一份学习进度（卡/排期/统计/错词本），互不干扰
 *   cvt:v2:settings             全局设置（所有词库共享：节奏/题型/朗读/显示）
 *   cvt:v2:booklist             词库注册表 = 内置书（来自 index.json）+ 导入书（元数据）
 *   cvt:v2:current              当前选中的词库 id（记住上次选择）
 *   IndexedDB「cvt-books」      导入词库的**数据本体**（词条数组，容量大）；
 *                              IndexedDB 不可用时退回 localStorage `cvt:v2:imported:<id>`
 *   cvt:v1:<id>                 旧版单书键 —— **迁移源，只读不删**（旧数据原样保留做保险）
 *
 * 迁移规则：loadProgress 先找 v2 键；没有才读 v1 键并**复制**成 v2（v1 原样不动）。
 * 全局设置初始化顺序：v2 settings 键 → v1 cet6 存档里的 settings → 默认值。
 */
const STORE_KEY = (wbId) => `cvt:v2:book:${wbId}:progress`;
const LEGACY_STORE_KEY = (wbId) => `cvt:v1:${wbId}`;
const REGISTRY_KEY = 'cvt:v2:booklist';
const CURRENT_KEY = 'cvt:v2:current';
const SETTINGS_KEY = 'cvt:v2:settings';
const BOOK_OPTS_KEY = 'cvt:v2:book-options';
const DEFAULT_PRACTICE_BATCH = 20;
const IMPORTED_FALLBACK_KEY = (id) => `cvt:v2:imported:${id}`;
const IDB_NAME = 'cvt-books', IDB_STORE = 'books';
const PROGRESS_VERSION = 2;
/** 答题用时流水上限（环形）：只留最近 600 题，防止进度文件无限膨胀 */
const TIME_LOG_CAP = 600;
const MAX_INTERVAL = 365;
const EASE_MIN = 1.3, EASE_MAX = 2.8;

/**
 * 应用版本号 —— **显示用**，真源是 `package.json` 的 `version`。
 *
 * 为什么不 fetch('../../package.json')：安卓壳只把 web/ 与 assets/ 打进 APK，
 * package.json 不在其中，fetch 必然 404。所以这里留一份副本，
 * 由人负责与 package.json 同步（`npm run verify` 的门禁会比对，见 check_launcher）。
 */
const APP_VERSION = '2.1.4';

const STATE = { NEW: 0, LEARNING: 1, REVIEW: 2 };
const STATE_LABEL = { 0: '新词', 1: '学习中', 2: '复习中' };
const STATE_CLASS = { 0: 'st-new', 1: 'st-learn', 2: 'st-rev' };

const QTYPES = ['en2cn', 'cn2en', 'spell'];
const QT_LABEL = { en2cn: '英 → 中', cn2en: '中 → 英', spell: '拼写' };
const QT_DESC = {
  en2cn: '看英文，选出正确的中文释义',
  cn2en: '看中文释义，选出正确的英文单词',
  spell: '看中文释义，把英文单词完整打出来',
};

/**
 * 题库（2.1.0）：第二种「书」的题型。
 *
 * 词库是「一个词 ↔ 一条释义」，题库是「一道题 ↔ 一组选项 + 正确答案集合」。
 * 两者共用同一套外壳（学习卡 / 测验 / 统计 / 排期），差别只在这两个常量和
 * 卡片渲染分支 —— 题库的题型由题目自己决定，不受「题型」设置影响。
 */
const QTYPES_QUIZ = ['single', 'multi'];
QT_LABEL.single = '单选';
QT_LABEL.multi = '多选';
QT_DESC.single = '从四个选项里选出唯一正确的那个';
QT_DESC.multi = '选全所有正确选项，漏选多选都算错';

/** 慢答阈值（只有选择题用；拼写题不打字速度分） */
const SLOW_MS = { en2cn: 10000, cn2en: 10000, single: 15000, multi: 30000 };

/**
 * 助记技巧的类别标签。**必须显示出来** —— 这类功能最大的坑是把编造的词源
 * 当成事实教给学生；标了类别，学习者才知道哪条能用来推断别的词、哪条只是记音钩子。
 */
const TIP_KIND = {
  root: '词根词缀', family: '家族词', sense: '义项串联', story: '词源故事',
  sound: '谐音助记', image: '画面联想', usage: '搭配用法',
};

/**
 * 助记的确定度。**徽记的颜色由它决定，不由类别决定** ——
 * 用户真正要一眼看出的是「这条能不能信」，而不是「这是什么流派」。
 *   high   拆出来的成分在词里看得见，能担保含义（可拿去推同族词）
 *   medium 事实可靠但词形里看不见（历史演变/命名由来）
 *   low    纯联想（谐音/画面），只为帮你记住，不声称任何事实
 */
const TIP_CERT = { high: '确证', medium: '可信', low: '联想' };

/** 「记住了」的硬判据 */
const MASTER_STREAK = 3;

/**
 * 一批多少个新词。
 * 用户 2026-10-30 明确要求 **20 词一批**：看一遍新词后可以立马过一遍这一批，
 * 再去测验板块抽「最生疏的 N 个」（N 见 settings.drawCount）。
 */
const BATCH_SIZE = 20;

function localDayNum(d = new Date()) {
  return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY);
}
function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function dayToLabel(offset) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function shuffle(a, rng = Math.random) {
  const x = a.slice();
  for (let i = x.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [x[i], x[j]] = [x[j], x[i]];
  }
  return x;
}
/** 拼写比较用：忽略大小写、空格、连字符、撇号，并允许多种合法写法 */
function spellForms(word) {
  const w = String(word).toLowerCase();
  const base = w.replace(/\([a-z]+\)/g, '');           // onward(s) → onward
  const set = new Set([w, base]);
  for (const v of [w, base]) {
    set.add(v.replace(/[^a-z]/g, ''));                 // second-hand / by-product
    set.add(v.replace(/[-']/g, ''));
  }
  return [...set].filter(Boolean);
}
function normTyped(s) {
  return String(s).trim().toLowerCase().replace(/[^a-z]/g, '');
}

/* ---------------- 存储 ---------------- */
const DEFAULT_SETTINGS = {
  newPerDay: 200,
  /*
   * 每轮抽多少题（「抽最生疏的 N 个」的 N）。词库与题库共用，默认 20。
   * 2026-12-02 替换掉旧的 `reviewPerDay`（每日复习上限=200）：
   * 旧名字听着像"一天最多复习多少"，实际只被当成一轮的长度用，
   * 而且和「按熟练度加权随机」叠在一起，用户根本看不出 55 是怎么来的。
   */
  drawCount: 20,
  // 「刷题」板块：章节内题目的遍历顺序（order 原顺序 / random 随机 / weakest 由生到熟）。
  // 刷题不计成绩、不改排期，顺序只影响这一遍的呈现次序。
  practiceOrder: 'order',
  quizTypes: 'mix', timeGate: true,
  memorizeMs: 0,             // 答对后的记忆停顿；0 = 手动（等你按空格）
  autoSpeak: false, showPos: true,
  // 触屏设备是否出拼写题：'auto'（触屏关、桌面开）/ 'on' / 'off'。
  // 手机上拼写要弹软键盘，见 spellAllowed() 的说明。
  spellOnTouch: 'auto',
  // v3（2026-10-30）：是否用旧的「到期队列」组织复习。
  //   false（默认）= 主线：从已学过的词里抽**最生疏的 drawCount 个**
  //   true         = 经典 SRS：只抽 d <= 今天 的到期词（条数同样受 drawCount 限制）
  useDueQueue: false,
};

/**
 * 全局设置（2.0.0）：**所有词库共享**。换词库不用重调节奏/题型；
 * 学习进度、排期、统计、错词本才是按词库隔离的。
 * boot 时初始化（v2 settings 键 → v1 存档继承 → 默认值），
 * `progress.settings` 直接引用这个对象 —— 全部既有代码路径零改动。
 */
let settings = null;

function loadGlobalSettings() {
  // ① v2 全局键
  try {
    const g = localStorage.getItem(SETTINGS_KEY);
    if (g) return { ...DEFAULT_SETTINGS, ...JSON.parse(g) };
  } catch { /* 坏数据走兜底 */ }
  // ② 老用户升级：继承 v1 cet6 存档里的设置（保持升级前的使用习惯）
  for (const id of ['cet6', currentBookId()]) {
    if (!id) continue;
    try {
      const raw = localStorage.getItem(LEGACY_STORE_KEY(id));
      if (raw) {
        const p = JSON.parse(raw);
        if (p && p.settings) return { ...DEFAULT_SETTINGS, ...p.settings };
      }
    } catch { /* 换下一个来源 */ }
  }
  // ③ v2 每书快照（探针播种 / 部分恢复场景）
  try {
    const raw = localStorage.getItem(STORE_KEY(currentBookId()));
    if (raw) {
      const p = JSON.parse(raw);
      if (p && p.settings) return { ...DEFAULT_SETTINGS, ...p.settings };
    }
  } catch { /* 兜底 */ }
  return { ...DEFAULT_SETTINGS };
}

/**
 * 按书的刷题选项（2.1.4）：无原生章节的书按「每批次 XX 题」切虚拟章节。
 * 与 settings（全局共享）不同，这个按书独立保存，换书不用重设。
 */
let bookOptions = {};
function loadBookOptions() {
  try {
    const raw = localStorage.getItem(BOOK_OPTS_KEY);
    const obj = raw ? JSON.parse(raw) : null;
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  } catch { return {}; }
}
function saveBookOptions() {
  try { localStorage.setItem(BOOK_OPTS_KEY, JSON.stringify(bookOptions)); } catch { /* 尽力 */ }
}
function batchSizeOf(bookId) {
  const v = Number(bookOptions[bookId]?.practiceBatch);
  return Number.isFinite(v) && v >= 1 && v <= 200 ? Math.round(v) : DEFAULT_PRACTICE_BATCH;
}
function setBatchSize(bookId, n) {
  const v = clamp(Math.round(Number(n) || DEFAULT_PRACTICE_BATCH), 1, 200);
  bookOptions[bookId] = { ...(bookOptions[bookId] || {}), practiceBatch: v };
  saveBookOptions();
  return v;
}

function blankProgress() {
  return {
    version: PROGRESS_VERSION,
    cards: {},
    mistakes: [],
    days: {},                  // 'YYYY-MM-DD' -> { n, ok, bad }
    types: {                   // 题型成绩单
      en2cn: { a: 0, c: 0, ms: 0 },
      cn2en: { a: 0, c: 0, ms: 0 },
      spell: { a: 0, c: 0, ms: 0 },
      // 题库两种题型（2.1.0）。词库书不用这两项，留着也无害。
      single: { a: 0, c: 0, ms: 0 },
      multi: { a: 0, c: 0, ms: 0 },
    },
    times: [],                 // 2.0.0 答题用时流水（环形，见 recordAnswer）——统计页画用时曲线
    streak: 0,
    lastDay: '',
    settings: { ...DEFAULT_SETTINGS },
  };
}

/** 当前进度（boot / 切词库时按词库 id 载入）；settings 字段引用全局对象 */
let progress = blankProgress();

function migrateCard(c) {
  // v1 的卡只有 s/i/e/d/r/l；补上客观成绩单字段（默认「还没考过」）
  c.a = c.a || 0; c.c = c.c || 0; c.k = c.k || 0;
  c.fd = c.fd || 0; c.ld = c.ld || 0; c.bd = c.bd || 0; c.ms = c.ms || 0;
  // v3：熟练度模型。`p` = 0~1 的熟练度（没见过 = 0），`lt` = 上次接触的天号。
  // 老卡没有这两个字段时，用已有成绩**推一个合理初值**，而不是一律抹成 0 ——
  // 否则老用户升级后，明明背了几百个词却全部显示"生疏"，会被吓一跳。
  if (typeof c.p !== 'number') c.p = estimateProfFromLegacy(c);
  if (typeof c.lt !== 'number') c.lt = c.t || c.ld || 0;
  return c;
}

/**
 * 老卡（没有 p 字段）→ 熟练度初值。
 * 依据手上的客观成绩单：连对次数 k 是最直接的证据，答对率做次要修正。
 * 这是**一次性迁移**，之后一律走 p 的正常更新规则。
 */
function estimateProfFromLegacy(c) {
  if (!c.a) return 0;                       // 没考过 = 生疏
  const acc = c.c / c.a;
  const byStreak = Math.min(c.k || 0, 4) / 4 * 0.6;   // 连对最多给 0.6
  const byAcc = acc * 0.4;                            // 正确率最多给 0.4
  return clamp(Number((byStreak + byAcc).toFixed(3)), 0, 1);
}

/** 把任意来源（v2 键 / v1 键 / 备份）的进度对象修整成当前版本的形状 */
function normalizeProgress(p) {
  const out = {
    ...blankProgress(), ...p,
    cards: p.cards || {},
    days: p.days || {},
    mistakes: Array.isArray(p.mistakes) ? p.mistakes : [],
    types: { ...blankProgress().types, ...(p.types || {}) },
    times: Array.isArray(p.times) ? p.times.slice(-TIME_LOG_CAP) : [],
    settings: settings || { ...DEFAULT_SETTINGS, ...(p.settings || {}) },
  };
  // 旧 days 迁移：{ n, r, a } → { n, ok, bad }
  for (const k of Object.keys(out.days)) {
    const d = out.days[k] || {};
    out.days[k] = { n: d.n || 0, ok: d.ok ?? d.r ?? 0, bad: d.bad ?? d.a ?? 0 };
  }
  for (const k of Object.keys(out.cards)) migrateCard(out.cards[k]);
  // 旧 mistakes 若不在词库里也不清（保留用户痕迹），显示时再过滤
  out.version = PROGRESS_VERSION;
  return out;
}

/**
 * 读某本词库的进度。优先 v2 键；没有才读 v1 旧键并**复制**成 v2。
 * ⚠️ v1 键永远原样保留 —— 升级路径上任何一步出错，用户的旧数据都还在原地。
 */
function loadProgress(wbId) {
  try {
    const raw = localStorage.getItem(STORE_KEY(wbId));
    if (raw) return normalizeProgress(JSON.parse(raw));
  } catch (e) {
    console.warn('v2 进度读取失败，尝试旧键', e);
  }
  try {
    const legacy = localStorage.getItem(LEGACY_STORE_KEY(wbId));
    if (legacy) {
      const p = normalizeProgress(JSON.parse(legacy));
      try { localStorage.setItem(STORE_KEY(wbId), JSON.stringify(p)); } catch { /* 写失败下次再迁 */ }
      return p;
    }
  } catch (e) {
    console.warn('旧键迁移失败，按空进度处理', e);
  }
  return blankProgress();
}

let saveTimer = null;
function saveProgress() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushProgress, 120);
}
function flushProgress() {
  try {
    localStorage.setItem(STORE_KEY(state.wbId), JSON.stringify(progress));
    // 全局设置单独落一份键：换词库、恢复单书备份时设置不丢
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(progress.settings));
  } catch (e) {
    toast('进度保存失败：浏览器存储空间可能已满');
    console.error(e);
  }
}

function bumpDay(field, n = 1) {
  const k = todayKey();
  const rec = (progress.days[k] ||= { n: 0, ok: 0, bad: 0 });
  rec[field] = (rec[field] || 0) + n;
  if (progress.lastDay !== k) {
    const y = new Date(); y.setDate(y.getDate() - 1);
    progress.streak = progress.days[todayKey(y)] ? (progress.streak || 0) + 1 : 1;
    progress.lastDay = k;
  }
}

/* ---------------- 词库注册表（内置 + 导入） ---------------- */
/*
 * 多词库架构（2.0.0）：
 *   - 内置书：manifest（./wordbooks/index.json）是唯一来源，每次启动重建，
 *     不进注册表快照 —— 数据文件升级后清单自动跟上。
 *   - 导入书：元数据存 REGISTRY_KEY，**词条本体**存 IndexedDB（localStorage 兜底）。
 *     词条本体不进 localStorage —— 2083 词 ≈ 250 KB，多放几本就把 5 MB 配额吃光。
 *   - 每本书的学习进度按 STORE_KEY(id) 天然隔离；切换 = 换 progress 对象 + 重排队列。
 */
let bookList = [];                 // [{id, name, count, source:'builtin'|'imported', file?, addedAt?, sourceName?}]
const importedCache = new Map();   // id → 导入词库 doc（启动时全量预载；备份导出从这里取本体）

function loadRegistry() {
  try {
    const raw = JSON.parse(localStorage.getItem(REGISTRY_KEY) || 'null');
    if (Array.isArray(raw)) return raw.filter((e) => e && e.id && e.source === 'imported');
  } catch { /* 坏了就当没有 */ }
  return null;
}
function saveRegistry() {
  // 只持久化导入书；内置书每次由 manifest 重建，避免两处清单打架
  const imported = bookList.filter((b) => b.source === 'imported');
  try { localStorage.setItem(REGISTRY_KEY, JSON.stringify(imported)); } catch { /* 配额满时静默，导入书本体仍在 */ }
}
function currentBookId() {
  return localStorage.getItem(CURRENT_KEY) || '';
}
function setCurrentBook(id) {
  try { localStorage.setItem(CURRENT_KEY, id); } catch { /* 存不进去就退回会话级 */ }
}

/* ---- IndexedDB（导入词库本体）＋ localStorage 兜底 ---- */
function idbOpen() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('no indexedDB')); return; }
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE)) {
        req.result.createObjectStore(IDB_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('idb open failed'));
  });
}
async function idbPut(doc) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(doc);
    tx.oncomplete = () => { db.close(); resolve(true); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('idb put failed')); };
  });
}
async function idbGet(id) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const rq = tx.objectStore(IDB_STORE).get(id);
    rq.onsuccess = () => { db.close(); resolve(rq.result || null); };
    rq.onerror = () => { db.close(); reject(rq.error || new Error('idb get failed')); };
  });
}
async function idbDel(id) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(id);
    tx.oncomplete = () => { db.close(); resolve(true); };
    tx.onerror = () => { db.close(); reject(tx.error || new Error('idb del failed')); };
  });
}

/** 保存导入词库：优先 IndexedDB，失败退回 localStorage（双写清理对齐） */
async function saveImportedBook(doc) {
  importedCache.set(doc.id, doc);
  try { await idbPut(doc); } catch { /* 落兜底 */ }
  try { localStorage.setItem(IMPORTED_FALLBACK_KEY(doc.id), JSON.stringify(doc)); } catch { /* IDB 成功即可 */ }
}
async function getImportedBook(id) {
  if (importedCache.has(id)) return importedCache.get(id);
  try {
    const doc = await idbGet(id);
    if (doc) { importedCache.set(id, doc); return doc; }
  } catch { /* 走兜底 */ }
  try {
    const raw = localStorage.getItem(IMPORTED_FALLBACK_KEY(id));
    if (raw) { const doc = JSON.parse(raw); importedCache.set(id, doc); return doc; }
  } catch { /* 没有 */ }
  return null;
}
async function deleteImportedBook(id) {
  importedCache.delete(id);
  try { await idbDel(id); } catch { /* 尽力删 */ }
  try { localStorage.removeItem(IMPORTED_FALLBACK_KEY(id)); } catch { /* 尽力删 */ }
}

/** 轻量读某本书的进度概况（管理列表展示用；只读键，不碰内存 progress） */
function bookProgressMeta(id) {
  try {
    const raw = localStorage.getItem(STORE_KEY(id)) || localStorage.getItem(LEGACY_STORE_KEY(id));
    if (!raw) return { cards: 0, mastered: 0, days: 0 };
    const p = JSON.parse(raw);
    const cards = Object.keys(p.cards || {}).length;
    let mastered = 0;
    for (const c of Object.values(p.cards || {})) {
      if ((c.k || 0) >= MASTER_STREAK && (c.ld || 0) > (c.fd || 0)) mastered++;
    }
    return { cards, mastered, days: Object.keys(p.days || {}).length };
  } catch { return { cards: 0, mastered: 0, days: 0 }; }
}

/* ---------------- 熟练度与遗忘曲线（v3 主线） ---------------- */
/*
 * 为什么另起一套「熟练度」而不是继续用间隔天数：
 *   间隔天数回答的是"什么时候再问"，是**排期**；而"我到底还记得多少"是个 0~1 的量，
 *   它应该随时间连续衰减（遗忘曲线），并且直接决定**被抽中的概率**。
 *   两者混在一个字段里，就没法表达"很久没见但当时很熟"这种状态。
 *
 * 因此：`p`（熟练度）管"有多熟"，`lt`（上次接触日）管"多久没见"，
 *       旧的 s/i/e/d 降为"到期队列"这一可选模式使用（见 settings.useDueQueue）。
 */

/**
 * 遗忘曲线：距上次接触 dt 天后，熟练度还剩的比例。R = 0.5^(dt/HALF_LIFE)
 *
 * 半衰期 5 天（用户 2026-10-30 选定）：背过的东西 5 天后记忆剩一半。
 * 实测对比（4 组 × 40 词，按 eff 分段算每词被抽中的相对概率）：
 *   HL=3（初值）  → 几乎忘光组 1.23×、较熟组 0.73×   （区分度偏弱）
 *   HL=5, P=2.5  → 几乎忘光组 1.58×、较熟组 0.67×   ← 当前
 *   HL=7, P=3.0  → 几乎忘光组 1.86×、较熟组 0.48×   （旧词占比过高）
 * 选 5 天是因为它落在常见遗忘研究给出的区间内，且不至于让"半年前背过的词"
 * 天天霸屏。
 */
const HALF_LIFE_DAYS = 5;

/** 有效熟练度 = 存档熟练度 × 遗忘衰减。这是"现在到底还记得多少"的估计。 */
function effProf(card, today = localDayNum()) {
  if (!card) return 0;
  const p = clamp(card.p || 0, 0, 1);
  const dt = Math.max(0, today - (card.lt || today));
  return clamp(p * Math.pow(0.5, dt / HALF_LIFE_DAYS), 0, 1);
}

/**
 * 排序用「当前熟练度」= 存档熟练度 − 久未接触折扣（最多 0.15，30 天打满）。
 *
 * 为什么是**减值**而不是乘性衰减：乘性衰减会把"一个月没碰的满分题"压到 0.016，
 * 于是它反而排到今天刚做错的题前面（用户 2026-12-02 明确否决：
 * "抽的根本不是最低熟练度的"）。改成最多扣 0.15 之后：
 *   - 背熟的题久没碰，只会稍微提前一点排（0.85），不会翻到最生疏那一端；
 *   - 今天刚刷过的题折扣恒为 0（`lt = 今天`），不会被当成"很久没见"。
 */
const STALE_PENALTY_MAX = 0.15;
const STALE_DAYS_FULL = 30;
function rankProf(card, today = localDayNum()) {
  if (!card) return 0;
  const p = clamp(card.p || 0, 0, 1);
  const days = Math.max(0, today - (card.lt || today));
  return clamp(p - STALE_PENALTY_MAX * Math.min(1, days / STALE_DAYS_FULL), 0, 1);
}

/** 答对后的熟练度增量：越生疏涨得越多（同一条曲线对谁都收敛，而不是线性加） */
const PROF_GAIN = 0.34;
/** 答对的最小增量：保证熟练度**严格上升**（哪怕已经很熟也不例外） */
const PROF_GAIN_MIN = 0.02;
/**
 * 连对加速（2026-12-02）：k 连对时单次增量 ×(1 + 0.5k)，k≥4 封顶 ×3。
 * 用户原话："连续的正确次数开始变多，熟练度不应该飞速上升吗" ——
 * 从 0 开始 3 连对要到 0.9 以上（旧模型只有 0.75，且越往上越慢）。
 */
const PROF_STREAK_BOOST = 0.5;
/** 答错后的保留系数（乘性）与固定扣减（加性）：取"掉得少"的那个，再兜 0.05 的底 */
const PROF_ERR_KEEP = 0.65;
const PROF_ERR_DROP = 0.20;
const PROF_FLOOR = 0.05;

/**
 * 按一条作答结果更新熟练度与计时。
 *
 * 规则（用户 2026-10-30 明确）：
 *   - 答对：熟练度增加，**距上次接触时间重置为 0**（lt = 今天）
 *   - 答错：**时间归零**（lt = 今天），同时熟练度下降
 *   - 没见过：熟练度 = 0
 *
 * ⚠️ 两个容易写错、都是有实测依据的点：
 *
 * ① **更新基于「有效熟练度」（含衰减）**，不是存档值。
 *    否则"一个月前背到 1.0、之后再没见"会被当成 1.0 继续往上加，
 *    等于假设他从未遗忘 —— 那正是遗忘曲线要修的东西。
 *
 * ② **答对时存档值不许下降**（取 max(旧存档, 新值)）。
 *    实测踩过：一张 p=0.5、5 天没见的卡，eff 已衰减到 0.157，
 *    答对后按公式算出 0.157 + (1-0.157)×0.34 ≈ 0.44 **低于存档的 0.5**，
 *    于是"答对了，熟练度反而掉了"—— 数学上自洽，但违反最基本的直觉，
 *    用户会认为这是 bug（这次正是被门禁抓到的）。
 *    正确语义：衰减只作用于**"现在还记得多少"的估计**（影响抽中概率），
 *    不该抹掉已经挣得的熟练度；答对只会让它更高。
 *
 * @param {number} g 档位：0=不认识 1=模糊 2=认识（见 gradeOf）
 */
function updateProficiency(card, g) {
  if (!card) return 0;
  migrateCard(card);                                 // 保证 p/lt 存在（老卡或新建卡）
  const today = localDayNum();
  const eff = effProf(card, today);
  const stored = clamp(card.p || 0, 0, 1);
  if (g === 0) {
    /*
     * 答错：掉，但**掉得有底**（2026-12-02 用户要求"几次大错不该让后面一直降不下去"）。
     * 乘性 0.65 与固定 −0.20 取"掉得少"的那个：熟词是线性掉（0.9→0.70），
     * 生词是比例掉（0.3→0.195），最后兜 0.05 的底 —— 于是 p 不会停在 0，
     * 后续答对才有"从底往上飞"的空间，而不是永远贴着 0。
     */
    card.p = clamp(Math.max(eff * PROF_ERR_KEEP, eff - PROF_ERR_DROP, PROF_FLOOR), 0, 1);
  } else if (g === 1) {
    // 模糊：保住已挣得的（只允许极小回撤），不奖励
    card.p = clamp(Math.max(eff, stored - 0.02), 0, 1);
  } else {
    /*
     * 答对：**在存档值之上**加，且连对时按 k 加速（见 PROF_STREAK_BOOST）。
     * 为什么不是"向 1 收敛"：那样的增量会被衰减吃掉 ——
     * 实测一张 p=0.5、5 天没见的卡算出 0.44，比原来还低，被门禁判为"答对反而不涨"。
     * 现在的语义：`p` = 已经挣得的熟练度（答对只增，答错才降）；
     * `eff` = 折算到今天的"还记得多少"（衰减生效，只用于排序折扣）。
     */
    const streak = Math.min(card.k || 0, 4);         // recordAnswer 已把本次算进 k
    const gain = (PROF_GAIN * (1 - eff) + PROF_GAIN_MIN) * (1 + PROF_STREAK_BOOST * streak);
    card.p = clamp(Math.max(stored + gain, stored + 0.01), 0, 1);
  }
  card.lt = today;                                   // 答对答错都算"接触过" ⇒ 计时归零
  return card.p;
}

/** 熟练度 → 中文档位（界面上给人看的说法） */
function profLabel(p) {
  if (p >= 0.8) return '很熟';
  if (p >= 0.55) return '较熟';
  if (p >= 0.3) return '半熟';
  if (p > 0) return '生疏';
  return '没学过';
}

/**
 * 「最该复习的 n 个」：按**当前熟练度**升序取前 n。
 *
 * ⚠️ 2026-12-02 修正（用户当场指出"抽的根本不是最低熟练度的"）。旧写法两个硬伤：
 *   ① 池子排除了「学习中」—— 而答错就会把卡打进「学习中」（`schedule(word, 0)`），
 *      于是**错得最多的题恰好永远抽不到**：答对之前它根本不进池子；
 *   ② 排序只看数据的一角：先是只看衰减，后来又只看累计正确率 ——
 *      后者会让"早错几次、后来连着答对"的题永远翻不了身（用户当天第二次否决）。
 *
 * 现在的排序（统计页「最该复习」用的是同一个 `rankProf`，两处永远一致）：
 *   ① 有作答的排在没作答的**前面**（考过且错了，比"刚学会还没考"更该复习）
 *   ② 当前熟练度升序 —— `rankProf()` = 熟练度 p − 久未接触折扣（最多 0.15）
 *   ③ 同熟练度 → 客观正确率低的优先
 *   ④ 同上 → 作答次数多的优先（错得更多次，证据更足）
 *   ⑤ 同上 → 上次接触更早的优先
 *
 * 没有任何随机：同一份数据每次抽到的都是同一批、同一顺序（随机抽是另一个入口）。
 *
 * @param {string[]} words 候选（调用方负责只传有卡的）
 * @param {number} n 抽几个
 * @returns {string[]} 抽中的词，**顺序 = 由生到熟**
 */
function weakestFirst(words, n, today = localDayNum()) {
  const rankOf = (c) => {
    const a = c.a || 0, right = c.c || 0;
    return [
      a ? 0 : 1,              // ① 没作答过的排后面
      rankProf(c, today),     // ② 当前熟练度低者优先（熟练度 − 久未接触折扣）
      a ? right / a : 1,      // ③ 同熟练度比正确率
      a ? -a : 0,             // ④ 再看作答次数
      c.lt || 0,              // ⑤ 最后看上次接触
    ];
  };
  const scored = words.map((w) => ({ w, rank: rankOf(getCard(w)) }));
  scored.sort((x, y) => {
    for (let i = 0; i < x.rank.length; i++) {
      const d = x.rank[i] - y.rank[i];
      if (d) return d;
    }
    return 0;
  });
  return scored.slice(0, Math.max(0, n)).map((x) => x.w);
}

/* ---------------- 调度 ---------------- */
const getCard = (word) => progress.cards[word] || null;

/** 「记住了」的硬判据：连对 ≥3 次，且这几次跨了至少两天 */
function isMastered(card) {
  return !!card && (card.k || 0) >= MASTER_STREAK && (card.ld || 0) > (card.fd || 0);
}

/**
 * 按档位更新排期。g: 0=不认识 1=模糊 2=认识
 * ⚠️ 只改「什么时候再问」；客观成绩单由 recordAnswer 负责，两者刻意分开。
 */
function schedule(word, g) {
  const today = localDayNum();
  let c = getCard(word);
  const isNew = !c;
  if (isNew) c = progress.cards[word] = { s: STATE.NEW, i: 0, e: 2.5, d: today, r: 0, l: 0 };
  migrateCard(c);

  if (g === 0) {
    c.s = STATE.LEARNING;
    c.i = 0;
    c.d = today;
    c.l = (c.l || 0) + 1;
    c.e = clamp(c.e - 0.25, EASE_MIN, EASE_MAX);
    if (!progress.mistakes.includes(word)) progress.mistakes.push(word);
  } else if (g === 1) {
    c.s = STATE.REVIEW;
    c.i = c.i > 0 ? Math.max(1, Math.round(c.i * 1.2)) : 1;
    c.e = clamp(c.e - 0.15, EASE_MIN, EASE_MAX);
    c.d = today + c.i;
  } else {
    c.s = STATE.REVIEW;
    c.i = c.i > 0 ? clamp(Math.round(c.i * c.e), c.i + 1, MAX_INTERVAL) : 1;
    c.e = clamp(c.e + 0.05, EASE_MIN, EASE_MAX);
    c.d = today + c.i;
    const mi = progress.mistakes.indexOf(word);
    if (mi >= 0 && c.i >= 7) progress.mistakes.splice(mi, 1);
  }
  c.r = (c.r || 0) + 1;
  c.t = today;
  return c;
}

/** 新词首见：只排期 1 天，不写任何客观成绩（还没考过） */
function scheduleFirstLearn(word) {
  const today = localDayNum();
  const c = progress.cards[word];
  if (c) return c;
  const card = { s: STATE.REVIEW, i: 1, e: 2.5, d: today + 1, r: 1, l: 0, t: today };
  migrateCard(card);
  progress.cards[word] = card;
  return card;
}

/**
 * 把一次作答写进客观成绩单。
 * @param {'en2cn'|'cn2en'|'spell'} type
 */
function recordAnswer(word, type, correct, grade, elapsedMs) {
  const c = migrateCard(getCard(word) || (progress.cards[word] = {
    s: STATE.LEARNING, i: 0, e: 2.5, d: localDayNum(), r: 0, l: 0,
  }));
  const today = localDayNum();

  c.a = (c.a || 0) + 1;
  c.ms = (c.ms || 0) + Math.max(0, Math.min(elapsedMs || 0, 600000));
  if (correct) {
    c.c = (c.c || 0) + 1;
    c.ld = today;
    if (!c.fd) c.fd = today;
    if (grade === 2) c.k = (c.k || 0) + 1;   // 只有「一次答对且不犹豫」才算连对
    // grade===1（刚看过答案 / 犹豫）：连对既不增加也不清零 —— 犹豫不倒退，但也不给分
  } else {
    c.k = 0;
    c.bd = today;
  }

  const t = (progress.types[type] ||= { a: 0, c: 0, ms: 0 });
  t.a++; t.ms += Math.max(0, Math.min(elapsedMs || 0, 600000));
  if (correct) t.c++;

  // 2.0.0 答题用时流水（环形，只留最近 TIME_LOG_CAP 题）—— 统计页画用时曲线用
  progress.times.push({
    d: today, t: type, ms: Math.round(Math.max(0, Math.min(elapsedMs || 0, 600000))),
    ok: correct ? 1 : 0,
  });
  if (progress.times.length > TIME_LOG_CAP) progress.times.splice(0, progress.times.length - TIME_LOG_CAP);
}

/** 档位判定 —— 见文件头 ① */
function gradeOf(correct, type, word, elapsedMs) {
  if (!correct) return 0;
  if (type === 'spell') return 2;                                   // 拼写对就是硬证据
  if (state.sessionWrong.has(word)) return 1;                       // 本轮刚看过答案
  if (progress.settings.timeGate && elapsedMs > (SLOW_MS[type] || 1e9)) return 1;
  return 2;
}

/* ---------------- 题目生成 ---------------- */
/**
 * 抽 3 个干扰项。要求：
 *  1. 选项文本**必须互不相同**，也不能与正确答案相同（否则有两个正确选项）
 *  2. 优先同词性、再优先长度接近 —— 让你不能靠"长度/词性"排除
 *  3. 从「最接近的一批」里随机取，避免长期固定搭配被记住
 */
function pickDistractors(entry, keyFn, n) {
  const target = keyFn(entry);
  const posSet = new Set(entry.pos || []);
  const seen = new Set([target]);
  const same = [], other = [];
  for (const e of state.wb.words) {
    if (e.word === entry.word) continue;
    const k = keyFn(e);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    const item = { key: k, d: Math.abs(k.length - target.length) };
    ((e.pos || []).some((p) => posSet.has(p)) ? same : other).push(item);
  }
  const out = [];
  for (const bucket of [same, other]) {
    const pool = bucket.slice().sort((a, b) => a.d - b.d).slice(0, 40);
    while (out.length < n && pool.length) {
      out.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0].key);
    }
    if (out.length >= n) break;
  }
  return out.slice(0, n);
}

function buildQuestion(word, type) {
  const entry = state.byWord.get(word);
  if (!entry) return null;
  if (type === 'spell') return { type, word, entry, options: null, answerIndex: -1 };
  const keyFn = type === 'en2cn' ? (e) => e.def : (e) => e.word;
  const correct = keyFn(entry);
  const options = shuffle([correct, ...pickDistractors(entry, keyFn, 3)]);
  return { type, word, entry, options, answerIndex: options.indexOf(correct) };
}

/**
 * 触屏设备（手机/平板/安卓壳）判定。
 * 判据用 pointer:coarse 而不是宽度：桌面窗口也能很窄，但窄≠触屏；
 * 反过来 iPad 横屏很宽却仍是触屏、拼写会弹输入法。
 */
const IS_TOUCH = (() => {
  try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; }
})();

/**
 * 手机端是否出拼写题。
 *
 * 为什么需要这个开关：拼写题在手机上要弹软键盘，键盘一顶，选项区被推走、
 * 手点「提交」前还得先收键盘——体验是从桌面直接搬过来才暴露的。但拼写又是
 * 三类题里**检索强度最高**的一种，直接砍掉等于削弱学习效果，所以做成"默认关、
 * 可手动打开"，由用户自己权衡，而不是替用户一刀切。
 *
 * 取值：'auto'（默认，触屏关/桌面开）/ 'on' / 'off'
 */
function spellAllowed() {
  const s = progress.settings.spellOnTouch || 'auto';
  if (s === 'on') return true;
  if (s === 'off') return false;
  return !IS_TOUCH;
}

/** 智能选题型：新词先认读，连对越多越往「产出」走 */
function pickType(card) {
  const s = progress.settings.quizTypes;
  // 用户显式指定了单一题型（含「只考拼写」）就照办 —— 那是明确的意图，
  // 不该被"触屏默认不出拼写"这条默认值悄悄推翻。
  if (s !== 'mix') return s;
  if (!card || card.s !== STATE.REVIEW) return 'en2cn';
  const k = card.k || 0;
  if (k >= 2 && spellAllowed() && Math.random() < 0.34) return 'spell';
  if (k >= 1 && Math.random() < 0.45) return 'cn2en';
  return 'en2cn';
}

/* ---------------- 应用状态 ---------------- */
const state = {
  wbId: null, wb: null, byWord: new Map(),
  qById: new Map(),           // 题库：题目 id → { stem, options, answer, chapter, no, type }
  chapterFilter: '',          // 题库：'' = 全部章节，否则只刷这一章
  picks: [],                  // 多选题当前勾选（**显示字母**数组，见 makeQuizView）
  quizView: null,             // 题库：本次呈现的选项视图（显示字母 ↔ 源字母映射）
  tips: new Map(),            // 首词 → { kind, tip }；词库与助记分开存（重新提取词库不会冲掉助记）
  mode: 'quiz',
  queue: [], idx: 0,
  batch: null,                // { size, index }：本批计划多少个新词、已学几个（一批一批来）
  batchWords: [],             // 本批抽中的新词（学完可就地整批测验）
  batchMode: null,            // null=默认队列 | 'batchQuiz'（把刚学的一批再过一遍）| 'draw'（抽最生疏的 N 个）
  phase: 'asking',            // asking | answered | learn
  question: null,
  questionStart: 0,
  picked: null,
  grade: null,
  sessionWrong: new Set(),
  requeued: new Map(),
  advanceToken: 0,
  autoTimer: null,
  flashRevealed: false,
  browse: { order: [], i: 0 },
  done: false,
  stats: { ok: 0, bad: 0 },   // 本轮计数
};

/* ---------------- 题库（2.1.0）：与词库共用外壳的第二种「书」 ---------------- */
/*
 * 为什么不做成一个独立应用：用户要的是「同一套刷题节奏换一种素材」——
 * 学习卡 / 熟练度抽题 / 统计 / 备份这些机制与"背单词"无关，重写一遍只会
 * 让两份代码各自长歪。所以题库只在**卡片怎么画、怎么判分**上分叉：
 *
 *   数据：doc.kind === 'quiz'，题目本体在 doc.questions
 *   运行态：state.wb.words 仍然是一组 {word, def} —— 那是**引擎的键**
 *          （进度卡、排期、统计、错词本都按它索引），题库里 word = 题目 id。
 *          真正渲染时用 questionOf(key) 取回题干与选项。
 *   判分：单选题选 1 个；多选题选全才算对（漏选、多选都是错）。
 */
const isQuizBook = () => state.wb?.kind === 'quiz';
const questionOf = (key) => state.qById?.get(key) || null;
const unitOf = () => (isQuizBook() ? '题' : '词');

/** 正确答案的可读文本：`A、1840`；多选 `A、B、C` */
function answerTextOf(q) {
  if (!q) return '';
  const keys = q.answer || [];
  const texts = keys.map((k) => {
    const o = (q.options || []).find((x) => x.k === k);
    return o ? `${k}、${o.t}` : k;
  });
  return texts.join('；');
}

/**
 * 题库选项的一次「呈现」：**每次摊到屏幕上重抽顺序**，再按显示顺序重标 A、B、C…
 *
 * 为什么：顺序固定 ⇒ 记住的是「答案在 C」这个位置，而不是内容 —— 词库题
 * buildQuestion() 一直在 shuffle，题库当初漏了这条。
 *
 * 三条纪律：
 *   1. 判分只认内容：`answer` 存**显示字母**，`sourceAnswer` 留源字母备查；
 *   2. **不回写** state.qById —— 写回就退化成「打乱一次、之后永久固定」；
 *   3. 同一次呈现内，题干区 / 选项区 / 反馈区只从这一个 view 取字母。
 */
function makeQuizView(q) {
  if (!q) return null;
  // 打乱后按新下标重标字母，支持 A–H（题库可能有五个以上选项，别写死 4 个）
  const options = shuffle(q.options || []).map((o, i) => ({
    k: String.fromCharCode(65 + i),
    src: o.k,
    t: o.t,
  }));
  const disp = new Map(options.map((o) => [o.src, o.k]));
  return {
    stem: q.stem, type: q.type, chapter: q.chapter, no: q.no,
    options,
    answer: (q.answer || []).map((k) => disp.get(k)).filter(Boolean),
    sourceAnswer: (q.answer || []).slice(),
    sourceOptions: (q.options || []).map((o) => ({ k: o.k, t: o.t })),
  };
}

/** 视图上的正确选项文本：`A、1840`；多选 `A、B`（字母是**屏幕上**那一套） */
function answerTextOfView(view) {
  if (!view) return '';
  return (view.answer || []).map((k) => {
    const o = (view.options || []).find((x) => x.k === k);
    return o ? `${k}、${o.t}` : k;
  }).join('；');
}

/** 题库文档 → 运行态书。引擎只认 words（键 + 一条可展示的 def），题目本体挂 questions */
function quizDocToWb(doc) {
  return {
    id: doc.id, name: doc.name, kind: 'quiz', source: doc.source,
    words: doc.questions.map((q) => ({ word: q.id, def: answerTextOf(q), pos: [], page: null })),
    questions: doc.questions,
  };
}

/** 列表/错题本里显示的一条题目：不显示内部 id，显示题号与章节 */
function displayOf(key) {
  if (!isQuizBook()) return key;
  const q = questionOf(key);
  if (!q) return key;
  return `${q.chapter ? `${q.chapter} · ` : ''}第 ${q.no} 题`;
}

/** 章节清单（保持题库里的先后顺序，供筛选器用） */
function chapterListOf() {
  const out = [];
  for (const e of state.wb?.words || []) {
    const q = questionOf(e.word);
    if (q && q.chapter && !out.includes(q.chapter)) out.push(q.chapter);
  }
  return out;
}

/** 某本导入书是否有原生章节（设置页按书判断是否显示「每批次」输入框） */
function hasNativeChaptersForBook(b) {
  if (b.kind !== 'quiz') return false;
  const doc = importedCache.get(b.id);
  return !!(doc && Array.isArray(doc.questions) && doc.questions.some((q) => !!q.chapter));
}

/**
 * 「刷题」板块的章节清单（2.1.4）：原生章节优先，无章节的书按每批次题数虚拟分章。
 * 例如 223 题、每批次 20 ⇒ 12 章（前 11 章各 20，末章 3）。
 * 返回 [{ key, label, keys }]，keys 保持书内原顺序。
 */
function practiceChaptersOf() {
  const all = (state.wb?.words || []).map((w) => w.word);
  if (chapterListOf().length > 0) {
    const map = new Map();
    for (const k of all) {
      const ch = questionOf(k)?.chapter;
      if (!ch) continue;
      if (!map.has(ch)) map.set(ch, []);
      map.get(ch).push(k);
    }
    return [...map.entries()].map(([ch, keys]) => ({ key: ch, label: ch, keys }));
  }
  const size = batchSizeOf(state.wbId);
  const out = [];
  for (let i = 0; i < all.length; i += size) {
    const n = out.length + 1;
    out.push({ key: `__part_${n}`, label: `第 ${n} 章`, keys: all.slice(i, i + size) });
  }
  return out;
}

/** 刷题章节对应的键列表；key === '' 表示全书 */
function chapterKeysOf(key) {
  const all = (state.wb?.words || []).map((w) => w.word);
  if (!key) return all;
  const ch = practiceChaptersOf().find((c) => c.key === key);
  return ch ? ch.keys.slice() : all;
}

/**
 * 当前可抽取的键（题库支持按章节筛）。
 * 词库与「全部章节」时就是全库；题库筛了章节就只返回那一章的题。
 */
function scopedWords() {
  const all = (state.wb?.words || []).map((w) => w.word);
  if (!isQuizBook() || !state.chapterFilter) return all;
  return all.filter((k) => questionOf(k)?.chapter === state.chapterFilter);
}

/** scopedWords 的条目版（统计/预测这些循环要拿整条记录，不只要键） */
function scopedEntries() {
  const keys = new Set(scopedWords());
  return (state.wb?.words || []).filter((e) => keys.has(e.word));
}

/**
 * 章节筛选条：题库书与「刷题」板块显示；切换后由调用方重建队列。
 * 刷题模式下无原生章节的书按每批次题数虚拟分章（见 practiceChaptersOf）。
 */
function updateChapterBar() {
  const bar = $('chapterBar');
  if (!bar) return;
  const practice = boardOf(state.mode) === 'practice';
  if (!state.wb) { bar.hidden = true; return; }
  bar.hidden = !(practice || isQuizBook());
  if (bar.hidden) return;
  const sel = $('chapterSel');
  const opt = (v, label) => `<option value="${escapeHtml(v)}">${escapeHtml(label)}</option>`;
  if (practice) {
    const chapters = practiceChaptersOf();
    const u = unitOf();
    sel.innerHTML = opt('', `全部章节（${state.wb.words.length} ${u}）`) +
      chapters.map((c) => opt(c.key, `${c.label}（${c.keys.length} ${u}）`)).join('');
    if (state.chapterFilter && !chapters.some((c) => c.key === state.chapterFilter)) {
      state.chapterFilter = chapters[0]?.key || '';
    }
    sel.value = state.chapterFilter;
    return;
  }
  const counts = new Map();
  for (const e of state.wb.words) {
    const ch = questionOf(e.word)?.chapter || '';
    counts.set(ch, (counts.get(ch) || 0) + 1);
  }
  sel.innerHTML = opt('', `全部章节（${state.wb.words.length} 题）`) +
    chapterListOf().map((c) => opt(c, `${c}（${counts.get(c) || 0} 题）`)).join('');
  sel.value = state.chapterFilter;
}

/** 学习辅助条的文案跟着书类型走（题库里"过词"说不通） */
function syncLearnBarLabels() {
  const quiz = isQuizBook();
  const set = (sub, html) => {
    const el = document.querySelector(`[data-submode="${sub}"]`);
    if (el) el.innerHTML = html;
  };
  set('flash', quiz ? '快速过题<small>不计成绩</small>' : '快速过词<small>不计成绩</small>');
  set('browse', quiz ? '乱序浏览<small>标记错题</small>' : '乱序浏览<small>标记错词</small>');
  set('new', quiz ? '回到学新题<small>主线</small>' : '回到学新词<small>主线</small>');
}

/**
 * 题库模式下的静态文案跟着书类型走：index.html 里写死的「词」在题库里说不通。
 * 朗读与词性徽记是词库专属（题库没有读音、没有词性），直接隐藏两行设置。
 * 切书与每次进入设置页都会调用，保证来回切换不残留上一本书的措辞。
 */
function syncQuizCopy() {
  const quiz = isQuizBook();
  const bad = $('goFlashBadLabel');
  if (bad) bad.textContent = quiz ? '不会' : '不认识';
  const rowSpeak = $('rowSpeak');
  if (rowSpeak) rowSpeak.hidden = quiz;
  const rowPos = $('rowPos');
  if (rowPos) rowPos.hidden = quiz;
  const rmBtn = $('resetMistakes');
  if (rmBtn) rmBtn.textContent = quiz ? '清空错题本' : '清空错词本';
  const rmAck = $('ackResetMistakesLabel');
  if (rmAck && rmAck.lastChild) rmAck.lastChild.textContent = quiz
    ? '我确认清空错题本（不可撤销）' : '我确认清空错词本（不可撤销）';
  const rmHint = $('resetMistakesHint');
  if (rmHint) rmHint.textContent = quiz
    ? '只清「答错过的题」清单；卡片、统计、设置都不动'
    : '只清「答错过的词」清单；卡片、统计、设置都不动';
  const rbHint = $('resetBtnHint');
  if (rbHint) rbHint.innerHTML = quiz
    ? '清掉<b>当前题库</b>的卡片与统计；<b>你的设置与其他词库 / 题库不受影响</b>（不可撤销）'
    : '清掉<b>当前词库</b>的卡片与统计；<b>你的设置与其他词库不受影响</b>（不可撤销）';
}

/* ---------------- 队列 ---------------- */
/**
 * 抽取池 = **有卡就算**（含「学习中」）。
 *
 * ⚠️ 2026-12-02 修正：旧实现排除了 `s === LEARNING`，而答错就会把卡打进 LEARNING
 * （`schedule(word, 0)`）—— 结果是"错得最多的题"永远进不了池子，
 * 用户看到的抽取结果和统计页「最该复习」完全对不上（当场被指出）。
 * 「学习中」只在**同一轮**里需要防重复抽，那由 `state.requeued` 管；跨轮没有理由排除。
 */
function drawPool(pool) {
  return pool.filter((w) => !!getCard(w));
}

function buildQueue(opts = {}) {
  const today = localDayNum();
  const st = progress.settings;
  const all = scopedWords();
  const pool = opts.onlyMistakes
    ? all.filter((w) => progress.mistakes.includes(w))
    : all;

  const learning = [], review = [], fresh = [];
  for (const w of pool) {
    const c = getCard(w);
    if (!c) fresh.push(w);
    else if (c.s === STATE.LEARNING) learning.push(w);
    else if (c.d <= today) review.push(w);
  }

  const learnedToday = progress.days[todayKey()]?.n || 0;
  /*
   * 两个板块各只做自己的事（2026-10-30 拆板块时加的）：
   *   学习板块（opts.only === 'new'） → 只排新词（学习卡 + 紧跟的测验）
   *   测验板块（opts.only === 'review'）→ 只排复习题，一个学习卡都不出
   * 之前的默认行为是"两样混在一起"，那在学习板块里会让"我要学新词"变成
   * "先做一堆复习题才轮到一个新词"，与板块名字不符。
   * 不带 only 时保持混排（供"再来一批/再来一轮"等旧入口使用）。
   */
  const onlyNew = opts.only === 'new';
  const onlyReview = opts.only === 'review';

  const newBudget = opts.onlyMistakes ? fresh.length
    : (onlyReview ? 0 : Math.max(0, st.newPerDay - learnedToday));
  const reviewBudget = opts.onlyMistakes ? learning.length + review.length
    : (onlyNew ? 0 : st.drawCount);

  // ---- 一批一批来 ----
  // 每批固定 BATCH_SIZE 个新词，学完立刻就地考一遍，一批走完就停下看成绩。
  const batchNew = Math.min(BATCH_SIZE, newBudget);
  const chosenNew = shuffle(fresh).slice(0, batchNew);

  /*
   * 复习部分的两种来源（旧的降为可在设置里切换）：
   *   - 主线（默认）：从**已学过的词**里抽最生疏的 reviewBudget 个（= drawCount）
   *   - 旧模式：按到期日 d <= 今天 抽（经典 SRS 队列），条数同样封顶 drawCount
   * 两者都只决定"抽哪些"；具体题型仍由 pickType 决定。
   */
  let chosenReview;
  if (st.useDueQueue) {
    chosenReview = shuffle([...learning, ...review]).slice(0, reviewBudget);
  } else {
    // 池子 = 全部有卡的（含「学习中」）。2026-12-02 修正：旧版把「学习中」排除在外，
    // 而答错就会把卡打进「学习中」—— 等于"错得最多的题永远抽不到"。
    const candidates = drawPool(pool);
    // 「只刷错词」时不按熟练度挑，直接把错词全排上（否则"只刷错词"会被抽成随机子集）
    chosenReview = opts.onlyMistakes
      ? [...learning, ...review].slice(0, reviewBudget)
      : weakestFirst(candidates, Math.min(reviewBudget, candidates.length), today);
  }

  const q = [];
  let a = 0, b = 0;
  while (a < chosenReview.length || b < chosenNew.length) {
    // 每轮：至多 3 道复习题 + 1 组「学 + 立刻考」
    for (let k = 0; k < 3 && a < chosenReview.length; k++) {
      const w = chosenReview[a++];
      q.push({ word: w, kind: 'quiz', type: pickType(getCard(w)) });
    }
    if (b < chosenNew.length) {
      const w = chosenNew[b++];
      // ⭐ 学必有考：新词的学习卡后面**在排队阶段就直接跟着它自己的测验**。
      //    原来只在 confirmLearn 里临时 splice 插入，导致"计划队列"快照里全是学习卡，
      //    既没法验证，也让"学完一批要考一批"的节奏不可见。
      q.push({ word: w, kind: 'learn' });
      q.push({ word: w, kind: 'quiz', type: pickType(getCard(w)), afterLearn: true });
    }
  }
  /*
   * ⚠️ 只有**排了新词**的那次组队才有资格定义"本批"。
   *
   * 拆板块后（2026-10-30）踩过：切到测验板块也会调 buildQueue({only:'review'})，
   * 那时 chosenNew 恒为空 —— 若无条件赋值，会把刚学的那一批**抹成空**
   * （batch 归零、batchWords 清空），于是「测验这一批」永远提示
   * "这一批还没有学过的词"。这是跨板块的状态丢失，必须靠条件赋值避免。
   */
  if (chosenNew.length) {
    state.batch = { size: batchNew, index: 0 };
    state.batchWords = chosenNew.slice();   // 本批新词（学完可就地整批测验）
    state.batchMode = null;
  }

  state.queue = q;
  state.idx = 0;
  state.sessionWrong = new Set();
  state.requeued = new Map();
  state.stats = { ok: 0, bad: 0 };
  state.done = false;
  return { ...summarizePool(pool), q };
}

/**
 * 把界面切到「测验」视图，但**不重建队列**。
 *
 * 为什么要单独有这个函数：setMode('quiz') 会调用 buildQueue() 重新组队 ——
 * 对"把刚学的这一批再过一遍"和"抽最生疏的 N 个"来说，那会把刚精心抽好的队列**直接冲掉**
 * （实测：batchMode 被重置成 null、队列变回普通队列，入口看起来"点了没反应"）。
 */
function enterQuizView(queue, batchMode) {
  state.mode = 'quiz';
  state.queue = queue;
  state.idx = 0;
  state.sessionWrong = new Set();
  state.requeued = new Map();
  state.stats = { ok: 0, bad: 0 };
  state.done = false;
  state.batchMode = batchMode;
  for (const b of document.querySelectorAll('.mode-btn')) {
    b.setAttribute('aria-selected', String(b.dataset.mode === 'quiz'));
  }
  $('stage').hidden = false;
  $('panel').hidden = true;
  $('done').hidden = true;
  $('card').hidden = false;
  $('grades').hidden = false;
  $('kbdHint').hidden = false;
  renderCard();
}

/**
 * 「把刚学的这一批再过一遍」。
 *
 * 为什么单独有这个入口：用户要的是"看一遍新词后可以**立马**过一遍新词" ——
 * 这是一个**主动动作**，不该混在自动排队里。它只考本批学过的词，
 * 且不管熟练度（刚学完，抽全部才是"过一遍"）。
 *
 * 入口只在**学习板块「这一轮做完」的结算页**出现：那里语境明确（刚学完这一批），
 * 放到测验板块会变成第二个入口，和"抽最生疏的 N 个"抢同一个位置、数字还对不上
 * （2026-12-02 用户就是被这两个数字搞糊涂的，测验板块因此只保留一个入口）。
 */
function quizCurrentBatch() {
  const words = (state.batchWords || []).filter((w) => getCard(w));
  if (!words.length) { toast(`这一批还没有学过的${unitOf()}`); return; }
  const queue = shuffle(words).map((w) => ({
    word: w, kind: 'quiz', type: pickType(getCard(w)),
  }));
  enterQuizView(queue, 'batchQuiz');
  toast(`把刚学的 ${queue.length} 个${unitOf()}再过一遍`);
}

/**
 * 「抽最该复习的 N 个」：测验板块的主线那一轮题。
 *
 * N = 设置里的「每轮抽取数量」（`drawCount`，默认 20）；池子 = 全部有卡的（含「学习中」）。
 * 顺序 = 由生到熟（当前熟练度低的在前），屏幕上第 1 张就是当前最该复习的那道。
 *
 * 2026-12-02 用它替换了旧的「按熟练度加权随机抽一轮」：
 * 旧机制每轮抽到的集合随机，用户看到 55 / 10 两个数字反推不出规则，
 * 新旧两套口径同时存在也没法用一句话解释清楚。
 */
function quizWeakest() {
  const all = scopedWords();
  const candidates = drawPool(all);
  if (!candidates.length) { toast('还没有学过的' + unitOf()); return; }
  const n = Math.min(progress.settings.drawCount, candidates.length);
  const picked = weakestFirst(candidates, n);
  const queue = picked.map((w) => ({ word: w, kind: 'quiz', type: pickType(getCard(w)) }));
  enterQuizView(queue, 'draw');
  toast(`抽了最该复习的 ${picked.length} 个${unitOf()}`);
}

/**
 * 「随机抽 N 个」（2026-12-02 用户要求）：同样的池子、同样的 N，**不看熟练度**，
 * 纯洗牌。用途是"不想按顺序刷、随手过一遍"，与「最该复习」互补。
 *
 * 为什么不复用 `weakestFirst` 再打乱：那样抽到的集合仍由熟练度决定，
 * 只是顺序变了 —— 用户要的是集合也随机。这里直接 `shuffle` 后取前 N。
 */
function quizRandom() {
  const candidates = drawPool(scopedWords());
  if (!candidates.length) { toast('还没有学过的' + unitOf()); return; }
  const n = Math.min(progress.settings.drawCount, candidates.length);
  const picked = shuffle(candidates).slice(0, n);
  const queue = picked.map((w) => ({ word: w, kind: 'quiz', type: pickType(getCard(w)) }));
  enterQuizView(queue, 'random');
  toast(`随机抽了 ${picked.length} 个${unitOf()}`);
}

function summarizePool(pool) {
  const today = localDayNum();
  let fresh = 0, learning = 0, review = 0;
  for (const w of pool) {
    const c = getCard(w);
    if (!c) fresh++;
    else if (c.s === STATE.LEARNING) learning++;
    else if (c.d <= today) review++;
  }
  return { fresh, learning, review };
}

/* ---------------- 渲染 ---------------- */
function currentItem() {
  if (state.mode === 'browse') {
    const w = state.browse.order[state.browse.i];
    return w ? { word: w, kind: 'browse' } : null;
  }
  return state.queue[state.idx] || null;
}

function setTypeBadge(text, cls) {
  const el = $('typeBadge');
  el.textContent = text;
  el.className = `type-badge ${cls || ''}`;
}

function renderCard() {
  const item = currentItem();
  const card = $('card');
  if (!item) { showDone(); return; }
  $('done').hidden = true;
  card.hidden = false;

  clearTimeout(state.autoTimer);
  const meta = state.byWord.get(item.word) || { word: item.word, def: '', pos: [], page: null };
  const rec = getCard(item.word);

  // 每张卡都重置一次可见块
  const isLearn = item.kind === 'learn';
  const isBrowse = item.kind === 'browse';
  const isFlash = state.mode === 'flash';
  state.phase = isLearn ? 'learn' : 'asking';
  state.question = null;
  state.picked = null;
  state.grade = null;
  state.flashRevealed = false;

  // 题库：卡面是题干（可能很长，给 .q-stem 降字号并允许折行）
  const quizQ = isQuizBook() ? questionOf(item.word) : null;
  // 每张卡摊开就重抽一次选项顺序：同一题隔天 / 重排 / 切章回来都会重新打乱。
  // 只影响屏幕上那一份（makeQuizView 不回写 qById），判分仍按内容。
  state.quizView = quizQ ? makeQuizView(quizQ) : null;
  $('word').textContent = quizQ ? quizQ.stem : meta.word;
  $('word').classList.toggle('q-stem', !!quizQ);
  $('speakBtn').hidden = !!quizQ;      // 题库没有读音，别留一个点了只会念出题号的喇叭
  const w = $('word');
  w.style.animation = 'none'; void w.offsetWidth; w.style.animation = '';
  $('promptCn').hidden = true;
  $('learnNote').hidden = true;
  $('options').hidden = true;
  $('options').innerHTML = '';
  $('spellBox').hidden = true;
  $('dunnoRow').hidden = true;
  $('feedback').hidden = true;
  $('feedback').className = 'feedback';
  $('fbNote').innerHTML = '';
  $('fbHold').innerHTML = '';
  $('lnTip').hidden = true;
  $('fbTip').hidden = true;
  $('spellInput').value = '';
  $('spellInput').disabled = false;
  $('spellInput').className = '';
  $('spellSubmit').disabled = false;
  $('goNext').hidden = true;
  // ⚠️ 必须重置：学完一张后「记住了，开始学」按钮会留在屏幕上，
  //    下一张若是测验题，底部就会残留一个不该有的按钮（实测截图暴露）。
  $('goLearn').hidden = true;
  $('goFlashBad').hidden = true;
  $('goFlashMeh').hidden = true;
  $('goFlashGood').hidden = true;

  const badges = $('posBadges');
  badges.innerHTML = '';
  if (quizQ) {
    // 题库没有词性；卡片上要能看出这题属于哪一章、什么题型
    for (const txt of [quizQ.chapter || '未分章', QT_LABEL[quizQ.type] || '选择题']) {
      const s = document.createElement('span');
      s.className = 'pos-badge';
      s.textContent = txt;
      badges.appendChild(s);
    }
  } else if (progress.settings.showPos) {
    for (const p of meta.pos || []) {
      const s = document.createElement('span');
      s.className = 'pos-badge'; s.textContent = p;
      badges.appendChild(s);
    }
  }

  setStateLabel(rec, isLearn);
  $('cardPage').textContent = quizQ
    ? `${quizQ.chapter ? `${quizQ.chapter} · ` : ''}第 ${quizQ.no} 题`
    : (meta.page ? `原书 p.${meta.page}` : '');
  $('cardReps').textContent = rec
    ? `答过 ${rec.a || 0} 次 · 对 ${rec.c || 0} · 连对 ${rec.k || 0}${isMastered(rec) ? ' · 已记住' : ''}`
    : '首次接触';

  // 源书词性标错 / 漏收义项时，明确告诉你「应用与书不一致」，并给出书本原文
  const fixEl = $('fixNote');
  if (meta.entry_fix) {
    fixEl.hidden = false;
    fixEl.innerHTML = `⚠ 本条已修正：原书写作「${escapeHtml(meta.source_def || '')}」` +
      `${(meta.source_pos || []).length ? `（词性 ${escapeHtml((meta.source_pos || []).join('/'))}）` : ''}` +
      ` —— 词性或常用义项不全，这里已补齐。`;
  } else {
    fixEl.hidden = true;
  }

  if (isLearn) {
    // ---- 首次见面：只教不考 ----
    setTypeBadge(quizQ ? '新题 · 先看一遍' : '新词 · 先看一遍', 't-learn');
    $('learnNote').hidden = false;
    $('learnNote').dataset.hidden = '0';
    $('lnTitle').textContent = quizQ ? '这道题的正确答案' : '这是新词，先看一遍';
    $('lnDef').textContent = quizQ ? answerTextOfView(state.quizView) : (meta.def || '（此条无释义）');
    $('lnSub').innerHTML = quizQ
      ? '看完点「记住了，开始学」—— 它明天才会作为测验题出现。<br>' +
        '第一次见面只教不考：还没见过题干就让你 4 选 1，测不出东西。'
      : '看完点「记住了，开始学」—— 明天它才会作为测验题出现。<br>' +
        '从没见过的词让你 4 选 1 是纯蒙，测不出东西，所以第一次只教不考。';
    // 题库：把选项也摊开（干扰项本身就是知识，先看一眼再考）
    if (quizQ) renderQuizOptions(state.quizView, 'review');
    fillTip('ln', item.word);
    $('goLearn').hidden = false;
    if (progress.settings.autoSpeak && !quizQ) speak(meta.word);
  } else if (isFlash || isBrowse) {
    // ---- 过词 / 浏览：自评，不计成绩 ----
    setTypeBadge(isFlash ? '快速过题 · 不计成绩' : '乱序浏览', 't-flash');
    $('learnNote').hidden = false;
    $('learnNote').dataset.hidden = '1';
    $('lnTitle').textContent = quizQ ? '答案（按空格揭示）' : '释义（按空格揭示）';
    $('lnDef').textContent = quizQ ? answerTextOfView(state.quizView) : (meta.def || '（此条无释义）');
    if (quizQ) renderQuizOptions(state.quizView, 'review');
    $('lnSub').textContent = isFlash
      ? `过题模式只标记错题，不改排期、不进成绩单。想真正验证记住了没有，请用「测验」。`
      : `浏览模式只用来过一遍${unitOf()}表，标记的错题会进错题本。`;
    fillTip('ln', item.word);
    if (isFlash) {
      $('goFlashBad').hidden = false;
      $('goFlashMeh').hidden = false;
      $('goFlashGood').hidden = false;
    }
    updateBrowseMark();
  } else if (quizQ) {
    // ---- 题库测验：选项来自本次呈现的视图（已打乱 + 重标字母），不由设置决定题型 ----
    const view = state.quizView;
    const q = {
      type: quizQ.type, word: item.word, entry: meta, q: quizQ,
      options: view.options.map((o) => o.t),
      answerKeys: view.answer.slice(),          // 显示字母
      answerIndex: quizQ.type === 'single' ? view.options.findIndex((o) => o.k === view.answer[0]) : -1,
    };
    state.question = q;
    state.questionStart = performance.now();
    state.picks = [];
    const compact = window.matchMedia('(max-width: 720px)').matches;
    setTypeBadge(compact ? QT_LABEL[q.type] : `${QT_LABEL[q.type]} · ${QT_DESC[q.type]}`, `t-${q.type}`);
    renderQuizOptions(state.quizView, 'ask');
    $('dunnoRow').hidden = false;
  } else {
    // ---- 词库测验：客观判分 ----
    const q = buildQuestion(item.word, item.type || 'en2cn');
    state.question = q;
    state.questionStart = performance.now();
    // 手机上只留题型名（「中 → 英」）；完整说明太长会把这一行挤爆，
    // 具体怎么答题下面 #hint 里已经写了（2026-10-30 真机截图发现徽记被切掉）。
    const compact = window.matchMedia('(max-width: 720px)').matches;
    setTypeBadge(compact ? QT_LABEL[q.type] : `${QT_LABEL[q.type]} · ${QT_DESC[q.type]}`, `t-${q.type}`);
    if (q.type === 'en2cn') {
      renderOptions(q);
    } else if (q.type === 'cn2en') {
      $('word').hidden = true;
      $('promptCn').hidden = false;
      // 释义本身已含词性（`n.调皮，捣蛋`），不再重复挂词性徽记
      $('promptCn').textContent = meta.def;
      renderOptions(q);
    } else {
      $('word').hidden = true;
      $('promptCn').hidden = false;
      $('promptCn').textContent = meta.def;
      $('spellBox').hidden = false;
      setTimeout(() => $('spellInput').focus(), 60);
    }
    // 「我不会」：不让你被迫瞎蒙（三种题型共用这一个入口）
    $('dunnoRow').hidden = false;
  }
  // 词库：只有「英→中」把英文词当题干，其余两种由中文释义当题干；
  // 题库：题干永远在 #word 里，选项题不能把它藏起来。
  $('word').hidden = !quizQ && !!(state.question && state.question.type !== 'en2cn');

  // 底部按钮
  $('grades').hidden = false;
  if (isFlash || isBrowse) {
    $('grades').classList.remove('locked');
  } else {
    $('goNext').hidden = true;
  }
  syncGradesSolo();
  $('browseNav').hidden = !isBrowse;
  // 卡片上方的「第 N 张 · 本批 x/20」—— 批次进度放这里，别挤在竖条旁
  // ⚠️ 手机上这一行还要放题型徽记和状态，全放长文本会把它们挤成竖排
  //    （2026-10-30 真机截图发现）。所以窄屏时只留「N/total」的紧凑形式。
  const b = state.batch;
  const short = window.matchMedia('(max-width: 720px)').matches;
  $('cardIndex').textContent = state.mode === 'browse'
    ? `第 ${state.browse.i + 1} 张`
    : (b && b.size > 0
        ? (short
            ? `本批 ${Math.min(b.index, b.size)}/${b.size}`
            : `第 ${state.idx + 1} 张 · 本批 ${Math.min(b.index, b.size)}/${b.size} 个新${unitOf()}`)
        : `第 ${state.idx + 1} 张`);
  $('hint').textContent = hintText(item);
  $('kbdHint').innerHTML = kbdHintHtml(item);
  updateChapterBar();
  updateRail();
  updateCounters();
}

function setStateLabel(rec, isLearn) {
  const el = $('cardState');
  // 学习卡的题型徽记已经写着「新词 · 先看一遍」，这里不再重复
  if (isLearn) { el.textContent = ''; el.className = 'card-state'; return; }
  const c = rec;
  if (isMastered(c)) { el.textContent = '已记住'; el.className = 'card-state st-rev'; return; }
  const s = c ? c.s : STATE.NEW;
  el.textContent = c && c.s === STATE.REVIEW && c.i >= 21 ? '复习中 · 长间隔'
    : c && c.s === STATE.REVIEW ? `复习中 · ${c.i}天`
    : (isQuizBook() && s === STATE.NEW ? '新题' : STATE_LABEL[s]);
  el.className = `card-state ${STATE_CLASS[s]}`;
}

/** 快捷键提示随模式与阶段变化，避免显示当前按了没用的键 */
function kbdHintHtml(item) {
  if (!item) return '';
  const quiz = isQuizBook();
  if (item.kind === 'learn') {
    return `<kbd>空格</kbd> 记住了，开始学${quiz ? '' : ' · <kbd>S</kbd> 朗读'}`;
  }
  if (state.mode === 'flash') {
    return state.flashRevealed
      ? `<kbd>1</kbd> 不认识 · <kbd>2</kbd> 模糊 · <kbd>3</kbd> 认识${quiz ? '' : ' · <kbd>S</kbd> 朗读'}`
      : `<kbd>空格</kbd> 揭示${quiz ? '答案' : '释义'}${quiz ? '' : ' · <kbd>S</kbd> 朗读'}`;
  }
  if (state.mode === 'browse') {
    return `<kbd>空格</kbd> 显示${quiz ? '答案' : '释义'} · <kbd>←</kbd> <kbd>→</kbd> 翻页${quiz ? '' : ' · <kbd>S</kbd> 朗读'}`;
  }
  if (state.phase === 'answered') {
    return state.mode === 'practice'
      ? '<kbd>空格</kbd> 下一个（按章节遍历 · 不计成绩）'
      : `<kbd>空格</kbd> 下一个（答案会一直留着）${quiz ? '' : ' · <kbd>S</kbd> 再听一遍'}`;
  }
  const q = state.question;
  if (!q) return '';
  if (q.q) {
    return q.type === 'multi'
      ? '<kbd>1</kbd>~<kbd>4</kbd> 或 <kbd>A</kbd>~<kbd>D</kbd> 勾选 · <kbd>Enter</kbd> / <kbd>空格</kbd> 提交 · <kbd>0</kbd> 我不会'
      : '<kbd>1</kbd>~<kbd>4</kbd> 或 <kbd>A</kbd>~<kbd>D</kbd> 选答案 · <kbd>0</kbd> 我不会';
  }
  if (q.type === 'spell') return '打完按 <kbd>回车</kbd> 提交 · <kbd>0</kbd> 我不会 · <kbd>S</kbd> 朗读';
  return `<kbd>1</kbd>~<kbd>4</kbd> 或 <kbd>A</kbd>~<kbd>D</kbd> 选答案 · <kbd>0</kbd> 我不会 · <kbd>S</kbd> 朗读`;
}

function hintText(item) {
  const quiz = isQuizBook();
  if (item.kind === 'learn') {
    return quiz
      ? '看完点下面的按钮（或按空格）→ 明天它才会作为测验题出现'
      : '看完点下面的按钮（或按空格）→ 明天它才会作为测验题出现';
  }
  if (state.mode === 'flash') {
    return state.flashRevealed ? '自评一下（仅记错题，不计成绩）' : `空格 / 点按卡片  揭示${quiz ? '答案' : '释义'}`;
  }
  if (item.kind === 'browse') return state.flashRevealed ? '按 → 继续' : `空格 / 点按卡片  显示${quiz ? '答案' : '释义'}`;
  if (state.phase === 'answered') return state.mode === 'practice'
    ? '刷题不计成绩、不改排期 —— 看够了按空格继续'
    : '答案会停在这里，看够了再继续 —— 这一步本身就是记忆';
  const q = state.question;
  if (!q) return '';
  if (q.q) {
    return q.type === 'multi'
      ? '选全所有正确选项，再按 Enter 或空格提交（也可以点「提交」）—— 漏选、多选都算错；不会就按 0'
      : '选出唯一正确的选项（键盘 1~4）；不会就按 0';
  }
  if (q.type === 'spell') return '打出英文单词，回车提交；不会就按「我不会」';
  return `选出正确的${q.type === 'en2cn' ? '中文释义' : '英文单词'}（键盘 1~4）；不会就按 0`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/**
 * 渲染一条助记技巧。没有助记时整块隐藏（**不硬编** ——
 * 抽象词给一条生造的联想，比不给更糟）。
 */
function fillTip(prefix, word) {
  const box = $(`${prefix}Tip`);
  const t = state.tips.get(word);
  if (!t || !t.tip) { box.hidden = true; return false; }
  box.hidden = false;
  // 缺 certainty 的一律按 low 处理（宁可按"联想"示人，也不冒充确证）
  const cert = TIP_CERT[t.certainty] ? t.certainty : 'low';
  const kindEl = $(`${prefix}TipKind`);
  kindEl.textContent = `${TIP_KIND[t.kind] || '助记'} · ${TIP_CERT[cert]}`;
  kindEl.className = `tip-kind c-${cert}`;
  $(`${prefix}TipText`).textContent = t.tip;
  return true;
}

function renderOptions(q) {
  const box = $('options');
  box.hidden = false;
  box.innerHTML = '';
  const keys = ['A', 'B', 'C', 'D'];
  q.options.forEach((opt, i) => {
    const b = document.createElement('button');
    b.className = 'opt';
    b.dataset.i = String(i);
    b.innerHTML = `<span class="k">${keys[i]}</span><span class="t">${escapeHtml(opt)}</span>`;
    b.addEventListener('click', () => submitChoice(i));
    box.appendChild(b);
  });
}

/**
 * 题库选项（2.1.0 起；2.1.1 起每次呈现重排）。
 *
 * 入参是**本次呈现的视图**（makeQuizView 的产物），不是题目本体：
 * 选项已打乱、字母已按显示顺序重标，`answer` 也是显示字母。
 *
 * mode:
 *   'ask'    可点。单选点一下即判；多选是「勾选 → 提交」，因为多选的答案
 *            是一组集合，不能拿"最后一个点选"当答案。
 *   'review' 只读（学习卡 / 过题）。直接标出正确项，不再判分。
 *
 * 字母只看视图的 k（A–H）；源字母放 data-src，只用于排查，判分与文案都不用它。
 */
function renderQuizOptions(view, mode) {
  const box = $('options');
  if (!view) { box.hidden = true; box.innerHTML = ''; return; }
  box.hidden = false;
  box.innerHTML = '';
  box.classList.add('q-opts');
  const picking = mode === 'ask';
  view.options.forEach((o) => {
    const b = document.createElement('button');
    b.className = 'opt';
    b.dataset.key = o.k;
    b.dataset.src = o.src;
    b.innerHTML = `<span class="k">${escapeHtml(o.k)}</span><span class="t">${escapeHtml(o.t)}</span>`;
    const isAns = (view.answer || []).includes(o.k);
    if (!picking) {
      b.disabled = true;
      b.classList.add(isAns ? 'correct' : 'dim');
    } else {
      b.addEventListener('click', () => {
        if (state.phase !== 'asking') return;
        if (view.type === 'multi') togglePick(o.k);
        else submitChoiceKey(o.k);
      });
    }
    box.appendChild(b);
  });
  if (picking && view.type === 'multi') {
    const row = document.createElement('div');
    row.className = 'mcq-submit';
    row.innerHTML = '<button class="btn primary" id="mcqSubmit">提交</button>' +
      '<span class="muted small" id="mcqCount">已选 0 项</span>';
    box.appendChild(row);
    $('mcqSubmit').addEventListener('click', submitPicks);
    syncPickCount();
  }
}

/** 多选题：点一下 = 勾上/取消，而不是立刻判分 */
function togglePick(key) {
  const i = state.picks.indexOf(key);
  if (i >= 0) state.picks.splice(i, 1);
  else state.picks.push(key);
  for (const el of document.querySelectorAll('.opt[data-key]')) {
    el.classList.toggle('picked', state.picks.includes(el.dataset.key));
    el.setAttribute('aria-pressed', String(state.picks.includes(el.dataset.key)));
  }
  syncPickCount();
}

function syncPickCount() {
  const n = state.picks.length;
  $('mcqCount').textContent = `已选 ${n} 项 · 选全所有正确选项才算对`;
  $('mcqSubmit').disabled = n === 0;
}

/** 单选题：点即判 */
function submitChoiceKey(key) {
  if (state.phase !== 'asking' || !state.question || !state.question.q) return;
  const ok = state.question.answerKeys.length === 1 && state.question.answerKeys[0] === key;
  submitAnswer(ok, { pickedKeys: [key] });
}

/** 多选题：集合相等才算对（漏选、多选都算错） */
function submitPicks() {
  if (state.phase !== 'asking' || !state.question || !state.question.q) return;
  const picks = state.picks.slice().sort();
  const ans = state.question.answerKeys.slice().sort();
  const ok = picks.length === ans.length && picks.every((k, i) => k === ans[i]);
  submitAnswer(ok, { pickedKeys: picks });
}

function updateBrowseMark() {
  const item = currentItem();
  const btn = document.querySelector('.bnav-mark');
  if (!btn || !item) return;
  const marked = progress.mistakes.includes(item.word);
  btn.classList.toggle('on', marked);
  btn.textContent = marked
    ? (isQuizBook() ? '已在错题本' : '已在错词本')
    : (isQuizBook() ? '标记「不会」' : '标记「不认识」');
}

function updateRail() {
  const total = state.mode === 'browse' ? state.browse.order.length : state.queue.length;
  const pos = state.mode === 'browse' ? state.browse.i + 1 : state.idx + 1;
  $('railFill').style.height = total ? `${Math.min(100, (pos / total) * 100)}%` : '0';
  // ⚠️ 这里只放「第几张/共几张」—— 竖条旁边太窄，批次进度改放卡片上方的 cardIndex。
  $('railLabel').textContent = `${pos}/${total}`;
}

function countAll() {
  const today = localDayNum();
  let fresh = 0, learning = 0, due = 0, mastered = 0, asked = 0;
  for (const w of scopedEntries()) {
    const c = getCard(w.word);
    if (!c || (!c.a && c.s === STATE.NEW)) { fresh++; continue; }
    if (c.a) asked++;
    if (c.s === STATE.LEARNING) learning++;
    else if (c.d <= today) due++;
    if (isMastered(c)) mastered++;
  }
  return { fresh, learning, due, mastered, asked, total: scopedWords().length };
}

function updateCounters() {
  const s = countAll();
  const d = progress.days[todayKey()] || { n: 0, ok: 0, bad: 0 };
  // 顶栏标签跟着书类型走：题库里「待学新词」说不通
  const newLabel = isQuizBook() ? '待学新题' : '待学新词';
  const lab = $('ctrNew')?.previousElementSibling;
  if (lab && lab.textContent !== newLabel) lab.textContent = newLabel;
  setCtr('ctrDue', s.due + s.learning);
  setCtr('ctrNew', s.fresh);
  setCtr('ctrToday', (d.ok || 0) + (d.bad || 0));
  setCtr('ctrKnown', s.mastered);
}
function setCtr(id, v) {
  const el = $(id);
  if (el.textContent === String(v)) return;
  el.textContent = String(v);
  el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop');
}

function showStamp(cls, label) {
  const el = $('stamp');
  $('stampText').textContent = label;
  el.className = `stamp ${cls}`;
  void el.offsetWidth;
  el.classList.add('show');
}

/* ---------------- 作答 ---------------- */
function submitChoice(i) {
  if (state.phase !== 'asking' || !state.question) return;
  const q = state.question;
  if (q.type === 'spell' || q.q) return;      // 题库走 submitChoiceKey / submitPicks
  submitAnswer(i === q.answerIndex, { pickedIndex: i });
}

function submitSpell() {
  if (state.phase !== 'asking' || !state.question || state.question.type !== 'spell') return;
  const typed = $('spellInput').value;
  if (!typed.trim()) return;
  const forms = spellForms(state.question.word);
  const ok = forms.includes(normTyped(typed));
  submitAnswer(ok, { typed });
}

function submitDunno() {
  if (state.phase !== 'asking' || !state.question) return;
  // 「我不会」按答错处理：它是最诚实的信号，不该被当成蒙对的机会
  const typed = state.question.type === 'spell' ? ($('spellInput').value || '') : '';
  submitAnswer(false, { typed, dunno: true });
}

/** 判定 + 落盘 + 反馈 */
function submitAnswer(correct, extra = {}) {
  const item = currentItem();
  if (!item || !state.question) return;
  const q = state.question;
  const elapsed = performance.now() - state.questionStart;
  // 「刷题」板块：纯遍历练习，只核对答案，不写卡片/排期/成绩单/错题本
  const practice = state.mode === 'practice';

  const grade = gradeOf(correct, q.type, item.word, elapsed);
  state.grade = grade;
  state.picked = extra.pickedIndex ?? extra.typed ?? null;
  state.phase = 'answered';

  if (practice) {
    if (correct) state.stats.ok++; else state.stats.bad++;
  } else {
    recordAnswer(item.word, q.type, correct, grade, elapsed);
    schedule(item.word, grade);
    // 熟练度主线：与 schedule() 分开维护 —— 前者管"现在还记得多少"（决定谁最生疏、被优先抽中），
    // 后者管"什么时候再问"（旧到期队列用，可选）。
    updateProficiency(getCard(item.word), grade);
    bumpDay(correct ? 'ok' : 'bad');
    if (!correct) {
      state.sessionWrong.add(item.word);
      state.stats.bad++;
    } else {
      state.stats.ok++;
    }
    flushProgress();
  }

  if (correct) showStamp(practice ? 'g2' : (grade === 1 ? 'g1' : 'g2'), practice ? '对' : (grade === 1 ? '慢' : '对'));
  else showStamp('g0', '错');

  renderFeedback(q, correct, grade, extra);

  // 答错 → 本轮稍后再来（最多 2 次，防死循环）；刷题遍历一遍到底，不重排
  if (!practice && !correct) {
    const times = state.requeued.get(item.word) || 0;
    if (times < 2) {
      state.requeued.set(item.word, times + 1);
      const at = Math.min(state.queue.length, state.idx + 1 + 6);
      state.queue.splice(at, 0, { word: item.word, kind: 'quiz', type: pickType(getCard(item.word)) });
    }
  }

  // 判定完先朗读一遍（答对答错都读）——「让我记一下」的一半是「让我听一遍」
  if (!practice && correct && progress.settings.autoSpeak) speak(q.entry.word);

  showNextControls();
  $('kbdHint').innerHTML = kbdHintHtml(item);
  if (!practice) updateCounters();

  // ⚠️ 这里刻意**不**自动翻页：刷词的意义在于答案停在眼前那几秒。
  // 刷题同样停住等空格；记忆停顿只属于计入成绩的测验路径。
  if (practice) {
    $('fbHold').innerHTML = `不计成绩 · 看够了按 <kbd>空格</kbd> 继续`;
  } else if (correct && progress.settings.memorizeMs > 0) {
    const secs = Math.round(progress.settings.memorizeMs / 1000);
    $('fbHold').innerHTML = `<span class="dot"></span> ${secs} 秒后自动继续 · 想多看一会儿就按 <kbd>空格</kbd> 立刻走`;
    const token = ++state.advanceToken;
    state.autoTimer = setTimeout(() => { if (token === state.advanceToken) advance(); }, progress.settings.memorizeMs);
  } else if (correct) {
    $('fbHold').innerHTML = `<span class="dot"></span> 看够了按 <kbd>空格</kbd> 继续 —— 停留时间由你定`;
  } else {
    $('fbHold').innerHTML = `看清正确答案再按 <kbd>空格</kbd> —— 这${unitOf()}本轮还会再问你一次`;
  }
}

/**
 * 底部推进按钮的「独占」态（2026-11-02 用户报告：手机上「下一个」「记住了，开始学」
 * 只有 ~104px 宽，难以触控）。
 *
 * 恰好一个可见按钮时给 #grades 挂 solo 类 —— 窄屏断点里按钮撑满卡片宽度
 * （styles.css 对应注释）。为什么用 JS 而不是纯 CSS：hidden 兄弟节点仍占
 * DOM，`:only-child` 之类的选择器判断不了"可见数"。
 * 过词模式的三档（不认识/模糊/认识）是一组，不算独占，不参与。
 * 每次显隐变化后都要调一次（renderCard 的底部按钮块 / showNextControls）。
 */
function syncGradesSolo() {
  const visible = ['goLearn', 'goNext', 'goFlashBad', 'goFlashMeh', 'goFlashGood']
    .filter((id) => !$(id).hidden).length;
  $('grades').classList.toggle('solo', visible === 1);
}

/** 判定后显示「下一个」，并收起作答控件 */
function showNextControls() {
  $('goNext').hidden = false;
  $('goLearn').hidden = true;
  $('dunnoRow').hidden = true;
  syncGradesSolo();
}

function renderFeedback(q, correct, grade, extra) {
  const fb = $('feedback');
  const practice = state.mode === 'practice';
  fb.hidden = false;
  fb.className = `feedback ${correct ? (!practice && grade === 1 ? 'meh' : 'ok') : 'no'}`;

  const entry = q.entry;
  if (extra.dunno) {
    $('fbVerdict').textContent = '标了「我不会」';
  } else {
    $('fbVerdict').textContent = correct
      ? (!practice && grade === 1 ? '答对了，但只能算「模糊」' : '答对了')
      : '答错了';
  }

  // 题库：答案行是「选项字母 + 原文」，不再是单词 + 释义
  if (q.q) { renderQuizFeedback(q, correct, grade, extra); return; }

  // 答案行：词 + 内联朗读 + 释义（这是要你记住的那一行，所以给足字号）
  const answerHtml = `<span class="word">${escapeHtml(entry.word)}</span>` +
    `<button class="speak-inline" data-speak="${escapeHtml(entry.word)}" title="朗读 (S)">🔊</button>` +
    `<span class="fb-def">${escapeHtml(entry.def)}</span>`;

  if (q.type === 'spell') {
    const typed = (extra.typed || '').trim();
    $('fbAnswer').innerHTML = answerHtml;
    if (extra.dunno) {
      $('fbNote').textContent = practice
        ? '标了「我不会」按答错算 —— 不计成绩，只核对答案。'
        : '标了「我不会」按答错算 —— 这比瞎蒙一个更诚实，排期也会更早再问你。';
    } else if (!correct && typed) {
      $('fbNote').innerHTML = `你写的是 ${diffHtml(typed, entry.word)} —— ` +
        `标出来的那一处就是错在哪。正确答案是 <b>${escapeHtml(entry.word)}</b>。`;
    } else {
      $('fbNote').textContent = '能整词打对，是比 4 选 1 强得多的证据。';
    }
  } else {
    $('fbAnswer').innerHTML = answerHtml;
    $('fbNote').innerHTML = !practice && correct && grade === 1
      ? (state.sessionWrong.has(entry.word)
        ? '<b>本轮你已经答错过这个词</b>，刚看过答案再选对不算真会，所以记「模糊」。'
        : '答得偏慢（超过 10 秒），多半是在排除，记「模糊」。')
      : '';
  }

  // 助记技巧放在最后、紧挨着「停留提示」—— 判定后到按空格之间那几秒，
  // 正是读这一段的时刻（见 ERROR.md E14：反馈停留时长是学习的一部分）
  fillTip('fb', entry.word);

  // 选择题：标出对错选项
  if (q.type !== 'spell') {
    const opts = [...document.querySelectorAll('.opt')];
    opts.forEach((el, i) => {
      el.disabled = true;
      if (i === q.answerIndex) el.classList.add('correct');
      else if (i === state.picked) el.classList.add('wrong');
      else el.classList.add('dim');
    });
  } else {
    const inp = $('spellInput');
    inp.disabled = true;
    inp.classList.add(correct ? 'ok' : 'no');
    $('spellSubmit').disabled = true;
  }
}

/**
 * 题库的判定反馈：答案行给字母 + 原文，多选还报「漏选/多选」。
 * 与词库共用 #feedback 的骨架（判定语、停留提示、助记位），只是内容不同。
 */
function renderQuizFeedback(q, correct, grade, extra) {
  // 字母一律用「屏幕上这一份」：视图里 answer 已是显示字母，源字母只在小字里留痕
  const view = state.quizView;
  const keys = extra.pickedKeys || state.picks || [];
  const ans = view ? view.answer : [];

  $('fbAnswer').innerHTML = `<span class="fb-def">正确答案 <b>${escapeHtml(ans.join('、'))}</b> · ` +
    escapeHtml(answerTextOfView(view)) + '</span>';

  const missed = ans.filter((k) => !keys.includes(k));
  const more = keys.filter((k) => !ans.includes(k));
  const practice = state.mode === 'practice';
  if (extra.dunno) {
    $('fbNote').textContent = practice
      ? '标了「我不会」按答错算 —— 不计成绩，只核对答案。'
      : '标了「我不会」按答错算 —— 这比瞎蒙更诚实，排期会更早再问你。';
  } else if (!correct) {
    const bits = [];
    if (missed.length) bits.push(`漏选 ${missed.join('、')}`);
    if (more.length) bits.push(`多选 ${more.join('、')}`);
    $('fbNote').innerHTML = `你选了 <b>${keys.length ? escapeHtml(keys.join('、')) : '（没选）'}</b>` +
      (bits.length ? ` —— ${bits.join('，')}` : '') + '。多选题漏选、多选都算错。';
  } else if (!practice && grade === 1) {
    $('fbNote').innerHTML = state.sessionWrong.has(q.word)
      ? '<b>本轮你已经答错过这道题</b>，刚看过答案再选对不算真会，所以记「模糊」。'
      : '答得偏慢，多半是在逐个排除，记「模糊」。';
  } else {
    $('fbNote').textContent = '选全了。';
  }

  // 标出对错：正确项绿、你选错的项红、其余压暗
  for (const el of document.querySelectorAll('.opt[data-key]')) {
    const k = el.dataset.key;
    el.disabled = true;
    el.classList.remove('picked');
    el.classList.add(ans.includes(k) ? 'correct' : (keys.includes(k) ? 'wrong' : 'dim'));
  }
  const sub = $('mcqSubmit');
  if (sub) sub.disabled = true;
  const cnt = $('mcqCount');
  if (cnt) cnt.textContent = '';
  fillTip('fb', q.word);
}

/**
 * 标出拼错的位置：按「公共前/后缀」取中间段。
 * ⚠️ 后缀长度必须满足 `s < a.length - p`，否则前后缀会重叠 ——
 * 实测 mishief→mischief 会算成 s=4 > a.length-p=3，渲染出 `mis∅hief` 这种鬼东西。
 */
function diffHtml(typed, answer) {
  const a = typed.toLowerCase(), b = answer.toLowerCase();
  if (a === b) return `<span class="sp-diff">${escapeHtml(typed)}</span>`;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p &&
         a[a.length - 1 - s] === b[b.length - 1 - s]) s++;

  const head = escapeHtml(typed.slice(0, p));
  const tail = escapeHtml(s ? typed.slice(typed.length - s) : "");
  const aMid = typed.slice(p, typed.length - s);
  const bMid = answer.slice(p, answer.length - s);

  let mark;
  if (!aMid && bMid) mark = `<span class="miss">⟦漏了 ${escapeHtml(bMid)}⟧</span>`;
  else if (aMid && !bMid) mark = `<span class="bad">${escapeHtml(aMid)}</span><span class="miss">⟦多了⟧</span>`;
  else mark = `<span class="bad">${escapeHtml(aMid)}</span><span class="miss">→${escapeHtml(bMid)}</span>`;

  return `<span class="sp-diff">${head}${mark}${tail}</span>`;
}

function advance() {
  clearTimeout(state.autoTimer);
  state.advanceToken++;
  if (state.mode === 'browse') { moveBrowse(1); return; }
  state.idx++;
  state.phase = 'asking';
  if (state.idx >= state.queue.length) showDone();
  else renderCard();
}

/* ---------------- 学习卡 / 过词 / 浏览 ---------------- */
function confirmLearn() {
  const item = currentItem();
  if (!item || item.kind !== 'learn') return;
  scheduleFirstLearn(item.word);
  bumpDay('n');
  flushProgress();
  showStamp('g2', '学过');
  // ⭐ 学完**立刻就地考一道**。
  //    正常路径下，排队时已经把这个新词的测验排在它后面了（见 buildQueue 的「学必有考」），
  //    所以这里**只在缺失时才补**——幂等，避免同一词被排两道测验。
  const next = state.queue[state.idx + 1];
  const paired = next && next.kind === 'quiz' && next.word === item.word;
  if (!paired) {
    state.queue.splice(state.idx + 1, 0, { word: item.word, kind: 'quiz', type: pickType(getCard(item.word)) });
  }
  if (state.batch) state.batch.index++;
  setTimeout(advance, 260);
}

function flashReveal() {
  state.flashRevealed = true;
  $('learnNote').dataset.hidden = '0';
  $('hint').textContent = hintText(currentItem());
}

/** 过词/浏览的自评：只动错词本，不碰排期与成绩单 */
function flashGrade(g) {
  const item = currentItem();
  if (!item) return;
  if (!state.flashRevealed) { flashReveal(); return; }
  const label = ['不认识', '模糊', '认识'][g];
  showStamp(g === 0 ? 'g0' : g === 1 ? 'g1' : 'g2', label);
  if (g === 0) {
    if (!progress.mistakes.includes(item.word)) {
      progress.mistakes.push(item.word);
      toast(`已加入${isQuizBook() ? '错题' : '错词'}本：${displayOf(item.word)}`);
    }
  } else if (g === 2) {
    const i = progress.mistakes.indexOf(item.word);
    if (i >= 0) {
      progress.mistakes.splice(i, 1);
      toast(`已移出${isQuizBook() ? '错题' : '错词'}本：${displayOf(item.word)}`);
    }
  }
  flushProgress();
  updateCounters();
  setTimeout(advance, 200);
}

function moveBrowse(d) {
  const n = state.browse.order.length;
  if (!n) return;
  state.browse.i = (state.browse.i + d + n) % n;
  state.flashRevealed = false;
  renderCard();
}

function markBrowse() {
  const item = currentItem();
  if (!item) return;
  if (!state.flashRevealed) { flashReveal(); return; }
  const i = progress.mistakes.indexOf(item.word);
  if (i >= 0) progress.mistakes.splice(i, 1);
  else progress.mistakes.push(item.word);
  flushProgress();
  updateBrowseMark();
}

/* ---------------- 结束页 ---------------- */
function showDone() {
  state.done = true;
  $('done').hidden = false;
  $('card').hidden = true;
  $('grades').hidden = true;
  $('browseNav').hidden = true;
  $('kbdHint').hidden = true;
  $('railFill').style.height = '100%';

  // 所有按情境显示/隐藏的块**先复位**，再由下面的分支决定 ——
  // 否则空态里藏起来的按钮会残留到下一次结算（新增 doneGoLearn 后尤其要紧）。
  $('doneGrid').hidden = false;
  $('doneMore').hidden = false;
  $('doneMistakes').hidden = false;
  $('doneStats').hidden = false;
  $('doneGoLearn').hidden = true;

  const s = countAll();
  const d = progress.days[todayKey()] || { n: 0, ok: 0, bad: 0 };
  const total = state.stats.ok + state.stats.bad;
  const learnedN = drawPool(scopedWords()).length;

  /*
   * 测验板块的空态（2026-11-01 用户报告）。
   *
   * 原来：学过的词为 0 时打开测验板块，走到这里的 total===0 分支，显示
   * 「今天没有到期的任务」+「还有 N 个新词没学，可以去快速过词」——
   * 那是**学习板块视角**的话，还配一个点了只弹 toast 的「开始一轮」死按钮，
   * 读起来就像"在测验板块也能开始做题"。
   * 现在：测验只考学过的词，0 就是 0 —— 直说，并把唯一的按钮换成「去学习」。
   * （boot 改走 setMode 后，全新用户的首屏就是这块。）
   */
  if (state.mode === 'quiz' && learnedN === 0) {
    $('doneTitle').textContent = `还没有学过的${learnedN === 0 && isQuizBook() ? '题' : '词'}`;
    $('doneText').textContent = `测验只考学过的${unitOf()} —— 先去「学习」板块学新${unitOf()}，学完就能来这里测验。`;
    $('doneGrid').hidden = true;
    $('doneMore').hidden = true;
    $('doneBatchQuiz').hidden = true;   // 空态分支提前 return，不走下面的按情境显隐 —— 必须自己藏
    $('doneDraw').hidden = true;        // 同上（实测截图暴露：留着就是两个点了只弹 toast 的死按钮）
    $('doneMistakes').hidden = true;
    $('doneStats').hidden = true;
    $('doneGoLearn').hidden = false;
    return;
  }

  if (state.mode === 'practice') {
    const ch = practiceChaptersOf().find((c) => c.key === state.chapterFilter);
    const scope = state.chapterFilter ? (ch ? ch.label : '当前章节') : '全书';
    $('doneTitle').textContent = `${scope}刷完了`;
    $('doneText').textContent = `${scope}共 ${state.queue.length} ${unitOf()} · 本遍答对 ${state.stats.ok} · 答错 ${state.stats.bad}。不计成绩、不改排期，可在左上角换一章继续。`;
    $('doneGrid').hidden = true;
    $('doneBatchQuiz').hidden = true;
    $('doneDraw').hidden = true;
    $('doneMistakes').hidden = true;
    $('doneStats').hidden = true;
    $('doneMore').hidden = false;
    $('doneMore').textContent = '再刷一遍本章';
    return;
  }

  if (state.mode === 'flash') {
    $('doneTitle').textContent = '过完一遍了';
    $('doneText').textContent = `过${unitOf()}不计成绩、不改排期。要验证记住了没有，去「测验」。`;
  } else if (total === 0) {
    const bookName = isQuizBook() ? '本题库' : '本词库';
    $('doneTitle').textContent = s.fresh === 0 && s.due + s.learning === 0
      ? `这${bookName}已经刷完了` : '今天没有到期的任务';
    $('doneText').textContent = s.fresh > 0
      ? `还有 ${s.fresh} 个新${unitOf()}没学。可以调高「每日新${unitOf()}上限」，或去「快速过${unitOf()}」先过一遍。`
      : `所有${unitOf()}都排到未来的复习计划里了。明天见。`;
  } else {
    const acc = Math.round((state.stats.ok / total) * 100);
    // 一批一批来：明确告诉用户"这是这一批走完了"，而不是"今天全做完了"
    const bs = state.batch?.size || 0;
    if (bs > 0 && total > 0) {
      $('doneTitle').textContent = `这一批做完了 · ${bs} 个新${unitOf()}`;
      const more = s.fresh > 0
        ? `还剩 ${s.fresh} 个新${unitOf()}。歇一会儿再点「再来一批」，下一批还是 ${Math.min(BATCH_SIZE, s.fresh)} 个。`
        : `这本${isQuizBook() ? '题库' : '词库'}里的新${unitOf()}已经学完了。`;
      $('doneText').textContent = `本批答 ${total} 题 · 答对 ${state.stats.ok} · 正确率 ${acc}%。${more}`;
    } else {
      $('doneTitle').textContent = '这一轮做完了';
      $('doneText').textContent = `本轮答 ${total} 题 · 答对 ${state.stats.ok} · 正确率 ${acc}%`;
    }
  }

  $('doneGrid').innerHTML = `
    <div><b>${state.stats.ok}</b><i>答对</i></div>
    <div><b>${state.stats.bad}</b><i>答错</i></div>
    <div><b>${(d.ok || 0) + (d.bad || 0)}</b><i>今日已答</i></div>
    <div><b>${s.mastered}</b><i>记住了</i></div>
    <div><b>${progress.streak || 0}</b><i>连续天数</i></div>`;
  $('doneMore').textContent = total === 0 ? '开始一轮' : (state.batch?.size > 0 ? '再来一批' : '再来一轮');

  // 结算页的两个入口按情境显示（不是一直摊着，避免按钮墙）：
  //   「把刚学的这一批再过一遍」—— 只在刚学完一批新词后有意义（按钮写明"刚学的哪一批"）
  //   「抽最生疏的 N 个」—— 只要有学过的词就能用
  // （learnedN 已在函数开头算过，这里不重复。）
  const batchN = (state.batchWords || []).filter((w) => getCard(w)).length;
  const inBatchQuiz = state.batchMode === 'batchQuiz';
  $('doneBatchQuiz').hidden = !(batchN > 0 && !inBatchQuiz);
  $('doneBatchQuiz').textContent = `把刚学的这 ${batchN} 个${unitOf()}再过一遍`;
  const drawN = Math.min(progress.settings.drawCount, learnedN);
  $('doneDraw').hidden = learnedN === 0;
  $('doneDraw').textContent = `抽最生疏的 ${drawN} 个${unitOf()}（已学 ${learnedN}）`;
  $('doneMistakes').textContent = isQuizBook() ? '只刷错题' : '只刷错词';

  updateCounters();
}

/* ---------------- 板块切换 ---------------- */
/*
 * 五个板块各管一件事（2.1.4 新增「刷题」）：
 *   learn    学新词（内含快速过词 / 乱序浏览作为辅助）
 *   quiz     考已学过的词（抽最生疏的 N 个；刚学完那批可在结算页再过一遍）
 *   practice 按章节遍历刷题（不计成绩、不改排期；无章节的书按每批次题数虚拟分章）
 *   stats    看数据
 *   settings 调设置 + 学习记录管理 + 关于
 *
 * `state.mode` 仍然是"卡片舞台怎么渲染"的唯一开关，取值比板块更细：
 *   learn | quiz | practice | flash | browse
 * 所以板块与 mode 是两层：learn 板块下的 flash/browse 也算 learn 板块。
 */
/** 某个 mode 归属哪个板块 */
function boardOf(mode) {
  if (mode === 'stats') return 'stats';
  if (mode === 'settings') return 'settings';
  if (mode === 'practice') return 'practice';
  if (mode === 'flash' || mode === 'browse') return 'learn';
  return mode === 'learn' ? 'learn' : 'quiz';
}

/**
 * 「刷题」板块：遍历所选章节的全部题目，不计成绩、不改排期。
 * 顺序由「设置 → 学习节奏 → 刷题顺序」决定（原顺序 / 随机 / 由生到熟）。
 */
function buildPracticeQueue() {
  const order = progress.settings.practiceOrder || 'order';
  let list = chapterKeysOf(state.chapterFilter).slice();
  if (order === 'random') list = shuffle(list);
  else if (order === 'weakest') {
    const today = localDayNum();
    list.sort((a, b) => rankProf(getCard(a), today) - rankProf(getCard(b), today));
  }
  return list.map((w) => ({ word: w, kind: 'practice', type: pickType(getCard(w)) }));
}

function setMode(mode) {
  state.mode = mode;
  const board = boardOf(mode);
  for (const b of document.querySelectorAll('.mode-btn')) {
    b.setAttribute('aria-selected', String(b.dataset.mode === board));
  }
  const isPanel = board === 'stats' || board === 'settings';
  $('stage').hidden = isPanel;
  $('panel').hidden = board !== 'stats';
  $('settingsPanel').hidden = board !== 'settings';
  $('card').hidden = false;
  $('kbdHint').hidden = false;
  $('goNext').hidden = true;
  // 学习辅助条只在学习板块出现；测验入口只在测验板块出现
  $('learnBar').hidden = board !== 'learn';
  $('quizBar').hidden = board !== 'quiz';
  updateChapterBar();
  syncLearnBarLabels();

  if (board === 'stats') { renderStats(); return; }
  if (board === 'settings') { renderSettings(); return; }

  if (mode === 'practice') {
    // 刷题是纯遍历练习：不写卡片、排期、成绩单、错题本；本轮统计只用于结算页显示
    // 进入板块默认选第 1 章（用户主动选「全部章节」时由 change 监听直接重建，不经过这里）
    if (!state.chapterFilter) {
      const first = practiceChaptersOf()[0];
      if (first) state.chapterFilter = first.key;
      updateChapterBar();
    }
    state.batch = null; state.batchWords = []; state.batchMode = null;
    state.stats = { ok: 0, bad: 0 };
    state.requeued.clear(); state.sessionWrong.clear();
    state.queue = buildPracticeQueue();
    state.idx = 0;
    $('grades').hidden = false;
    renderCard();
    return;
  }

  if (mode === 'browse') {
    state.browse.order = shuffle(scopedWords());
    state.browse.i = 0;
    $('grades').hidden = true;
  } else if (mode === 'flash') {
    // 过词：全书随机过一遍，不走额度、不改排期
    state.queue = shuffle(scopedWords()).map((w) => ({ word: w, kind: 'flash' }));
    state.idx = 0;
    state.stats = { ok: 0, bad: 0 };
    $('grades').hidden = false;
  } else {
    /*
     * learn / quiz 都走 buildQueue，但**各自只排自己那一半**：
     *   学习板块 → 只有新词（学习卡 + 紧跟的测验）
     *   测验板块 → 只有复习题
     * 两者共用同一套排期逻辑（"学必有考"的成对关系不能断），
     * 差别只在入口给它的 only 参数。
     */
    buildQueue({ only: mode === 'learn' ? 'new' : 'review' });
    $('grades').hidden = false;
  }
  updateQuizBar();
  renderCard();
}

/**
 * 测验板块两个入口的文案与可用状态（2026-12-02）。
 *
 * 两个按钮**用途不同、数量相同**（都用「每轮抽取数量」）：
 *   左「重抽最该复习的 N 个」：按当前熟练度挑，常规复习走这条；
 *   右「随机抽 N 个」：同池同量、纯洗牌，不想按顺序刷时用。
 * 先前（同日早些时候）把"按熟练度"和"测验这一批"并排，两个数字（55 / 10）无法解释；
 * 现在两个按钮的数字永远一样，差别只在"挑不挑熟练度"，一句话能说清。
 */
function updateQuizBar() {
  if (!state.wb) return;
  const all = scopedWords();
  const learnedN = drawPool(all).length;
  const n = Math.min(progress.settings.drawCount, learnedN);
  const u = unitOf();
  $('barDrawLabel').textContent = learnedN ? `重抽最该复习的 ${n} ${u}` : `还没有学过的${u}`;
  $('barDrawHint').textContent = learnedN
    ? `已学 ${learnedN} ${u} · 本轮共 ${state.queue.length} ${u}`
    : `先去「学习」学一批`;
  $('barRandomLabel').textContent = learnedN ? `随机抽 ${n} ${u}` : `还没有学过的${u}`;
  $('barRandomHint').textContent = learnedN ? `不看熟练度 · 打乱顺序` : `先去「学习」学一批`;
  $('barDraw').disabled = learnedN === 0;
  $('barRandom').disabled = learnedN === 0;
}

/* ---------------- 统计 ---------------- */
/** 四种状态的词数：未学 / 学习中 / 复习中 / 已记住 */
function breakdown() {
  const today = localDayNum();
  let unlearned = 0, learning = 0, reviewing = 0, mastered = 0;
  for (const w of scopedEntries()) {
    const c = getCard(w.word);
    if (!c || (!c.a && c.s === STATE.NEW)) { unlearned++; continue; }
    if (isMastered(c)) { mastered++; continue; }
    if (c.s === STATE.LEARNING) learning++;
    else reviewing++;                       // 含未到期的复习中
    void today;
  }
  return { unlearned, learning, reviewing, mastered, total: scopedWords().length };
}

/** 从 days 记录里算最长连续天数（不额外存字段，避免两个来源打架） */
function bestStreak() {
  const keys = Object.keys(progress.days).sort();
  let best = 0, run = 0, prev = null;
  for (const k of keys) {
    const t = Date.parse(`${k}T00:00:00`);
    if (Number.isNaN(t)) continue;
    run = (prev !== null && Math.round((t - prev) / DAY) === 1) ? run + 1 : 1;
    best = Math.max(best, run);
    prev = t;
  }
  return best;
}

function renderStats() {
  const s = countAll();
  const d = progress.days[todayKey()] || { n: 0, ok: 0, bad: 0 };
  const allT = progress.types;
  // 题库只有单选/多选；词库是英→中、中→英、拼写
  const types = isQuizBook() ? QTYPES_QUIZ : QTYPES;
  const u = unitOf();
  const totA = types.reduce((n, t) => n + (allT[t]?.a || 0), 0);
  const totC = types.reduce((n, t) => n + (allT[t]?.c || 0), 0);
  const acc = totA ? Math.round((totC / totA) * 100) : 0;
  const bd = breakdown();

  // ---- 总进度：四态堆叠条 + 三个大数 ----
  /*
   * 「已学过」= 已记住 + 复习中 + 学习中，也就是"有卡片、动过"的词。
   *
   * 为什么要单独放一个大数字（2026-10-30 用户问"在哪看学过的词汇数量"）：
   * 原来只有「考过」「记住了」两个大数，而「考过」按 a>0 算 ——
   * **只看了学习卡、还没答过题的新词不算在内**（实测：学一张卡后
   * 考过的词仍是 0，但"还没学"已经少了 1）。
   * 用户心里的"学过的词"显然包含刚学的那些，所以必须有个显式的数字，
   * 而不是让人去四态图例里自己加。
   */
  const learnedN = bd.mastered + bd.reviewing + bd.learning;
  const pct = (n) => (bd.total ? (n / bd.total) * 100 : 0);
  $('progressBlock').innerHTML = `
    <div class="pb-head">
      <div class="pb-big">${Math.round((learnedN / bd.total) * 100)}%<small>已学过 ${learnedN} / ${bd.total} ${u}</small></div>
      <div class="pb-big">${totA ? Math.round((s.asked / bd.total) * 100) : 0}%<small>考过 ${s.asked} / ${bd.total} ${u}</small></div>
      <div class="pb-big">${Math.round((bd.mastered / bd.total) * 100)}%<small>记住了 ${bd.mastered} / ${bd.total} ${u}</small></div>
      <div class="pb-sub">已学过 = 记住了 + 复习中 + 学习中（动过的${u}）；考过 = 至少答过一次 ·
        客观正确率 <b>${totA ? acc + '%' : '—'}</b> · 累计答题 <b>${totA}</b> 次 · 学习 <b>${Object.keys(progress.days).length}</b> 天 · 最长连续 <b>${bestStreak()}</b> 天</div>
    </div>
    <div class="pbar">
      <span class="s3" style="width:${pct(bd.mastered)}%"></span>
      <span class="s2" style="width:${pct(bd.reviewing)}%"></span>
      <span class="s1" style="width:${pct(bd.learning)}%"></span>
      <span class="s0" style="width:${pct(bd.unlearned)}%"></span>
    </div>
    <div class="pb-legend">
      <span><i class="s3" style="background:var(--jade)"></i>已记住 <b>${bd.mastered}</b></span>
      <span><i class="s2" style="background:var(--ink-3)"></i>复习中 <b>${bd.reviewing}</b></span>
      <span><i class="s1" style="background:var(--amber)"></i>学习中 <b>${bd.learning}</b></span>
      <span><i class="s0" style="background:rgba(190,176,148,.7)"></i>还没学 <b>${bd.unlearned}</b></span>
    </div>`;

  // ---- 最近 30 天：柱高 = 当天答题数，绿色是答对的部分 ----
  const histDays = [];
  for (let i = 29; i >= 0; i--) {
    const dd = new Date(); dd.setDate(dd.getDate() - i);
    const k = todayKey(dd);
    const rec = progress.days[k] || { n: 0, ok: 0, bad: 0 };
    histDays.push({ k, label: `${dd.getMonth() + 1}/${dd.getDate()}`, ...rec });
  }
  const hMax = Math.max(1, ...histDays.map((x) => (x.ok || 0) + (x.bad || 0)));
  const barsHtml = histDays.map((x) => {
    const tot = (x.ok || 0) + (x.bad || 0);
    // ⚠️ 没记录的日子只能用「细底线」表示，高度必须显式收掉 ——
    // 否则它会继承 .hist 的 height:100% 撑成满高（实测踩过）
    if (!tot) return `<div class="hist empty" title="${x.label}：没有记录"></div>`;
    const h = Math.max(3, Math.round((tot / hMax) * 100));
    const okPct = Math.round(((x.ok || 0) / tot) * 100);
    return `<div class="hist" style="height:${h}%" title="${x.label}：答 ${tot} 题，对 ${x.ok || 0}，错 ${x.bad || 0}">
      <div class="h-ok" style="flex:${okPct}"></div>
      <div class="h-bad" style="flex:${100 - okPct}"></div>
    </div>`;
  }).join("");
  // 柱子与刻度分成两个兄弟容器 —— innerHTML 里闭合父元素是无效的
  $('history').innerHTML =
    `<div class="hist-bars">${barsHtml}</div>` +
    `<div class="hist-label">${histDays.map((x, i) => `<span>${i % 5 === 0 ? x.label : ''}</span>`).join("")}</div>`;

  $('statRow').innerHTML = `
    <div class="stat"><i>累计答题</i><b>${totA}</b></div>
    <div class="stat"><i>累计答对</i><b>${totC}</b></div>
    <div class="stat"><i>累计答错</i><b>${totA - totC}</b></div>
    <div class="stat"><i>客观正确率</i><b>${totA ? acc + '%' : '—'}</b></div>
    <div class="stat"><i>考过的${u}</i><b>${s.asked}</b></div>
    <div class="stat"><i>记住了</i><b>${s.mastered}</b></div>
    <div class="stat"><i>学习中</i><b>${s.learning}</b></div>
    <div class="stat"><i>今日到期</i><b>${s.due}</b></div>
    <div class="stat"><i>今日新学</i><b>${d.n || 0}</b></div>
    <div class="stat"><i>今日答对</i><b>${d.ok || 0}</b></div>
    <div class="stat"><i>今日答错</i><b>${d.bad || 0}</b></div>
    <div class="stat"><i>学习天数</i><b>${Object.keys(progress.days).length}</b></div>
    <div class="stat"><i>当前连续</i><b>${progress.streak || 0}</b></div>
    <div class="stat"><i>最长连续</i><b>${bestStreak()}</b></div>`;

  // 题型正确率
  $('typeRow').innerHTML = types.map((t) => {
    const st = allT[t] || { a: 0, c: 0, ms: 0 };
    const pct = st.a ? Math.round((st.c / st.a) * 100) : 0;
    const sec = st.a ? (st.ms / st.a / 1000).toFixed(1) : '—';
    return `<div class="tcard">
      <i>${QT_LABEL[t]}</i>
      <b>${st.a ? pct + '%' : '—'}</b><span>${st.c}/${st.a} 题 · 均 ${sec}s</span>
      <div class="tmeter"><i style="width:${pct}%"></i></div>
    </div>`;
  }).join('');

  // ---- 答题用时曲线（2.0.0）：最近 120 题逐题用时，柱高 = 用时（15s 封顶）----
  // 慢题（>10s，选择题会被记「模糊」）一眼可见。旧版本没有逐题流水，留空位提示。
  const timeBars = progress.times.slice(-120);
  const TIME_CAP_MS = 15000;
  const medianOf = (arr) => {
    if (!arr.length) return null;
    const s = arr.slice().sort((a, b) => a - b);
    return s[Math.floor((s.length - 1) / 2)];
  };
  const medRows = types.map((t) => {
    const arr = timeBars.filter((x) => x.t === t).map((x) => x.ms);
    const med = medianOf(arr);
    return `<div class="tc-med"><i>${QT_LABEL[t]}</i><b>${med != null ? (med / 1000).toFixed(1) + 's' : '—'}</b><span>中位数 · ${arr.length} 题</span></div>`;
  }).join('');
  if (timeBars.length) {
    const tMax = Math.max(1000, ...timeBars.map((x) => Math.min(x.ms, TIME_CAP_MS)));
    $('timesChart').innerHTML =
      `<div class="times-bars">` +
      timeBars.map((x) => {
        const h = Math.max(4, Math.round((Math.min(x.ms, TIME_CAP_MS) / tMax) * 100));
        const slow = x.t !== 'spell' && x.ms > (SLOW_MS[x.t] || 1e9);
        return `<div class="times-bar t-${x.t}${slow ? ' slow' : ''}${x.ok ? '' : ' bad'}" ` +
          `style="height:${h}%" title="${QT_LABEL[x.t]} · ${(x.ms / 1000).toFixed(1)}s · ${x.ok ? '答对' : '答错'}${slow ? ' · 超时记模糊' : ''}"></div>`;
      }).join('') +
      `</div>` +
      `<div class="times-med">${medRows}</div>`;
  } else {
    $('timesChart').innerHTML =
      '<span class="wk-empty">还没有逐题用时数据 —— 本版本开始记录，答几题后这里会画出用时曲线。</span>' +
      `<div class="times-med">${medRows}</div>`;
  }

  // 未来 14 天到期量
  const tn = localDayNum();
  const buckets = new Array(14).fill(0);
  for (const w of scopedEntries()) {
    const c = getCard(w.word);
    if (!c || !c.a && c.s === STATE.NEW) continue;
    const off = c.d - tn;
    if (off < 0) buckets[0]++;
    else if (off < 14) buckets[off]++;
  }
  const max = Math.max(1, ...buckets);
  $('forecast').innerHTML = buckets.map((n, i) => `
    <div class="fc ${i === 0 ? 'today' : ''}">
      <span class="fc-n">${n || ''}</span>
      <div class="fc-bar" style="height:${Math.round((n / max) * 100)}%"></div>
      <span class="fc-d">${i === 0 ? '今' : dayToLabel(i)}</span>
    </div>`).join('');

  // 最该复习的 20 个（与测验板块「重抽」同一把尺子：rankProf = 熟练度 − 久未接触折扣）
  $('weakestTitle').textContent = isQuizBook() ? '最该复习的 20 道题' : '最该复习的 20 个词';
  const weak = [];
  for (const w of scopedEntries()) {
    const c = getCard(w.word);
    if (!c || (c.a || 0) < 2) continue;
    weak.push({
      word: w.word, def: w.def, a: c.a, c: c.c || 0,
      acc: (c.c || 0) / c.a, k: c.k || 0, rank: rankProf(c),
    });
  }
  weak.sort((x, y) => x.rank - y.rank || x.acc - y.acc || y.a - x.a);
  const box = $('weakest');
  if (!weak.length) {
    box.innerHTML = `<span class="wk-empty">还没有答够 2 次的${u}。考几轮之后这里会按熟练度排出来。</span>`;
  } else {
    box.innerHTML = '';
    for (const it of weak.slice(0, 20)) {
      const b = document.createElement('button');
      b.className = 'wk';
      const head = isQuizBook() ? displayOf(it.word) : it.word;
      b.innerHTML = `<span class="wk-word">${escapeHtml(head)}</span>` +
        `<span class="wk-def">${escapeHtml(it.def)}</span>` +
        `<span class="wk-acc">熟练度 ${Math.round(it.rank * 100)}% · ${it.c}/${it.a}</span>`;
      b.title = isQuizBook() ? (questionOf(it.word)?.stem || '') : '点一下听发音';
      b.onclick = () => { if (!isQuizBook()) speak(it.word); };
      box.appendChild(b);
    }
  }

  // 错题本（题库里就是"错题"，不再是"错词"）
  $('mistakeTitle').textContent = isQuizBook() ? '错题本' : '错词本';
  const valid = progress.mistakes.filter((w) => state.byWord.has(w));
  $('mistakeCount').textContent = `共 ${valid.length} ${isQuizBook() ? '道' : '个'}`;
  const mbox = $('mistakes');
  if (!valid.length) {
    mbox.innerHTML = `<span class="mk-empty">还没有错${isQuizBook() ? '题' : '词'}。测验答错的${u}会自动进这里。</span>`;
  } else {
    mbox.innerHTML = '';
    for (const w of valid.slice(0, 400)) {
      const b = document.createElement('button');
      b.className = 'mk';
      b.textContent = displayOf(w);
      b.title = isQuizBook() ? (questionOf(w)?.stem || '') : (state.byWord.get(w)?.def || '');
      b.onclick = () => { if (!isQuizBook()) speak(w); };
      mbox.appendChild(b);
    }
  }
}

/* ---------------- 设置板块 ---------------- */
/**
 * 渲染「设置」板块：把控件值同步成当前设置，并填「关于」。
 *
 * 为什么设置控件要在每次进入板块时重设一遍值：设置项是**受控的**，
 * 而导出/导入/清空都会替换整个 progress 对象 —— 不重设的话，
 * 导入一份备份后界面上还是旧值，用户会以为没生效。
 */
function renderSettings() {
  const st = progress.settings;
  syncQuizCopy();
  $('lblNew').textContent = isQuizBook() ? '每日新题上限' : '每日新词上限';
  $('setNew').value = st.newPerDay;
  $('setDraw').value = st.drawCount;
  $('setPracticeOrder').value = st.practiceOrder || 'order';
  $('setTypes').value = st.quizTypes;
  $('setMemorize').value = String(st.memorizeMs);
  $('setTimeGate').checked = !!st.timeGate;
  $('setSpeak').checked = !!st.autoSpeak;
  $('setPos').checked = !!st.showPos;
  $('setDueQueue').checked = !!st.useDueQueue;
  $('setSpell').value = st.spellOnTouch || 'auto';

  renderBooks();

  // ---- 关于 ----
  const cards = Object.keys(progress.cards || {}).length;
  const days = Object.keys(progress.days || {}).length;
  const firstUse = Object.keys(progress.days || {}).sort()[0] || '—';
  const wb = state.wb;
  const builtinN = bookList.filter((b) => b.source === 'builtin').length;
  const importedN = bookList.length - builtinN;
  $('aboutBox').innerHTML = `
    <div class="about-row"><span>版本</span><b>${APP_VERSION}</b></div>
    <div class="about-row"><span>作者</span><b>Toki Mizuki</b></div>
    <!--
      显示文本拆成「github.com/用户名」+「/仓库名」两段：
      完整 URL（github.com/dboycht/cet-vocab-trainer，35 字符）在手机窄屏放不下，
      实测会折成两行且断在词中间。拆开后每段都短，链接整体仍指向完整地址。
    -->
    <div class="about-row"><span>项目地址</span><b><a href="https://github.com/dboycht/cet-vocab-trainer" target="_blank" rel="noopener">github.com/dboycht<br>/cet-vocab-trainer</a></b></div>
    <div class="about-row"><span>当前书</span><b>${wb ? `${wb.name} · ${wb.words.length} ${unitOf()}` : '—'}</b></div>
    <div class="about-row"><span>类型</span><b>${isQuizBook() ? '题库（选择题）' : '词库'}</b></div>
    <div class="about-row"><span>来源</span><b>${wb?.source || '—'}</b></div>
    <div class="about-row"><span>已装书库</span><b>${bookList.length} 本（内置 ${builtinN} · 导入 ${importedN}），各自独立记录</b></div>
    ${isQuizBook() ? '' : `<div class="about-row"><span>助记</span><b>${state.tips.size} / ${wb?.words.length ?? 0} 条</b></div>`}
    <div class="about-row"><span>学习记录</span><b>${cards} 张卡 · ${days} 天${firstUse !== '—' ? `（最早 ${firstUse}）` : ''}</b></div>
    <div class="about-row"><span>许可</span><b>CC BY-NC 4.0</b></div>
    <p class="muted small">
      进度只存在本机（浏览器 localStorage / 手机应用内），不上传任何服务器。
      应用完全离线可用：词库、题库与助记都随安装包一起提供，运行时不联网。
    </p>
    <p class="muted small">
      <b>Copyright (c) Toki Mizuki 2026 — 违者必究。</b><br>
      本作品以 CC BY-NC 4.0（署名-非商业性使用 4.0 国际）许可协议发布：
      <b>禁止任何商业使用</b>（出售、收费代做、广告变现、集成进商业产品）；
      使用或分发时须注明原作者（Toki Mizuki）及项目地址，并保留本声明。
      允许在非商业前提下自由修改与分发。
    </p>`;
}

/* ---------------- 朗读 / 提示 ---------------- */
/** 安卓壳注入的原生 TTS（见 android/.../MainActivity.kt 的 TtsBridge） */
function nativeTts() {
  return (typeof window !== 'undefined' && window.AndroidTts) || null;
}

let voice = null;
function pickVoice() {
  if (!('speechSynthesis' in window)) return;
  const vs = speechSynthesis.getVoices();
  voice = vs.find((v) => /en[-_]US/i.test(v.lang)) || vs.find((v) => /^en/i.test(v.lang)) || null;
}
function speak(text) {
  if (!text) return;
  const btn = $('speakBtn');

  // 安卓 WebView 不一定带可用的 speechSynthesis（部分机型上 `'speechSynthesis' in
  // window` 为真但发不出声），所以壳里注入了原生 TTS 作为**兜底**：网页引擎优先，
  // 没有才走原生。判据是「能不能发出声」，不是「对象存不存在」。
  if (!('speechSynthesis' in window)) {
    const n = nativeTts();
    if (n && typeof n.speak === 'function') {
      // 壳提供 isAvailable()：系统没有 TTS 引擎时它返回 false。
      // 实测 PKS110 的 tts_default_synth 是 null（没设默认引擎），
      // 此时**不要**把按钮点亮 —— 点亮了却不出声，用户只会以为"坏了"。
      // 具体原因由壳自己 Toast 出来（含"去哪儿装引擎"的指引）。
      let ok = true;
      try { if (typeof n.isAvailable === 'function') ok = n.isAvailable(); } catch { ok = true; }
      try {
        n.speak(String(text));
        if (ok) {
          btn.classList.add('playing');
          setTimeout(() => btn.classList.remove('playing'), 900);
        }
      } catch { /* 朗读失败不影响刷词 */ }
    }
    return;
  }

  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-US'; u.rate = 0.88;
    if (voice) u.voice = voice;
    btn.classList.add('playing');
    u.onend = u.onerror = () => btn.classList.remove('playing');
    speechSynthesis.speak(u);
  } catch { /* 没语音引擎不影响刷词 */ }
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  requestAnimationFrame(() => t.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => { t.hidden = true; }, 300);
  }, 1900);
}

/* ---------------- 事件 ---------------- */
function wireEvents() {
  $('modes').addEventListener('click', (e) => {
    const b = e.target.closest('.mode-btn');
    if (b) setMode(b.dataset.mode);
  });

  $('card').addEventListener('click', (e) => {
    if (e.target.closest('.opt') || e.target.closest('.spell-box') || e.target.closest('.speak')) return;
    if (state.phase === 'learn' || state.mode === 'flash' || state.mode === 'browse') {
      if (!state.flashRevealed && state.phase !== 'learn') flashReveal();
    }
  });

  $('options').addEventListener('click', (e) => {
    const b = e.target.closest('.opt');
    // 题库选项由 renderQuizOptions 各自挂监听（多选要点、单选即判），这里只管词库
    if (b && !b.disabled && b.dataset.i !== undefined) submitChoice(Number(b.dataset.i));
  });

  $('spellSubmit').addEventListener('click', submitSpell);
  $('dunnoBtn').addEventListener('click', submitDunno);
  $('spellInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitSpell(); }
  });

  // 反馈里的内联朗读按钮（答完马上听一遍，帮助记忆）
  $('feedback').addEventListener('click', (e) => {
    const b = e.target.closest('[data-speak]');
    if (b) speak(b.dataset.speak);
  });

  // 顶栏计数器点一下就进统计 —— 用户找不到统计入口时最自然的去处
  $('counters').addEventListener('click', () => setMode('stats'));
  $('counters').title = '点这里看全部统计与总进度';

  $('speakBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    speak(state.byWord.get(currentItem()?.word)?.word || '');
  });

  $('goLearn').addEventListener('click', confirmLearn);
  $('goNext').addEventListener('click', advance);
  $('goFlashBad').addEventListener('click', () => flashGrade(0));
  $('goFlashMeh').addEventListener('click', () => flashGrade(1));
  $('goFlashGood').addEventListener('click', () => flashGrade(2));

  $('browseNav').addEventListener('click', (e) => {
    const nav = e.target.closest('[data-nav]');
    if (nav) moveBrowse(Number(nav.dataset.nav));
    if (e.target.closest('[data-mark]')) markBrowse();
  });

  // 学习板块的辅助入口（快速过词 / 乱序浏览 / 回到学新词）
  $('learnBar').addEventListener('click', (e) => {
    const b = e.target.closest('[data-submode]');
    if (!b) return;
    const sub = b.dataset.submode;
    setMode(sub === 'new' ? 'learn' : sub);
  });

  // 测验板块两个主动入口：最该复习（主线）/ 随机（同量洗牌）
  $('barDraw').addEventListener('click', quizWeakest);
  $('barRandom').addEventListener('click', quizRandom);

  // 题库：切章节 = 换抽题池（按新范围重建队列；统计/设置页只重画不动队列）
  const chapSel = $('chapterSel');
  if (chapSel) {
    chapSel.addEventListener('change', (e) => {
      state.chapterFilter = e.target.value;
      const board = boardOf(state.mode);
      if (board === 'stats') { renderStats(); return; }
      if (board === 'settings') { renderSettings(); return; }
      if (board === 'practice' && !state.chapterFilter) {
        // 用户主动选「全部章节」：别被进入板块时「默认第 1 章」覆盖
        state.queue = buildPracticeQueue(); state.idx = 0;
        state.stats = { ok: 0, bad: 0 };
        renderCard();
        return;
      }
      setMode(board === 'practice' ? 'practice' : (board === 'learn' ? 'learn' : 'quiz'));
      updateChapterBar();
      toast(state.chapterFilter ? `只刷「${state.chapterFilter}」` : '已回到全部章节');
    });
  }

  $('doneMore').addEventListener('click', () => {
    // 「再来一批/再来一轮」跟着当前板块走，不要固定回测验
    const m = boardOf(state.mode);
    if (m === 'stats' || m === 'settings') { setMode('learn'); return; }
    if (m === 'practice') { setMode('practice'); return; }
    const built = buildQueue(m === 'learn' ? { only: 'new' } : { only: 'review' });
    if (!built.q.length) {
      const u = unitOf();
      toast(m === 'learn'
        ? (progress.settings.newPerDay === 0
            ? `每日新${u}上限是 0，先到「设置」里调高`
            : `今天的新${u}学完了，明天再来（或调高每日上限）`)
        : `暂时没有可复习的${u} —— 先去「学习」学一批吧`);
      showDone();
      return;
    }
    $('card').hidden = false;
    $('grades').hidden = false;
    updateQuizBar();
    renderCard();
  });
  $('doneBatchQuiz').addEventListener('click', quizCurrentBatch);
  $('doneDraw').addEventListener('click', quizWeakest);
  $('doneMistakes').addEventListener('click', () => {
    if (!progress.mistakes.length) { toast(isQuizBook() ? '错题本是空的' : '错词本是空的'); return; }
    state.mode = 'quiz';
    for (const b of document.querySelectorAll('.mode-btn')) {
      b.setAttribute('aria-selected', String(b.dataset.mode === 'quiz'));
    }
    $('stage').hidden = false; $('panel').hidden = true; $('settingsPanel').hidden = true;
    $('learnBar').hidden = true; $('quizBar').hidden = false;
    $('card').hidden = false; $('grades').hidden = false;
    buildQueue({ onlyMistakes: true });
    renderCard();
  });
  $('doneStats').addEventListener('click', () => setMode('stats'));
  // 测验板块空态（还没学过词）的唯一出口：带去学习板块
  $('doneGoLearn').addEventListener('click', () => setMode('learn'));

  const num = (id, key, lo, hi) => $(id).addEventListener('change', (e) => {
    progress.settings[key] = clamp(Number(e.target.value) || 0, lo, hi);
    e.target.value = progress.settings[key];
    saveProgress(); toast('已保存');
  });
  num('setNew', 'newPerDay', 0, 200);
  num('setDraw', 'drawCount', 1, 200);
  $('setPracticeOrder').addEventListener('change', (e) => {
    progress.settings.practiceOrder = e.target.value;
    saveProgress();
    if (boardOf(state.mode) === 'practice') { state.queue = buildPracticeQueue(); state.idx = 0; renderCard(); }
    toast(`刷题顺序已改为「${e.target.selectedOptions[0]?.textContent || '按原顺序'}」`);
  });
  $('setTypes').addEventListener('change', (e) => {
    progress.settings.quizTypes = e.target.value; saveProgress();
    toast('已改题型，下一张生效');
  });
  $('setMemorize').addEventListener('change', (e) => {
    progress.settings.memorizeMs = clamp(Number(e.target.value) || 0, 0, 60000);
    saveProgress();
    toast(progress.settings.memorizeMs
      ? `答对后会停 ${Math.round(progress.settings.memorizeMs / 1000)} 秒再继续`
      : '答对后等你按空格再继续');
  });
  $('setSpell').addEventListener('change', (e) => {
    progress.settings.spellOnTouch = e.target.value; saveProgress();
    toast('已改拼写题设置，下一张生效');
  });
  const chk = (id, key, after) => $(id).addEventListener('change', (e) => {
    progress.settings[key] = e.target.checked; saveProgress();
    if (after) after(e.target.checked);
  });
  chk('setTimeGate', 'timeGate');
  chk('setSpeak', 'autoSpeak', (on) => { if (on) speak(currentItem()?.word); });
  chk('setPos', 'showPos', () => renderCard());
  chk('setDueQueue', 'useDueQueue', (on) => {
    toast(on ? '复习改为「到期队列」（经典 SRS）' : '复习改为「抽最生疏的 N 个」');
  });

  $('exportBtn').addEventListener('click', exportBackup);
  $('importBtn').addEventListener('click', () => $('importFile').click());
  $('importFile').addEventListener('change', importBackup);

  // ---- 词库管理（2.0.0）：导入文件 / 粘贴导入 / 列表操作（使用·重命名·删除） ----
  const wbFileBtn = $('wbImportFileBtn'), wbFile = $('wbImportFile');
  if (wbFileBtn && wbFile) {
    wbFileBtn.addEventListener('click', () => wbFile.click());
    wbFile.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (f) importWordbookFile(f);
      e.target.value = '';                 // 同一个文件允许重复选
    });
  }
  const pasteBtn = $('wbPasteBtn'), pasteBox = $('wbPaste'), pasteName = $('wbPasteName');
  if (pasteBtn && pasteBox) {
    pasteBtn.addEventListener('click', () => {
      const text = pasteBox.value;
      if (!text.trim()) { toast('先粘贴词表内容（每行：单词 + 分隔符 + 释义）'); return; }
      importWordbook(text, pasteName ? pasteName.value : '').then((ok) => {
        if (ok) { pasteBox.value = ''; if (pasteName) pasteName.value = ''; }
      });
    });
  }
  const listBox = $('bookList');
  if (listBox) {
    listBox.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn) return;
      const id = btn.closest('.bk-row')?.dataset.id;
      if (!id) return;
      if (btn.dataset.act === 'use') switchToBook(id);
      else if (btn.dataset.act === 'rename') beginRenameBook(id);
      else if (btn.dataset.act === 'del') deleteBook(id);
    });
    listBox.addEventListener('change', (e) => {
      const inp = e.target.closest('.bk-batch-input');
      if (!inp) return;
      const id = inp.closest('.bk-row')?.dataset.id;
      if (!id) return;
      const v = setBatchSize(id, inp.value);
      inp.value = v;
      if (boardOf(state.mode) === 'practice') {
        state.chapterFilter = practiceChaptersOf()[0]?.key || '';
        setMode('practice');
        toast(`每批次 ${v} 题，章节已重算`);
      } else {
        toast(`每批次 ${v} 题，刷题时按此分章`);
      }
    });
  }
  // 顶栏书名可点：跳到设置页的词库管理（切换词库的最短路径）
  const wbNameEl = $('wbName');
  if (wbNameEl) {
    wbNameEl.title = '点这里切换 / 管理词库';
    wbNameEl.addEventListener('click', () => {
      setMode('settings');
      setTimeout(() => $('bookMgr')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
    });
  }
  // 清除数据：四个粒度各接各的处理函数（见各自的注释说明差异）。
  // **四个全部走复选确认**（勾了才点亮按钮）—— 四者都不可撤销，
  // 而「恢复默认设置」原来单独用 confirm()，在安卓 WebView 里根本不弹窗
  // （壳没有 WebChromeClient）⇒ 手机上点了没反应（2026-11-02 用户报告）。
  wireAck('ackResetMistakes', 'resetMistakes', resetMistakes);
  wireAck('ackResetSettings', 'resetSettings', resetSettings);
  wireAck('ackResetBtn', 'resetBtn', resetProgress);
  wireAck('ackFactoryBtn', 'factoryBtn', factoryReset);

  document.addEventListener('keydown', onKey);
  window.addEventListener('beforeunload', flushProgress);

  // 自绘确认层：按钮 / 点遮罩 / Enter·Esc。
  // ⚠️ 弹层打开时 onKey 必须让路（见 onKey 开头），否则空格会翻页、数字会答题。
  $('modalOk').addEventListener('click', () => closeModal(true));
  $('modalCancel').addEventListener('click', () => closeModal(false));
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(false); });
}

function onKey(e) {
  // 确认层优先吃键：Enter 确认、Esc 取消，其余一律不往下传
  if (!$('modal').hidden) {
    if (e.key === 'Enter') { e.preventDefault(); closeModal(true); }
    else if (e.key === 'Escape') { e.preventDefault(); closeModal(false); }
    return;
  }
  if (e.target instanceof HTMLInputElement) {
    if (e.key === 'Escape') e.target.blur();
    return;                      // 拼写输入框里的按键交给输入框自己
  }
  if (state.mode === 'stats') return;
  const k = e.key;

  if (k === ' ') {
    e.preventDefault();
    const item = currentItem();
    if (!item) return;
    if (state.phase === 'learn') { confirmLearn(); return; }   // 学习卡：空格 = 记住了，开始学
    if (state.phase === 'answered') { advance(); return; }     // 判定后：空格 = 下一个
    if (state.mode === 'flash' || state.mode === 'browse') { flashReveal(); return; }
    // 题库多选：空格 = 提交（2.1.1）。**已勾 ≥1 项才生效** —— 空提交会直接被判错，
    // 那是冤枉的；没勾就按空格时什么都不做，也不弹提示（用户只是手快）。
    if (state.phase === 'asking' && state.question?.q &&
        state.question.type === 'multi' && state.picks.length >= 1) { submitPicks(); return; }
    return;                                                    // 其余测验答题中：必须选一个
  }
  if (k === 's' || k === 'S') { if (!isQuizBook()) speak(state.byWord.get(currentItem()?.word)?.word || ''); return; }

  if (state.mode === 'browse') {
    if (k === 'ArrowRight') { moveBrowse(1); return; }
    if (k === 'ArrowLeft') { moveBrowse(-1); return; }
    return;
  }
  if (state.mode === 'flash') {
    if (['1', '2', '3'].includes(k)) { e.preventDefault(); flashGrade(Number(k) - 1); }
    return;
  }

  // 测验
  if (k === '0') { e.preventDefault(); submitDunno(); return; }
  if (state.phase === 'asking' && state.question && state.question.q) {
    // 题库：数字 / A–H 选，按**屏幕顺序**取（字母是每次重标过的，不能再用源题目的下标）
    if (state.question.type === 'multi' && k === 'Enter') { e.preventDefault(); submitPicks(); return; }
    const opts = state.quizView ? state.quizView.options : [];
    let idx = -1;
    if (/^[1-8]$/.test(k)) idx = Number(k) - 1;
    else if (/^[A-Ha-h]$/.test(k)) idx = k.toUpperCase().charCodeAt(0) - 65;
    const opt = idx >= 0 ? opts[idx] : null;
    if (opt) {
      e.preventDefault();
      if (state.question.type === 'multi') togglePick(opt.k);
      else submitChoiceKey(opt.k);
    }
    return;
  }
  if (state.phase === 'asking' && state.question && state.question.type !== 'spell') {
    const map = { '1': 0, '2': 1, '3': 2, '4': 3, a: 0, b: 1, c: 2, d: 3, A: 0, B: 1, C: 2, D: 3 };
    if (k in map && map[k] < (state.question.options?.length || 0)) { e.preventDefault(); submitChoice(map[k]); }
  }
}
function k_advanceable() {
  return state.phase === 'answered';
}

/* ---------------- 备份（2.0.0 全量格式） ---------------- */
/*
 * 备份 v2 = 一个文件打包**全部**：
 *   books         每本词库的学习进度（按 id 对应，内置与导入都在）
 *   importedBooks 导入词库的**词条本体**（内置书不用备，APK/资产里就有）
 *   settings      全局设置
 *   current       备份时的当前词库
 * 恢复 = 按块写回（设置→进度→导入书本体→注册表），并兼容旧 v1 单书格式
 * （{wordbook, progress}：只恢复那一本书的学习记录，不动其他书）。
 */
function buildBackupPayload() {
  flushProgress();
  const books = bookList.map((b) => {
    let p = null;
    try {
      const raw = localStorage.getItem(STORE_KEY(b.id)) || localStorage.getItem(LEGACY_STORE_KEY(b.id));
      p = raw ? JSON.parse(raw) : null;
    } catch { /* 单本读不出来就记 null，不挡整个备份 */ }
    return { id: b.id, name: b.name, source: b.source, count: b.count, file: b.file || null, progress: p };
  });
  return {
    app: 'cet-vocab-trainer', format: 2, version: PROGRESS_VERSION,
    exportedAt: new Date().toISOString(),
    settings: { ...progress.settings },
    bookOptions: { ...bookOptions },
    current: state.wbId,
    books,
    importedBooks: bookList.filter((b) => b.source === 'imported')
      .map((b) => importedCache.get(b.id)).filter(Boolean),
  };
}

async function exportBackup() {
  const payload = buildBackupPayload();
  const n = payload.books.filter((b) => b.progress).length;
  const blob = new Blob([JSON.stringify(payload, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `刷词备份-全量-${todayKey()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(`已导出全部 ${bookList.length} 本词库（含 ${n} 本的记录与 ${payload.importedBooks.length} 本导入词库）`);
}

async function importBackup(e) {
  const f = e.target.files?.[0];
  if (!f) return;
  const r = new FileReader();
  r.onload = async () => {
    try {
      const data = JSON.parse(String(r.result));
      if (data && data.format === 2 && Array.isArray(data.books)) {
        await restoreBackupV2(data);
      } else {
        const p = data.progress || data;
        if (!p || typeof p !== 'object' || !p.cards) throw new Error('格式不对');
        await restoreBackupV1(data, p);
      }
    } catch (err) {
      toast('导入失败：不是本应用导出的备份文件');
      console.error(err);
    }
    e.target.value = '';
  };
  r.readAsText(f, 'utf-8');
}

async function restoreBackupV2(data) {
  const withRec = (data.books || []).filter((b) => b.progress);
  const cardN = withRec.reduce((n, b) => n + Object.keys(b.progress.cards || {}).length, 0);
  const impN = (data.importedBooks || []).length;
  const ok = await askConfirm({
    title: '恢复全量备份？',
    body: `备份里有 ${data.books.length} 本词库（${withRec.length} 本带记录，共 ${cardN} 张卡）`
      + `、${impN} 本导入词库与全局设置。恢复会覆盖本机同 id 词库的全部学习记录，无法撤销。`
      + (bookList.some((b) => (bookProgressMeta(b.id).cards || 0) > 0) ? ' 建议先导出一次当前备份。' : ''),
    okText: '覆盖并恢复',
  });
  if (!ok) { toast('已取消恢复，本机数据未改动'); return; }

  // ① 全局设置
  if (data.settings) {
    settings = { ...DEFAULT_SETTINGS, ...data.settings };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* 尽力 */ }
  }
  bookOptions = data.bookOptions && typeof data.bookOptions === 'object' && !Array.isArray(data.bookOptions)
    ? { ...data.bookOptions } : {};
  saveBookOptions();
  // ② 每本书的学习进度
  for (const b of data.books || []) {
    if (!b || !b.id || !b.progress) continue;
    try { localStorage.setItem(STORE_KEY(b.id), JSON.stringify(b.progress)); } catch { /* 单本失败不挡整体 */ }
  }
  // ③ 导入词库本体（注册表随之重建：内置来自 manifest，导入来自备份）
  const restoredImported = [];
  for (const doc of data.importedBooks || []) {
    if (!doc || !doc.id) continue;
    const isQuiz = doc.kind === 'quiz' && Array.isArray(doc.questions) && doc.questions.length;
    if (!isQuiz && !(Array.isArray(doc.words) && doc.words.length)) continue;
    await saveImportedBook(doc);
    restoredImported.push({
      id: doc.id, name: doc.name || doc.id,
      count: isQuiz ? doc.questions.length : doc.words.length,
      kind: isQuiz ? 'quiz' : undefined,
      source: 'imported', addedAt: doc.importedAt || null,
    });
  }
  bookList = [...bookList.filter((b) => b.source === 'builtin'), ...restoredImported];
  saveRegistry();
  // ④ 回到备份时的当前书（不在备份里就回第一本）
  const target = bookList.find((b) => b.id === data.current) || bookList[0];
  if (target) await activateBook(target.id);
  const board = boardOf(state.mode);
  if (board === 'stats') renderStats();
  else if (board === 'settings') { renderSettings(); renderBooks(); }
  else setMode(board);
  toast(`已恢复 ${data.books.length} 本词库与 ${restoredImported.length} 本导入词库`);
}

/** v1 旧备份（单书进度）兼容恢复：只覆盖那一本书，其他书不碰 */
async function restoreBackupV1(data, p) {
  const wbId = data.wordbook || 'cet6';
  const entry = bookList.find((b) => b.id === wbId);
  if (!entry) {
    toast(`备份属于词库「${wbId}」，但本机没有这本书 —— 先导入该书再恢复`);
    return;
  }
  const incoming = Object.keys(p.cards).length;
  const current = bookProgressMeta(wbId).cards;
  const ok = await askConfirm({
    title: `恢复旧版备份到「${entry.name}」`,
    body: `这是旧版单书备份。导入后，「${entry.name}」当前的 ${current} 张卡与统计会被替换`
      + `（备份里有 ${incoming} 张卡），其他词库不受影响，无法撤销。`,
    okText: '覆盖并导入',
  });
  if (!ok) { toast('已取消导入，当前进度未改动'); return; }
  localStorage.setItem(STORE_KEY(wbId), JSON.stringify(p));
  if (state.wbId === wbId) {
    progress = loadProgress(wbId);
    const board = boardOf(state.mode);
    if (board === 'stats') renderStats();
    else if (board === 'settings') { renderSettings(); renderBooks(); }
    else setMode(board);
    updateCounters();
  }
  toast(`已恢复「${entry.name}」的 ${Object.keys(p.cards).length} 张卡（旧版备份格式）`);
}

/**
 * 破坏性操作的复选确认（2026-11-01 用户要求）。
 *
 * 原来只靠一道 confirm() —— 回车键一敲就滑过去了，和"慎重"相差甚远。
 * 现在按钮平时禁用，必须先勾选旁边的「我确认…」按钮才点亮；
 * 勾选动作发生在后果说明就在眼前的地方，确认本身就是一个要做的事。
 * 执行完自动取消勾选并重新禁用：**一次授权只管一次**，下一次还得重新确认。
 *
 * ⚠️ 2026-11-02：四个清除粒度**全部**纳入（「恢复默认设置」原来单独用 confirm()，
 * 而安卓 WebView 里 confirm 根本不弹 ⇒ 手机上点了没反应）。本项目**不再使用
 * `window.confirm`**，改由复选确认（此处）与自绘弹层（askConfirm）承担；
 * 门禁扫描 app.js 里出现 confirm( 即判红。
 */
function wireAck(ackId, btnId, action) {
  const ack = $(ackId), btn = $(btnId);
  ack.addEventListener('change', () => { btn.disabled = !ack.checked; });
  btn.addEventListener('click', () => {
    if (btn.disabled || !ack.checked) return;
    action();
    ack.checked = false;
    btn.disabled = true;
  });
}

/* ---------------- 自绘确认层 ---------------- */
/*
 * 为什么不用 window.confirm：安卓壳（MainActivity）没有 WebChromeClient，
 * WebView 对未实现的 onJsConfirm 直接按"取消"处理 —— 不弹窗、无反馈，
 * 用户看到的就是"点了没反应"。自绘层在桌面浏览器与 WebView 里行为一致。
 *
 * 用法：`if (!await askConfirm({ title, body })) return;`
 * 键盘：Enter 确认、Esc 取消（弹层打开时答题快捷键必须让路，见 keydown 处理）。
 */
let modalResolve = null;
function askConfirm({ title, body, okText = '确认', cancelText = '取消', danger = true }) {
  return new Promise((resolve) => {
    modalResolve = resolve;
    $('modalTitle').textContent = title;
    $('modalBody').textContent = body;
    $('modalOk').textContent = okText;
    $('modalCancel').textContent = cancelText;
    $('modalOk').className = danger ? 'btn danger' : 'btn primary';
    $('modal').hidden = false;
    $('modalOk').focus();
  });
}
function closeModal(ok) {
  if ($('modal').hidden) return;
  $('modal').hidden = true;
  const r = modalResolve;
  modalResolve = null;
  if (r) r(ok);
}

/**
 * 清空**当前词库**的学习进度（2.0.0 起按书操作；其他词库不碰）。
 *
 * ⚠️ **保留 settings**（2026-10-30 修）：设置现在是全局对象，天然不受影响。
 * 确认方式：复选确认（wireAck），不再有 confirm 弹窗 ——「建议先导出备份」
 * 写在勾选框文案里。
 */
function resetProgress() {
  const had = Object.keys(progress.cards).length;
  progress = normalizeProgress({ ...blankProgress(), times: [] });
  progress.settings = settings || progress.settings;
  flushProgress();
  renderSettings();
  renderStats();
  toast(`已清空当前词库的学习进度（${had} 张卡；设置与其他词库不受影响）`);
}

/**
 * 只清错词本。
 * 为什么单独给一个：错词本是"待巩固清单"，用户可能想让它重新开始积累，
 * 但不想丢掉已经学会的进度 —— 全清代价太大，不给这个入口就只能全清。
 */
function resetMistakes() {
  const n = progress.mistakes.length;
  const book = isQuizBook() ? '错题本' : '错词本';
  if (!n) { toast(`${book}已经是空的`); return; }
  progress.mistakes = [];
  flushProgress();
  renderSettings();
  renderStats();
  toast(`已清空${book}（${n} ${isQuizBook() ? '道' : '个'}${unitOf()}）`);
}

/**
 * 只把设置恢复默认。
 * 与"清空进度"互补：想重置偏好但保留学习记录时用这个。
 */
function resetSettings() {
  progress.settings = { ...DEFAULT_SETTINGS };
  flushProgress();
  renderSettings();
  toast('设置已恢复默认');
}

/**
 * 全部恢复出厂：**所有词库**的学习进度 + 全局设置一起清（2.0.0 语义升级）。
 * 单独留着是因为"我想从头再来一遍"是真实需求。⚠️ 导入的词库**本体**保留
 * （那是数据文件不是记录，删了就真没了 —— 想删书走「词库管理」的删除，那里有确认）。
 */
function factoryReset() {
  for (const b of bookList) {
    try { localStorage.removeItem(STORE_KEY(b.id)); } catch { /* 尽力 */ }
  }
  settings = { ...DEFAULT_SETTINGS };
  bookOptions = {};
  saveBookOptions();
  progress = normalizeProgress({ ...blankProgress(), times: [] });
  progress.settings = settings;
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* 尽力 */ }
  flushProgress();
  renderSettings();
  renderStats();
  toast('已恢复出厂：全部词库的学习记录与设置已清空（导入的词库文件保留）');
}

/* ---------------- 安卓壳的返回键 ---------------- */
/**
 * 安卓返回键的处理入口，由壳（MainActivity.kt）通过 evaluateJavascript 调用。
 *
 * 为什么由**页面**决定、而不是壳里自己判断：返回键该做什么完全取决于应用状态
 * （是否在统计页、是否已揭示答案、是否在看判定反馈）。壳里看不到这些状态，
 * 硬要猜就会做出「按返回直接退出、学习进度还在半途」这种行为。
 *
 * 约定：返回 true = 页面已处理（壳什么都不做）；false = 页面无事可做（壳退出应用）。
 * 这与浏览器「返回」的直觉一致：一层一层往回退，退到底才离开。
 */
function handleBack() {
  // 0) 参数/统计板块优先：切过去时答案/反馈并未被销毁，只是整个 stage 被隐藏，
  //    `#feedback` 可能仍是 visible。若不先处理这一层，下面的 `advance()` 会在
  //    用户看不见的地方把 state.idx 往前推——等于**静默跳过一张卡**。
  if (state.mode === 'stats' || state.mode === 'settings') { setMode('quiz'); return true; }

  // 1) 判定反馈还开着 → 先收起，等于"继续下一张"
  if (!$('feedback').hidden) { advance(); return true; }

  // 2) 过词/浏览模式已揭示释义 → 先收起来，别直接跳走
  //    （`flashRevealed` 是这两个模式共用的揭示标志，见 flashReveal()）
  if ((state.mode === 'flash' || state.mode === 'browse') && state.flashRevealed) {
    state.flashRevealed = false;
    renderCard();
    return true;
  }

  // 3) 过词 / 浏览（都属于学习板块的辅助）→ 回到「学新词」主线
  if (state.mode === 'flash' || state.mode === 'browse') { setMode('learn'); return true; }

  // 4) 已在主线且无待处理状态 → 交给壳退出应用
  return false;
}

/* ---------------- 只读调试句柄（供门禁探针断言内部状态，不提供写入口） ---------------- */
function installDebugHandle() {
  window.__cvt = Object.freeze({
    version: PROGRESS_VERSION,
    wordCount: () => state.wb?.words.length || 0,
    stateInfo: () => ({
      mode: state.mode, phase: state.phase, idx: state.idx,
      queueLen: state.queue.length, wbId: state.wbId,
      type: state.question?.type || null,
      answerIndex: state.question?.answerIndex ?? -1,
      optionCount: state.question?.options?.length ?? 0,
      word: currentItem()?.word || null,
      kind: currentItem()?.kind || null,
      batch: state.batch ? { ...state.batch } : null,
    }),
    /** 队列快照：用于验证「学必有考」的编排（每张学习卡后面必须紧跟它自己的测验） */
    queueSnapshot: () => ({
      queue: state.queue.map((x) => ({ word: x.word, kind: x.kind, type: x.type || null })),
      idx: state.idx,
      batch: state.batch ? { ...state.batch } : null,
    }),
    cardOf: (w) => {
      const c = getCard(w);
      return c ? { ...c, mastered: isMastered(c), effProf: +effProf(c).toFixed(4) } : null;
    },
    /** v3 熟练度模型：只读暴露，供门禁断言衰减与更新规则 */
    profOf: (w) => {
      const c = getCard(w);
      return c ? { p: +(c.p || 0).toFixed(4), lt: c.lt || 0, eff: +effProf(c).toFixed(4) } : null;
    },
    effProfOf: (w) => +effProf(getCard(w)).toFixed(4),
    /** 当前设置里一轮抽多少（门禁要断言"抽出来的条数 == 这个数"） */
    drawCountOf: () => progress.settings.drawCount,
    /** 抽 n 个「最生疏」的（只读仿真；不改任何状态） */
    sampleByProficiency: (n) => weakestFirst(
      drawPool(state.wb ? state.wb.words.map((x) => x.word) : []), n,
    ),
    learnedCount: () => drawPool(state.wb ? state.wb.words.map((x) => x.word) : []).length,
    batchInfo: () => ({
      size: state.batch?.size ?? 0,
      index: state.batch?.index ?? 0,
      words: (state.batchWords || []).slice(),
      mode: state.batchMode,
    }),
    /** 本条是否被 entry_repairs 改过（界面要据此提示「与书不一致」） */
    entryFixOf: (w) => {
      const e = state.byWord.get(w);
      return e && e.entry_fix ? { kind: e.entry_fix, sourceDef: e.source_def, sourcePos: e.source_pos } : null;
    },
    tipOf: (w) => state.tips.get(w) || null,
    tipCount: () => state.tips.size,
    /* ---- 2.0.0 多词库只读句柄（门禁探针断言用，不提供写入口） ---- */
    booksInfo: () => ({
      current: state.wbId,
      list: bookList.map((b) => ({
        id: b.id, name: b.name, count: b.count, source: b.source, kind: b.kind || 'vocab',
        current: b.id === state.wbId, ...bookProgressMeta(b.id),
      })),
    }),
    /** 导入词库（走真实的解析+入库+注册路径；文本或 JSON 对象皆可）—— 仅供门禁播种 */
    importFromText: (text, name) => importWordbook(String(text), name || ''),
    /** 备份 v2 载荷预览（同步读 localStorage + 内存缓存，不发下载） */
    backupPreview: () => buildBackupPayload(),
    progressKeyOf: (id) => STORE_KEY(id),
    /**
     * 测试专用：临时把某个词的助记从内存里摘掉，并**走真实的渲染路径**重画当前卡。
     *
     * 为什么需要它：助记覆盖到 100% 之后，队列里**再也走不到"没有助记的词"**这个分支，
     * 而那条守卫（没有助记就整块隐藏、不硬编）仍然必须被验证。合成一个词库外的词
     * 行不通 —— 队列是从词库生成的，词库外的词根本进不了队列（实测走不通）。
     * 所以改成"从真实数据里摘掉一条"：**被测的仍是真实的 fillTip 守卫，输入却可控**。
     *
     * 只动内存，不写 localStorage、不碰磁盘；用完请调 restoreTips() 还原。
     */
    dropTip: (w) => {
      const had = state.tips.get(w) || null;
      state.tips.delete(w);
      renderCard();
      return { hadTip: !!had, tipCount: state.tips.size };
    },
    restoreTips: (w, tip) => { if (tip) state.tips.set(w, tip); renderCard(); return state.tips.size; },
    masteredCount: () => countAll().mastered,
    isMastered: (w) => isMastered(getCard(w)),
    /* ---- 刷题板块（2.1.4）只读句柄 ---- */
    practiceInfo: () => ({
      chapters: practiceChaptersOf().map((c) => ({ key: c.key, label: c.label, count: c.keys.length })),
      filter: state.chapterFilter,
      batchSize: batchSizeOf(state.wbId),
      order: progress.settings.practiceOrder || 'order',
      queue: state.queue.map((x) => x.word),
    }),
    /* ---- 题库（2.1.0）只读句柄 ---- */
    isQuiz: () => isQuizBook(),
    quizInfo: () => ({
      kind: state.wb?.kind || 'vocab',
      count: state.wb?.questions?.length || 0,
      chapter: state.chapterFilter,
      chapters: chapterListOf(),
      /**
       * 返回**屏幕上这一份**：选项已打乱、字母已按显示顺序重标，`answer` 是显示字母。
       * 为什么不是源题目：门禁要断「标绿的集合 == 屏幕上的答案」，两边必须同一套字母；
       * 源题目本体另有 `questionOf()`，这里额外带一份 `sourceAnswer` 便于逐条追溯。
       */
      question: (() => {
        const src = questionOf(currentItem()?.word);
        const v = state.quizView;
        if (!src) return null;
        if (!v) return src;
        return {
          stem: v.stem, type: v.type, chapter: v.chapter, no: v.no,
          options: v.options.map((o) => ({ k: o.k, t: o.t })),
          answer: v.answer.slice(),
          sourceAnswer: v.sourceAnswer.slice(),
        };
      })(),
      picks: state.picks.slice(),
    }),
    /** 队列里每道题属于哪一章（门禁断言"章节筛选真的生效"用） */
    queueChapters: () => state.queue.map((x) => questionOf(x.word)?.chapter || ''),
    buildQuestion: (w, t) => {
      const q = buildQuestion(w, t);
      return q ? { type: q.type, word: q.word, options: q.options, answerIndex: q.answerIndex } : null;
    },
    /** 批量抽题做质量断言：每题必须 4 个互不相同的选项、且恰好 1 个正确 */
    sampleQuestions: (n) => {
      const out = [];
      const ws = state.wb.words;
      for (let i = 0; i < n; i++) {
        const e = ws[Math.floor(Math.random() * ws.length)];
        const t = QTYPES[Math.floor(Math.random() * QTYPES.length)];
        const q = buildQuestion(e.word, t);
        out.push(q && {
          type: t, word: q.word, options: q.options,
          answerIndex: q.answerIndex,
          correctText: t === 'en2cn' ? e.def : e.word,
        });
      }
      return out;
    },
    /**
     * 造一张「已经连对 n 次」的卡，用于断言「记住了」判据。
     * sameDay=true 表示这 n 次都发生在同一天（不该算记住）；false 表示跨天。
     */
    simulateCorrect: (w, n, sameDay = false) => {
      const c = migrateCard(getCard(w) || (progress.cards[w] = {
        s: STATE.LEARNING, i: 0, e: 2.5, d: localDayNum(), r: 0, l: 0,
      }));
      const base = localDayNum();
      c.a = (c.a || 0) + n;
      c.c = (c.c || 0) + n;
      c.k = n;
      c.fd = base;
      c.ld = sameDay ? base : base + Math.max(0, n - 1);
      c.s = STATE.REVIEW; c.i = 8;
      return { ...c, mastered: isMastered(c) };
    },
  });
}

/* ---------------- 词库激活与切换 ---------------- */
/**
 * 载入一本书到运行态：词条 / 助记 / 进度。**不弹任何确认**（那是 switchToBook 的事）。
 * 返回 false = 数据拿不到（导入书本体丢失等），调用方负责兜底。
 */
async function activateBook(id) {
  const entry = bookList.find((b) => b.id === id);
  if (!entry) return false;
  let wb = null;
  if (entry.source === 'imported') {
    const doc = await getImportedBook(id);
    if (!doc) return false;
    if (doc.kind === 'quiz') {
      if (!Array.isArray(doc.questions) || !doc.questions.length) return false;
      wb = quizDocToWb(doc);
    } else {
      if (!Array.isArray(doc.words) || !doc.words.length) return false;
      wb = doc;
    }
  } else {
    // 词库路径**相对页面**取（`./` 前缀）：桌面宿主与安卓壳的挂载点不同（见 server.mjs 注释）
    wb = await (await fetch(`./wordbooks/${entry.file}`)).json();
  }
  state.wbId = id;
  setCurrentBook(id);
  state.wb = wb;
  state.byWord = new Map(wb.words.map((w) => [w.word, w]));
  // 题库：题目本体另建索引；换书时清空，不能把上一本的题带进来
  state.qById = new Map((wb.questions || []).map((q) => [q.id, q]));
  state.chapterFilter = '';
  state.picks = [];

  // 助记技巧是内置书**可选**的独立文件；导入书没有（优雅降级，不硬编）
  state.tips = new Map();
  if (entry.source === 'builtin') {
    try {
      const r = await fetch(`./wordbooks/tips/${id}.json`);
      if (r.ok) {
        const tipsDoc = await r.json();
        for (const [k, v] of Object.entries(tipsDoc.tips || {})) {
          if (v && v.tip) state.tips.set(k, v);
        }
      }
    } catch { /* 没有助记文件就跳过 */ }
  }

  progress = loadProgress(id);
  // 换书必换会话：队列/批次/错标都是当前书的运行态，绝不能带到下一本书
  state.queue = []; state.idx = 0;
  state.batch = null; state.batchWords = []; state.batchMode = null;
  state.sessionWrong = new Set(); state.requeued = new Map();
  state.stats = { ok: 0, bad: 0 }; state.done = false;

  const count = wb.words.length;
  $('wbName').textContent = `${wb.name} · ${count} ${unitOf()}`;
  $('footInfo').textContent = `来源：${wb.source || '—'} · 进度存在本机` +
    (state.tips.size ? ` · 助记 ${state.tips.size}/${count}` : '');
  // 换书后章节筛选条/辅助条文案要立刻跟着换 ——
  // 从设置页切书时 setMode 不会被调用（那里只重画面板），漏了这句
  // 题库的「章节」下拉会跟着词库一起留在屏幕上（门禁抓到过）。
  updateChapterBar();
  syncLearnBarLabels();
  syncQuizCopy();
  // 背景水印是按书来的：题库里还印着「六级词汇」就露馅了
  const wm = document.querySelector('.bg-watermark');
  if (wm) wm.textContent = isQuizBook() ? '题库 · 客观判分' : '大学英语六级词汇 · 乱序';
  return true;
}

/** 切词库的唯一入口：会话进行中先自绘确认（丢弃的是队列，已答的题已计入原书成绩） */
async function switchToBook(id, opts = {}) {
  if (!id || id === state.wbId) return true;
  const entry = bookList.find((b) => b.id === id);
  if (!entry) { toast(isQuizBook() ? '题库不存在' : '词库不存在'); return false; }
  const board = boardOf(state.mode);
  const sessionLive = board !== 'stats' && board !== 'settings' &&
    (state.phase === 'answered' || (state.queue.length > 0 && !state.done));
  if (!opts.force && sessionLive) {
    const ok = await askConfirm({
      title: `切换到「${entry.name}」？`,
      body: `当前这一轮还没走完，切换会丢弃本轮队列。已答过的题都计入原${isQuizBook() ? '题库' : '词库'}的成绩，不受影响。`,
      okText: '切换', danger: false,
    });
    if (!ok) return false;
  }
  flushProgress();
  const okBoot = await activateBook(id);
  if (!okBoot) {
    toast('这本书的数据读不出来了，可能已损坏');
    return false;
  }
  if (board === 'stats') renderStats();
  else if (board === 'settings') { renderSettings(); renderBooks(); }
  else setMode(board === 'quiz' ? 'quiz' : 'learn');
  updateCounters();
  return true;
}

/* ---------------- 词库导入（TXT / CSV / JSON / 粘贴） ---------------- */
/*
 * 三条路（用户 2.0.0 拍板「全都要」）：
 *   ① 词表文件 / 粘贴文本：每行「单词 + 分隔符 + 释义」。分隔符按行内探测，
 *      优先级：制表符 > 竖线 > 分号 > 半角逗号 > 连续空格。
 *      不做单空格切分 —— 释义里的空格太常见，切了必然切坏。
 *   ② JSON 文件：接受 cet6.json 同构（{words:[{word,def,pos?}]}）、
 *      顶层数组 [{word,def}]、或 {data|list:[...]}；字段名做了常见别名映射。
 *   ③ 文件名 / 输入框名称作为书名；留空自动取名。
 * 结果统一报告：收录 N · 去重 K · 跳过 M（前 3 条原因写进 toast）。
 */
const IMPORT_MIN_WORDS = 5;    // 少于 5 个有效词条按误操作拒收，防止导入空文件

function parseWordListText(text) {
  const entries = [], skipped = [];
  const seen = new Set();
  let dup = 0;
  const lines = String(text).split(/\r?\n/);
  const SEP_RES = [/\t+/, /\s*\|\s*/, /\s*;\s*/, /,/, /\s{2,}/];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) continue;
    let parts = null;
    for (const re of SEP_RES) {
      const m = line.split(re);
      if (m.length >= 2 && m[0].trim() && m.slice(1).join(' ').trim()) { parts = m; break; }
    }
    if (!parts) {
      skipped.push(`第${i + 1}行没有可识别的分隔符（需要 制表符/|/;/,/连续空格）`);
      continue;
    }
    let word = parts[0].trim();
    const def = parts.slice(1).join(' ').trim();
    // 首行表头探测（word/单词 + 释义/definition 之类）
    if (i === 0 && /^(word|单词|词条|词汇|english|term)\b/i.test(word) &&
        /释义|意思|definition|meaning|中文|翻译/i.test(def)) continue;
    // 清理：包裹引号/括号、行号前缀「1. 」
    word = word.replace(/^["'“”‘’（(【\[]+|["'“”‘’）)】\]]+$/g, '')
               .replace(/^\d+[.、)．\s]+/, '').trim();
    if (!word || !def) {
      skipped.push(`第${i + 1}行「${line.slice(0, 24)}」缺单词或释义`);
      continue;
    }
    const key = word.toLowerCase();
    if (seen.has(key)) { dup++; continue; }
    seen.add(key);
    entries.push({ word, def });
  }
  return { entries, skipped, dup };
}

/* ---------------- 题库导入（JSON） ---------------- */
/*
 * 题库 JSON 与词库 JSON 是**两种**格式，靠字段区分：
 *   题库一定有 questions 数组（或 kind:"quiz"），每道题有 stem + options + answer。
 *
 * 最小形态（也是本项目内置示例的样子）：
 *   {
 *     "kind": "quiz",
 *     "name": "中国近现代史纲要 · 章节测验",
 *     "questions": [
 *       { "chapter": "导言测验", "no": 1, "type": "single",
 *         "stem": "中国近现代史，是指（）年以来的中国历史。",
 *         "options": [{ "k": "A", "t": "1840" }, { "k": "B", "t": "1841" }],
 *         "answer": ["A"] }
 *     ]
 *   }
 *
 * 兼容宽松写法（手写题库常见）：选项可以只给字符串数组（按 A/B/C/D 自动配字母，
 * 若字符串自带「A、」前缀则用它的字母）；answer 可写 "A" / "AB" / ["A","B"]；
 * type 可写 单选/多选/single/multi，缺失时按答案个数推断。
 */
const OPTION_PREFIX = /^\s*([A-Z])\s*[、.．)）:：]\s*/;

function isQuizPayload(obj) {
  if (!obj) return false;
  if (typeof obj === 'object' && !Array.isArray(obj) && obj.kind === 'quiz') return true;
  if (obj && typeof obj === 'object' && !Array.isArray(obj) && Array.isArray(obj.questions)) return true;
  // 顶层数组：只要第一项带 options 就按题库认（词库数组没有这个字段）
  if (Array.isArray(obj) && obj.length && obj[0] && typeof obj[0] === 'object' && obj[0].options) return true;
  return false;
}

function normOptions(raw) {
  const out = [];
  const push = (k, t) => {
    const text = String(t ?? '').trim();
    if (!text) return;
    out.push({ k: String(k).trim().toUpperCase(), t: text });
  };
  if (Array.isArray(raw)) {
    raw.forEach((it, i) => {
      const fallback = String.fromCharCode(65 + i);
      if (it && typeof it === 'object') {
        const k = it.k || it.key || it.letter || it.label || fallback;
        const t = it.t ?? it.text ?? it.value ?? it.label ?? '';
        push(k, t);
      } else {
        const s = String(it).trim();
        const m = s.match(OPTION_PREFIX);
        if (m) push(m[1], s.replace(OPTION_PREFIX, ''));
        else push(fallback, s);
      }
    });
  } else if (raw && typeof raw === 'object') {
    for (const [k, t] of Object.entries(raw)) push(k, t);
  }
  return out;
}

function normAnswer(raw) {
  if (raw == null) return [];
  const arr = Array.isArray(raw) ? raw : String(raw).split(/[\s,，、/|;；]+/);
  const keys = [];
  for (const it of arr) {
    if (it == null) continue;
    if (typeof it === 'number') { keys.push(String.fromCharCode(65 + it)); continue; }
    const s = String(it).trim().toUpperCase();
    if (!s) continue;
    if (/^[A-H]$/.test(s)) keys.push(s);
    else if (/^[A-H]+$/.test(s)) keys.push(...s.split(''));   // "AB"
    else {
      // 源数据写成「A、1840」这种整条：取开头的字母
      const m = s.match(/^([A-H])/);
      if (m) keys.push(m[1]);
    }
  }
  return [...new Set(keys)].sort();
}

function normQuizType(raw, answer) {
  const s = String(raw || '').toLowerCase();
  if (/multi|多选|多项/.test(s)) return 'multi';
  if (/single|单选|单项|判断/.test(s)) return 'single';
  return answer.length > 1 ? 'multi' : 'single';
}

function parseQuizJson(obj) {
  const arr = Array.isArray(obj) ? obj : obj.questions;
  if (!Array.isArray(arr)) return null;
  const questions = [], skipped = [];
  const seen = new Set();
  let dup = 0;
  let seq = 0;
  for (const it of arr) {
    if (!it || typeof it !== 'object') { skipped.push('一条题目不是对象'); continue; }
    seq++;
    const stem = String(it.stem || it.question || it.q || it.title || '').trim();
    const options = normOptions(it.options || it.choices || it.opts);
    const answer = normAnswer(it.answer ?? it.answers ?? it.correct ?? it.keys);
    if (!stem || options.length < 2 || !answer.length) {
      skipped.push(`第 ${seq} 题缺题干 / 选项不足 2 个 / 没有答案`);
      continue;
    }
    const keys = options.map((o) => o.k);
    const bad = answer.filter((k) => !keys.includes(k));
    if (bad.length) {
      skipped.push(`第 ${seq} 题答案 ${bad.join('/')} 不在选项 ${keys.join('/')} 里`);
      continue;
    }
    // 去重按「章节 + 题干」：同一道题在两个章节各考一次是真实的（源题库就有），
    // 只要章节不同就都留着；完全同章同题的重复才丢。
    const chapter = String(it.chapter || it.section || it.chapterName || '').trim();
    const key = `${chapter}\u0000${stem.replace(/\s+/g, '')}`;
    if (seen.has(key)) { dup++; continue; }
    seen.add(key);
    const no = Number(it.no ?? it.num ?? it.index ?? seq) || seq;
    questions.push({
      id: `q${String(questions.length + 1).padStart(3, '0')}`,
      no,
      chapter,
      type: normQuizType(it.type, answer),
      stem,
      options,
      answer,
    });
  }
  return { questions, skipped, dup };
}

/** 题库入库：和词库走同一条注册/存储/切换链路，只是形状不同 */
async function importQuizBook(payload, nameHint, srcLabel = 'JSON') {
  const parsed = parseQuizJson(payload);
  if (!parsed || parsed.questions.length < IMPORT_MIN_WORDS) {
    const why = parsed && parsed.skipped.length ? `；问题示例：${parsed.skipped[0]}` : '';
    toast(`导入被拒收：有效题目不足 ${IMPORT_MIN_WORDS} 道${why}`);
    return false;
  }
  const id = `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const name = (nameHint || payload.name || '').trim().slice(0, 40) ||
    `我的题库 ${new Date().toLocaleDateString('zh-CN')}`;
  const doc = {
    id, name, kind: 'quiz', source: payload.source || srcLabel,
    count: parsed.questions.length, questions: parsed.questions,
    importedAt: new Date().toISOString(), format: 3,
  };
  await saveImportedBook(doc);
  bookList.push({ id, name, count: doc.count, kind: 'quiz', source: 'imported', addedAt: doc.importedAt });
  saveRegistry();
  const bits = [`已导入题库「${name}」：${doc.count} 题`];
  if (parsed.dup) bits.push(`去重 ${parsed.dup}`);
  if (parsed.skipped.length) bits.push(`跳过 ${parsed.skipped.length} 道`);
  toast(bits.join(' · '));
  renderBooks();
  await switchToBook(id);
  return true;
}

function parseWordbookJson(obj) {
  let arr = null;
  if (Array.isArray(obj)) arr = obj;
  else if (obj && Array.isArray(obj.words)) arr = obj.words;
  else if (obj && Array.isArray(obj.data)) arr = obj.data;
  else if (obj && Array.isArray(obj.list)) arr = obj.list;
  else if (obj && Array.isArray(obj.entries)) arr = obj.entries;
  if (!arr) return null;
  const entries = [], skipped = [];
  const seen = new Set();
  let dup = 0;
  for (const it of arr) {
    let w = null, d = null, pos = null;
    if (typeof it === 'string') {
      const m = it.split(/\s*[|;\t]\s*|\s{2,}/);
      if (m.length >= 2) { w = m[0]; d = m.slice(1).join(' '); }
    } else if (it && typeof it === 'object') {
      w = it.word || it.headword || it.w || it.en || it.term || it.spell;
      d = it.def || it.definition || it.meaning || it.cn || it.zh ||
          it.trans || it.translation || it.desc || it.explain;
      pos = Array.isArray(it.pos) && it.pos.length ? it.pos : null;
    }
    if (!w || !d) { skipped.push('一条记录缺单词或释义'); continue; }
    const key = String(w).trim().toLowerCase();
    if (seen.has(key)) { dup++; continue; }
    seen.add(key);
    entries.push({ word: String(w).trim(), def: String(d).trim(), ...(pos ? { pos } : {}) });
  }
  return { entries, skipped, dup };
}

/** 导入总入口：payload = 文本（自动识别 JSON/词表）或已解析的 JSON 对象 */
async function importWordbook(payload, nameHint) {
  let parsed = null, srcLabel = '';
  if (typeof payload === 'string') {
    const t = payload.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try {
        const obj = JSON.parse(t);
        // 题库 JSON 与词库 JSON 分流（判据见 isQuizPayload）
        if (isQuizPayload(obj)) {
          return await importQuizBook(obj, nameHint, obj && obj.source ? obj.source : 'JSON');
        }
        parsed = parseWordbookJson(obj);
        srcLabel = 'JSON';
        if (obj && typeof obj.name === 'string' && !nameHint) nameHint = obj.name;
        if (obj && typeof obj.source === 'string') srcLabel = obj.source;
      } catch { parsed = null; }
    }
    if (!parsed) { parsed = parseWordListText(t); srcLabel = srcLabel || '词表'; }
  } else if (payload && typeof payload === 'object') {
    if (isQuizPayload(payload)) {
      return await importQuizBook(payload, nameHint, payload.source || 'JSON');
    }
    parsed = parseWordbookJson(payload);
    srcLabel = 'JSON';
    if (payload && typeof payload.source === 'string') srcLabel = payload.source;
  }
  if (!parsed || parsed.entries.length < IMPORT_MIN_WORDS) {
    const why = parsed && parsed.skipped.length ? `；问题示例：${parsed.skipped[0]}` : '';
    toast(`导入被拒收：有效词条不足 ${IMPORT_MIN_WORDS} 个${why}`);
    return false;
  }
  const id = `imp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const name = (nameHint || '').trim().slice(0, 40) ||
    `我的词库 ${new Date().toLocaleDateString('zh-CN')}`;
  const doc = {
    id, name, source: srcLabel || '用户导入', count: parsed.entries.length,
    words: parsed.entries, importedAt: new Date().toISOString(), format: 2,
  };
  await saveImportedBook(doc);
  bookList.push({ id, name, count: doc.count, source: 'imported', addedAt: doc.importedAt });
  saveRegistry();
  const bits = [`已导入「${name}」：${doc.count} 词`];
  if (parsed.dup) bits.push(`去重 ${parsed.dup}`);
  if (parsed.skipped.length) bits.push(`跳过 ${parsed.skipped.length} 行`);
  toast(bits.join(' · '));
  renderBooks();
  await switchToBook(id);          // 导入完自动切过去（会话进行中会先确认）
  return true;
}

async function importWordbookFile(file) {
  if (!file) return;
  const nameHint = file.name.replace(/\.(json|txt|csv)$/i, '').slice(0, 40);
  const r = new FileReader();
  r.onload = async () => {
    const text = String(r.result);
    if (/\.json$/i.test(file.name) || text.trim().startsWith('{') || text.trim().startsWith('[')) {
      try { await importWordbook(JSON.parse(text), nameHint); }
      catch { toast('导入失败：JSON 解析出错（也尝试过按词表解析）'); }
    } else {
      await importWordbook(text, nameHint);
    }
  };
  r.onerror = () => toast('文件读取失败');
  r.readAsText(file, 'utf-8');
}

/* ---------------- 词库管理 UI（设置板块） ---------------- */
function renderBooks() {
  const box = $('bookList');
  if (!box) return;
  box.innerHTML = '';
  for (const b of bookList) {
    const meta = bookProgressMeta(b.id);
    const isCur = b.id === state.wbId;
    const row = document.createElement('div');
    row.className = `bk-row${isCur ? ' current' : ''}`;
    row.dataset.id = b.id;
    row.innerHTML = `
      <div class="bk-main">
        <span class="bk-name">${escapeHtml(b.name)}</span>
        ${isCur ? '<span class="bk-tag">当前</span>' : ''}
        ${b.source === 'imported' ? '' : '<span class="bk-tag built-in">内置</span>'}
        ${b.kind === 'quiz' ? '<span class="bk-tag quiz">题库</span>' : ''}
        <span class="bk-meta">${b.count} ${b.kind === 'quiz' ? '题' : '词'} · 已学 ${meta.cards} · 记住 ${meta.mastered} · ${meta.days} 天</span>
      </div>
      ${hasNativeChaptersForBook(b) ? '' : `<label class="bk-batch" title="刷题模式下按每批次题数切分章节">每批次 <input type="number" class="bk-batch-input" data-batch-book="${escapeHtml(b.id)}" min="1" max="200" step="1" value="${batchSizeOf(b.id)}" aria-label="${escapeHtml(b.name)} 每批次题数"> 题</label>`}
      <div class="bk-actions">
        ${isCur ? '' : '<button class="btn" data-act="use">使用</button>'}
        ${b.source === 'imported'
          ? '<button class="btn" data-act="rename">重命名</button>'
          : ''}
        ${b.source === 'imported'
          ? '<button class="btn danger" data-act="del">删除</button>'
          : ''}
      </div>`;
    box.appendChild(row);
  }
  const empty = $('bookEmpty');
  if (empty) empty.hidden = bookList.length > 0;
}

/** 行内重命名：把书名换成输入框，Enter/失焦保存，Esc 取消（WebView 没有 prompt） */
function beginRenameBook(id) {
  const row = document.querySelector(`.bk-row[data-id="${CSS.escape(id)}"]`);
  const nameEl = row?.querySelector('.bk-name');
  if (!row || !nameEl || row.dataset.renaming) return;
  row.dataset.renaming = '1';
  const entry = bookList.find((b) => b.id === id);
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'bk-rename';
  input.maxLength = 40;
  input.value = entry?.name || '';
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  const finish = (save) => {
    delete row.dataset.renaming;
    if (save && entry) {
      const v = input.value.trim();
      if (v && v !== entry.name) renameBook(id, v);
      else renderBooks();
    } else renderBooks();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    e.stopPropagation();                       // 别让全局快捷键抢走按键
  });
  input.addEventListener('blur', () => finish(true));
}

function renameBook(id, newName) {
  const entry = bookList.find((b) => b.id === id);
  if (!entry) return;
  const v = String(newName).trim().slice(0, 40);
  if (!v) return;
  entry.name = v;
  saveRegistry();
  const doc = importedCache.get(id);
  if (doc) { doc.name = v; saveImportedBook(doc); }
  if (state.wbId === id) {
    $('wbName').textContent = `${state.wb.name} · ${state.wb.words.length} ${unitOf()}`;
  }
  renderBooks();
  toast(`已重命名为「${v}」`);
}

async function deleteBook(id) {
  const entry = bookList.find((b) => b.id === id);
  if (!entry || entry.source !== 'imported') return;
  const meta = bookProgressMeta(id);
  const ok = await askConfirm({
    title: `删除「${entry.name}」？`,
    body: `将删除这本 ${entry.count} ${entry.kind === 'quiz' ? '道题的题库' : '词的词库'}` +
      (meta.cards ? `，以及它的全部学习记录（${meta.cards} 张卡 · ${meta.days} 天）` : '（它还没有学习记录）') +
      '。内置词库 / 题库不受影响，删除无法撤销。',
    okText: entry.kind === 'quiz' ? '删除题库' : '删除词库',
  });
  if (!ok) return;
  await deleteImportedBook(id);
  try { localStorage.removeItem(STORE_KEY(id)); } catch { /* 尽力 */ }
  bookList = bookList.filter((b) => b.id !== id);
  saveRegistry();
  delete bookOptions[id]; saveBookOptions();
  if (state.wbId === id) {
    const fallback = bookList[0];
    if (fallback) {
      await activateBook(fallback.id);
      setMode('quiz');
    } else {
      $('wbName').textContent = '没有找到词库';
    }
  }
  renderBooks();
  toast(`已删除「${entry.name}」`);
}

/* ---------------- 启动 ---------------- */
async function boot() {
  wireEvents();
  bookOptions = loadBookOptions();
  if ('speechSynthesis' in window) {
    pickVoice();
    speechSynthesis.onvoiceschanged = pickVoice;
  }

  // ① 内置词库清单：manifest 是唯一来源（相对页面路径，两种宿主各自挂载，见 server.mjs）
  let manifest = { wordbooks: [] };
  try { manifest = await (await fetch('./wordbooks/index.json')).json(); } catch { /* 空清单兜底 */ }
  const builtins = (manifest.wordbooks || []).map((b) => ({
    id: b.id,
    name: b.name,
    count: b.count || 0,
    source: 'builtin',
    file: b.file,
    sourceName: b.source || '',
  }));

  // ② 导入词库注册表 + 本体预载（注册表里有、本体没了的僵尸条目直接摘除）
  const savedReg = loadRegistry() || [];
  for (const e of savedReg) {
    const doc = await getImportedBook(e.id);
    if (doc) importedCache.set(e.id, doc);
  }
  const aliveImported = savedReg.filter((e) => importedCache.has(e.id));
  bookList = [...builtins, ...aliveImported];
  saveRegistry();

  // ③ 全局设置（必须在 loadProgress 之前 —— normalizeProgress 会引用它）
  settings = loadGlobalSettings();

  // ④ 当前书：记住上次选择；无效（被删/损坏）就回第一本内置
  const want = currentBookId();
  let entry = bookList.find((b) => b.id === want);
  if (entry && !(await activateBook(entry.id))) {
    // 导入书本体损坏/丢失：摘掉僵尸条目，回退内置
    bookList = bookList.filter((b) => b.id !== entry.id);
    saveRegistry();
    entry = null;
  }
  if (!entry) entry = bookList[0];
  if (!entry) {
    $('wbName').textContent = '没有找到词库';
    $('hint').textContent = 'assets/wordbooks/ 下没有词库文件。可到「设置 → 词库管理」导入。';
    return;
  }
  const booted = entry.id === state.wbId ? true : await activateBook(entry.id);
  if (!booted) return;

  /*
   * 首屏必须走 setMode(state.mode)（state.mode 初始为 'quiz'），
   * 不能直接 buildQueue()：不带 only 的组队会排出「新词 + 复习」混合队列，
   * 等于在测验板块里学新词、答题（2026-11-01 用户报告）。
   * 学过为 0 时首屏会落到 showDone() 的测验空态，引导去学习板块。
   */
  setMode(state.mode);
  installDebugHandle();
  // 安卓壳的返回键入口（桌面浏览器上没人调用它，留着无害）
  window.__cvtHandleBack = handleBack;
}

boot();
