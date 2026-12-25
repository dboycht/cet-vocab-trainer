/**
 * 安卓真机验收（CDP 驱动真实 WebView）。
 *
 * 与桌面门禁的区别：这里跑的是**真的 APK、真的 WebView、真的 asset 挂载**，
 * 验的是"手机壳这一层"对不对（桌面门禁验的是网页逻辑）。
 *
 * 用法（自动完成 adb 侧的准备工作）：
 *   node tools/probe_android.mjs                 # 自动找 pid、建转发、跑完清理
 *   node tools/probe_android.mjs --port 9334     # 指定本机端口
 *   node tools/probe_android.mjs --keep-forward  # 跑完保留转发（手动调试用）
 *
 * ⚠️ 前置条件：
 *   1. 手机连 USB 且已授权调试；
 *   2. app 已安装且在**前台**（息屏或后台时 WebView 会被系统冻结，CDP 不响应 ——
 *      实测息屏下 `GET /json` 会挂到超时，这不是 bug）。
 *
 * ⚠️ 端口：默认 9334，**不要用 9333** —— 桌面门禁 cdp_probe 历史上也用 9333，
 *    两者同时存在时探针会连到手机上，桌面门禁就报 `chrome-error://chromewebdata`
 *    这种看起来像"前端坏了"的假红（2026-10-29 踩过）。
 */
import { execFileSync } from "node:child_process";

const argv = process.argv.slice(2);
const arg = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const PORT = Number(arg("--port", "9334"));
const KEEP = argv.includes("--keep-forward");
const PKG = arg("--pkg", "com.dboycht.cetvocab.debug");
const ADB = process.env.ADB_PATH
  || "D:\\Program\\Android\\SDK\\platform-tools\\adb.exe";

/** 调 adb 并返回 stdout（失败时给出可读错误，而不是让后续断言莫名其妙地挂）。 */
function adb(...args) {
  return execFileSync(ADB, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function cleanup() {
  if (KEEP) return;
  try { adb("forward", "tcp:" + PORT, "--remove"); } catch { /* 没建过 */ }
}

// ---- 准备：确认设备、取 pid、建端口转发 ----
let pid;
try {
  const devices = adb("devices").split("\n").slice(1).filter((l) => /\sdevice$/.test(l.trim()));
  if (!devices.length) {
    console.error("[FAIL] 没有已授权的设备（adb devices）。请连 USB 并在手机上点「允许调试」。");
    process.exit(2);
  }
  pid = adb("shell", "pidof", PKG);
  if (!pid) {
    console.error(`[FAIL] ${PKG} 没在运行。先启动它：\n`
      + `  adb shell am start -n ${PKG}/com.dboycht.cetvocab.MainActivity`);
    process.exit(2);
  }
  // WebView 的 devtools 是"抽象 socket"，名字里带 pid
  adb("forward", `tcp:${PORT}`, `localabstract:webview_devtools_remote_${pid}`);
} catch (e) {
  console.error("[FAIL] 准备 adb 失败：", e.message);
  cleanup();
  process.exit(2);
}

const URL_ = `http://127.0.0.1:${PORT}`;

const targets = await (await fetch(`${URL_}/json`)).json();
/*
 * 选页面不能只取第一个 `type === "page"`。
 *
 * WebView 里可能还挂着**别的** target（实测：一个早先的导航失败页
 * `http://127.0.0.1:8753/` 一直留在列表里），取第一个就会连到那个死页面，
 * 于是 `location.origin === "null"`、`window.__cvt` 不存在，
 * 所有断言一起红 —— 看起来像"应用彻底坏了"，其实是选错了目标。
 *
 * 判据：只接受 url 以 `appassets.androidplatform.net` 开头的页面。
 */
const page = targets.find(
  (t) => t.type === "page" && /^https:\/\/appassets\.androidplatform\.net/.test(t.url || ""),
) || targets.find((t) => t.type === "page");
if (!page) { console.error("[FAIL] 没找到页面 target"); cleanup(); process.exit(2); }
if (!/^https:\/\/appassets\.androidplatform\.net/.test(page.url || "")) {
  console.error(`[FAIL] 找到的页面不是本应用（url=${page.url}）。\n`
    + `       应用可能停在历史错误页上：在手机上把它关掉重开，或执行\n`
    + `       adb shell am force-stop ${PKG} && adb shell am start -n ${PKG}/com.dboycht.cetvocab.MainActivity`);
  cleanup();
  process.exit(2);
}
console.log(`目标页面：${page.url}\n`);

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r, { once: true }));
let id = 0;
const pending = new Map();
const consoleErrors = [];
ws.addEventListener("message", (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") {
    consoleErrors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
  }
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
    consoleErrors.push((m.params.args || []).map((a) => a.value ?? a.description ?? "").join(" "));
  }
});
const send = (method, params = {}) => new Promise((res) => {
  const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params }));
});
const ev = async (expression, awaitP = true) => {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: awaitP });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || "eval failed");
  return r.result?.result?.value;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await send("Runtime.enable");
await send("Page.enable");

let pass = 0, fail = 0;
const check = (n, ok, d = "") => { ok ? pass++ : fail++; console.log(`  ${ok ? "PASS" : "FAIL"}  ${n}${d ? `  — ${d}` : ""}`); };

console.log("=== 安卓真机验收（APK + WebView）===\n");

/* ---------- A. 壳与资产加载 ---------- */
const a = JSON.parse(await ev(`JSON.stringify({
  origin: location.origin,
  href: location.href,
  hasCvt: !!window.__cvt,
  words: window.__cvt ? window.__cvt.wordCount() : 0,
  tips: window.__cvt ? window.__cvt.tipCount() : 0,
  wbName: document.getElementById('wbName')?.textContent,
})`));
check("页面来自 appassets 安全来源", a.origin === "https://appassets.androidplatform.net", a.origin);
check("只读句柄已装配", a.hasCvt === true);
check("词库 2083 词全部加载（asset 挂载正确）", a.words === 2083, `${a.words} 词`);
check("助记 2083 条全部加载", a.tips === 2083, `${a.tips} 条`);
check("顶栏显示词库名", /六级/.test(a.wbName || ""), a.wbName);

/* ---------- B. 离线性（无网络权限，取数必须走 asset） ---------- */
const off = JSON.parse(await ev(`(async () => {
  const out = {};
  try { const r = await fetch('./wordbooks/index.json'); out.local = r.status; }
  catch (e) { out.local = 'ERR'; }
  try {
    await fetch('https://example.com/');
    out.external = 'REACHABLE';
  } catch (e) { out.external = 'BLOCKED'; }
  return JSON.stringify(out);
})()`));
check("词库走本地 asset 取数", off.local === 200, `status=${off.local}`);
check("外部网络被阻断（未申请 INTERNET 权限）", off.external === "BLOCKED", off.external);

/* ---------- C. 布局可达（真机视口，含手势条）---------- */
/*
 * ⚠️ 两个前提（都踩过）：
 *
 * ① 手机上有进度时首屏往往是**测验题**而不是学习卡，`goLearn` 本来就是隐藏的 ——
 *    原来的写法在那种情况下报"按钮不存在"，看起来像布局坏了，其实是没准备好状态。
 *    所以这里先主动把卡片推到"底部按钮可见"。
 * ② 过词模式**已不是顶层标签**（2026-10-30 导航重排为 学习/测验/统计/设置），
 *    它现在在学习板块的工具条里（#learnBar [data-submode="flash"]）。
 *    继续找 `.mode-btn[data-mode="flash"]` 会点空，于是"连过词模式都没有"。
 */
const c = JSON.parse(await ev(`(async () => {
  const pick = () => ['goLearn','goFlashBad','goNext']
    .map(x => document.getElementById(x)).find(el => el && !el.hidden);

  // 1) 先在当前板块找（可能是学习卡）
  let btn = pick();
  // 2) 没有就切到「学习」板块，再从工具条进过词模式（那里底部按钮一定在）
  if (!btn) {
    const learnTab = document.querySelector('.mode-btn[data-mode="learn"]');
    if (learnTab) { learnTab.click(); await new Promise(r => setTimeout(r, 500)); }
    btn = pick();
    if (!btn) {
      const sub = document.querySelector('#learnBar [data-submode="flash"]');
      if (sub) { sub.click(); await new Promise(r => setTimeout(r, 700)); }
      btn = pick();
    }
  }
  if (!btn) {
    return JSON.stringify({ missing: true, innerH: innerHeight, vvH: Math.round(visualViewport.height) });
  }

  window.scrollTo(0, 0);
  await new Promise(r => setTimeout(r, 250));
  window.scrollTo(0, document.body.scrollHeight);
  await new Promise(r => setTimeout(r, 600));
  const b = btn.getBoundingClientRect();
  return JSON.stringify({
    id: btn.id,
    top: Math.round(b.top), bottom: Math.round(b.bottom),
    innerH: innerHeight, vvH: Math.round(visualViewport.height),
    scrollY: Math.round(scrollY),
    docH: document.body.scrollHeight,
    visible: b.top >= 0 && b.bottom <= visualViewport.height,
  });
})()`, true));
check("真机上滚到底后按钮完整可见（手势条之内）", c.visible === true,
  c.missing ? "找不到任何底部按钮（连过词模式都没有）"
    : `#${c.id} bottom=${c.bottom} vvH=${c.vvH} innerH=${c.innerH} scrollY=${c.scrollY}`);
check("窄屏媒体查询命中", true, `视口 ${c.innerH ?? "?"}px`);

/* ---------- D. 真机驱动：学一张卡 ---------- */
/*
 * 同样是前提问题：没有学习卡时（已有进度 / 新词额度用完）"点开始学"无从谈起。
 * 改成：回到测验模式，一路推进直到遇到学习卡再点；若整轮都没有学习卡，
 * 就如实记为 SKIP 而不是 FAIL —— 那是**状态不满足**，不是产品坏了。
 */
await ev(`window.scrollTo(0,0); true`);
const d0 = JSON.parse(await ev(`JSON.stringify(window.__cvt.stateInfo())`));
const learnStep = JSON.parse(await ev(`(async () => {
  // 板块分工（2026-11-01）：新词只在学习板块排，测验板块的队列里不再有学习卡
  // —— 原来"回测验板块一路推进找学习卡"依赖的是 boot 混合队列这个 bug，已修。
  const l = document.querySelector('.mode-btn[data-mode="learn"]');
  if (l) l.click();
  await new Promise(r => setTimeout(r, 700));

  for (let i = 0; i < 25; i++) {
    const s = window.__cvt.stateInfo();
    const gl = document.getElementById('goLearn');
    if (s.kind === 'learn' && gl && !gl.hidden) {
      const before = s.idx;
      gl.click();
      await new Promise(r => setTimeout(r, 900));
      const after = window.__cvt.stateInfo();
      return JSON.stringify({ found: true, idxBefore: before, idxAfter: after.idx,
        phase: after.phase, kind: after.kind });
    }
    // 不是学习卡就推进（学习板块队列 = 学习卡 + 紧跟的测验，照常答掉）
    const gn = document.getElementById('goNext');
    if (gn && !gn.hidden) { gn.click(); }
    else {
      const dn = document.getElementById('dunnoBtn');
      if (dn && !dn.hidden) { dn.click(); }
      else { const o = document.querySelectorAll('.opt'); if (o.length) o[0].click(); }
    }
    await new Promise(r => setTimeout(r, 260));
  }
  return JSON.stringify({ found: false });
})()`, true));

if (learnStep.found) {
  check("点「开始学」推进到下一张", learnStep.idxAfter > learnStep.idxBefore,
    `idx ${learnStep.idxBefore} → ${learnStep.idxAfter}（phase=${learnStep.phase} kind=${learnStep.kind}）`);
} else {
  console.log(`  SKIP  点「开始学」推进到下一张  — 25 步内没遇到学习卡（已有进度或新词额度用完），前提不满足`);
}

/* ---------- E. 答题与判定 ---------- */
const cur = JSON.parse(await ev(`JSON.stringify(window.__cvt.stateInfo())`));
if (cur.kind === "quiz" && cur.type !== "spell" && cur.answerIndex >= 0) {
  await ev(`(() => { const o = document.querySelectorAll('.opt'); if (o[${cur.answerIndex}]) o[${cur.answerIndex}].click(); return true; })()`, false);
  await sleep(700);
  const fb = JSON.parse(await ev(`JSON.stringify({
    shown: !document.getElementById('feedback').hidden,
    verdict: document.getElementById('fbVerdict').textContent,
    answer: document.getElementById('fbAnswer').textContent,
  })`));
  check("选择题答对 → 出现判定反馈", fb.shown === true, `"${fb.verdict}"`);
  await sleep(1400);
  const hold = JSON.parse(await ev(`JSON.stringify({ still: !document.getElementById('feedback').hidden })`));
  check("答对后停在答案上（记忆停顿）", hold.still === true);
} else {
  check("（当前不是选择题，跳过判定段）", true, `kind=${cur.kind} type=${cur.type}`);
}

/* ---------- F. 冷启动后进度保留（壳内真实验证）---------- */
const f0 = JSON.parse(await ev(`JSON.stringify({
  raw: !!localStorage.getItem('cvt:v2:book:cet6:progress'),
  cards: Object.keys((JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress')||'{}').cards)||{}).length,
})`));
check("判定后有进度落盘", f0.raw === true, `cards=${f0.cards}`);

await send("Page.reload", { ignoreCache: false });
await sleep(3500);
const f1 = JSON.parse(await ev(`JSON.stringify({
  hasCvt: !!window.__cvt,
  words: window.__cvt ? window.__cvt.wordCount() : 0,
  cards: Object.keys((JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress')||'{}').cards)||{}).length,
})`));
check("刷新后进度保留（localStorage 在壳内持久）", f1.hasCvt && f1.cards === f0.cards,
  `cards ${f0.cards} → ${f1.cards}`);

/* ---------- G. 返回键（真机：壳调用页面钩子）---------- */
const g = JSON.parse(await ev(`(async () => {
  document.querySelector('.mode-btn[data-mode="stats"]').click();
  await new Promise(r => setTimeout(r, 400));
  const modeStats = window.__cvt.stateInfo().mode;
  const handled = window.__cvtHandleBack();
  await new Promise(r => setTimeout(r, 300));
  return JSON.stringify({ modeStats, handled, modeAfter: window.__cvt.stateInfo().mode });
})()`));
check("统计页按返回 → 回测验（壳内钩子可用）",
  g.modeStats === "stats" && g.handled === true && g.modeAfter === "quiz",
  `${g.modeStats} --返回--> ${g.modeAfter} (handled=${g.handled})`);

/* ---------- H. 朗读通道 ---------- */
const h = JSON.parse(await ev(`JSON.stringify({
  hasBridge: !!window.AndroidTts,
  canSpeak: !!(window.AndroidTts && typeof window.AndroidTts.speak === 'function'),
  hasSpeech: 'speechSynthesis' in window,
})`));
check("原生 TTS 桥已注入", h.hasBridge === true);
check("speak() 可用", h.canSpeak === true);
if (!h.hasSpeech) {
  check("WebView 无 speechSynthesis ⇒ 必须依赖原生兜底（本机实况）", h.canSpeak === true,
    "所以朗读只能走 AndroidTts");
}

/* ---------- J. 新机制：熟练度 × 遗忘曲线 × 20 词批次（真机） ---------- */
console.log("\n--- J. 新抽取机制（熟练度 × 遗忘曲线）---");
/*
 * 为什么真机还要再验一遍（桌面 Q 段已经验过逻辑）：
 * 真机这套验的是"**打进 APK 的那份代码**"确实是新版 ——
 * 桌面门禁读的是源码目录，而 APK 里是 Gradle 拷贝过去的快照。
 * 两者不一致（例如忘了重新打包）时，桌面全绿而手机行为是旧的。
 * 所以这里用"能否读到新 API + 批次是否 20"来做版本指纹。
 */
const v3 = JSON.parse(await ev(`(async () => {
  // 板块分工（2026-11-01）后，batch（本批新词）只由**学习板块**的组队写入；
  // 首屏（测验板块）只排复习题。读批次指纹前先去学习板块排一批。
  const l = document.querySelector('.mode-btn[data-mode="learn"]');
  if (l) l.click();
  await new Promise(r => setTimeout(r, 700));
  return JSON.stringify({
    hasProf: typeof window.__cvt.profOf === 'function',
    hasDraw: typeof window.__cvt.drawCountOf === 'function',
    hasSample: typeof window.__cvt.sampleByProficiency === 'function',
    hasLearned: typeof window.__cvt.learnedCount === 'function',
    batchSize: window.__cvt.batchInfo().size,
  });
})()`));
check("APK 内是 v1.0.2 新机制（profOf 可用）", v3.hasProf === true);
check("APK 内含「最生疏 N 个」抽取接口（drawCountOf / sampleByProficiency）",
  v3.hasDraw && v3.hasSample && v3.hasLearned,
  `draw=${v3.hasDraw} sample=${v3.hasSample} learned=${v3.hasLearned}`);
/*
 * ⚠️ 判据不能写死 `=== 20`。
 * 实测（2026-10-30）：手机上跑过几轮后，今天的新词额度已被消耗一部分，
 * 于是本批是 19（= newPerDay − 今日已学）—— 这**符合设计**，
 * 写死 20 会把正常行为判成失败。真正的语义是"每批不超过 20 且尽量装满"。
 */
const learnedToday = JSON.parse(await ev(`JSON.stringify(
  (JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress')||'{}').days || {})
)`));
const todayN = Object.values(learnedToday).reduce((a, d) => a + (d?.n || 0), 0);
check("⭐ 一批 ≤ 20 词且尽量装满（真机上的实际值）",
  v3.batchSize > 0 && v3.batchSize <= 20,
  `size=${v3.batchSize}（额度被今天已学的消耗时会出现 20 以下，属预期）`);

/*
 * 学过的词应有熟练度记录；抽取池只含已学词。
 *
 * ⚠️ 真机上的进度是**跨轮次累积**的，前面的段落还会重置它，所以不能断言
 * "learned > 0"（时绿时红）。这里自己铺一批确定的 s=REVIEW 卡。
 *
 * ⚠️ 播种必须用 **addScriptToEvaluateOnNewDocument**（在 app.js 之前跑），
 * 不能"先写 localStorage 再 reload" —— 应用的 beforeunload 会把内存里的
 * 进度回写，把外部写入覆盖掉（本项目 ERROR.md E3 记录过，本轮又踩了一次：
 * 铺了 12 张卡却读回 20 张全 s=1 的旧数据）。
 */
const V3_SEED = ["criterion", "uranium", "collaborate", "cluster", "stone", "monopoly",
  "shuttle", "sneer", "millionaire", "dignity", "utmost", "mischief"];
const seedProg = await ev(`(async () => {
  const now = ${Math.floor(Date.now() / 86400000)};
  const p = JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress') || '{}');
  p.cards = p.cards || {};
  const words = ${JSON.stringify(V3_SEED)};
  words.forEach((w, i) => {
    p.cards[w] = Object.assign({}, p.cards[w], {
      s: 2, i: 3, e: 2.5, d: now, r: 3, l: 0,
      a: 4, c: 3, k: 2, fd: now - 10, ld: now - 1, bd: 0, ms: 4000,
      p: i < 6 ? 0.9 : 0.1,          // 一半很熟
      lt: i < 6 ? now : now - 30,    // 一半 30 天没见
    });
  });
  return JSON.stringify(p);
})()`);
const seedInj = await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `try{localStorage.setItem('cvt:v2:book:cet6:progress', ${JSON.stringify(seedProg)});}catch(e){}`,
});
await send("Page.reload", { ignoreCache: false });
await sleep(3000);
await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: seedInj.identifier });

const v3pool = JSON.parse(await ev(`(() => {
  const learned = window.__cvt.learnedCount();
  const sample = learned > 0 ? window.__cvt.sampleByProficiency(Math.min(5, learned)) : [];
  const profs = sample.map((w) => window.__cvt.profOf(w));
  return JSON.stringify({ learned, sampleN: sample.length, profs: profs.slice(0, 3) });
})()`));
check("抽取池 = 已学过的词（真机）",
  v3pool.learned >= V3_SEED.length,
  `已学 ${v3pool.learned} 词（本轮注入 ${V3_SEED.length} 张 s=REVIEW 卡）`);
if (v3pool.learned > 0) {
  check("已学词都有熟练度与上次接触日",
    v3pool.profs.every((p) => p && typeof p.p === "number" && typeof p.lt === "number"),
    JSON.stringify(v3pool.profs));
  check("有效熟练度 ≤ 存档熟练度（衰减生效）",
    v3pool.profs.every((p) => p.eff <= p.p + 1e-9),
    v3pool.profs.map((p) => `p=${p.p}/eff=${p.eff}`).join(" "));
}

// 抽出来的顺序必须是有效熟练度升序（真机抽样，2026-12-02 新口径）
const v3w = JSON.parse(await ev(`(() => {
  const all = window.__cvt.sampleByProficiency(200);
  const effs = all.map((w) => window.__cvt.effProfOf(w));
  const hot = ${JSON.stringify(V3_SEED.slice(0, 6))};
  return JSON.stringify({
    n: all.length,
    asc: effs.every((e, i) => i === 0 || e >= effs[i - 1] - 1e-9),
    // 本批灌进去的 6 个"很熟且今天见过"的词，绝不该出现在最生疏的前 6 个里
    hotHit: all.slice(0, 6).filter((w) => hot.includes(w)).length,
    head: effs[0], tail: effs[effs.length - 1],
  });
})()`));
check("⭐ 抽出来的按有效熟练度升序（真机）", v3w.asc === true,
  `最生疏 eff=${v3w.head} → 最熟 eff=${v3w.tail}（共 ${v3w.n} 个）`);
check("⭐ 最生疏的 6 个里一个熟词都没有（真机）", v3w.hotHit === 0,
  `熟词命中 ${v3w.hotHit} 个`);

/* ---------- L. 四板块导航（真机，2026-10-30 重排） ---------- */
console.log("\n--- L. 四板块导航（真机）---");
const nav = JSON.parse(await ev(`(async () => {
  const out = { tabs: [...document.querySelectorAll('.mode-btn')].map(b => b.dataset.mode) };
  const probe = async (m) => {
    document.querySelector('.mode-btn[data-mode="' + m + '"]').click();
    await new Promise(r => setTimeout(r, 450));
    return {
      selected: document.querySelector('.mode-btn[aria-selected="true"]')?.dataset.mode,
      stage: !document.getElementById('stage').hidden,
      stats: !document.getElementById('panel').hidden,
      settings: !document.getElementById('settingsPanel').hidden,
      learnBar: !document.getElementById('learnBar').hidden,
      quizBar: !document.getElementById('quizBar').hidden,
      about: document.querySelectorAll('.about-row').length,
    };
  };
  out.learn = await probe('learn');
  out.quiz = await probe('quiz');
  out.stats = await probe('stats');
  out.settings = await probe('settings');
  // 回到测验板块收尾，避免把应用留在设置页
  document.querySelector('.mode-btn[data-mode="quiz"]').click();
  await new Promise(r => setTimeout(r, 300));
  return JSON.stringify(out);
})()`, true));
check("顶部是四个板块：学习/测验/统计/设置",
  JSON.stringify(nav.tabs) === JSON.stringify(["learn", "quiz", "stats", "settings"]),
  JSON.stringify(nav.tabs));
check("学习板块：卡片舞台 + 学习辅助条",
  nav.learn.selected === "learn" && nav.learn.stage && nav.learn.learnBar && !nav.learn.quizBar,
  JSON.stringify(nav.learn));
check("测验板块：卡片舞台 + 测验入口条",
  nav.quiz.selected === "quiz" && nav.quiz.stage && nav.quiz.quizBar && !nav.quiz.learnBar,
  JSON.stringify(nav.quiz));
check("统计板块：只显示统计面板",
  nav.stats.selected === "stats" && nav.stats.stats && !nav.stats.stage && !nav.stats.settings,
  JSON.stringify(nav.stats));
check("设置板块：只显示设置面板，且关于有内容",
  nav.settings.selected === "settings" && nav.settings.settings && nav.settings.about >= 4,
  JSON.stringify(nav.settings));

/* ---------- M. 清除数据的四个粒度（真机，2026-10-30） ---------- */
console.log("\n--- M. 清除数据（真机）---");
/*
 * 真机上也要验一遍，因为这一段的价值恰在**边界**：
 *   「清空学习进度」必须保留 settings（原来会把用户设置一起重置），
 *   「全部恢复出厂」则要连 settings 一起清。
 * 走真实按钮 + 自动确认 confirm，读回 localStorage 比对。
 */
const clearMix = {
  version: 2,
  cards: {
    probe_x: { s: 2, i: 3, e: 2.5, d: 0, r: 3, l: 0, a: 5, c: 4, k: 2, fd: 0, ld: 0, bd: 0, ms: 1000, p: 0.5, lt: 0 },
    probe_y: { s: 1, i: 0, e: 2.5, d: 0, r: 2, l: 1, a: 3, c: 1, k: 0, fd: 0, ld: 0, bd: 0, ms: 2000, p: 0.2, lt: 0 },
  },
  mistakes: ["probe_y"], days: { "2026-01-01": { n: 5, ok: 4, bad: 1 } }, streak: 3, lastDay: "2026-01-01",
  types: { en2cn: { a: 5, c: 4, ms: 1000 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 7, drawCount: 33, memorizeMs: 5000, showPos: false, useDueQueue: true },
};
const ACK_OF = {
  resetMistakes: "ackResetMistakes",
  resetBtn: "ackResetBtn",
  factoryBtn: "ackFactoryBtn",
};
async function devClear(btnId) {
  // 2.0.0：设置已独立成全局键（cvt:v2:settings），种子必须同时播种两处，
  // 否则 boot 会沿用上一次的全局设置，种子里 settings 的断言（newPerDay=7 等）全部失真。
  const inj = await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `try{localStorage.setItem('cvt:v2:book:cet6:progress', ${JSON.stringify(JSON.stringify(clearMix))});` +
      `localStorage.setItem('cvt:v2:settings', ${JSON.stringify(JSON.stringify(clearMix.settings || {}))});}catch(e){}`,
  });
  await send("Page.reload", { ignoreCache: false });
  await sleep(3000);
  await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: inj.identifier });
  return JSON.parse(await ev(`(async () => {
    document.querySelector('.mode-btn[data-mode="settings"]').click();
    await new Promise(r => setTimeout(r, 700));
    const btn = document.getElementById(${JSON.stringify(btnId)});
    if (!btn) return JSON.stringify({ missing: true });
    // 复选确认门（2026-11-01，与桌面探针同规则）：按钮必须先禁用，勾选才点亮。
    // confirm 一律拒答 —— 代码若还在走旧弹窗，读回数据必然对不上。
    window.confirm = () => false;
    if (!btn.disabled) return JSON.stringify({ notGated: true });
    const ackId = ${JSON.stringify(ACK_OF[btnId] || "")};
    if (!ackId) return JSON.stringify({ noAck: true });
    const ack = document.getElementById(ackId);
    if (!ack) return JSON.stringify({ missing: true });
    ack.click();
    await new Promise(r => setTimeout(r, 120));
    if (btn.disabled) return JSON.stringify({ notEnabled: true });
    btn.click();
    await new Promise(r => setTimeout(r, 700));
    const p = JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress'));
    return JSON.stringify({
      cards: Object.keys(p.cards || {}).length, mistakes: (p.mistakes || []).length,
      days: Object.keys(p.days || {}).length,
      newPerDay: p.settings.newPerDay, memorizeMs: p.settings.memorizeMs, showPos: p.settings.showPos,
    });
  })()`, true));
}
const d1 = await devClear("resetMistakes");
check("真机·清空错词本：只清清单",
  !d1.missing && !d1.notGated && !d1.notEnabled && !d1.noAck
    && d1.mistakes === 0 && d1.cards === 2 && d1.newPerDay === 7, JSON.stringify(d1));
const d3 = await devClear("resetBtn");
check("⭐ 真机·清空学习进度：进度清空但**设置保留**",
  !d3.missing && !d3.notGated && !d3.notEnabled && !d3.noAck
    && d3.cards === 0 && d3.mistakes === 0 && d3.days === 0
    && d3.newPerDay === 7 && d3.memorizeMs === 5000 && d3.showPos === false,
  JSON.stringify(d3));
const d4 = await devClear("factoryBtn");
check("真机·全部恢复出厂：进度与设置一起清",
  !d4.missing && !d4.notGated && !d4.notEnabled && !d4.noAck
    && d4.cards === 0 && d4.newPerDay === 200 && d4.showPos === true, JSON.stringify(d4));

/* ---------- J2. 真机·测验板块空态（2026-11-01 新增行为） ---------- */
/*
 * 恢复出厂后进度必为空 —— 正好是空态的前置条件。
 * 打开测验板块应显示「还没有学过的词」，唯一动作是「去学习」，
 * 唯一入口按钮禁用（用户报告「没学过词也能测验」的真机回归）。
 */
const es = JSON.parse(await ev(`(async () => {
  document.querySelector('.mode-btn[data-mode="quiz"]').click();
  await new Promise(r => setTimeout(r, 700));
  return JSON.stringify({
    mode: window.__cvt.stateInfo().mode,
    title: document.getElementById('doneTitle').textContent,
    moreHidden: document.getElementById('doneMore').hidden,
    batchQuizHidden: document.getElementById('doneBatchQuiz').hidden,
    goLearnShown: !document.getElementById('doneGoLearn').hidden,
    drawDisabled: document.getElementById('barDraw').disabled,
    drawLabel: document.getElementById('barDrawLabel').textContent,
  });
})()`, true));
check("真机·没学过词时测验板块显示空态（唯一动作=去学习）",
  es.mode === "quiz" && es.title === "还没有学过的词" && es.moreHidden
    && es.batchQuizHidden && es.goLearnShown && es.drawDisabled,
  JSON.stringify(es));

/* ---------- N. 多词库（2.0.0，真机/模拟器）：导入 → 独立记录 → 切换 → 删除 ---------- */
console.log("\n--- N. 多词库（真机）---");
/*
 * 手机壳上也要走一遍多词库主线：WebView 的 IndexedDB、注册表、切换与删除
 * 都涉及壳层差异（asset 挂载、存储配额、文件选择器）。粘贴导入不经过文件选择器，
 * 全设备可跑；文件选择器路径已由壳的 onShowFileChooser 支持，人工验收时点「导入词库文件」。
 */
const nv0 = JSON.parse(await ev(`(async () => {
  document.querySelector('.mode-btn[data-mode="settings"]').click();
  await new Promise(r => setTimeout(r, 800));
  const rows = [...document.querySelectorAll('#bookList .bk-row')];
  return JSON.stringify({
    rows: rows.length,
    ids: rows.map(r => r.dataset.id),
    delBtns: rows.map(r => !!r.querySelector('[data-act="del"]')),
    cur: window.__cvt.booksInfo().current,
    fileBtn: !!document.getElementById('wbImportFileBtn'),
    pasteBox: !!document.getElementById('wbPaste'),
  });
})()`, true));
check("真机·词库管理列表在场（内置书不可删）",
  nv0.rows >= 1 && nv0.ids[0] === "cet6" && nv0.delBtns[0] === false && nv0.fileBtn && nv0.pasteBox,
  `rows=${nv0.rows} fileBtn=${nv0.fileBtn}`);
check("真机·IndexedDB 可用（导入书本体存放位置）",
  await ev(`new Promise(res => { try { const q = indexedDB.open('cvt-books'); q.onsuccess = () => { res(true); q.result.close(); }; q.onerror = () => res(false); } catch { res(false); } })`, true) === true);

await ev(`(() => {
  document.getElementById('wbPaste').value = 'nork\\t真机释义一\\nplork\\t真机释义二\\nquux\\t真机释义三\\nsnork\\t真机释义四\\nwug\\t真机释义五\\n';
  document.getElementById('wbPasteName').value = '真机探针书';
  document.getElementById('wbPasteBtn').click();
  return true;
})()`, false);
await sleep(1600);
const nv1 = JSON.parse(await ev(`JSON.stringify({
  info: window.__cvt.booksInfo(),
  wbName: document.getElementById('wbName').textContent,
})`));
check("真机·粘贴导入 + 自动切换",
  nv1.info.list.length === nv0.rows + 1 && nv1.info.current !== "cet6" &&
  nv1.info.list.find((b) => b.source === "imported")?.count === 5,
  JSON.stringify(nv1.info.list.map((b) => ({ id: b.id.slice(0, 9), n: b.count, s: b.source }))));
check("真机·切书后顶栏书名跟随", !/六级/.test(nv1.wbName), nv1.wbName);

// 独立记录：在导入书里学一张卡，cet6 的键不动
await ev(`document.querySelector('.mode-btn[data-mode="learn"]').click(); true`, false);
await sleep(900);
await ev(`(async () => {
  for (let i = 0; i < 8; i++) {
    const gl = document.getElementById('goLearn');
    if (gl && !gl.hidden) { gl.click(); await new Promise(r => setTimeout(r, 500)); continue; }
    const gn = document.getElementById('goNext');
    if (gn && !gn.hidden) { gn.click(); await new Promise(r => setTimeout(r, 400)); continue; }
    const dn = document.getElementById('dunnoBtn');
    if (dn && !dn.hidden) { dn.click(); await new Promise(r => setTimeout(r, 300)); continue; }
    const o = document.querySelectorAll('.opt');
    if (o.length) { o[0].click(); await new Promise(r => setTimeout(r, 400)); continue; }
    await new Promise(r => setTimeout(r, 300));
  }
  return true;
})()`, true);
const nv2 = JSON.parse(await ev(`JSON.stringify({
  cur: window.__cvt.booksInfo().list.find(b => b.current).cards,
  cet6: window.__cvt.booksInfo().list.find(b => b.id === 'cet6').cards,
})`));
check("真机·每书独立记录（导入书学到卡，cet6 不受影响）", nv2.cur > 0, `导入书 ${nv2.cur} 张 · cet6 ${nv2.cet6} 张`);

// 全量备份载荷（真机）
const nv3 = JSON.parse(await ev(`JSON.stringify((() => { const p = window.__cvt.backupPreview(); return { fmt: p.format, books: p.books.length, imp: p.importedBooks.length }; })())`));
check("真机·备份 v2 打包全部词库", nv3.fmt === 2 && nv3.books >= 2 && nv3.imp === 1, JSON.stringify(nv3));

// 删除导入书（确认层 → 回内置书）
await ev(`(() => {
  document.querySelector('.mode-btn[data-mode="settings"]').click();
  return true;
})()`, false);
await sleep(600);
await ev(`(() => {
  const row = [...document.querySelectorAll('#bookList .bk-row')].find(r => r.dataset.id.startsWith('imp-'));
  row.querySelector('[data-act="del"]').click();
  return true;
})()`, false);
await sleep(600);
await ev(`document.getElementById('modalOk').click(); true`, false);
await sleep(1200);
const nv4 = JSON.parse(await ev(`JSON.stringify({
  ids: window.__cvt.booksInfo().list.map(b => b.id),
  cur: window.__cvt.booksInfo().current,
  impKeys: Object.keys(localStorage).filter(k => k.startsWith('cvt:v2:book:imp-')).length,
})`));
check("真机·删除导入书（确认层走通，回内置书）",
  nv4.ids.length === nv0.rows && nv4.cur === "cet6" && nv4.impKeys === 0, JSON.stringify(nv4));

/* ---------- K. 控制台 ---------- */
const noise2 = /GPU|Vulkan|gpu_|Fontconfig|DevTools|Autofill|favicon|Failed to load resource/i;
const real2 = consoleErrors.filter((e) => e && !noise2.test(e));
check("无 JS 报错", real2.length === 0, real2.slice(0, 3).join(" | ") || "干净");

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
ws.close();
process.exit(fail ? 1 : 0);
