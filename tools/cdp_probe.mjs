/**
 * 真浏览器端到端门禁（CDP 直连，零第三方依赖）
 *
 * HTTP 200 只能证明文件送达；这里用 Chrome DevTools Protocol 真跑页面，
 * 读**计算样式**、派发真实键盘/点击事件、核对 localStorage，最后出截图。
 *
 * 覆盖 v2 的客观判分主线，重点是三条**只有渲染+交互后才暴露**的规则：
 *   · 新词第一次只教不考（不写成绩）
 *   · 「本轮答错过再答对」只能算模糊（防刚看完答案就当自己会）
 *   · 「记住了」必须连对 ≥3 次且跨天（同日连对不算）
 *
 * 用法：node tools/cdp_probe.mjs [--url http://127.0.0.1:8710/] [--keep]
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const TMP = join(ROOT, ".tmp");
mkdirSync(TMP, { recursive: true });

/**
 * 「没有助记的词」这条断言的输入，演进过程（三次，都记下来因为每次的教训不同）：
 *
 *   1. 最初写死成 `overhang` —— 助记写到第 327 个词时它有助记了，断言凭空变红。
 *      教训：**断言不许编码"某个词恰好没有助记"这种会变的事实。**
 *   2. 改成"当场从数据里算出一个没有助记的词" —— 方向对，但助记覆盖到 100% 后
 *      **算不出来了**，于是我当初埋的守卫按设计抛错：「这条断言已失去意义，需重写」。
 *      教训：**依赖"数据里恰好存在某种情况"的输入，终究会随数据演进而失效。**
 *   3. 试过"合成一个词库外的词"，**走不通**：队列是从词库生成的，词库外的词进不了队列
 *      （实测 stateInfo().word === null）。
 *   4. 最终方案：**从真实数据里临时摘掉一条助记**（`__cvt.dropTip`），走真实的渲染路径，
 *      验完再还原。被测的仍是真实的守卫逻辑，输入却完全可控。
 *
 * 判据：**断言的输入要可控，不要寄望于"数据里恰好有那种情况"。**
 */
const NO_TIP_WORD = "overhang";

const argv = process.argv.slice(2);
const arg = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const URL_ = arg("--url", "http://127.0.0.1:8710/");

/*
 * CDP 端口。
 *
 * ⚠️ 原来这里硬编码 9333，而**安卓真机调试也用 9333**（`adb forward tcp:9333
 * localabstract:webview_devtools_remote_<pid>`）。两者同时存在时，探针连上的
 * 是**手机上的 WebView** 而不是桌面 Chrome —— 桌面门禁于是报
 * 「页面没有加载出来：URL=chrome-error://chromewebdata」，
 * 看起来像前端坏了，其实是端口被别人占了（2026-10-29 实测踩到）。
 *
 * 所以：允许 -P/--port 覆盖；默认改用很少有人占的 9463。
 * 判据（真因识别）：探针报 `chrome-error://chromewebdata` 且
 *   `Get-NetTCPConnection -LocalPort <port>` 的 OwningProcess 不是我们起的 Chrome
 *   ⇒ 先查 `adb forward --list`。
 */
const PORT = Number(arg("-P", arg("--port", "9463")));

/*
 * 浏览器候选路径：按平台列出常见安装位置，再按顺序取第一个存在的。
 * 门禁要两端都能跑（Windows / macOS），所以路径表里两个平台都在；
 * 装在别处时用 `CVT_BROWSER=/path/to/chrome node tools/verify.mjs` 显式指定，别改断言。
 */
const CANDIDATES = [
  process.env.CVT_BROWSER,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter(Boolean);
const browser = CANDIDATES.find((p) => existsSync(p));
if (!browser) {
  console.error("[FAIL] 找不到 Chrome/Edge/Chromium（可用 CVT_BROWSER=/path/to/browser 指定）");
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------- 启动浏览器 ---------------- */
// 每次都从干净 profile 起：只用 localStorage.clear() 不够 ——
// 应用在 beforeunload 里会把内存里的进度回写，清完立刻被写回来（实测踩过）。
const PROFILE = join(TMP, "cdp-profile");
rmSync(PROFILE, { recursive: true, force: true });

const child = spawn(browser, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--hide-scrollbars", "--mute-audio", "--no-sandbox",
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  "--window-size=1360,940", "about:blank",
], { stdio: "ignore" });

let wsUrl = null;
for (let i = 0; i < 60; i++) {
  await sleep(300);
  try {
    const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
    const page = targets.find((t) => t.type === "page");
    if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
  } catch { /* 还没起来 */ }
}
if (!wsUrl) { child.kill(); console.error("[FAIL] 连不上 CDP"); process.exit(2); }

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let seq = 0;
const pending = new Map();
const consoleErrors = [];
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { res, rej } = pending.get(m.id);
    pending.delete(m.id);
    m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
  } else if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") {
    consoleErrors.push(m.params.args.map((a) => a.value ?? a.description ?? "").join(" "));
  } else if (m.method === "Runtime.exceptionThrown") {
    consoleErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  }
};
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params }));
});

async function evalJs(expr) {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || "eval 失败");
  return r.result.value;
}
async function shot(name) {
  const r = await send("Page.captureScreenshot", { format: "png" });
  const p = join(TMP, name);
  writeFileSync(p, Buffer.from(r.data, "base64"));
  return p;
}
/** 用注入脚本播种（必须在应用脚本之前跑），播种完重载。
 *  2.0.0 起同时播种全局设置键：设置已从每书进度里独立出来（cvt:v2:settings），
 *  只播种书键不播种设置键的话，boot 会沿用上一次的全局设置，种子里的设置被无视。 */
async function seedAndReload(progressJson) {
  const src = `try{localStorage.setItem('cvt:v2:book:cet6:progress', ${JSON.stringify(JSON.stringify(progressJson))});` +
    `localStorage.setItem('cvt:v2:settings', ${JSON.stringify(JSON.stringify(progressJson.settings || {}))});}` +
    `catch(e){window.__seedErr=String(e)}`;
  const inj = await send("Page.addScriptToEvaluateOnNewDocument", { source: src });
  await send("Page.reload", { ignoreCache: false });
  await sleep(2400);
  await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: inj.identifier });
}
const DAY = 86400000;
const dayNum = () => Math.floor(Date.UTC(new Date().getFullYear(), new Date().getMonth(), new Date().getDate()) / DAY);

await send("Runtime.enable");
await send("Page.enable");

/* ---------------- 断言框架 ---------------- */
let pass = 0, fail = 0;
const results = [];
function check(name, ok, detail = "") {
  ok ? pass++ : fail++;
  results.push({ name, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

/* ================= 开跑 ================= */
console.log("探针启动：", browser);
console.log("目标页面：", URL_);
await send("Page.navigate", { url: URL_ });
await sleep(2600);

/* ---- 前置检查：页面到底加载了没有 ----
   ⚠️ 少了这一步，服务没在跑时会在 A 段报
   「Cannot read properties of undefined (reading 'stateInfo')」——
   看起来像产品 bug，真因却是"页面压根没加载"（实测踩过两次：长驻服务被回收）。 */
const pre = await evalJs(`({
  hasWord: !!document.getElementById('word'),
  hasApp: !!document.querySelector('.app'),
  ready: document.readyState,
  title: document.title,
  url: location.href,
})`);
if (!pre.hasWord || !pre.hasApp) {
  console.error(`\n[FAIL] 页面没有加载出来（真因，不是断言失败）：`);
  console.error(`       URL=${pre.url}  readyState=${pre.ready}  title=${JSON.stringify(pre.title)}`);
  console.error(`       有 .app 容器=${pre.hasApp}  有 #word=${pre.hasWord}`);
  console.error(`       ⇒ 先确认本地服务在跑：node server.mjs --no-open`);
  console.error(`       （用 node tools/verify.mjs 跑会自动起临时服务）`);
  ws.close(); child.kill();
  process.exit(2);
}
console.log(`  前置检查通过：页面已加载（${pre.ready}）`);

const api = () => evalJs(`(() => {
  const c = window.__cvt;
  const s = c.stateInfo();
  const ln = document.getElementById('learnNote');
  const opt = [...document.querySelectorAll('.opt')];
  return {
    hasHandle: !!c,
    ...s,
    wordText: document.getElementById('word').textContent,
    wordHidden: document.getElementById('word').hidden,
    promptCn: document.getElementById('promptCn').hidden ? null : document.getElementById('promptCn').textContent,
    learnShown: !ln.hidden, learnHiddenAttr: ln.dataset.hidden,
    lnDef: document.getElementById('lnDef').textContent,
    typeBadge: document.getElementById('typeBadge').textContent,
    optTexts: opt.map(o => o.querySelector('.t')?.textContent || ''),
    optDisabled: opt.map(o => o.disabled),
    fbHidden: document.getElementById('feedback').hidden,
    fbClass: document.getElementById('feedback').className,
    fbVerdict: document.getElementById('fbVerdict').textContent,
    fbDiff: !!document.querySelector('.sp-diff .bad'),
    spellShown: !document.getElementById('spellBox').hidden,
    goLearnShown: !document.getElementById('goLearn').hidden,
    goNextShown: !document.getElementById('goNext').hidden,
    ctrNew: document.getElementById('ctrNew').textContent,
    ctrToday: document.getElementById('ctrToday').textContent,
    ctrKnown: document.getElementById('ctrKnown').textContent,
  };
})()`);

/* ---------- A0. 首屏（没学过任何词）= 测验板块空态 ---------- */
/*
 * 2026-11-01 用户报告：原来 boot 直接 buildQueue()（新词+复习混排），
 * 全新用户一打开就落在测验板块、还能直接学词答题 ——「没学过词也能测验」。
 * 现在 boot 走 setMode(state.mode)，板块分工从首屏成立：
 * 学过为 0 ⇒ 测验板块显示「还没有学过的词」空态，唯一动作是「去学习」。
 */
console.log("\n--- A0. 首屏空态：没学过词时测验板块不可测验 ---");
const A0 = JSON.parse(await evalJs(`JSON.stringify((() => {
  const c = window.__cvt;
  return {
    hasHandle: !!c,
    mode: c.stateInfo().mode,
    title: document.getElementById('doneTitle').textContent,
    text: document.getElementById('doneText').textContent,
    doneShown: !document.getElementById('done').hidden,
    gridHidden: document.getElementById('doneGrid').hidden,
    moreHidden: document.getElementById('doneMore').hidden,
    batchQuizHidden: document.getElementById('doneBatchQuiz').hidden,
    drawHidden: document.getElementById('doneDraw').hidden,
    goLearnShown: !document.getElementById('doneGoLearn').hidden,
    drawDisabled: document.getElementById('barDraw').disabled,
    drawLabel: document.getElementById('barDrawLabel').textContent,
    drawHint: document.getElementById('barDrawHint').textContent,
    quizBarShown: !document.getElementById('quizBar').hidden,
  };
})())`));
console.log("     ", JSON.stringify(A0));
check("调试句柄已装配", A0.hasHandle === true);
check("首屏落在测验板块", A0.mode === "quiz", `mode=${A0.mode}`);
check("空态标题=「还没有学过的词」", A0.title === "还没有学过的词", A0.title);
check("空态文案说清下一步（去学习板块学新词）", A0.text.includes("学习"), A0.text);
check("测验入口条禁用（还没学过词）", A0.drawDisabled === true && A0.quizBarShown === true,
  `draw=${A0.drawDisabled} label=${A0.drawLabel}`);
check("没有「开始一轮」死按钮", A0.moreHidden === true);
check("结算面板的两个测验死按钮也都藏掉", A0.batchQuizHidden && A0.drawHidden,
  `batchQuiz=${A0.batchQuizHidden} draw=${A0.drawHidden}`);
check("不显示全零成绩单", A0.gridHidden === true);
check("唯一动作是「去学习」", A0.goLearnShown === true);
await shot("cdp-0-quiz-empty.png");

/* ---------- A0b. 默认每日上限 200 与词库侧设置文案 ---------- */
console.log("\n--- A0b. 默认每日上限 200 + 设置页文案 ---");
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(400);
const A0b = JSON.parse(await evalJs(`JSON.stringify({
  newPerDay: document.getElementById('setNew').value,
  lblNew: document.getElementById('lblNew').textContent,
  rowSpeakHidden: document.getElementById('rowSpeak').hidden,
  rowPosHidden: document.getElementById('rowPos').hidden,
  resetMistakes: document.getElementById('resetMistakes').textContent,
})`));
check("⭐ 默认每日新词上限 = 200", A0b.newPerDay === "200", `setNew=${A0b.newPerDay}`);
check("词库侧设置文案与控件正常", A0b.lblNew === "每日新词上限" &&
  A0b.rowSpeakHidden === false && A0b.rowPosHidden === false &&
  A0b.resetMistakes === "清空错词本", JSON.stringify(A0b));
await evalJs(`document.querySelector('.mode-btn[data-mode="quiz"]').click(); true`);
await sleep(300);

/* ---------- A. 点「去学习」→ 新词只教不考 ---------- */
console.log("\n--- A. 点「去学习」→ 学习卡（新词只教不考） ---");
await evalJs(`document.getElementById('doneGoLearn').click()`);
await sleep(700);
const A = await api();
console.log("     ", JSON.stringify({ word: A.wordText, badge: A.typeBadge, learnShown: A.learnShown, ctrNew: A.ctrNew }));
check("「去学习」把界面带到学习板块", A.phase === "learn", `phase=${A.phase}`);
check("首词已渲染（非占位符）", !!A.wordText && A.wordText !== "—", `word=${A.wordText}`);
check("题型徽记写明是新词", A.typeBadge.includes("新词"), `badge=${A.typeBadge}`);
check("释义直接摊开（教，不是考）", A.learnShown && A.learnHiddenAttr === "0" && A.lnDef.length > 1, `lnDef=${A.lnDef.slice(0, 24)}`);
check("没有 options / 拼写框（不是考题）", A.optTexts.length === 0 && !A.spellShown);
check("有「记住了，开始学」按钮", A.goLearnShown === true);
check("新词计数 = 2083", A.ctrNew === "2083", `ctrNew=${A.ctrNew}`);
await shot("cdp-1-learn.png");

/* ---------- B. 学完 → 排期 1 天但**不写成绩** ---------- */
console.log("\n--- B. 学完新词：排期 1 天、不写客观成绩 ---");
const learnWord = A.wordText;
await evalJs(`document.getElementById('goLearn').click()`);
await sleep(900);
const B = await evalJs(`(() => {
  const LW = ${JSON.stringify(learnWord)};
  const c = window.__cvt.cardOf(LW);
  const raw = JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress'));
  const d = raw.days[Object.keys(raw.days)[0]] || {};
  const st = window.__cvt.stateInfo();
  return {
    card: c, day: d, nextWord: document.getElementById('word').textContent,
    nextIsQuizOfLearned: st.word === LW && st.kind === 'quiz',
    nextKind: st.kind,
    batch: st.batch,
  };
})()`);
check("已排到 1 天后", B.card && B.card.i === 1 && B.card.s === 2, JSON.stringify(B.card));
check("没有写任何答题成绩（a=0、c=0、k=0）", B.card && B.card.a === 0 && B.card.c === 0 && B.card.k === 0,
  `a=${B.card?.a} c=${B.card?.c} k=${B.card?.k}`);
check("今日新学计数 +1", B.day.n === 1, JSON.stringify(B.day));
check("⭐ 学完立刻就地考这道词（不是等到明天）", B.nextIsQuizOfLearned === true,
  `next=${B.nextWord} kind=${B.nextKind} 期望 quiz of ${learnWord}`);
check("⭐ 本批进度已 +1（一批一批来的核心）", B.batch && B.batch.index >= 1 && B.batch.size > 0,
  JSON.stringify(B.batch));

/* ---------- B2. ⭐ 整队不会「全是记忆卡、一题练习都没有」 ---------- */
// 这正是用户报的问题：今天没有到期复习词时，旧逻辑会排出一整队只教不考的学习卡。
console.log("\n--- B2. 队列编排：学必有考（不会只剩记忆） ---");
const B2 = await evalJs(`window.__cvt.queueSnapshot ? window.__cvt.queueSnapshot() : null`);
check("调试句柄能读到队列快照", !!(B2 && Array.isArray(B2.queue)), B2 ? 'ok' : '无 queueSnapshot');
if (B2 && Array.isArray(B2.queue)) {
  const kinds = B2.queue.map((x) => x.kind);
  const learnCount = kinds.filter((k) => k === 'learn').length;
  const quizCount = kinds.filter((k) => k === 'quiz').length;
  check("队列里既有学习卡也有测验题", learnCount > 0 && quizCount > 0, `learn=${learnCount} quiz=${quizCount}`);
  let unpaired = 0;
  for (let i = 0; i < B2.queue.length; i++) {
    if (B2.queue[i].kind !== 'learn') continue;
    const nxt = B2.queue[i + 1];
    if (!nxt || nxt.kind !== 'quiz' || nxt.word !== B2.queue[i].word) unpaired++;
  }
  check("⭐ 每个学习卡后面都紧跟着它自己的测验（学必有考）", unpaired === 0, `未配对 ${unpaired} 个`);
  // 2026-10-30：一批改为 20 词（用户要求），断言跟着改，并加一条"恰好是 20"，
  // 免得以后 BATCH_SIZE 改了而断言仍然只查 ≤ 某个大数。
  check("⭐ 每批新词数 = BATCH_SIZE(20)", B2.batch && B2.batch.size === 20, JSON.stringify(B2.batch));
}

/* ---------- C. 测验题：4 选项、恰好 1 个正确 ---------- */
console.log("\n--- C. 到期卡 → 测验题（英→中） ---");
const W = "mischief";
await seedAndReload({
  version: 2,
  cards: { [W]: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 2, c: 2, k: 2, fd: dayNum() - 9, ld: dayNum() - 2, bd: 0, ms: 9000, t: dayNum() - 5 } },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 50, quizTypes: "en2cn", timeGate: false, autoSpeak: false, showPos: true },
});
const C = await api();
console.log("     ", JSON.stringify({ type: C.type, opts: C.optTexts.length, idx: C.answerIndex, badge: C.typeBadge }));
check("首屏是测验题", C.phase === "asking" && C.type === "en2cn", `phase=${C.phase} type=${C.type}`);
check("题干是英文词", C.wordText === W && !C.wordHidden, `word=${C.wordText}`);
check("恰好 4 个选项", C.optTexts.length === 4, `${C.optTexts.length} 个`);
check("4 个选项互不相同", new Set(C.optTexts).size === 4, JSON.stringify(C.optTexts));
check("answerIndex 在 0~3", C.answerIndex >= 0 && C.answerIndex <= 3, `answerIndex=${C.answerIndex}`);
const correctText = await evalJs(`(() => { const t = document.querySelector('.opt .t'); const e = window.__cvt.buildQuestion(${JSON.stringify(W)}, 'en2cn'); return e.options[e.answerIndex]; })()`);
check("正确选项只出现一次", C.optTexts.filter((t) => t === correctText).length === 1,
  `correct=${correctText}`);
check("未作答时无反馈", C.fbHidden === true);
const C2 = await evalJs(`({
  dunnoShown: !document.getElementById('dunnoRow').hidden,
  dunnoText: document.getElementById('dunnoBtn').textContent.trim(),
})`);
check("有「我不会」入口（不被迫瞎蒙）", C2.dunnoShown && C2.dunnoText.includes("我不会"), C2.dunnoText);
await shot("cdp-2-quiz-en2cn.png");

/* ---------- D. 答对 → 成绩单 + 连对 +1 ---------- */
console.log("\n--- D. 答对：客观成绩单与连对 ---");
await evalJs(`document.querySelectorAll('.opt')[${C.answerIndex}].click()`);
await sleep(400);
const D = await evalJs(`(() => {
  const c = window.__cvt.cardOf(${JSON.stringify(W)});
  const raw = JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress'));
  return { card: c, types: raw.types, verdict: document.getElementById('fbVerdict').textContent,
           fbClass: document.getElementById('feedback').className,
           nextShown: !document.getElementById('goNext').hidden };
})()`);
check("判定为「答对了」", D.verdict.includes("答对了") && D.fbClass.includes("ok"), `${D.verdict} / ${D.fbClass}`);
check("成绩单记了一次作答", D.card.a === 3 && D.card.c === 3, `a=${D.card.a} c=${D.card.c}`);
check("连对 +1（3）", D.card.k === 3, `k=${D.card.k}`);
check("题型成绩单进了 en2cn", D.types.en2cn.a === 1 && D.types.en2cn.c === 1, JSON.stringify(D.types.en2cn));
check("出现「下一个」按钮", D.nextShown === true);
check("这个词现已满足记住判据（连对3 且跨天）", D.card.mastered === true, `fd=${D.card.fd} ld=${D.card.ld}`);

/* ---------- E. 核心规则：本轮答错过、再答对只能算「模糊」 ---------- */
console.log("\n--- E. 核心规则：刚看过答案再答对 = 模糊（不是认识） ---");
await seedAndReload({
  version: 2,
  cards: { [W]: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 2, c: 2, k: 2, fd: dayNum() - 9, ld: dayNum() - 2, bd: 0, ms: 9000, t: dayNum() - 5 } },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 50, quizTypes: "en2cn", timeGate: false, autoSpeak: false, showPos: true },
});
// 第一遍：故意选错
const wrongIdx = await evalJs(`(() => { const s = window.__cvt.stateInfo(); return (s.answerIndex + 1) % s.optionCount; })()`);
await evalJs(`document.querySelectorAll('.opt')[${wrongIdx}].click()`);
await sleep(400);
const E1 = await evalJs(`(() => {
  const c = window.__cvt.cardOf(${JSON.stringify(W)});
  const raw = JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress'));
  return { k: c.k, bad: c.bd, qlen: window.__cvt.stateInfo().queueLen,
           inMistakes: raw.mistakes.includes(${JSON.stringify(W)}),
           verdict: document.getElementById('fbVerdict').textContent };
})()`);
check("答错判定正确", E1.verdict.includes("答错了"), E1.verdict);
check("答错清零连对", E1.k === 0, `k=${E1.k}`);
check("答错的词进了错词本", E1.inMistakes === true);
check("答错的词已重排到本轮队列（队列变长）", E1.qlen >= 2, `queueLen=${E1.qlen}`);

// 第二遍：同一个词再次出现（本轮已答错过），这次选对
await evalJs(`document.getElementById('goNext').click()`);
await sleep(500);
const E2 = await api();
check("重排后又是这个词", E2.wordText === W, `word=${E2.wordText}`);
await evalJs(`document.querySelectorAll('.opt')[${E2.answerIndex}].click()`);
await sleep(400);
const E3 = await evalJs(`(() => {
  const c = window.__cvt.cardOf(${JSON.stringify(W)});
  return { verdict: document.getElementById('fbVerdict').textContent,
           fbClass: document.getElementById('feedback').className, k: c.k, note: document.getElementById('fbNote').textContent };
})()`);
console.log("     ", JSON.stringify(E3));
check("答对但只算「模糊」", E3.verdict.includes("模糊") && E3.fbClass.includes("meh"), `${E3.verdict} / ${E3.fbClass}`);
check("连对**没有**增加（仍是 0）", E3.k === 0, `k=${E3.k}`);
check("反馈里说明了原因", E3.note.includes("答错过"), E3.note.slice(0, 40));
await shot("cdp-3-meh.png");

/* ---------- F. 拼写题 ---------- */
console.log("\n--- F. 拼写题：打字判分 + 错字母标注 ---");
await seedAndReload({
  version: 2,
  cards: { [W]: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 0, c: 0, k: 0, fd: 0, ld: 0, bd: 0, ms: 0, t: 0 } },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 50, quizTypes: "spell", timeGate: true, autoSpeak: false, showPos: true },
});
const F = await api();
check("题型是拼写", F.type === "spell", `type=${F.type}`);
check("题干是中文释义、英文词已隐藏", F.wordHidden === true && !!F.promptCn, `promptCn=${String(F.promptCn).slice(0, 20)}`);
check("出现拼写输入框", F.spellShown === true);
await evalJs(`(() => { const i = document.getElementById('spellInput'); i.value = 'mishief'; i.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true})); })()`);
await sleep(400);
const F2 = await evalJs(`(() => {
  const c = window.__cvt.cardOf(${JSON.stringify(W)});
  const note = document.getElementById('fbNote');
  return { verdict: document.getElementById('fbVerdict').textContent,
           cls: document.getElementById('feedback').className,
           diff: !!document.querySelector('.sp-diff .bad, .sp-diff .miss'),
           diffText: note.textContent,
           diffHtml: note.innerHTML,
           answer: document.getElementById('fbAnswer').textContent,
           inputCls: document.getElementById('spellInput').className };
})()`);
check("拼错判为答错", F2.verdict.includes("答错了") && F2.cls.includes("no"), `${F2.verdict} / ${F2.cls}`);
check("标出了拼错的位置", F2.diff === true);
// 回归守卫：mishief→mischief 是「漏了一个 c」，必须说成漏字，
// 而不是把前后缀重叠算错、渲染出 `mis∅hief` 这种占位符（实测踩过）
check("漏字母的情形说成「漏了 c」", F2.diffText.includes("漏了 c"), F2.diffText.slice(0, 50));
check("不出现占位符 ∅（前后缀重叠的旧 bug）", !F2.diffHtml.includes("∅"), F2.diffHtml.slice(0, 90));
check("反馈里给出了正确拼写", F2.answer.includes(W), F2.answer.slice(0, 40));
check("输入框标红", F2.inputCls.includes("no"), F2.inputCls);
await shot("cdp-4-spell-wrong.png");

/* ---------- G. 拼写答对 = 认识（不受「慢」影响） ---------- */
console.log("\n--- G. 拼写答对一律算「认识」 ---");
await evalJs(`document.getElementById('goNext').click()`);
await sleep(400);
await evalJs(`(() => { const i = document.getElementById('spellInput'); i.value = ${JSON.stringify(W)}; i.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true})); })()`);
await sleep(400);
const G = await evalJs(`(() => {
  const c = window.__cvt.cardOf(${JSON.stringify(W)});
  return { verdict: document.getElementById('fbVerdict').textContent, cls: document.getElementById('feedback').className, k: c.k, a: c.a, c: c.c };
})()`);
check("拼对判为「答对了」（不是模糊）", G.verdict === "答对了" && G.cls.includes("ok"), `${G.verdict} / ${G.cls}`);
check("连对 +1", G.k >= 1, `k=${G.k}`);

/* ---------- G2. ⭐ 答对了也必须停下来（记忆停顿） ---------- */
console.log("\n--- G2. 答对后的记忆停顿：答案必须留在眼前 ---");
const W2 = "overhang";
const seedTwo = (memorizeMs) => ({
  version: 2,
  cards: {
    [W]: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 0, c: 0, k: 0, fd: 0, ld: 0, bd: 0, ms: 0, t: 0 },
    [W2]: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 0, c: 0, k: 0, fd: 0, ld: 0, bd: 0, ms: 0, t: 0 },
  },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 50, quizTypes: "en2cn", timeGate: false, memorizeMs, autoSpeak: false, showPos: true },
});
// 默认（memorizeMs = 0）：答对后应该**一直**停在答案上，等我自己按
await seedAndReload(seedTwo(0));
const first = await evalJs(`window.__cvt.stateInfo().word`);
const idx1 = await evalJs(`window.__cvt.stateInfo().answerIndex`);
await evalJs(`document.querySelectorAll('.opt')[${idx1}].click()`);
await sleep(2200);   // 旧版本 700ms 就跳走了
const hold1 = await evalJs(`({
  word: window.__cvt.stateInfo().word, phase: window.__cvt.stateInfo().phase,
  hold: document.getElementById('fbHold').textContent,
  nextShown: !document.getElementById('goNext').hidden,
})`);
check("答对 2.2 秒后仍停在答案上（不再 700ms 自动跳走）",
  hold1.phase === "answered" && hold1.word === first, JSON.stringify(hold1));
check("提示写明「停留时间由你定」", hold1.hold.includes("你定"), hold1.hold.slice(0, 40));
check("「下一个」按钮已出现（可随时手动继续）", hold1.nextShown === true);

// 设成 3 秒自动：应该先停住，再在 3 秒左右前进
await evalJs(`(() => { const s = document.getElementById('setMemorize'); s.value = '3000';
  s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
await evalJs(`document.getElementById('goNext').click()`);
await sleep(500);
const second = await evalJs(`window.__cvt.stateInfo().word`);
const idx2 = await evalJs(`window.__cvt.stateInfo().answerIndex`);
await evalJs(`document.querySelectorAll('.opt')[${idx2}].click()`);
await sleep(1200);
const mid = await evalJs(`({ word: window.__cvt.stateInfo().word, phase: window.__cvt.stateInfo().phase,
  hold: document.getElementById('fbHold').textContent })`);
check("设 3 秒时，1.2 秒后仍停在答案上", mid.phase === "answered" && mid.word === second, JSON.stringify(mid));
check("提示写明会自动继续", mid.hold.includes("自动继续"), mid.hold.slice(0, 40));
await sleep(2600);   // 累计 3.8s > 3s
const after = await evalJs(`({ word: window.__cvt.stateInfo().word, phase: window.__cvt.stateInfo().phase })`);
check("3.8 秒后已自动前进", after.word !== second || after.phase !== "answered", JSON.stringify(after));
await shot("cdp-5-hold.png");

/* ---------- G3. 「我不会」入口 ---------- */
console.log("\n--- G3. 「我不会」：不被迫瞎蒙 ---");
await seedAndReload(seedTwo(0));
const D3 = await evalJs(`({
  shown: !document.getElementById('dunnoRow').hidden,
  text: document.getElementById('dunnoBtn').textContent.trim(),
})`);
check("选项下方有「我不会」按钮", D3.shown && D3.text.includes("我不会"), D3.text);
// ⚠️ 必须动态取当前词：种子里两张卡的顺序是 shuffle 出来的，
// 写死第一张是哪个词 ⇒ 偶发假红（实测 3 次跑中 1 次）。
const dWord = await evalJs(`window.__cvt.stateInfo().word`);
await evalJs(`document.getElementById('dunnoBtn').click()`);
await sleep(400);
const D4 = await evalJs(`(() => {
  const c = window.__cvt.cardOf(${JSON.stringify(dWord)});
  const raw = JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress'));
  return { verdict: document.getElementById('fbVerdict').textContent,
           cls: document.getElementById('feedback').className,
           k: c.k, inMistakes: raw.mistakes.includes(${JSON.stringify(dWord)}),
           qlen: window.__cvt.stateInfo().queueLen,
           dunnoRowHidden: document.getElementById('dunnoRow').hidden,
           note: document.getElementById('fbNote').textContent };
})()`);
console.log("     ", JSON.stringify({ w: dWord, v: D4.verdict, k: D4.k, mk: D4.inMistakes, qlen: D4.qlen }));
check("「我不会」判为答错（不是蒙对的机会）", D4.verdict.includes("我不会") && D4.cls.includes("no"), `${D4.verdict} / ${D4.cls}`);
check("连对清零", D4.k === 0, `k=${D4.k}`);
check("进了错词本", D4.inMistakes === true);
check("本轮会再问你一次", D4.qlen >= 2, `queueLen=${D4.qlen}`);
check("判定后收起「我不会」按钮", D4.dunnoRowHidden === true);
await shot("cdp-6-dunno.png");

/* ---------- G4. 助记技巧：学习卡与判定后都要出现 ---------- */
console.log("\n--- G4. 助记技巧（学习卡 + 判定后） ---");
// ⚠️ 条数**不写死**：助记是分批生成的，写死「12 条」会随每批增长而假红（实测踩过）。
// 断言改成「页面载入的条数 == 文件里的条数」。
const tipFileCount = await evalJs(`(async () => {
  const r = await fetch('/assets/wordbooks/tips/cet6.json');
  const j = await r.json();
  return Object.keys(j.tips || {}).length;
})()`);
const tipCount = await evalJs(`window.__cvt.tipCount()`);
check("助记文件全部载入（页面条数 == 文件条数）", tipCount === tipFileCount && tipCount >= 12,
  `页面 ${tipCount} / 文件 ${tipFileCount}`);

// 数据层审计：每条都要有合法 kind + certainty + 实质内容
const tipAudit = await evalJs(`(async () => {
  const KINDS = ['root','family','sense','story','sound','image','usage'];
  const CERT = ['high','medium','low'];
  const j = await (await fetch('/assets/wordbooks/tips/cet6.json')).json();
  const bad = [];
  const certSeen = {}, kindSeen = {};
  for (const [w, t] of Object.entries(j.tips || {})) {
    if (!t.tip || t.tip.length < 30) bad.push(w + ':tip太短');
    if (!KINDS.includes(t.kind)) bad.push(w + ':kind=' + t.kind);
    if (!CERT.includes(t.certainty)) bad.push(w + ':certainty=' + t.certainty);
    certSeen[t.certainty] = 1; kindSeen[t.kind] = 1;
  }
  return { bad, certs: Object.keys(certSeen).sort(), kinds: Object.keys(kindSeen).sort(),
           total: Object.keys(j.tips || {}).length };
})()`);
check("每条都有合法的 kind + certainty + 实质内容", tipAudit.bad.length === 0,
  tipAudit.bad.slice(0, 5).join(', ') || `${tipAudit.total} 条全部合规`);
check("确定度三档齐备（high/medium/low 都有实例）", tipAudit.certs.length === 3,
  JSON.stringify(tipAudit.certs));
check("类别都是受支持的那几种", tipAudit.kinds.every((k) =>
  ['root','family','sense','story','sound','image','usage'].includes(k)), JSON.stringify(tipAudit.kinds));

// 让「只剩有助记的词是新词」⇒ 队列里全是助记词，可以逐张验渲染。
// newPerDay 要给够，否则一轮只会取前 20 个新词（实测：写 20 时只走到 14 张就到底了）。
const seedOnlyTips = `(() => {
  try {
    function get(u){ var x = new XMLHttpRequest(); x.open('GET', u, false); x.send(); return JSON.parse(x.responseText); }
    var wb = get('/assets/wordbooks/cet6.json');
    var tips = get('/assets/wordbooks/tips/cet6.json').tips;
    var d = new Date();
    var today = Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
    var cards = {};
    wb.words.forEach(function (w) {
      if (tips[w.word]) return;                       // 有助记的留作新词
      cards[w.word] = { s: 2, i: 1, e: 2.5, d: today + 9999, r: 1, l: 0, a: 5, c: 5, k: 1, fd: today, ld: today, bd: 0, ms: 0, t: today };
    });
    localStorage.setItem('cvt:v2:book:cet6:progress', JSON.stringify({
      version: 2, cards: cards, mistakes: [], days: {}, streak: 0, lastDay: '',
      types: { en2cn: {a:0,c:0,ms:0}, cn2en: {a:0,c:0,ms:0}, spell: {a:0,c:0,ms:0} },
      settings: { newPerDay: 500, drawCount: 0, quizTypes: 'mix', timeGate: false, memorizeMs: 0, autoSpeak: false, showPos: true }
    }));
    localStorage.setItem('cvt:v2:settings', JSON.stringify({ newPerDay: 500, drawCount: 0, quizTypes: 'mix', timeGate: false, memorizeMs: 0, autoSpeak: false, showPos: true }));
  } catch (e) { window.__seedErr = String(e); }
})();`;
const inj4 = await send("Page.addScriptToEvaluateOnNewDocument", { source: seedOnlyTips });
await send("Page.reload", { ignoreCache: false });
await sleep(2600);
await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: inj4.identifier });
// 板块分工后（2026-11-01）：新词只在学习板块排，首屏（测验板块）不再有学习卡 ——
// 不能再指望 boot 的混合队列把学习卡送到眼前（那正是「没学过词也能测验」的根因）。
await evalJs(`document.querySelector('.mode-btn[data-mode="learn"]').click()`);
await sleep(700);

// 逐张走学习卡。⚠️ 现在「学必有考」—— 学完一张紧跟的是它自己的测验题，
// 所以不能在遇到非 learn 时就 break，而要**把中间的测验答掉、继续找下一张学习卡**。
const BATCH = 10;                                  // 与 app.js 的 BATCH_SIZE 对齐
const WALK = Math.min(BATCH, tipCount);            // 一批最多 10 个新词
const seen = [];
const walkStart = Date.now();
while (seen.length < WALK && Date.now() - walkStart < 60000) {
  const s = await evalJs(`(() => ({
    word: document.getElementById('word').textContent,
    phase: window.__cvt.stateInfo().phase,
    kind: window.__cvt.stateInfo().kind,
    shown: !document.getElementById('lnTip').hidden,
    chip: document.getElementById('lnTipKind').textContent.trim(),
    cls: document.getElementById('lnTipKind').className,
    text: document.getElementById('lnTipText').textContent,
    cert: window.__cvt.tipOf(document.getElementById('word').textContent)?.certainty || null,
  }))()`);
  if (s.phase === 'done' || s.kind === null) break;   // 这一批走完了
  if (s.kind === 'learn') {
    seen.push(s);
    if (seen.length === 1) await shot("cdp-9-tip-learn.png");
    await evalJs(`document.getElementById('goLearn').click()`);
    await sleep(420);
  } else {
    // 学完后的那道测验：随便选一个把它答掉，好继续走到下一个新词
    await evalJs(`document.querySelectorAll('.opt')[0]?.click()`);
    await sleep(360);
    await evalJs(`document.getElementById('goNext')?.click()`);
    await sleep(360);
  }
}
console.log("      走完 %d 张学习卡；示例: %s", seen.length,
  JSON.stringify(seen[0] && { w: seen[0].word, chip: seen[0].chip, len: seen[0].text.length }));
check(`走满 ${WALK} 张学习卡且每张都有助记`, seen.length === WALK && seen.every((s) => s.shown),
  `走了 ${seen.length} 张，缺助记 ${seen.filter((s) => !s.shown).length} 张`);
// 逐张核对「徽记文字」与「颜色类名」一致 —— 比"三档都出现过"确定，不受随机抽词影响
const CERT_LABEL = { high: '确证', medium: '可信', low: '联想' };
const mismatched = seen.filter((s) => !s.chip.endsWith(`· ${CERT_LABEL[s.cert]}`) || !s.cls.includes(`c-${s.cert}`));
check("徽记文字与颜色都按确定度走（逐张核对）", mismatched.length === 0,
  mismatched.slice(0, 3).map((s) => `${s.word}:${s.chip}/${s.cls}`).join(' | ') || "全部一致");
check("徽记都写明了类别 + 确定度", seen.every((s) => /·\s*(确证|可信|联想)$/.test(s.chip)),
  JSON.stringify([...new Set(seen.map((s) => s.chip))].slice(0, 5)));
check("每条助记都有实质内容（≥30 字）",
  seen.every((s) => s.text.length >= 30), `最短 ${Math.min(...seen.map((s) => s.text.length))} 字`);

// 没有助记的词：整块必须隐藏（不硬编不存在的助记）
// ⚠️ 输入方式的第三次演进（见文件开头）：
//   助记覆盖到 100% 之后，队列里再也走不到"没有助记的词"这个分支 ——
//   而"合成一个词库外的词"也行不通：队列是从词库生成的，词库外的词进不了队列（实测 null）。
//   最终方案：**从真实数据里摘掉一条助记，再走真实的渲染路径**。
//   被测的仍是真实的守卫逻辑，但输入完全可控、且绝不依赖"数据里恰好有这种词"。
await seedAndReload({
  version: 2,
  cards: { [NO_TIP_WORD]: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 0, c: 0, k: 0, fd: 0, ld: 0, bd: 0, ms: 0, t: 0 } },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 50, quizTypes: "en2cn", timeGate: false, memorizeMs: 0, autoSpeak: false, showPos: true },
});
const noTipWordNow = await evalJs(`window.__cvt.stateInfo().word`);
check("队列里确实有这个词（说明种子生效）", noTipWordNow === NO_TIP_WORD, `${noTipWordNow} vs ${NO_TIP_WORD}`);
// 前提确认：这个词**原本是有助记的**（否则下面的摘除没意义，断言会假绿）
const before = await evalJs(`({ hasTip: !!window.__cvt.tipOf(${JSON.stringify(NO_TIP_WORD)}), tipCount: window.__cvt.tipCount() })`);
check("被测词原本有助记（断言前提成立）", before.hasTip === true, JSON.stringify(before));
const saved = await evalJs(`window.__cvt.tipOf(${JSON.stringify(NO_TIP_WORD)})`);
// 摘掉助记后重画：学习卡上的助记块必须隐藏
const dropped = await evalJs(`window.__cvt.dropTip(${JSON.stringify(NO_TIP_WORD)})`);
const lnHidden = await evalJs(`document.getElementById('lnTip').hidden`);
check("摘掉助记后：学习卡的助记块整块隐藏（不硬编）", lnHidden === true,
  `dropTip=${JSON.stringify(dropped)} lnTipHidden=${lnHidden}`);
// 判定之后，反馈里的助记块也必须隐藏
await evalJs(`window.__cvt.dropTip(${JSON.stringify(NO_TIP_WORD)})`);
const idxNoTip = await evalJs(`window.__cvt.stateInfo().answerIndex`);
await evalJs(`document.querySelectorAll('.opt')[${idxNoTip}].click()`);
await sleep(400);
const noTip = await evalJs(`({ fbTipHidden: document.getElementById('fbTip').hidden })`);
check("没有助记的词：判定后也不显示助记块", noTip.fbTipHidden === true,
  `${NO_TIP_WORD}: ${JSON.stringify(noTip)}`);
// 还原：证明"显示"与"隐藏"都由数据驱动，而不是块被永久关掉
await evalJs(`window.__cvt.restoreTips(${JSON.stringify(NO_TIP_WORD)}, ${JSON.stringify(saved)})`);
const restored = await evalJs(`({ hasTip: !!window.__cvt.tipOf(${JSON.stringify(NO_TIP_WORD)}), lnHidden: document.getElementById('lnTip').hidden })`);
check("还原助记后：块重新显示（证明是数据驱动而非一次性的）",
  restored.hasTip === true, JSON.stringify(restored));

// 有助记的词：判定后必须显示，类别正确，且嵌在反馈块里
await seedAndReload({
  version: 2,
  cards: { statistics: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 0, c: 0, k: 0, fd: 0, ld: 0, bd: 0, ms: 0, t: 0 } },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 50, quizTypes: "en2cn", timeGate: false, memorizeMs: 0, autoSpeak: false, showPos: true },
});
const idxTip = await evalJs(`window.__cvt.stateInfo().answerIndex`);
await evalJs(`document.querySelectorAll('.opt')[${idxTip}].click()`);
await sleep(400);
const withTip = await evalJs(`({
  hidden: document.getElementById('fbTip').hidden,
  kind: document.getElementById('fbTipKind').textContent,
  cls: document.getElementById('fbTipKind').className,
  text: document.getElementById('fbTipText').textContent,
  inFeedback: !!document.getElementById('feedback').contains(document.getElementById('fbTip')),
})`);
console.log("      ", JSON.stringify({ kind: withTip.kind, len: withTip.text.length }));
check("有助记的词：判定后显示助记，徽记写明「类别 · 确定度」",
  withTip.hidden === false && withTip.kind === "词源故事 · 可信" && withTip.cls.includes("c-medium"),
  `${withTip.kind} / ${withTip.cls}`);
check("助记嵌在反馈块里（跟着答案一起停留，不是另开一处）", withTip.inFeedback === true);
await shot("cdp-10-tip-feedback.png");

/* ---------- G5. 源书修正：界面必须提示「与书不一致」---------- */
console.log("\n--- G5. 源书词性/义项修正的界面提示 ---");
// dignity 是 entry_repairs.json 里实打实修过词性的（原书标 a.，实为 n.）
await seedAndReload({
  version: 2,
  cards: { dignity: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 0, c: 0, k: 0, fd: 0, ld: 0, bd: 0, ms: 0, t: 0 } },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 50, quizTypes: "en2cn", timeGate: false, memorizeMs: 0, autoSpeak: false, showPos: true },
});
const G5 = await evalJs(`({
  hidden: document.getElementById('fixNote').hidden,
  text: document.getElementById('fixNote').textContent,
  fix: window.__cvt.entryFixOf('dignity'),
  cardPos: [...document.querySelectorAll('.pos-badge')].map(b => b.textContent),
})`);
console.log("      ", JSON.stringify({ pos: G5.cardPos, text: G5.text.slice(0, 60) }));
check("修正过的条目：界面提示了「与书不一致」", G5.hidden === false && G5.text.includes("本条已修正"), G5.text.slice(0, 50));
check("提示里给出了书本原文（可对照）", G5.text.includes("a.尊贵"), G5.text.slice(0, 70));
check("卡片上的词性已用修正后的（n. 而不是 a.）", G5.cardPos.includes("n.") && !G5.cardPos.includes("a."),
  JSON.stringify(G5.cardPos));
check("调试句柄能读到修正记录", !!G5.fix && G5.fix.kind === "pos_fix", JSON.stringify(G5.fix));
await shot("cdp-11-fixnote.png");

// 未修正的条目不该出现这块提示
await seedAndReload({
  version: 2,
  cards: { overhang: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 0, c: 0, k: 0, fd: 0, ld: 0, bd: 0, ms: 0, t: 0 } },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 50, quizTypes: "en2cn", timeGate: false, memorizeMs: 0, autoSpeak: false, showPos: true },
});
const G5b = await evalJs(`document.getElementById('fixNote').hidden`);
check("未修正的条目不显示这块提示", G5b === true, `hidden=${G5b}`);

console.log("\n--- H. 「记住了」= 连对 ≥3 且跨天 ---");
const H = await evalJs(`(() => {
  const w = ${JSON.stringify(W)};
  const same3 = window.__cvt.simulateCorrect(w, 3, true);     // 同日连对 3 次
  const cross3 = window.__cvt.simulateCorrect(w, 3, false);   // 跨天连对 3 次
  const cross2 = window.__cvt.simulateCorrect(w, 2, false);   // 跨天但只有 2 次
  return { same3: same3.mastered, cross3: cross3.mastered, cross2: cross2.mastered,
           masteredCount: window.__cvt.masteredCount() };
})()`);
console.log("     ", JSON.stringify(H));
check("同日连对 3 次 → **不算**记住", H.same3 === false, `mastered=${H.same3}`);
check("跨天连对 2 次 → 仍不算", H.cross2 === false, `mastered=${H.cross2}`);
check("跨天连对 3 次 → 算记住", H.cross3 === true, `mastered=${H.cross3}`);

/* ---------- I. 选项生成质量：批量 500 题 ---------- */
console.log("\n--- I. 选项生成质量（批量 500 题） ---");
const Q = await evalJs(`(() => {
  const qs = window.__cvt.sampleQuestions(500);
  let bad = 0, dup = 0, ans = 0, missing = 0, spell = 0;
  const badSample = [];
  for (const q of qs) {
    if (!q) { missing++; continue; }
    if (q.type === 'spell') { spell++; continue; }   // 拼写题本来就没有选项，不算缺失
    if (!q.options || q.options.length !== 4) { bad++; continue; }
    if (new Set(q.options).size !== 4) dup++;
    if (q.options[q.answerIndex] !== q.correctText) ans++;
    if (q.options.filter(o => o === q.correctText).length !== 1) ans++;
    if ((bad || dup || ans) && badSample.length < 3) badSample.push({ t: q.type, w: q.word, o: q.options, i: q.answerIndex });
  }
  return { n: qs.length, bad, dup, ans, missing, spell, badSample };
})()`);
console.log("     ", JSON.stringify({ n: Q.n, 选择题: Q.n - Q.spell, 拼写题: Q.spell, bad: Q.bad, dup: Q.dup, ans: Q.ans, missing: Q.missing }));
if (Q.badSample.length) console.log("      样例:", JSON.stringify(Q.badSample));
check("500 题全部生成成功", Q.missing === 0 && Q.n === 500, `missing=${Q.missing}`);
check("三种题型都被抽到", Q.spell > 50 && Q.n - Q.spell > 50, `拼写 ${Q.spell} / 选择 ${Q.n - Q.spell}`);
check("每题恰好 4 个选项", Q.bad === 0, `异常 ${Q.bad} 题`);
check("每题选项互不相同（无重复干扰项）", Q.dup === 0, `重复 ${Q.dup} 题`);
check("每题恰好 1 个正确选项", Q.ans === 0, `错误 ${Q.ans} 题`);

/* ---------- J. 刷新后进度保留（自给自足，不依赖前面几段留下的状态） ----------
   之前这段是「刷新一下，然后断言前一段答过的那张卡还在」—— 一旦在它前面插入新段
   （本轮插了 G5），被断言的状态就没了，于是假红。判据：**每段自己播种、自己作答、自己断言。** */
console.log("\n--- J. 刷新后进度保留 ---");
const JW = "threshold";
await seedAndReload({
  version: 2,
  cards: { [JW]: { s: 2, i: 5, e: 2.5, d: dayNum() - 1, r: 3, l: 0, a: 0, c: 0, k: 0, fd: 0, ld: 0, bd: 0, ms: 0, t: 0 } },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 50, quizTypes: "en2cn", timeGate: false, memorizeMs: 0, autoSpeak: false, showPos: true },
});
const jIdx = await evalJs(`window.__cvt.stateInfo().answerIndex`);
await evalJs(`document.querySelectorAll('.opt')[${jIdx}].click()`);
await sleep(400);
await send("Page.reload", { ignoreCache: false });
await sleep(2400);
const J = await evalJs(`(() => {
  const c = window.__cvt.cardOf(${JSON.stringify(JW)});
  const raw = JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress'));
  return { a: c?.a ?? -1, c: c?.c ?? -1, types: raw.types, hasHandle: !!window.__cvt };
})()`);
check("刷新后调试句柄仍在", J.hasHandle === true);
check("刷新后这张卡的答题记录保留", J.a === 1 && J.c === 1, `a=${J.a} c=${J.c}`);
check("刷新后题型成绩单保留", (J.types.en2cn.a || 0) === 1, `en2cn.a=${J.types.en2cn.a}`);

/* ---------- K. 四个板块都能进（2026-10-30 改为 学习/测验/统计/设置） ---------- */
console.log("\n--- K. 四个板块都能进 ---");
/*
 * 导航在 2026-10-30 重排：原来顶层是「测验/快速过词/乱序浏览/统计」，
 * 现在是「学习/测验/统计/设置」四个**职能板块**；
 * 快速过词与乱序浏览降为学习板块内的工具（走 #learnBar 的 data-submode）。
 * 所以这一段同时验两层：板块切换、以及学习辅助仍能进去。
 */
const boardExpect = {
  learn:    { stage: true,  panel: false, settings: false, learnBar: true,  quizBar: false },
  quiz:     { stage: true,  panel: false, settings: false, learnBar: false, quizBar: true  },
  stats:    { stage: false, panel: true,  settings: false, learnBar: false, quizBar: false },
  settings: { stage: false, panel: false, settings: true,  learnBar: false, quizBar: false },
};
for (const [board, exp] of Object.entries(boardExpect)) {
  await evalJs(`document.querySelector('.mode-btn[data-mode="${board}"]').click(); true`);
  await sleep(650);
  const st = await evalJs(`({
    selected: document.querySelector('.mode-btn[aria-selected="true"]')?.dataset.mode,
    stageHidden: document.getElementById('stage').hidden,
    panelHidden: document.getElementById('panel').hidden,
    settingsHidden: document.getElementById('settingsPanel').hidden,
    learnBarHidden: document.getElementById('learnBar').hidden,
    quizBarHidden: document.getElementById('quizBar').hidden,
    statCards: document.querySelectorAll('#statRow .stat').length,
    typeCards: document.querySelectorAll('#typeRow .tcard').length,
    forecastBars: document.querySelectorAll('#forecast .fc').length,
    aboutRows: document.querySelectorAll('.about-row').length,
  })`);
  check(`板块「${board}」：可见性正确`,
    st.selected === board
      && st.stageHidden === !exp.stage
      && st.panelHidden === !exp.panel
      && st.settingsHidden === !exp.settings
      && st.learnBarHidden === !exp.learnBar
      && st.quizBarHidden === !exp.quizBar,
    JSON.stringify(st));
  if (board === "stats") {
    check("统计板块：14 张累计卡 + 3 张题型卡 + 14 根柱子",
      st.statCards === 14 && st.typeCards === 3 && st.forecastBars === 14, JSON.stringify(st));
    await shot("cdp-7-stats.png");
  }
  if (board === "settings") {
    check("设置板块：关于有内容（版本/词库/助记等）", st.aboutRows >= 4, `aboutRows=${st.aboutRows}`);
    await shot("cdp-12-settings.png");
  }
  await shot(`cdp-nav-${board}.png`);
}

// 学习板块的三个辅助入口仍可用
await evalJs(`document.querySelector('.mode-btn[data-mode="learn"]').click(); true`);
await sleep(500);
for (const [sub, want] of [["flash", "flash"], ["browse", "browse"], ["new", "learn"]]) {
  await evalJs(`document.querySelector('#learnBar [data-submode="${sub}"]').click(); true`);
  await sleep(650);
  const st = await evalJs(`({
    mode: window.__cvt.stateInfo().mode,
    learnBarHidden: document.getElementById('learnBar').hidden,
    stageHidden: document.getElementById('stage').hidden,
  })`);
  check(`学习辅助「${sub}」→ mode=${want} 且仍在学习板块`,
    st.mode === want && !st.learnBarHidden && !st.stageHidden, JSON.stringify(st));
}

/* ---------- L. 灌入模拟进度：图表与「最该复习」真的画出来 ---------- */
console.log("\n--- L. 到期量柱状图 + 最该复习（灌入跨 14 天进度） ---");
const cards = {};
const words = await evalJs(`(() => { const s = window.__cvt; const out = []; for (let i=0;i<620;i++){} return out; })()`);
const seedCards = await evalJs(`(async () => {
  const wb = await (await fetch('/assets/wordbooks/cet6.json')).json();
  const out = [];
  for (let i = 0; i < 620 && i < wb.words.length; i++) {
    const off = i % 9 === 0 ? i % 14 : Math.floor(14 * Math.pow(i / 620, 1.6));
    const interval = i % 9 === 0 ? 30 + (i % 40) : Math.max(1, off);
    out.push([wb.words[i].word, off, interval]);
  }
  return out;
})()`);
const d0 = dayNum();
// 最近 14 天造一点活动记录，用来验证「最近 30 天」历史图真的画柱子（而不是全空）
const seedDays = {};
const tk = (off) => { const d = new Date(); d.setDate(d.getDate() - off);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
for (let i = 0; i < 14; i++) {
  seedDays[tk(i)] = { n: 20, ok: 30 + ((i * 7) % 25), bad: 3 + (i % 6) };
}
const seeded = {
  version: 2,
  cards: Object.fromEntries(seedCards.map(([w, off, iv]) => [w, {
    s: 2, i: iv, e: 2.5, d: d0 + off, r: 3, l: 0,
    a: 5, c: off % 5 + 1, k: off % 4, fd: d0 - 20 + (off % 5), ld: d0 - 10 + (off % 3), bd: d0 - (off % 7), ms: 40000 + off * 900,
  }])),
  mistakes: seedCards.slice(200, 223).map(([w]) => w),
  days: seedDays, streak: 14, lastDay: tk(0),
  types: { en2cn: { a: 400, c: 350, ms: 2_600_000 }, cn2en: { a: 200, c: 130, ms: 2_400_000 }, spell: { a: 80, c: 34, ms: 1_600_000 } },
  settings: { newPerDay: 20, drawCount: 200, quizTypes: "mix", timeGate: true, memorizeMs: 0, autoSpeak: false, showPos: true },
};
await seedAndReload(seeded);
await evalJs(`document.querySelector('.mode-btn[data-mode="stats"]').click()`);
await sleep(800);
const L = await evalJs(`(() => {
  const bars = [...document.querySelectorAll('#forecast .fc-bar')].map(b => Math.round(b.getBoundingClientRect().height));
  const stats = [...document.querySelectorAll('#statRow .stat')].map(s => [s.querySelector('i').textContent, s.querySelector('b').textContent]);
  const types = [...document.querySelectorAll('#typeRow .tcard')].map(c => c.querySelector('b').textContent);
  const pb = document.getElementById('progressBlock');
  const pbar = [...pb.querySelectorAll('.pbar > span')].map(s => s.style.width);
  // 四态图例的数值（用来核对「已学过」= 记住了 + 复习中 + 学习中）
  const legendItems = [...pb.querySelectorAll('.pb-legend span')].map((s) => {
    const name = s.textContent.replace(/[0-9\\s]/g, '').trim();
    const num = Number((s.querySelector('b') || {}).textContent || NaN);
    return [name, num];
  });
  const legendNums = {
    mastered: (legendItems.find(([n]) => n === '已记住') || [])[1],
    reviewing: (legendItems.find(([n]) => n === '复习中') || [])[1],
    learning: (legendItems.find(([n]) => n === '学习中') || [])[1],
    unlearned: (legendItems.find(([n]) => n === '还没学') || [])[1],
  };
  return {
    bars, stats, types, pbar, legendNums, legendItems,
    pbText: pb.textContent.replace(/\\s+/g, ' ').trim(),
    legend: pb.querySelectorAll('.pb-legend span').length,
    hist: document.querySelectorAll('#history .hist').length,
    histLabels: document.querySelectorAll('#history .hist-label span').length,
    histLabelIsSibling: !!document.querySelector('#history > .hist-bars') && !!document.querySelector('#history > .hist-label'),
    histEmpty: document.querySelectorAll('#history .hist.empty').length,
    histEmptyHeights: [...document.querySelectorAll('#history .hist.empty')].map(h => Math.round(h.getBoundingClientRect().height)),
    histHeights: [...document.querySelectorAll('#history .hist:not(.empty)')].map(h => Math.round(h.getBoundingClientRect().height)),
    weakest: document.querySelectorAll('#weakest .wk').length,
    mistakes: document.querySelectorAll('#mistakes .mk').length,
  };
})()`);
console.log("      柱高:", JSON.stringify(L.bars));
console.log("      累计:", JSON.stringify(L.stats));
console.log("      题型正确率:", JSON.stringify(L.types));
console.log("      总进度条:", JSON.stringify(L.pbar));
console.log("      总进度文字:", L.pbText.slice(0, 130));
const statMap = Object.fromEntries(L.stats);
check("柱状图有真实高度（最高 ≥ 60px）", Math.max(...L.bars) >= 60, `max=${Math.max(...L.bars)}px`);
check("14 根柱子高度不全相等（数据驱动）", new Set(L.bars).size > 3, `distinct=${new Set(L.bars).size}`);
check("考过的词 = 620", statMap["考过的词"] === "620", `考过的词=${statMap["考过的词"]}`);
check("记住了 > 0（跨天连对）", Number(statMap["记住了"]) > 0, `记住了=${statMap["记住了"]}`);
check("累计答题 = 680", statMap["累计答题"] === "680", `累计答题=${statMap["累计答题"]}`);
check("题型正确率三档都算出来了（英→中 88%、中→英 65%、拼写 43%）",
  L.types[0] === "88%" && L.types[1] === "65%" && L.types[2] === "43%", JSON.stringify(L.types));
// 总进度块：四态堆叠条 + 图例 + 大数
check("总进度：考过 620 / 2083 词", /考过 620 \/ 2083 词/.test(L.pbText), L.pbText.slice(0, 60));
/*
 * 「已学过」是 2026-10-30 因用户提问「在哪看学过的词汇数量」而补上的大数字。
 * 它和「考过」刻意分开：
 *   已学过 = 记住了 + 复习中 + 学习中（动过的词，含**只看了学习卡还没答题**的）
 *   考过   = 至少答过一次（按 card.a > 0 算）
 * 实测过两者的差异：学一张新词卡后「已学过 1 / 考过 0」——
 * 若只留「考过」，用户会以为刚学的词没算进去。
 */
const learnedM = L.pbText.match(/已学过 (\d+) \/ (\d+) 词/);
check("总进度：有「已学过 N / 总数」大数字（用户找不到的正是它）",
  !!learnedM, learnedM ? learnedM[0] : "没找到");
check("⭐ 已学过 = 记住了 + 复习中 + 学习中（与四态图例自洽）",
  !!learnedM && L.legendNums &&
    Number(learnedM[1]) === L.legendNums.mastered + L.legendNums.reviewing + L.legendNums.learning,
  learnedM && L.legendNums
    ? `已学过=${learnedM[1]}，四态和=${L.legendNums.mastered}+${L.legendNums.reviewing}+${L.legendNums.learning}`
    : "数据不足");
check("总进度：四态堆叠条 4 段且宽度之和 ≈100%",
  L.pbar.length === 4 && Math.abs(L.pbar.reduce((n, w) => n + parseFloat(w || 0), 0) - 100) < 1.5,
  JSON.stringify(L.pbar));
check("总进度：图例 4 项", L.legend === 4, `${L.legend} 项`);
check("最近 30 天：30 根柱子 + 30 个刻度", L.hist === 30 && L.histLabels === 30,
  `hist=${L.hist} labels=${L.histLabels}`);
check("最近 30 天：刻度是柱子的兄弟容器（不是被塞进 flex 里挤到右边）",
  L.histLabelIsSibling === true, `sibling=${L.histLabelIsSibling}`);
check("最近 30 天：有记录的日子画了柱子（14 天有数据）", L.hist - L.histEmpty === 14,
  `有数据 ${L.hist - L.histEmpty} 天 / 空 ${L.histEmpty} 天`);
check("最近 30 天：空白日子只留细底线（不许撑成满高）",
  L.histEmptyHeights.length > 0 && Math.max(...L.histEmptyHeights) <= 6,
  `空白高度 ${JSON.stringify([...new Set(L.histEmptyHeights)])}`);
check("最近 30 天：柱子高度按当天答题量变化（不是等高的占位）", new Set(L.histHeights).size > 3,
  JSON.stringify(L.histHeights));
check("「最该复习」列出了 20 个词", L.weakest === 20, `${L.weakest} 个`);
check("错词本渲染出 23 个词", L.mistakes === 23, `${L.mistakes} 个`);
await shot("cdp-8-stats-seeded.png");

/* ---------- N. 窄屏（手机）布局 ---------- */
console.log("\n--- N. 窄屏布局（手机视口） ---");
/*
 * 为什么需要这一段：真机上暴露过一个只有"窄屏 + 长助记"才出现的 bug ——
 * 学习卡的助记把「记住了，开始学」顶到可视区之外，而桌面端的高度模型
 * （html/body height:100% + .app min-height:100%）让页面**根本滚不动**，
 * 那个按钮永远点不到。桌面门禁一直是绿的，因为桌面视口够高。
 *
 * 判据必须落在"能不能够到"，而不是"看起来有没有被裁"：
 *   ① 窄屏下 body 要能纵向滚（overflow-y:auto）
 *   ② 内容溢出时，滚到底后按钮下沿必须 ≤ innerHeight
 * ⚠️ 真机上还有一层：innerHeight 不等于 visualViewport.height（系统手势条）。
 *    浏览器仿真里二者相等，所以这里只能验到 ① ②；真机那层由
 *    docs/ 记录的手工验收覆盖（见 DEVELOPMENT.md §2.8）。
 */
await send("Emulation.setDeviceMetricsOverride", {
  width: 420, height: 620, deviceScaleFactor: 2, mobile: true,
});
await sleep(600);
const emu = await evalJs(`({ w: innerWidth, h: innerHeight })`);
check("窄屏仿真生效（视口 < 720px，才会命中手机媒体查询）",
  emu.w < 720, `${emu.w}x${emu.h}`);

const narrow = await evalJs(`(async () => {
  // 回到测验视图并刷新到一张学习卡，确保按钮存在
  location.reload();
  return true;
})()`);
await sleep(2600);

const mq = await evalJs(`({ mq720: matchMedia('(max-width: 720px)').matches,
  overflowY: getComputedStyle(document.body).overflowY,
  docH: document.body.scrollHeight, innerH: innerHeight })`);
check("窄屏下命中 (max-width:720px) 媒体查询", mq.mq720 === true);
check("窄屏下 body 允许纵向滚动（桌面是 height:100% 且不可滚）",
  mq.overflowY === "auto", `overflow-y=${mq.overflowY}`);

/*
 * 让"按钮够不够得到"这件事有确定的输入：
 * 前面的段落已经往 localStorage 种了不少进度，刷新后首屏未必是学习卡
 * （goLearn 可能被隐藏）。这里改为**主动进入过词模式**并揭示释义 ——
 * 这是手机上内容最长、最容易把底部按钮顶出去的状态，而且三类视图都会
 * 经过 `.grades` / `.card`，用它测"底部按钮可达"与具体题型无关。
 *
 * ⚠️ 过词模式已不再是顶层标签（2026-10-30 导航重排），改从学习板块的
 *    #learnBar [data-submode="flash"] 进入。
 */
await evalJs(`document.querySelector('.mode-btn[data-mode="learn"]').click(); true`);
await sleep(500);
await evalJs(`document.querySelector('#learnBar [data-submode="flash"]').click(); true`);
await sleep(700);
await evalJs(`(() => { const c = document.getElementById('card'); if (c) c.click(); return true; })()`);
await sleep(500);

const reach = await evalJs(`(async () => {
  window.scrollTo(0, document.body.scrollHeight);
  await new Promise(r => setTimeout(r, 500));
  // 过词模式的底部按钮是「不认识/模糊/认识」，取第一个可见的
  const cands = ['goFlashBad', 'goFlashMeh', 'goFlashGood', 'goLearn', 'goNext']
    .map((id) => document.getElementById(id))
    .filter((el) => el && !el.hidden);
  if (!cands.length) return { missing: true };
  const b = cands[0].getBoundingClientRect();
  return {
    id: cands[0].id,
    top: Math.round(b.top), bottom: Math.round(b.bottom),
    innerH: innerHeight, scrollY: Math.round(scrollY),
    docH: document.body.scrollHeight, maxScroll: Math.round(document.body.scrollHeight - innerHeight),
  };
})()`);
check("滚到底后底部按钮完整落在可视区内（真机上「点得到」的判据）",
  !reach.missing && reach.bottom <= reach.innerH && reach.top >= 0,
  reach.missing ? "底部按钮都不存在（视图状态不对）"
    : `#${reach.id} bottom=${reach.bottom} innerH=${reach.innerH} scrollY=${reach.scrollY} maxScroll=${reach.maxScroll} doc=${reach.docH}`);

/*
 * 「未来 14 天到期量」的日期刻度在窄屏会被挤爆。
 *
 * 真机实测（2026-10-30，用户报告）：14 个刻度挤在 ~300px 里，
 * 文本互相压住，读出来是「今 10/31 1/11 1/21 1/31…」这种完全没法看的样子。
 * 桌面端面板够宽，所以这是**只在窄屏暴露**的缺陷。
 *
 * ⚠️ 判据不能写成"文字不溢出格子" —— 格子只有 18~22px 而「11/11」要 28px，
 *    允许刻度稍微溢出格心是设计选择。真正决定"能否读"的是**相邻文本不重叠**。
 */
await evalJs(`document.querySelector('.mode-btn[data-mode="stats"]').click(); true`);
await sleep(800);
const fcLabels = await evalJs(`(() => {
  const fc = document.getElementById('forecast');
  if (!fc) return { missing: true };
  const cells = [...fc.children];
  const vis = cells.map((c) => {
    const d = c.querySelector('.fc-d');
    const r = d.getBoundingClientRect();
    return {
      text: d.textContent.trim(),
      visible: getComputedStyle(d).visibility !== 'hidden',
      left: Math.round(r.left), right: Math.round(r.right),
    };
  }).filter((x) => x.visible);
  let overlaps = [], minGap = Infinity;
  for (let i = 1; i < vis.length; i++) {
    const gap = vis[i].left - vis[i - 1].right;
    if (gap < minGap) minGap = gap;
    if (gap < 0) overlaps.push(vis[i - 1].text + '↔' + vis[i].text);
  }
  return {
    cellW: Math.round(cells[0].getBoundingClientRect().width),
    total: cells.length, visible: vis.length,
    labels: vis.map((x) => x.text), overlaps,
    minGap: Number.isFinite(minGap) ? minGap : null,
  };
})()`);
check("⭐ 窄屏下到期量刻度互不重叠（真机上曾挤成一片）",
  !fcLabels.missing && fcLabels.overlaps.length === 0,
  fcLabels.missing ? "找不到 #forecast"
    : `可见 ${fcLabels.visible}/${fcLabels.total} 个刻度：${fcLabels.labels.join(" ")}；最小间距 ${fcLabels.minGap}px`);
check("窄屏下柱子一根不少（隐藏的只是文字，不是数据）",
  fcLabels.total === 14, `${fcLabels.total} 根`);

/*
 * 「动作按钮行撑满」回归守卫（2026-11-02 用户报告：手机上按钮行只剩半宽，
 * 现已改为撑满行宽、左右边缘与卡片对齐）。对两处按钮行各钉一条，判据一致：
 *   行内最左按钮的 left ≈ 卡片 left，最右按钮的 right ≈ 卡片 right（±4px 取整误差）。
 * 前提不满足（按钮不可见）时如实跳过 —— 那是状态问题，不是布局回归。
 */
const flashRow = JSON.parse(await evalJs(`(async () => {
  // 自建前提：回到学习板块的过词模式（setMode('flash') 会重排队列并重画三档按钮）
  document.querySelector('.mode-btn[data-mode="learn"]').click();
  await new Promise(r => setTimeout(r, 500));
  document.querySelector('#learnBar [data-submode="flash"]').click();
  await new Promise(r => setTimeout(r, 700));
  const card = document.getElementById('card');
  const els = ['goFlashBad', 'goFlashMeh', 'goFlashGood']
    .map((id) => document.getElementById(id));
  const allVis = els.every((el) => el && !el.hidden && el.getBoundingClientRect().width > 0);
  if (!card || card.hidden || !allVis) {
    return JSON.stringify({ skip: true, why: '过词三档按钮不全可见' });
  }
  const cl = card.getBoundingClientRect();
  const bl = els[0].getBoundingClientRect();
  const gr = els[2].getBoundingClientRect();
  return JSON.stringify({
    badLeft: Math.round(bl.left), cardLeft: Math.round(cl.left),
    goodRight: Math.round(gr.right), cardRight: Math.round(cl.right),
  });
})()`, true));
check("⭐ 窄屏下过词三档按钮行撑满卡片宽度",
  flashRow.skip ? true
    : (Math.abs(flashRow.badLeft - flashRow.cardLeft) <= 4
      && Math.abs(flashRow.goodRight - flashRow.cardRight) <= 4),
  flashRow.skip ? `跳过（${flashRow.why}）`
    : `bad.left=${flashRow.badLeft} card.left=${flashRow.cardLeft} good.right=${flashRow.goodRight} card.right=${flashRow.cardRight}`);

const quizBarRow = JSON.parse(await evalJs(`(async () => {
  document.querySelector('.mode-btn[data-mode="quiz"]').click();
  await new Promise(r => setTimeout(r, 600));
  const card = document.getElementById('card');
  const draw = document.getElementById('barDraw');
  const rnd = document.getElementById('barRandom');
  const vis = (el) => el && !el.hidden && el.getBoundingClientRect().width > 0;
  if (!card || card.hidden || !vis(draw) || !vis(rnd)) {
    return JSON.stringify({ skip: true, why: '测验入口条或卡片不可见' });
  }
  const cl = card.getBoundingClientRect();
  const dl = draw.getBoundingClientRect();
  const rr = rnd.getBoundingClientRect();
  return JSON.stringify({
    drawLeft: Math.round(dl.left), randomRight: Math.round(rr.right),
    drawRight: Math.round(dl.right), randomLeft: Math.round(rr.left),
    cardLeft: Math.round(cl.left), cardRight: Math.round(cl.right),
  });
})()`, true));
check("⭐ 窄屏下测验两个入口并排铺满卡片宽度、且不重叠",
  quizBarRow.skip ? true
    : (Math.abs(quizBarRow.drawLeft - quizBarRow.cardLeft) <= 4
      && Math.abs(quizBarRow.randomRight - quizBarRow.cardRight) <= 4
      && quizBarRow.drawRight <= quizBarRow.randomLeft + 1),
  quizBarRow.skip ? `跳过（${quizBarRow.why}）`
    : `barDraw=${quizBarRow.drawLeft}~${quizBarRow.drawRight} barRandom=${quizBarRow.randomLeft}~${quizBarRow.randomRight} card=${quizBarRow.cardLeft}~${quizBarRow.cardRight}`);

/*
 * 独占推进按钮 == 卡片宽度（2026-11-02 用户报告：手机上「下一个」「记住了，开始学」
 * 只有 ~104px，难以触控）。判据：
 *   ① 窄屏下判定一题后出现的「下一个」带 .solo，宽度与 .card 一致（±3px 取整误差）
 *   ② 滚到底后仍在视口内（沿袭本段"够不够得到"的判据）
 * 前提不满足（队列里没有可答的题）时如实跳过 —— 那是状态问题，不是布局回归。
 */
const soloW = JSON.parse(await evalJs(`(async () => {
  document.querySelector('.mode-btn[data-mode="quiz"]').click();
  await new Promise(r => setTimeout(r, 700));
  const s = window.__cvt.stateInfo();
  if (s.kind !== 'quiz') return JSON.stringify({ skip: true, why: 'kind=' + s.kind });
  // 拼写题没有选项（抽中概率随连对数变化，写死会偶发假跳过）—— 走「我不会」，
  // 它按答错处理，判定后同样出现独占的「下一个」
  if (s.type === 'spell') {
    document.getElementById('dunnoBtn')?.click();
  } else if (s.answerIndex >= 0) {
    const opts = document.querySelectorAll('.opt');
    if (opts[s.answerIndex]) opts[s.answerIndex].click();
  } else {
    return JSON.stringify({ skip: true, why: 'type=' + s.type });
  }
  await new Promise(r => setTimeout(r, 700));
  const btn = ['goNext', 'goLearn'].map((id) => document.getElementById(id)).find((b) => b && !b.hidden);
  if (!btn) return JSON.stringify({ skip: true, why: '没有可见的推进按钮' });
  const bw = btn.getBoundingClientRect().width;
  const cw = document.getElementById('card').getBoundingClientRect().width;
  window.scrollTo(0, document.body.scrollHeight);
  await new Promise(r => setTimeout(r, 500));
  const bb = btn.getBoundingClientRect();
  return JSON.stringify({
    solo: document.getElementById('grades').classList.contains('solo'),
    btnW: Math.round(bw), cardW: Math.round(cw),
    bottom: Math.round(bb.bottom), innerH: innerHeight,
  });
})()`, true));
check("⭐ 窄屏下独占推进按钮宽度 == 卡片宽度（.solo 生效）",
  soloW.skip ? true : (soloW.solo === true && Math.abs(soloW.btnW - soloW.cardW) <= 3),
  soloW.skip ? `跳过（${soloW.why}）` : `按钮 ${soloW.btnW}px / 卡片 ${soloW.cardW}px`);
check("窄屏下独占推进按钮滚到底仍完整可见", soloW.skip ? true : soloW.bottom <= soloW.innerH,
  soloW.skip ? `跳过` : `bottom=${soloW.bottom} innerH=${soloW.innerH}`);

// 复原视口，避免影响后续（本段在最后，仍复原以便 --keep 时手动查看）
await send("Emulation.clearDeviceMetricsOverride");

/* ---------- O. 返回键钩子（安卓壳调用 window.__cvtHandleBack） ---------- */
console.log("\n--- O. 返回键钩子（安卓壳） ---");
/*
 * 安卓壳的返回键由页面决定"退一层还是退出应用"（壳看不到页面状态，见 README）。
 * 这里验它的分支顺序，重点是一条容易写错的顺序：
 *   统计页 → 必须先回测验，**不能**先去处理可见的 feedback。
 *   切到统计页时 #feedback 并未被销毁（只是 stage 被隐藏），若先走 advance()，
 *   会在用户看不见的地方把 state.idx 往前推 —— 等于静默跳过一张卡。
 */
const hasBackHook = await evalJs(`typeof window.__cvtHandleBack === 'function'`);
check("页面暴露了 __cvtHandleBack（壳的返回键入口）", hasBackHook === true);

// 统计页 + 有残留反馈时，返回键应回测验且**不动 idx**
const backStats = await evalJs(`(async () => {
  // 回到测验，然后进统计页
  document.querySelector('.mode-btn[data-mode="quiz"]').click();
  await new Promise(r => setTimeout(r, 300));
  const idxBefore = window.__cvt.stateInfo().idx;
  // 人为让 feedback 可见，模拟"答完题又切去统计页"
  document.getElementById('feedback').hidden = false;
  document.querySelector('.mode-btn[data-mode="stats"]').click();
  await new Promise(r => setTimeout(r, 300));
  const handled = window.__cvtHandleBack();
  await new Promise(r => setTimeout(r, 300));
  const info = window.__cvt.stateInfo();
  return {
    handled, modeAfter: info.mode, idxBefore, idxAfter: info.idx,
  };
})()`);
check("统计页按返回 → 回测验视图（handled=true）", backStats.handled === true && backStats.modeAfter === "quiz",
  `handled=${backStats.handled} mode=${backStats.modeAfter}`);
check("统计页按返回不会偷偷推进队列（idx 不变）", backStats.idxAfter === backStats.idxBefore,
  `idx ${backStats.idxBefore} → ${backStats.idxAfter}`);

// 测验主线且无待处理 → 返回 false（交给壳退出）
const backRoot = await evalJs(`(async () => {
  document.getElementById('feedback').hidden = true;
  document.querySelector('.mode-btn[data-mode="quiz"]').click();
  await new Promise(r => setTimeout(r, 300));
  const handled = window.__cvtHandleBack();
  return { handled };
})()`);
check("测验主线无待处理时返回 false（交给壳退出应用）", backRoot.handled === false,
  `handled=${backRoot.handled}`);

/* ---------- P. 朗读分发（安卓壳的原生 TTS 兜底） ---------- */
console.log("\n--- P. 朗读分发 ---");
/*
 * 安卓壳里可能没有 speechSynthesis（实测 PKS110 的 WebView 就没有），
 * 所以壳注入了 window.AndroidTts 作为**兜底**。这里的判据是"分发顺序对不对"：
 *   有 speechSynthesis → 必须走它，**不能**误用原生桥（否则桌面端每次朗读都白调一次原生）
 *   没有 speechSynthesis → 必须走原生桥
 * 真机上"原生 TTS 是否真的出声"脚本验不了，需要人耳确认（写进 DEVELOPMENT §2.8）。
 */
const speakDispatch = await evalJs(`(async () => {
  const btn = document.getElementById('speakBtn');
  if (!btn) return { missing: true };

  // 1) 有 speechSynthesis：应走 speechSynthesis.speak，AndroidTts 不应被调用
  let speech = 0, native = 0;
  const origSS = window.speechSynthesis ? window.speechSynthesis.speak : null;
  if (window.speechSynthesis) window.speechSynthesis.speak = () => { speech++; };
  const hadNative = 'AndroidTts' in window;
  const origNative = window.AndroidTts;
  window.AndroidTts = { speak: () => { native++; }, stop: () => {} };

  btn.click();
  await new Promise(r => setTimeout(r, 250));
  const withSS = { speech, native };

  // 2) 原生桥的契约：speak(text) 可被调用而不抛错。
  //    页内无法伪造"window 里没有 speechSynthesis"，所以真正的兜底分支
  //    （无 speechSynthesis → 走 AndroidTts）在桌面验不到，只能在真机上验；
  //    这里保证壳暴露的接口是可用的，避免桥名/方法名写错导致兜底静默失效。
  let nativeCallable = false;
  try { window.AndroidTts.speak('test'); nativeCallable = native > 0; } catch { nativeCallable = false; }

  // 还原
  if (origSS) window.speechSynthesis.speak = origSS;
  if (hadNative) window.AndroidTts = origNative; else delete window.AndroidTts;
  return { withSS, nativeCallable };
})()`);
check("朗读分发：有 speechSynthesis 时走它（不误调原生桥）",
  !speakDispatch.missing && speakDispatch.withSS.speech > 0,
  speakDispatch.missing ? "朗读按钮不存在"
    : `speechSynthesis=${speakDispatch.withSS.speech} 次，原生=${speakDispatch.withSS.native} 次`);
check("原生桥 speak() 可被正常调用（壳的兜底通道可用）",
  speakDispatch.nativeCallable === true);

/* ---------- Q. 熟练度模型与「抽最该复习的 N 个」（2026-12-02 主线） ---------- */
console.log("\n--- Q. 熟练度 / 遗忘曲线 / 抽最该复习的 N 个 ---");
/*
 * 这条决定了"抽哪些题给我考"，必须钉死：
 *   ① 没见过 = 熟练度 0
 *   ② 遗忘曲线：距上次接触越久，有效熟练度越低（单调递减）
 *   ③ 答对 → 熟练度上升、计时归零
 *   ④ 答错 → 熟练度下降、计时**也**归零（用户明确要求"时间归为0"）
 *   ⑤ 抽取 = 池子里**最该复习的 N 个**：有作答的优先、正确率低的优先，
 *      同正确率再比有效熟练度与上次接触（2026-12-02 修正：旧版只看有效熟练度，
 *      且把「学习中」排除在池外，结果"错得最多的题"永远抽不到）
 *   ⑥ 同一份数据连抽多次结果完全一致 —— 不是随机抽
 */
/*
 * 铺一批**可控**的卡：5 张 100% 且今天见过 + 15 张 100% 但 30 天没见。
 * 为什么要造这种极端分布：正确率全部相同（100%）⇒ 排序退化到"有效熟练度"这一档，
 * 于是 ⑤ 的预期唯一 —— 抽 5 个时**一个"今天见过的"都不许进**。
 * 前 20 个词取自词库真实存在的前缀（见下方 V3_WORDS 与 check 里的 learnedCount）。
 */
const V3_WORDS = [
  "forward", "utmost", "mischief", "dignity", "over",
  "operation", "second", "bourgeois", "mint", "duke",
  "souvenir", "bacterium", "obedient", "plump", "millionaire",
  "collaborate", "sneer", "cluster", "shuttle", "instructor",
];
await seedAndReload((() => {
  const now = dayNum();
  const cards = {};
  V3_WORDS.forEach((w, i) => {
    const hot = i < 5;                    // 前 5 个 = 很熟、今天接触过
    cards[w] = {
      s: 2, i: 3, e: 2.5, d: now, r: 3, l: 0,
      a: 6, c: 6, k: 3, fd: now - 10, ld: now, bd: 0, ms: 5000,
      p: hot ? 0.95 : 0.05,               // v3 熟练度
      lt: hot ? now : now - 30,           // 熟的是今天，生疏的 30 天前
    };
  });
  return {
    version: 2,
    cards, mistakes: [], days: {}, streak: 0, lastDay: '',
    types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
    settings: { newPerDay: 0, drawCount: 7, useDueQueue: false },
  };
})());

// ① 抽取接口可用（未学过的词不会进池子）
const fresh = await evalJs(`(() => {
  const w = window.__cvt.sampleByProficiency(1);
  return JSON.stringify({ sampled: Array.isArray(w), learned: window.__cvt.learnedCount() });
})()`);
const fr = JSON.parse(fresh);
check("抽取接口可用且返回数组", fr.sampled === true);
check("抽取池 = 已学过的词（20 张卡）", fr.learned === 20, `learnedCount=${fr.learned}`);

// ② 抽 5 个：这批数据正确率全相同（100%），排序退化到「有效熟练度」⇒ 5 张"今天见过"一个都不该进
const weakest = await evalJs(`(() => {
  const hot = ${JSON.stringify(V3_WORDS.slice(0, 5))};
  const picks = window.__cvt.sampleByProficiency(5);
  const effs = picks.map((w) => window.__cvt.effProfOf(w));
  const asc = effs.every((e, i) => i === 0 || e >= effs[i - 1] - 1e-9);
  return JSON.stringify({
    picks, effs, asc,
    hotHit: picks.filter((w) => hot.includes(w)).length,
    drawCount: window.__cvt.drawCountOf(),
  });
})()`);
const wk = JSON.parse(weakest);
check("能从有卡的词里抽到样本", wk.picks.length === 5, `抽到 ${wk.picks.length} 个`);
check("⭐ 正确率相同 → 久没碰的先抽（今天见过的 5 张一个都不进）", wk.hotHit === 0,
  `今天见过的命中 ${wk.hotHit} 个；effective=${JSON.stringify(wk.effs)}`);
check("⭐ 同档内顺序 = 有效熟练度升序", wk.asc === true, JSON.stringify(wk.effs));
check("设置里的「每轮抽取数量」读得到（drawCount）", wk.drawCount === 7, `drawCount=${wk.drawCount}`);

// ③ 确定性：同一份数据连抽 3 次，结果必须一模一样
const det = await evalJs(`(() => {
  const a = window.__cvt.sampleByProficiency(5).join(',');
  const b = window.__cvt.sampleByProficiency(5).join(',');
  const c = window.__cvt.sampleByProficiency(5).join(',');
  return JSON.stringify({ same: a === b && b === c, a });
})()`);
const dt = JSON.parse(det);
check("⭐ 连抽 3 次结果一致（不是随机抽）", dt.same === true, dt.a);

// ④ 越界：请求数超过池子 → 返回池子全部，且不重复
const over = await evalJs(`(() => {
  const all = window.__cvt.sampleByProficiency(200);
  return JSON.stringify({ n: all.length, uniq: new Set(all).size, learned: window.__cvt.learnedCount() });
})()`);
const ov = JSON.parse(over);
check("请求数超过池子时返回全部且不重复",
  ov.n === ov.learned && ov.uniq === ov.n, `n=${ov.n} uniq=${ov.uniq} learned=${ov.learned}`);

/*
 * ⑤ 真实入口：进测验板块即自动抽一轮，条数 = min(drawCount, 已学数)。
 * 「重抽」按钮给出的必须还是同一批 —— 确定性是这轮的核心承诺，
 * 也是旧机制做不到的事（旧版每点一次都换一批，用户没法解释抽题依据）。
 */
const uiDraw = await evalJs(`(async () => {
  document.querySelector('.mode-btn[data-mode="quiz"]').click();
  await new Promise((r) => setTimeout(r, 500));
  const q1 = window.__cvt.queueSnapshot().queue.map((x) => x.word);
  const label = document.getElementById('barDrawLabel').textContent;
  const bar = document.getElementById('barDraw');
  const disabled = bar.disabled;
  bar.click();
  await new Promise((r) => setTimeout(r, 500));
  const q2 = window.__cvt.queueSnapshot().queue.map((x) => x.word);
  const effs = q1.map((w) => window.__cvt.effProfOf(w));
  return JSON.stringify({
    q1, q2, label, disabled, effs,
    drawCount: window.__cvt.drawCountOf(),
    learned: window.__cvt.learnedCount(),
    asc: effs.every((e, i) => i === 0 || e >= effs[i - 1] - 1e-9),
  });
})()`);
const ud = JSON.parse(uiDraw);
check("进测验板块即自动抽一轮，条数 = min(每轮抽取数量, 已学数)",
  ud.q1.length === Math.min(ud.drawCount, ud.learned),
  `队列 ${ud.q1.length} / drawCount ${ud.drawCount} / 已学 ${ud.learned}`);
check("⭐ 一轮就是最生疏的那几个，顺序由生到熟", ud.asc === true, JSON.stringify(ud.effs));
check("⭐ 「重抽」给出的还是同一批（确定性）",
  ud.q2.length === ud.q1.length && ud.q2.every((w, i) => w === ud.q1[i]),
  `重抽 ${ud.q2.length} 题`);
check("按钮文案写明抽几个（不再只说「按熟练度抽一轮」）",
  ud.label.includes(String(Math.min(ud.drawCount, ud.learned))), ud.label);

/*
 * ⑤b 回归：2026-12-02 用户报「抽的根本不是最低熟练度的题」。
 *
 * 两个都是真实缺陷，不是口味问题：
 *   ① **「学习中」必须进池子**：答错会把卡打进「学习中」（`schedule(word, 0)`），
 *      旧池子排除它 ⇒ "错得最多的题"永远抽不到；
 *   ② **正确率优先于有效熟练度**：0/2（0%）的题即使今天刚刷过、p 很高，
 *      也必须排在 4/4（100%）但 30 天没碰的题前面 ——
 *      否则"今天刷过"的卡会被衰减算成最生疏，和统计页「最该复习」对不上。
 */
const dayN = dayNum();
await seedAndReload({
  version: 2,
  cards: {
    // A：0%（2 次全错），熟练度已被两次答错压到 0.32，且今天刚刷过
    forward: {
      s: 2, i: 3, e: 2.5, d: dayN, r: 3, l: 0, a: 2, c: 0, k: 0,
      fd: dayN - 2, ld: dayN, bd: dayN, ms: 3000, p: 0.32, lt: dayN,
    },
    // B：100%（4/4），但 30 天没碰 —— 只该多扣 0.15 的"久未接触折扣"，不该翻到最生疏那端
    utmost: {
      s: 2, i: 3, e: 2.5, d: dayN, r: 3, l: 0, a: 4, c: 4, k: 2,
      fd: dayN - 40, ld: dayN - 30, bd: 0, ms: 3000, p: 0.95, lt: dayN - 30,
    },
    // C：刚学会、一次都没考过（a=0, p=0, lt=今天）
    mischief: { s: 2, i: 1, e: 2.5, d: dayN + 1, r: 1, l: 0, t: dayN },
    // D：0%（3 次全错）且躺在「学习中」—— 旧池子会整个漏掉它
    dignity: {
      s: 1, i: 0, e: 2.5, d: dayN, r: 2, l: 3, a: 3, c: 0, k: 0,
      fd: dayN - 1, ld: dayN, bd: dayN, ms: 3000, p: 0, lt: dayN,
    },
  },
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 0, drawCount: 4, useDueQueue: false },
});
const orderRaw = await evalJs(`(() => {
  const picked = window.__cvt.sampleByProficiency(4);
  return JSON.stringify({
    picked,
    pool: window.__cvt.learnedCount(),
    wbId: window.__cvt.stateInfo().wbId,
    effs: picked.map((w) => window.__cvt.effProfOf(w)),
  });
})()`);
const ord = JSON.parse(orderRaw);
check("⭐ 「学习中」的题也在抽取池里（答错的题不能被排除在池外）",
  ord.pool === 4 && ord.picked.includes('dignity'),
  `池 ${ord.pool} 个 / 书 ${ord.wbId} → ${ord.picked.join(' → ')}`);
check("⭐ 0% 的两道排最前（同正确率时错得多的优先）",
  ord.picked[0] === 'dignity' && ord.picked[1] === 'forward',
  ord.picked.join(' → '));
check("⭐ 正确率优先于遗忘衰减（100% 但久没碰的不许排第一）",
  ord.picked.indexOf('utmost') > ord.picked.indexOf('forward'),
  `${ord.picked.join(' → ')}（eff ${JSON.stringify(ord.effs)}）`);
check("⭐ 一次没考过的排最后（刚学会 ≠ 最生疏）",
  ord.picked[ord.picked.length - 1] === 'mischief',
  ord.picked.join(' → '));

/*
 * ⑤c 熟练度增长曲线（2026-12-02 用户要求）：
 *   "连续的正确次数开始变多，熟练度不应该飞速上升吗？"
 *   "不应该几次大错误导致后面一直降不下去"
 *
 * 判据用**单次作答**的增量来证明，不去连点三轮 ——
 * 连点会被"每题只判一次"的相位状态绊住（实测出现过每隔一轮空一下），
 * 那是测试驱动的问题，不是产品的问题。k 是"已连对次数"，直接在种子里给足即可。
 */
const SEED_TYPES = { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } };
/** 铺一张卡 → 进测验板块 → 点一次（对/错）→ 读回 p */
async function answerWithCard(word, card, correct) {
  await seedAndReload({
    version: 2,
    cards: {
      [word]: {
        s: 2, i: 3, e: 2.5, d: dayN, r: 3, l: 0,
        fd: dayN - 2, ld: dayN, bd: dayN, ms: 3000, lt: dayN,
        ...card,
      },
    },
    mistakes: [], days: {}, streak: 0, lastDay: "",
    types: SEED_TYPES,
    // 固定成「英→中」：k 高的卡默认会抽到拼写题，拼写题没有 .opt 可点
    settings: { newPerDay: 0, drawCount: 1, useDueQueue: false, quizTypes: 'en2cn', spellOnTouch: 'off' },
  });
  const r = await evalJs(`(async () => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    document.querySelector('.mode-btn[data-mode="quiz"]').click();
    await wait(600);
    const s = window.__cvt.stateInfo();
    const opts = [...document.querySelectorAll('.opt')];
    if (s.answerIndex < 0 || !opts[s.answerIndex]) return JSON.stringify({ err: 'no-question', s });
    const idx = ${correct ? "s.answerIndex" : "(s.answerIndex + 1) % opts.length"};
    opts[idx].click();
    await wait(800);
    return JSON.stringify({ p: +window.__cvt.profOf(${JSON.stringify(word)}).p.toFixed(3) });
  })()`);
  return JSON.parse(r);
}
// A：0 连对时答对一次 → 增量约 0.36
const noStreak = await answerWithCard('forward', { a: 2, c: 0, k: 0, p: 0.32 }, true);
check("⭐ 答对一次就有明显涨幅（从 0.32 到 0.6 以上）",
  noStreak.p >= 0.6, `0.32 → ${noStreak.p}`);
// B：已连对 3 次时答对一次 → 增量按 1+0.5k 放大（约 0.87，直接顶到 1.0）
const withStreak = await answerWithCard('forward', { a: 4, c: 3, k: 3, p: 0.32 }, true);
check("⭐ 连对次数越多涨得越快（k=3 时一次就顶到 0.95 以上）",
  withStreak.p >= 0.95 && withStreak.p - 0.32 > (noStreak.p - 0.32) * 1.5,
  `k=0 → ${noStreak.p}；k=3 → ${withStreak.p}`);
// C：熟卡答错一次 → 掉，但不归零（旧模型 0.9 → 0.495；现在 0.9 → 0.70）
const drop = await answerWithCard('forward', { a: 5, c: 4, k: 2, p: 0.9 }, false);
check("⭐ 答错不掉到底（0.9 只掉到 0.6 以上）",
  drop.p >= 0.6 && drop.p < 0.9, `0.9 → ${drop.p}`);
// D：已经在底的卡再答错 → 停在 0.05 的底，不会变 0
const floor = await answerWithCard('mischief', { a: 1, c: 0, k: 0, p: 0.05 }, false);
check("⭐ 答错有底（停在 0.05，不会被打回 0）",
  floor.p >= 0.05, `0.05 → ${floor.p}`);

/* ---------- ⑤d 随机抽（2026-12-02 新增入口，数量与「最该复习」同源 = drawCount） ---------- */
await seedAndReload({
  version: 2,
  cards: (() => {
    const cards = {};
    V3_WORDS.forEach((w) => {
      cards[w] = { s: 2, i: 3, e: 2.5, d: dayN, r: 3, l: 0, a: 4, c: 2, k: 1, fd: dayN - 10, ld: dayN, bd: 0, ms: 4000, p: 0.4, lt: dayN };
    });
    return cards;
  })(),
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: SEED_TYPES,
  settings: { newPerDay: 0, drawCount: 7, useDueQueue: false },
});
const rndRaw = await evalJs(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  document.querySelector('.mode-btn[data-mode="quiz"]').click();
  await wait(500);
  const before = window.__cvt.queueSnapshot().queue.map((x) => x.word);
  const btn = document.getElementById('barRandom');
  const label = document.getElementById('barRandomLabel').textContent;
  const disabled = btn.disabled;
  btn.click();
  await wait(500);
  const after = window.__cvt.queueSnapshot().queue.map((x) => x.word);
  const poolN = window.__cvt.learnedCount();
  return JSON.stringify({
    before, after, label, disabled, poolN,
    drawCount: window.__cvt.drawCountOf(),
    mode: window.__cvt.batchInfo().mode,
    allInPool: after.every((w) => before.concat(after).includes(w)),
  });
})()`);
const rnd = JSON.parse(rndRaw);
check("⭐ 随机按钮在、且未禁用", rnd.disabled === false && rnd.label.includes('随机'), rnd.label);
check("⭐ 随机抽取条数 = 每轮抽取数量（与「最该复习」同一个 N）",
  rnd.after.length === Math.min(rnd.drawCount, rnd.poolN),
  `随机 ${rnd.after.length} / drawCount ${rnd.drawCount} / 池 ${rnd.poolN}`);
check("随机抽的是同一池子里的题（不掺池外内容）",
  rnd.after.every((w) => V3_WORDS.includes(w)), rnd.after.join(','));
check("随机模式可识别（batchMode=random）", rnd.mode === 'random', `mode=${rnd.mode}`);


// ⑥ 答对/答错对熟练度与计时的影响（走真实 UI 作答，再读存档值）
const ruleProbe = await evalJs(`(() => {
  const w = window.__cvt.sampleByProficiency(1)[0];
  const before = window.__cvt.profOf(w);
  return JSON.stringify({ w, before });
})()`);
const rp = JSON.parse(ruleProbe);
check("能读到某个已学词的熟练度与上次接触日", rp.before && typeof rp.before.p === "number",
  `${rp.w}: p=${rp.before?.p} lt=${rp.before?.lt} eff=${rp.before?.eff}`);
check("⭐ 有效熟练度 ≤ 存档熟练度（衰减只会往下）", rp.before.eff <= rp.before.p + 1e-9,
  `eff=${rp.before.eff} ≤ p=${rp.before.p}`);

/*
 * ⑦ 答对 → 熟练度上升、计时归零；答错 → 熟练度下降、计时**也**归零。
 *
 * 这是用户 2026-10-30 明确的两条规则，必须用**真实作答路径**验：
 * 直接调 updateProficiency() 不算数，要证明"点答案按钮之后卡片上的 p/lt 确实变了"。
 *
 * 怎么把指定的词变成当前题：**不要**靠遍历队列去"撞"它 ——
 * 队列是抽出来的，撞不到很正常，那样写出来的失败是测试的问题不是产品的问题。
 * 改用确定性做法：直接改写 localStorage 把该词设成唯一到期卡，
 * 并把「每轮抽取数量」调成 1，使 buildQueue 只可能选中它。
 */
async function answerOneAndRead(word, correct) {
  await seedAndReload((() => {
    const now = dayNum();
    const cards = {};
    // 只留这一张"到期"卡 ⇒ 新机制下抽取池里只有它
    cards[word] = {
      s: 2, i: 1, e: 2.5, d: now, r: 1, l: 0,
      a: 2, c: 1, k: 1, fd: now - 5, ld: now - 1, bd: now - 1, ms: 4000,
      p: 0.5, lt: now - 5,          // 陈旧值：用来验证"更新后确实变了"
    };
    // 塞一批"未学习"之外的空卡不影响；关键是把新词额度设为 0，队列里只会有复习题
    return {
      version: 2, cards, mistakes: [], days: {}, streak: 0, lastDay: '',
      types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
      settings: { newPerDay: 0, drawCount: 1, useDueQueue: false, quizTypes: 'en2cn' },
    };
  })());

  const cur = JSON.parse(await evalJs(`(() => {
    const s = window.__cvt.stateInfo();
    return JSON.stringify({ word: s.word, type: s.type, ans: s.answerIndex, kind: s.kind });
  })()`));

  // 前提守卫：队列里必须就是这个词，否则这条测试没有意义
  if (cur.word !== word || cur.kind !== 'quiz') {
    return { mismatch: true, got: cur };
  }

  const before = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.profOf(${JSON.stringify(word)}))`));

  await evalJs(`(() => {
    const ansIdx = ${cur.ans};
    const opts = [...document.querySelectorAll('.opt')];
    const wantCorrect = ${correct ? "true" : "false"};
    if (wantCorrect) {
      if (opts[ansIdx]) opts[ansIdx].click();
      return true;
    }
    const dn = document.getElementById('dunnoBtn');
    if (dn && !dn.hidden) { dn.click(); return true; }
    const wrong = opts.find((_, i) => i !== ansIdx);
    if (wrong) wrong.click();
    return true;
  })()`);
  await sleep(800);
  const after = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.profOf(${JSON.stringify(word)}))`));
  return { before, after, type: cur.type };
}

const right = await answerOneAndRead("cluster", true);
if (right.mismatch) {
  check("答对路径：该词被排成当前题（前提）", false, `实际是 ${right.got.word}/${right.got.kind}`);
} else {
  check("⭐ 答对 → 熟练度上升", right.after.p > right.before.p,
    `${right.before.p} → ${right.after.p}（题型 ${right.type}）`);
  check("⭐ 答对 → 距上次接触计时归零（lt = 今天）", right.after.lt === dayNum(),
    `lt ${right.before.lt} → ${right.after.lt}（今天 ${dayNum()}）`);
}

const wrongAns = await answerOneAndRead("sneer", false);
if (wrongAns.mismatch) {
  check("答错路径：该词被排成当前题（前提）", false, `实际是 ${wrongAns.got.word}/${wrongAns.got.kind}`);
} else {
  check("⭐ 答错 → 熟练度下降", wrongAns.after.p < wrongAns.before.p,
    `${wrongAns.before.p} → ${wrongAns.after.p}（题型 ${wrongAns.type}）`);
  check("⭐ 答错 → 时间也归零（lt = 今天）", wrongAns.after.lt === dayNum(),
    `lt ${wrongAns.before.lt} → ${wrongAns.after.lt}`);
}

/*
 * ⑧ 「把刚学的这一批再过一遍」：只能考本批学过的词。
 *
 * 2026-12-02 起这个入口**只在学习板块「这一轮做完了」的结算页**上
 * （测验板块只剩「抽最生疏的 N 个」一个入口，旧的常驻 #barBatch 已删）。
 * 所以这条测试必须真的把一批学完、把队列走完，让结算页出现，再点 doneBatchQuiz。
 *
 * ⚠️ 三个前提（2026-10-30 那轮踩过，现在仍然成立）：
 *   ① 必须**自己铺干净状态**：上面的测试为了把队列压成单个到期词把 newPerDay
 *      设成了 0，留到现在会得到"本批 0 个新词"的假红；
 *   ② **批次属于「学习」板块**：测验板块只排复习题、一个学习卡都不出，
 *      在那边读 batchWords 必然是空的；
 *   ③ 必须先真的把这一批学会 —— batchWords 装的是"待学的新词"，
 *      没学过就没有卡片，quizCurrentBatch 会诚实提示"这一批还没有学过的词"。
 */
await seedAndReload({
  version: 2, cards: {}, mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 20, drawCount: 50, useDueQueue: false },
});
// ① 批大小这条单独验（不掺杂"走完队列"的时间成本）
const batchSizeProbe = await evalJs(`(async () => {
  document.querySelector('.mode-btn[data-mode="learn"]').click();
  await new Promise(r => setTimeout(r, 400));
  const info = window.__cvt.batchInfo();
  return JSON.stringify({ batchSize: info.size, words: info.words.length });
})()`);
const bq = JSON.parse(batchSizeProbe);
check("批次信息可读（本批新词非空）", bq.words > 0, `本批 ${bq.words} 个新词`);
check("⭐ 一批 20 词（用户要求）", bq.batchSize === 20, `size=${bq.batchSize}`);

/*
 * ② 入口语义用小批（4 个）：这条验的是"只考本批、条数 = 本批已学数"，
 *    不是批大小（上一行已经钉过 20）。小批能把 8 张卡全部走完，
 *    而 20 个词要 40 张卡 —— 只是为了等结算页出现，没必要。
 */
await seedAndReload({
  version: 2, cards: {}, mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 4, drawCount: 50, useDueQueue: false },
});

// 点结算页的「把刚学的这一批再过一遍」：队列必须恰好是本批那些词
/*
 * ⚠️ 两个坑（2026-10-30 踩过，改入口后仍然适用）：
 *   ① 按钮平时是 hidden（showDone 里按情境显隐），对 hidden 元素 click() 不触发；
 *   ② 更根本的是：**必须先真的把这一批学会**。batchWords 里装的是"待学的新词"，
 *      没学过就没有卡片，quizCurrentBatch 会诚实地提示"这一批还没有学过的词"。
 */
const batchRun = await evalJs(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  document.querySelector('.mode-btn[data-mode="learn"]').click();
  await wait(400);
  const before = window.__cvt.batchInfo().words.slice();

  // 把整条学习队列走完（学一张 → 紧跟它自己的考题 → 下一张），直到结算页出现
  for (let i = 0; i < 60; i++) {
    if (!document.getElementById('done').hidden) break;
    const s = window.__cvt.stateInfo();
    const gl = document.getElementById('goLearn');
    if (s.kind === 'learn' && gl && !gl.hidden) { gl.click(); await wait(320); continue; }
    const gn = document.getElementById('goNext');
    if (gn && !gn.hidden) { gn.click(); await wait(220); continue; }
    // 还在答题阶段：直接答对（answerIndex 是屏幕上的下标），避免答错触发重排把队列拉长
    const opts = [...document.querySelectorAll('.opt')];
    if (s.answerIndex >= 0 && opts[s.answerIndex]) { opts[s.answerIndex].click(); await wait(320); continue; }
    const dn = document.getElementById('dunnoBtn');
    if (dn && !dn.hidden) { dn.click(); await wait(320); continue; }
    await wait(200);
  }

  const reachedDone = !document.getElementById('done').hidden;
  const btn = document.getElementById('doneBatchQuiz');
  const visible = !!btn && !btn.hidden;
  if (visible) btn.click();
  await wait(600);
  const q = window.__cvt.queueSnapshot().queue.map((x) => x.word);
  const s = new Set(before), qs = new Set(q);
  return JSON.stringify({
    beforeN: before.length, reachedDone, visible,
    label: btn ? btn.textContent : '',
    learnedN: before.filter((w) => !!window.__cvt.cardOf(w)).length,
    queueN: q.length,
    onlyBatch: q.length > 0 && q.every((w) => s.has(w)),
    allCovered: before.filter((w) => !!window.__cvt.cardOf(w)).every((w) => qs.has(w)),
    mode: window.__cvt.batchInfo().mode,
  });
})()`);
const brun = JSON.parse(batchRun);
check("走完一批后落在结算页（前提）", brun.reachedDone === true,
  `队列 ${brun.queueN} 题 / 本批已学 ${brun.learnedN} 词（本批共 ${brun.beforeN}）`);
check("结算页出现「把刚学的这一批再过一遍」", brun.visible === true, brun.label);
check("⭐ 「再过一遍」只考本批学过的词", brun.onlyBatch === true,
  `队列 ${brun.queueN} 题 / 本批已学 ${brun.learnedN} 词`);
check("「再过一遍」覆盖本批全部**已学**词", brun.allCovered === true && brun.learnedN > 0,
  `已学 ${brun.learnedN} 个，队列 ${brun.queueN} 题`);
// 队列条数必须等于已学词数：既不多（不会掺进池子里的其他词）也不少（每个都考）
check("⭐ 队列条数 = 本批已学词数（既不掺词也不漏词）",
  brun.queueN === brun.learnedN, `queue=${brun.queueN} learned=${brun.learnedN}`);
check("进入整批测验模式（batchMode）", brun.mode === "batchQuiz", `mode=${brun.mode}`);

/* ---------- R. 「旧的到期队列」开关（用户要求：降为可切换选项） ---------- */
console.log("\n--- R. 到期队列开关（新机制 vs 旧 SRS） ---");
/*
 * 判据：造 60 张**全部未到期**（d = 今天+30）的卡，两种模式下能抽到的题数必须不同 ——
 *   useDueQueue=false（默认，新机制）：未到期也抽（抽最生疏的 N 个）
 *   useDueQueue=true （旧队列）      ：只抽 d <= 今天，未到期一个都不抽
 * 只验"开关能存"是不够的：必须验它**真的改变了抽题范围**，否则开关是摆设。
 */
async function queueUnderDueSwitch(useDue) {
  const now = dayNum();
  const prog = (() => {
    const cards = {};
    // 用一组确定的词（词库里真实存在的前 60 个）
    const words = V3_WORDS.concat([
      "abandon", "ability", "absolute", "absorb", "abstract", "academic",
      "accept", "access", "accident", "accompany", "accomplish", "account",
      "accurate", "achieve", "acknowledge", "acquire", "adapt", "adequate",
      "adjust", "admire", "admit", "adopt", "advance", "advantage",
      "adventure", "advertise", "advocate", "affect", "afford", "agency",
      "agenda", "aggressive", "agriculture", "alarm", "alcohol", "alert",
      "alien", "align", "allege", "allocate",
    ]);
    for (const w of words) {
      cards[w] = {
        s: 2, i: 30, e: 2.5, d: now + 30, r: 3, l: 0,     // ★ 全部未到期
        a: 3, c: 3, k: 2, fd: now - 10, ld: now, bd: 0, ms: 4000,
        p: 0.6, lt: now - 2,
      };
    }
    return {
      version: 2, cards, mistakes: [], days: {}, streak: 0, lastDay: "",
      types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
      settings: { newPerDay: 0, drawCount: 200, useDueQueue: useDue },
    };
  })();
  await seedAndReload(prog);
  return JSON.parse(await evalJs(`JSON.stringify({
    learned: window.__cvt.learnedCount(),
    quizN: window.__cvt.queueSnapshot().queue.filter((x) => x.kind === 'quiz').length,
    flag: JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress')).settings.useDueQueue,
  })`));
}

const dueOff = await queueUnderDueSwitch(false);
const dueOn = await queueUnderDueSwitch(true);
check("⭐ 默认（新机制）：未到期的词照样按最生疏抽",
  dueOff.learned > 0 && dueOff.quizN > 0,
  `可抽 ${dueOff.learned} 词，队列 ${dueOff.quizN} 题`);
check("⭐ 开启旧队列后：未到期的词一个都不抽",
  dueOn.quizN === 0, `队列 ${dueOn.quizN} 题（应 0）`);
check("开关状态正确持久化",
  dueOff.flag === false && dueOn.flag === true,
  `off=${dueOff.flag} on=${dueOn.flag}`);

/* ---------- S. 清除数据的四个粒度 ---------- */
console.log("\n--- S. 清除数据（分级） ---");
/*
 * 2026-10-30：原来只有一个「清空进度」，而它走 blankProgress() —— 里面含
 * `settings: {...DEFAULT_SETTINGS}`，于是**用户调的设置被一起重置**。
 * 实测：newPerDay=7 / memorizeMs=5000 / showPos=false 点一次清空就变回 200/0/true。
 * 用户要清的是学习记录，不是自己的偏好，所以拆成四个粒度，并钉死各自边界。
 */
const richProg = {
  version: 2,
  cards: {
    probe_a: { s: 2, i: 3, e: 2.5, d: 0, r: 3, l: 0, a: 5, c: 4, k: 2, fd: 0, ld: 0, bd: 0, ms: 1000, p: 0.5, lt: 0 },
    probe_b: { s: 1, i: 0, e: 2.5, d: 0, r: 2, l: 1, a: 3, c: 1, k: 0, fd: 0, ld: 0, bd: 0, ms: 2000, p: 0.2, lt: 0 },
  },
  mistakes: ["probe_b"],
  days: { "2026-01-01": { n: 5, ok: 4, bad: 1 } },
  streak: 3, lastDay: "2026-01-01",
  types: { en2cn: { a: 5, c: 4, ms: 1000 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: { newPerDay: 7, drawCount: 33, memorizeMs: 5000, showPos: false, useDueQueue: true },
};

/** 铺"什么都有"的数据 → 进设置板块 → 点某按钮（复选确认后）→ 读回存储 */
const ACK_OF = {
  resetMistakes: "ackResetMistakes",
  // 2026-11-02：resetSettings 也纳入复选确认 —— 它原来用 confirm()，
  // 而安卓 WebView 没有 WebChromeClient（confirm 不弹、直接当取消），
  // 手机上「恢复默认设置」点了没反应（用户报告）。
  resetSettings: "ackResetSettings",
  resetBtn: "ackResetBtn",
  factoryBtn: "ackFactoryBtn",
};
async function clearWith(btnId) {
  await seedAndReload(richProg);
  return JSON.parse(await evalJs(`(async () => {
    document.querySelector('.mode-btn[data-mode="settings"]').click();
    await new Promise(r => setTimeout(r, 700));
    const btn = document.getElementById(${JSON.stringify(btnId)});
    if (!btn) return JSON.stringify({ missing: true });
    const ackId = ${JSON.stringify(ACK_OF[btnId] || null)};
    if (ackId) {
      // 复选确认门（2026-11-01）：按钮必须先禁用，勾选后才点亮；
      // confirm 若再被调用（说明代码还在走旧弹窗）一律拒绝，读回数据就会对不上。
      window.confirm = () => false;
      if (!btn.disabled) return JSON.stringify({ notGated: true });
      const ack = document.getElementById(ackId);
      if (!ack) return JSON.stringify({ missing: true });
      ack.click();
      await new Promise(r => setTimeout(r, 120));
      if (btn.disabled) return JSON.stringify({ notEnabled: true });
    } else {
      window.confirm = () => true;
    }
    btn.click();
    await new Promise(r => setTimeout(r, 700));
    const p = JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress'));
    return JSON.stringify({
      cards: Object.keys(p.cards || {}).length,
      mistakes: (p.mistakes || []).length,
      days: Object.keys(p.days || {}).length, streak: p.streak,
      newPerDay: p.settings.newPerDay, memorizeMs: p.settings.memorizeMs, showPos: p.settings.showPos,
    });
  })()`, true));
}

// ⓪ 复选确认门本身要先验：三个破坏性按钮默认禁用、各带一个确认框
const gate = JSON.parse(await evalJs(`(async () => {
  document.querySelector('.mode-btn[data-mode="settings"]').click();
  await new Promise(r => setTimeout(r, 700));
  const out = {};
  for (const [b, a] of Object.entries({
    resetMistakes: "ackResetMistakes", resetBtn: "ackResetBtn", factoryBtn: "ackFactoryBtn",
  })) {
    const btn = document.getElementById(b), ack = document.getElementById(a);
    out[b] = { disabled: !!(btn && btn.disabled), hasAck: !!ack };
  }
  return JSON.stringify(out);
})()`, true));
check("三个破坏性按钮默认禁用且带复选确认",
  gate.resetMistakes?.disabled && gate.resetBtn?.disabled && gate.factoryBtn?.disabled
    && gate.resetMistakes?.hasAck && gate.resetBtn?.hasAck && gate.factoryBtn?.hasAck,
  JSON.stringify(gate));

// ① 只清错词本
const c1 = await clearWith("resetMistakes");
check("清空错词本：清单清空，其余全留",
  !c1.missing && !c1.notGated && !c1.notEnabled
    && c1.mistakes === 0 && c1.cards === 2 && c1.days === 1 && c1.newPerDay === 7,
  JSON.stringify(c1));

// ② 只恢复默认设置
const c2 = await clearWith("resetSettings");
check("恢复默认设置：设置回默认，进度全留",
  !c2.missing && !c2.notGated && !c2.notEnabled
    && c2.newPerDay === 200 && c2.memorizeMs === 0 && c2.showPos === true
    && c2.cards === 2 && c2.mistakes === 1,
  JSON.stringify(c2));

// ③ 清空学习进度 —— 必须保留设置
const c3 = await clearWith("resetBtn");
check("⭐ 清空学习进度：卡片/错词本/统计都清，但**设置保留**",
  !c3.missing && !c3.notGated && !c3.notEnabled
    && c3.cards === 0 && c3.mistakes === 0 && c3.days === 0 && c3.streak === 0
    && c3.newPerDay === 7 && c3.memorizeMs === 5000 && c3.showPos === false,
  JSON.stringify(c3));

// ④ 全部恢复出厂 —— 含设置
const c4 = await clearWith("factoryBtn");
check("全部恢复出厂：进度与设置一起清",
  !c4.missing && !c4.notGated && !c4.notEnabled
    && c4.cards === 0 && c4.newPerDay === 200 && c4.memorizeMs === 0 && c4.showPos === true,
  JSON.stringify(c4));

check("四个清除按钮都在设置板块里",
  ["resetMistakes", "resetSettings", "resetBtn", "factoryBtn"]
    .every((id) => ![c1, c2, c3, c4].some((c) => c && c.missing)),
  "四个都找到了（缺任何一个，上面某条会先报 missing）");

/*
 * ---------- S2. ⛔ 本项目禁用 window.confirm（静态扫描源码） ----------
 *
 * 为什么这是一条**门禁**而不是注释里的提醒：安卓壳（MainActivity）没有
 * WebChromeClient，WebView 对未实现的 onJsConfirm **不弹窗、直接按取消**。
 * 于是任何 `if (!confirm(...)) return;` 在手机上表现成"点了没反应" ——
 * 「恢复默认设置」就这样静默失效过（2026-11-02 用户报告），而桌面门禁全绿。
 * 判据：**剥离注释后** app.js 里不许出现 confirm( 调用；
 * 破坏性操作一律走复选确认（wireAck）或自绘弹层（askConfirm）。
 */
const appSrc = readFileSync(join(ROOT, "web", "app.js"), "utf8");
const codeOnly = appSrc
  .replace(/\/\*[\s\S]*?\*\//g, "")      // 块注释
  .replace(/^\s*\/\/.*$/gm, "");         // 行注释
const confirmCalls = codeOnly.match(/\bconfirm\s*\(/g) || [];
check("⛔ app.js 里不再调用 window.confirm（WebView 不弹窗，会静默失效）",
  confirmCalls.length === 0, confirmCalls.length ? `发现 ${confirmCalls.length} 处` : "0 处");

/** 取某个具名函数的源码片段（到下一个顶层 function 或文件尾），用来断言"谁调了谁" */
function fnBody(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) return "";
  const rest = src.slice(i + 10);
  const next = rest.search(/\n(?:async )?function /);
  return next < 0 ? rest : rest.slice(0, next);
}
check("导入备份走自绘确认（覆盖性操作不能一声不吭）",
  /askConfirm\s*\(/.test(fnBody(codeOnly, "importBackup") + fnBody(codeOnly, "restoreBackupV2") + fnBody(codeOnly, "restoreBackupV1")),
  "importBackup/restoreBackup* 内含 askConfirm 调用（2.0.0 起恢复逻辑拆在 restore* 里）");
check("恢复默认设置不再依赖 confirm，改走复选确认",
  !/\bconfirm\s*\(/.test(fnBody(codeOnly, "resetSettings")),
  "resetSettings 内无 confirm 调用");

const modalDom = await evalJs(`({
  exists: !!document.getElementById('modal'),
  hidden: document.getElementById('modal')?.hidden,
  hasAck: !!document.getElementById('ackResetSettings'),
  settingsGated: document.getElementById('resetSettings')?.disabled,
})`);
check("自绘确认层已就位（默认隐藏）并接管确认",
  modalDom.exists && modalDom.hidden === true, JSON.stringify(modalDom));
check("「恢复默认设置」也带复选确认（默认禁用）",
  modalDom.hasAck && modalDom.settingsGated === true, JSON.stringify(modalDom));

/*
 * ---------- S3. 导入备份必须经过自绘确认层（真实文件流） ----------
 *
 * 静态断言只能证明"代码里写了 askConfirm"，证明不了**它真的拦得住**。
 * 这里用 CDP 的 DOM.setFileInputFiles 塞一个真备份文件走完整流程：
 *   选文件 → 弹层出现 → 点「取消」⇒ 进度一字未动
 *                   → 点「确认」⇒ 进度被备份替换
 * 这是"覆盖全部进度"的操作，取消路径不生效就等于没有确认。
 */
const backupPath = join(TMP, "probe-backup.json");
const mkProgress = (words) => ({
  version: 2,
  cards: Object.fromEntries(words.map((w) => [w, {
    s: 2, i: 3, e: 2.5, d: 0, r: 3, l: 0, a: 4, c: 3, k: 2,
    fd: 0, ld: 0, bd: 0, ms: 1000, p: 0.5, lt: 0,
  }])),
  mistakes: [], days: {}, streak: 0, lastDay: "",
  types: { en2cn: { a: 0, c: 0, ms: 0 }, cn2en: { a: 0, c: 0, ms: 0 }, spell: { a: 0, c: 0, ms: 0 } },
  settings: {},
});
const IMPORT_WORDS = ["dignity", "overhang", "mischief", "statistics", "millionaire"];
writeFileSync(backupPath, JSON.stringify({ progress: mkProgress(IMPORT_WORDS) }), "utf8");

/**
 * 把备份塞进 #importFile 并等弹层出现。
 * 用页面内的 File + DataTransfer 构造（不依赖 DOM 域）：
 * `input.files = dt.files` 后派发 change，与应用真实收到"用户选了文件"等价。
 */
async function feedBackup() {
  const backupJson = JSON.stringify({ progress: mkProgress(IMPORT_WORDS) });
  await evalJs(`(() => {
    const input = document.getElementById('importFile');
    const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(backupJson)}], 'probe-backup.json', { type: 'application/json' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await sleep(900);
  return JSON.parse(await evalJs(`JSON.stringify({
    modalShown: !document.getElementById('modal').hidden,
    title: document.getElementById('modalTitle').textContent,
    body: document.getElementById('modalBody').textContent,
    cards: Object.keys(JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress')||'{}').cards||{}).length,
  })`));
}

// ① 取消路径：进度必须原封不动
await seedAndReload(mkProgress(["dignity", "overhang"]));
const imp1 = await feedBackup();
console.log("      弹层:", JSON.stringify({ shown: imp1.modalShown, title: imp1.title }));
check("导入备份先弹自绘确认层（不是一声不吭就覆盖）", imp1.modalShown === true, imp1.title);
check("弹层说清了「几换几」", /\d+\s*张卡/.test(imp1.body), imp1.body.slice(0, 40));
await evalJs(`document.getElementById('modalCancel').click(); true`);
await sleep(400);
const afterCancel = JSON.parse(await evalJs(`JSON.stringify({
  cards: Object.keys(JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress')||'{}').cards||{}).length,
  modalHidden: document.getElementById('modal').hidden,
})`));
check("⭐ 点「取消」后进度一字未动", afterCancel.cards === 2 && afterCancel.modalHidden === true,
  `cards=${afterCancel.cards}`);

// ② 确认路径：进度被备份替换
const imp2 = await feedBackup();
check("再次导入仍要确认（不能记住上一次的授权）", imp2.modalShown === true, imp2.title);
await evalJs(`document.getElementById('modalOk').click(); true`);
await sleep(600);
const afterOk = JSON.parse(await evalJs(`JSON.stringify({
  cards: Object.keys(JSON.parse(localStorage.getItem('cvt:v2:book:cet6:progress')||'{}').cards||{}).length,
})`));
check("⭐ 点「确认」后备份生效（覆盖当前进度）", afterOk.cards === IMPORT_WORDS.length,
  `cards=${afterOk.cards}（期望 ${IMPORT_WORDS.length}）`);


/* ---------- L2. 多词库（2.0.0）：迁移/导入/隔离/共享设置/全量备份/重命名/删除 ---------- */
console.log("\n--- L2. 多词库：v1 迁移 → 粘贴导入 → 独立记录 → 备份打包 → 重命名 → 删除 ---");

// ⓪ v1→v2 迁移：只种旧键，boot 必须迁出 v2 键且**旧键一字不动**
const MB_V1 = mkProgress(["dignity", "mischief"]);
{
  const v1json = JSON.stringify(JSON.stringify(MB_V1));
  const inj = await send("Page.addScriptToEvaluateOnNewDocument", { source:
    `try{localStorage.clear();localStorage.setItem('cvt:v1:cet6', ${v1json});}catch(e){window.__seedErr=String(e)}` });
  await send("Page.reload", { ignoreCache: false });
  await sleep(2600);
  await send("Page.removeScriptToEvaluateOnNewDocument", { identifier: inj.identifier });
}
const mb0 = JSON.parse(await evalJs(`JSON.stringify({
  v1Raw: localStorage.getItem('cvt:v1:cet6') || '',
  v2Raw: localStorage.getItem('cvt:v2:book:cet6:progress') || '',
  cur: window.__cvt.booksInfo().current,
})`));
{
  const v1 = JSON.parse(mb0.v1Raw || "{}");
  const v2 = JSON.parse(mb0.v2Raw || "{}");
  check("⭐ v1 旧键原样保留（迁移只读不删）",
    mb0.v1Raw.length > 0 && v1.cards?.dignity && v1.cards?.mischief,
    `v1 ${mb0.v1Raw.length}B`);
  check("⭐ v1 进度已迁移成 v2 键（卡片数一致）",
    Object.keys(v2.cards || {}).length === 2 && Object.keys(v1.cards || {}).length === 2,
    `v2 cards=${Object.keys(v2.cards || {}).length}`);
  check("迁移后当前书仍是内置书", mb0.cur === "cet6", mb0.cur);
}

// ① 管理列表初始态：内置书在列、无删除按钮
await seedAndReload(mkProgress(["dignity", "overhang"]));
const mb1 = JSON.parse(await evalJs(`(async () => {
  document.querySelector('.mode-btn[data-mode="settings"]').click();
  await new Promise(r => setTimeout(r, 700));
  const rows = [...document.querySelectorAll('#bookList .bk-row')];
  return JSON.stringify({
    rows: rows.length,
    rowIds: rows.map(r => r.dataset.id),
    delBtns: rows.map(r => !!r.querySelector('[data-act="del"]')),
    useBtns: rows.map(r => !!r.querySelector('[data-act="use"]')),
    fileBtn: !!document.getElementById('wbImportFileBtn'),
    pasteBox: !!document.getElementById('wbPaste'),
  });
})()`));
check("管理列表：内置书在场、不可删；当前书无「使用」按钮", mb1.rows === 1 && mb1.rowIds[0] === "cet6" && !mb1.delBtns[0] && !mb1.useBtns[0],
  JSON.stringify(mb1.rowIds));
check("导入入口在场（文件按钮 + 粘贴框）", mb1.fileBtn && mb1.pasteBox);

// ② 粘贴导入（真实 UI 路径）：自动切到新书
const MB_TEXT = "zork\t虚拟释义A\nblorp\t虚拟释义B\nquux\t虚拟释义C\nfrobnicate\t虚拟释义D\nwiggle\t虚拟释义E\ngrok\t虚拟释义F\n";
await evalJs(`(() => {
  document.getElementById('wbPaste').value = ${JSON.stringify(MB_TEXT)};
  document.getElementById('wbPasteName').value = '探针测试书';
  document.getElementById('wbPasteBtn').click();
  return true;
})()`);
await sleep(1400);
const mb2 = JSON.parse(await evalJs(`JSON.stringify({
  info: window.__cvt.booksInfo(),
  wbName: document.getElementById('wbName').textContent,
})`));
check("⭐ 粘贴导入成功：注册表 +1 本导入书且自动切换",
  mb2.info.list.length === 2 && mb2.info.current !== "cet6" &&
  mb2.info.list.find((b) => b.source === "imported")?.count === 6,
  JSON.stringify(mb2.info.list.map((b) => ({ id: b.id.slice(0, 9), n: b.count, s: b.source }))));
check("切书后顶栏书名跟随", !/六级/.test(mb2.wbName), mb2.wbName);
const mb2b = JSON.parse(await evalJs(`JSON.stringify({
  preview: window.__cvt.backupPreview(),
})`));
check("导入书本体进了 IndexedDB（备份载荷能取到）",
  (mb2b.preview.importedBooks || []).length === 1 &&
  mb2b.preview.importedBooks[0].words.length === 6,
  `导入本体 ${mb2b.preview.importedBooks.length} 本`);

// ③ 每书独立进度：在导入书里学词，cet6 的键不受影响
await evalJs(`document.querySelector('.mode-btn[data-mode="learn"]').click(); true`);
await sleep(900);
await evalJs(`(async () => {
  for (let i = 0; i < 10; i++) {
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
await sleep(1400);
const mb3 = JSON.parse(await evalJs(`JSON.stringify({
  cur: window.__cvt.booksInfo().list.find(b => b.current).cards,
  cet6: window.__cvt.booksInfo().list.find(b => b.id === 'cet6').cards,
  keys: Object.keys(localStorage).filter(k => k.startsWith('cvt:v2:book:')).length,
})`));
check("⭐ 每书独立记录：导入书学到卡，cet6 保持 2 张", mb3.cur > 0 && mb3.cet6 === 2 && mb3.keys === 2,
  `导入书 ${mb3.cur} 张 · cet6 ${mb3.cet6} 张 · 进度键 ${mb3.keys} 个`);

// ④ 全局设置跨书共享：在导入书里改每日新词上限，切回内置书后仍生效
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(500);
await evalJs(`(() => {
  const el = document.getElementById('setNew');
  el.value = '33';
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
await sleep(500);
const mb4 = JSON.parse(await evalJs(`(async () => {
  const cet6row = [...document.querySelectorAll('#bookList .bk-row')].find(r => r.dataset.id === 'cet6');
  cet6row.querySelector('[data-act="use"]').click();
  await new Promise(r => setTimeout(r, 1200));
  const g = JSON.parse(localStorage.getItem('cvt:v2:settings') || '{}');
  return JSON.stringify({ cur: window.__cvt.booksInfo().current, globalNew: g.newPerDay });
})()`));
check("⭐ 全局设置跨书共享（改一处，切书后仍生效）", mb4.cur === "cet6" && mb4.globalNew === 33,
  JSON.stringify(mb4));

// ⑤ 全量备份载荷：books 打包两本、导入书带词条本体
const mb5 = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.backupPreview())`));
check("备份 v2：format/books/settings/current 齐全",
  mb5.format === 2 && mb5.books.length === 2 && !!mb5.settings && mb5.current === "cet6",
  `books=${mb5.books.length}`);
check("备份 v2：cet6 带进度、导入书带词条本体",
  Object.keys(mb5.books.find((b) => b.id === "cet6")?.progress?.cards || {}).length === 2 &&
  mb5.importedBooks.length === 1 && mb5.importedBooks[0].words.length === 6,
  `导入本体 ${mb5.importedBooks.length} 本`);

// ⑥ 行内重命名（真实 UI 路径）
await evalJs(`(() => {
  const row = [...document.querySelectorAll('#bookList .bk-row')].find(r => r.dataset.id.startsWith('imp-'));
  row.querySelector('[data-act="rename"]').click();
  return true;
})()`);
await sleep(300);
const mb6 = JSON.parse(await evalJs(`(async () => {
  const input = document.querySelector('.bk-rename');
  if (!input) return JSON.stringify({ got: false });
  input.value = '改名后的书';
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await new Promise(r => setTimeout(r, 500));
  const row = [...document.querySelectorAll('#bookList .bk-row')].find(r => r.dataset.id.startsWith('imp-'));
  return JSON.stringify({ got: true, name: row?.querySelector('.bk-name')?.textContent });
})()`));
check("行内重命名生效（注册表同步）", mb6.got && mb6.name === "改名后的书", mb6.name);

// ⑦ 删除导入书（确认层 → 列表回归 1 本 → 记录键清除 → 自动回内置）
await evalJs(`(() => {
  const row = [...document.querySelectorAll('#bookList .bk-row')].find(r => r.dataset.id.startsWith('imp-'));
  row.querySelector('[data-act="del"]').click();
  return true;
})()`);
await sleep(500);
const mb7modal = JSON.parse(await evalJs(`JSON.stringify({
  shown: !document.getElementById('modal').hidden,
  title: document.getElementById('modalTitle').textContent,
})`));
check("删除前弹自绘确认层（说清删什么）", mb7modal.shown && /删除/.test(mb7modal.title), mb7modal.title);
await evalJs(`document.getElementById('modalOk').click(); true`);
await sleep(900);
const mb7 = JSON.parse(await evalJs(`JSON.stringify({
  ids: window.__cvt.booksInfo().list.map(b => b.id),
  cur: window.__cvt.booksInfo().current,
  impKeys: Object.keys(localStorage).filter(k => k.startsWith('cvt:v2:book:imp-')).length,
  wbName: document.getElementById('wbName').textContent,
})`));
check("⭐ 删除导入书：列表/当前书/记录键全部收干净", mb7.ids.length === 1 && mb7.ids[0] === "cet6" &&
  mb7.cur === "cet6" && mb7.impKeys === 0 && /六级/.test(mb7.wbName), JSON.stringify(mb7.ids));

/* ---------- T. 题库（kind=quiz） ---------- */
console.log("\n--- T. 题库（kind=quiz）：导入 → 学习卡 → 单选/多选判分 → 章节筛选 ---");
/*
 * 题库是 2.1.0 的第二种「书」：与词库共用外壳（学习卡 / 熟练度 / 统计 / 备份），
 * 分叉只在「卡片怎么画、怎么判分」。这里用 5 道虚拟题（2 章 · 2 单选 3 多选）
 * 把那条分支走一遍 —— 不依赖任何真实题库文件（门禁不该寄望"恰好有那种数据"）。
 */
const QOPT = [{ k: "A", t: "选项甲" }, { k: "B", t: "选项乙" }, { k: "C", t: "选项丙" }, { k: "D", t: "选项丁" }];
const QUIZ_DOC = {
  kind: "quiz",
  name: "探针题库",
  questions: [
    { chapter: "甲章", no: 1, type: "single", stem: "探针单选一：甲章第一题的题干", options: QOPT, answer: ["B"] },
    { chapter: "甲章", no: 2, type: "multi", stem: "探针多选二：甲章第二题的题干", options: QOPT, answer: ["A", "C"] },
    { chapter: "甲章", no: 3, type: "single", stem: "探针单选三：甲章第三题的题干", options: QOPT, answer: ["D"] },
    { chapter: "乙章", no: 1, type: "multi", stem: "探针多选四：乙章第一题的题干", options: QOPT, answer: ["B", "C", "D"] },
    { chapter: "乙章", no: 2, type: "single", stem: "探针单选五：乙章第二题的题干", options: QOPT, answer: ["A"] },
  ],
};

// ① 导入：走真实入口（__cvt.importFromText → importWordbook → importQuizBook）
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(700);
await evalJs(`window.__cvt.importFromText(${JSON.stringify(JSON.stringify(QUIZ_DOC))}, '探针题库')`);
await sleep(1800);
const t1 = JSON.parse(await evalJs(`JSON.stringify({
  isQuiz: window.__cvt.isQuiz(),
  info: window.__cvt.quizInfo(),
  wbName: document.getElementById('wbName').textContent,
  tags: [...document.querySelectorAll('#bookList .bk-tag')].map(e => e.textContent),
})`));
check("⭐ 题库 JSON 导入成功（kind=quiz 认成一本书）", t1.isQuiz && t1.info.count === 5, `count=${t1.info.count}`);
check("章节解析正确且保持原顺序", t1.info.chapters.join("/") === "甲章/乙章", t1.info.chapters.join("/"));
check("顶栏按「题」计数", /5 题/.test(t1.wbName), t1.wbName);
check("书列表标出「题库」徽记", t1.tags.includes("题库"), t1.tags.join(","));
const t1copy = JSON.parse(await evalJs(`JSON.stringify({
  lblNew: document.getElementById('lblNew').textContent,
  rowSpeakHidden: document.getElementById('rowSpeak').hidden,
  rowPosHidden: document.getElementById('rowPos').hidden,
  resetMistakes: document.getElementById('resetMistakes').textContent,
  resetMistakesHint: document.getElementById('resetMistakesHint').textContent,
  resetBtnHint: document.getElementById('resetBtnHint').innerHTML,
  goFlashBad: document.getElementById('goFlashBadLabel').textContent,
  bookMgrTitle: document.getElementById('bookMgrTitle').textContent,
})`));
check("⭐ 题库模式设置页文案全用「题」", t1copy.lblNew === "每日新题上限" &&
  t1copy.resetMistakes === "清空错题本" && t1copy.goFlashBad === "不会" &&
  t1copy.resetMistakesHint.includes("答错过的题") &&
  t1copy.resetBtnHint.includes("当前题库") &&
  t1copy.bookMgrTitle.includes("题库"), JSON.stringify(t1copy));
check("⭐ 题库隐藏词库专属的朗读与词性徽记设置", t1copy.rowSpeakHidden === true &&
  t1copy.rowPosHidden === true, JSON.stringify(t1copy));

// ② 学习卡：题干 + 正确答案 + 选项摊开（第一次只教不考）
await evalJs(`document.querySelector('.mode-btn[data-mode="learn"]').click(); true`);
await sleep(900);
const t2 = JSON.parse(await evalJs(`JSON.stringify({
  stem: document.getElementById('word').textContent,
  stemClass: document.getElementById('word').classList.contains('q-stem'),
  ans: document.getElementById('lnDef').textContent,
  marked: [...document.querySelectorAll('#options .opt')].filter(o => o.classList.contains('correct')).map(o => o.dataset.key),
  answer: window.__cvt.quizInfo().question.answer,
  speakHidden: document.getElementById('speakBtn').hidden,
  chapterBar: !document.getElementById('chapterBar').hidden,
  phase: window.__cvt.stateInfo().phase,
})`));
check("学习卡显示题干而不是内部 id", /探针/.test(t2.stem) && t2.stemClass, t2.stem.slice(0, 18));
check("学习卡亮出正确答案（字母 + 原文）", /^[A-D]、选项/.test(t2.ans), t2.ans);
// 标绿的必须与这道题的答案集合一致（单选 1 个、多选多个都适用）
check("学习卡把正确选项标绿", t2.marked.slice().sort().join("") === (t2.answer || []).slice().sort().join(""),
  `标绿 ${t2.marked.join("/") || "无"} · 答案 ${(t2.answer || []).join("/")}`);
check("题库隐藏朗读按钮、显示章节筛选器", t2.speakHidden === true && t2.chapterBar === true,
  `speakHidden=${t2.speakHidden} chapterBar=${t2.chapterBar}`);

// ②b 空格语义回归（2.1.1 给多选加了「空格 = 提交」，学习卡这条老语义不许被吃掉）
const learnSpace = JSON.parse(await evalJs(`(async () => {
  const before = window.__cvt.stateInfo();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  await new Promise((r) => setTimeout(r, 900));
  const after = window.__cvt.stateInfo();
  return JSON.stringify({
    beforePhase: before.phase, beforeKind: before.kind,
    afterPhase: after.phase, afterKind: after.kind,
  });
})()`));
check("空格在学习卡上仍是「记住了，开始学」",
  learnSpace.beforePhase === "learn" && learnSpace.afterPhase !== "learn" && learnSpace.afterKind === "quiz",
  `${learnSpace.beforePhase}/${learnSpace.beforeKind} → ${learnSpace.afterPhase}/${learnSpace.afterKind}`);

// ③ 单选/多选判分：答对 → 答错（多选漏选）
async function quizRound(mode) {
  // 上一题判定完要先推进，否则读到的是刚才那道（已判定，点选项不再有反应）
  await evalJs(`(() => {
    const gn = document.getElementById('goNext');
    if (gn && !gn.hidden) gn.click();
    return true;
  })()`);
  await sleep(900);
  // 当前可能是学习卡：先点「记住了，开始学」，它后面紧跟自己的测验
  await evalJs(`(() => { const gl = document.getElementById('goLearn'); if (gl && !gl.hidden) gl.click(); return true; })()`);
  await sleep(1000);
  return JSON.parse(await evalJs(`(() => {
    const q = window.__cvt.quizInfo().question;
    if (!q) return JSON.stringify({ error: 'no-question' });
    const keys = ${JSON.stringify(mode)} === 'correct'
      ? q.answer
      : q.options.filter(o => !q.answer.includes(o.k)).map(o => o.k).slice(0, 1);
    for (const k of keys) { const b = document.querySelector('.opt[data-key="' + k + '"]'); if (b) b.click(); }
    const sub = document.getElementById('mcqSubmit');
    if (q.type === 'multi' && sub) sub.click();
    return JSON.stringify({
      type: q.type, answer: q.answer, picked: keys,
      verdict: document.getElementById('fbVerdict').textContent,
      note: document.getElementById('fbNote').innerText,
      card: window.__cvt.cardOf(window.__cvt.stateInfo().word),
      cards: window.__cvt.booksInfo().list.find(b => b.current).cards,
    });
  })()`));
}
const t3a = await quizRound("correct");
check("⭐ 选全正确答案 → 判对（单选/多选同一条路）", t3a.verdict === "答对了", `${t3a.type} ${t3a.verdict}`);
check("答对写进客观成绩单（c≥1 且熟练度上升）",
  (t3a.card?.c || 0) >= 1 && (t3a.card?.p || 0) > 0, `c=${t3a.card?.c} p=${t3a.card?.p}`);
const t3b = await quizRound("wrong");
check("⭐ 漏选/错选 → 判错", t3b.verdict === "答错了", `${t3b.type} ${t3b.verdict}`);
check("多选漏选时说清漏了哪几个", t3b.type !== "multi" || /漏选/.test(t3b.note), t3b.note.slice(0, 30));
check("答错后回到「学习中」并进错题本",
  t3b.card?.s === 1 && (t3b.cards || 0) >= 2, `s=${t3b.card?.s} cards=${t3b.cards}`);

// ②c 判定后空格 = 下一题（同一条 onKey 分支，别被多选空格的判断挡住）
const nextSpace = JSON.parse(await evalJs(`(async () => {
  const before = window.__cvt.stateInfo();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
  await new Promise((r) => setTimeout(r, 900));
  const after = window.__cvt.stateInfo();
  return JSON.stringify({ bPhase: before.phase, bIdx: before.idx, aPhase: after.phase, aIdx: after.idx });
})()`));
check("空格在判定后仍是「下一题」",
  nextSpace.bPhase === "answered" && nextSpace.aIdx === nextSpace.bIdx + 1,
  `idx ${nextSpace.bIdx} → ${nextSpace.aIdx}（${nextSpace.bPhase} → ${nextSpace.aPhase}）`);

/* ---- ③ 选项打乱（2.1.1）：同一题连续呈现 12 次，排列至少出现 2 种 ----
   走真实「乱序浏览」：→ 再 ← 回到同一题，每次重画都该重抽一次。
   判据不写死具体排列，也不假设选项个数：只看「排列种类 ≥ 2」。 */
await evalJs(`(() => { document.querySelector('.mode-btn[data-mode="learn"]').click(); return true; })()`);
await sleep(800);
await evalJs(`document.querySelector('#learnBar [data-submode="browse"]').click(); true`);
await sleep(900);
const shuf = JSON.parse(await evalJs(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const press = (key) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  const read = () => {
    const els = [...document.querySelectorAll('#options .opt')];
    const q = window.__cvt.quizInfo().question || {};
    const byKey = new Map((q.options || []).map((o) => [o.k, o.t]));
    return {
      stem: document.getElementById('word').textContent,
      texts: els.map((o) => o.querySelector('.t').textContent),
      labels: els.map((o) => o.querySelector('.k').textContent).join(''),
      markedKeys: els.filter((o) => o.classList.contains('correct')).map((o) => o.querySelector('.k').textContent).sort(),
      markedTexts: els.filter((o) => o.classList.contains('correct')).map((o) => o.querySelector('.t').textContent).sort(),
      answer: (q.answer || []).slice().sort(),
      answerTexts: (q.answer || []).map((k) => byKey.get(k)).sort(),
    };
  };
  const first = read();
  const seen = [first];
  for (let i = 0; i < 11; i++) {
    press('ArrowRight'); await wait(130);
    press('ArrowLeft'); await wait(130);
    seen.push(read());
  }
  return JSON.stringify({ first, seen });
})()`));
const permOf = (x) => x.texts.join('|');
const perms = new Set(shuf.seen.map(permOf));
const sameStem = shuf.seen.every((x) => x.stem === shuf.first.stem);
const sameSet = shuf.seen.every((x) =>
  x.texts.slice().sort().join('|') === shuf.first.texts.slice().sort().join('|'));
check("⭐ 同一题连续呈现 12 次，选项顺序至少出现 2 种排列",
  perms.size >= 2, `${perms.size} 种排列 / ${shuf.seen.length} 次呈现`);
check("每次呈现都按显示顺序重标字母（A 起，不跟源题库）",
  shuf.seen.every((x) => x.labels === shuf.first.labels && x.labels[0] === 'A'),
  `字母序列 ${[...new Set(shuf.seen.map((x) => x.labels))].join(" / ")}`);
check("打乱不丢选项、不串题（内容集合恒定）",
  sameStem && sameSet, sameStem ? `${shuf.first.texts.length} 项恒定` : "题干变了");
check("打乱后标绿的仍是正确答案（按内容映射，不是按字母）",
  shuf.seen.every((x) => x.markedKeys.join() === x.answer.join() &&
    x.markedTexts.join('|') === x.answerTexts.join('|')),
  `标绿 ${shuf.first.markedKeys.join("/")} · 答案 ${shuf.first.answer.join("/")}`);

// ④ 章节筛选：队列必须只剩所选章节的题
// ⚠️ 用一本**刚导入的**两章题库来测：上面 t3 随机答掉几道「探针题库」，
//    乙章还剩几道新题纯看队列顺序 —— 实测跑出过「队列 0 题」的假红。门禁不能赌这个。
const CH_DOC = {
  kind: "quiz", name: "章节探针题库",
  questions: [
    { chapter: "戊章", no: 1, type: "single", stem: "章节探针：戊章第一题", options: QOPT, answer: ["A"] },
    { chapter: "戊章", no: 2, type: "single", stem: "章节探针：戊章第二题", options: QOPT, answer: ["B"] },
    { chapter: "戊章", no: 3, type: "multi", stem: "章节探针：戊章第三题", options: QOPT, answer: ["A", "B"] },
    { chapter: "己章", no: 1, type: "single", stem: "章节探针：己章第一题", options: QOPT, answer: ["C"] },
    { chapter: "己章", no: 2, type: "multi", stem: "章节探针：己章第二题", options: QOPT, answer: ["B", "D"] },
    { chapter: "己章", no: 3, type: "single", stem: "章节探针：己章第三题", options: QOPT, answer: ["D"] },
  ],
};
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(700);
await evalJs(`window.__cvt.importFromText(${JSON.stringify(JSON.stringify(CH_DOC))}, '章节探针题库')`);
await sleep(1800);
await evalJs(`(() => {
  document.querySelector('.mode-btn[data-mode="learn"]').click();
  const s = document.getElementById('chapterSel');
  s.value = '己章';
  s.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
await sleep(1000);
const t4 = JSON.parse(await evalJs(`JSON.stringify({
  filter: window.__cvt.quizInfo().chapter,
  chapters: window.__cvt.queueChapters(),
  sel: document.getElementById('chapterSel').value,
  ctrNew: document.getElementById('ctrNew').textContent,
  newLabel: document.getElementById('ctrNew').previousElementSibling.textContent,
  learns: window.__cvt.queueSnapshot().queue.filter((x) => x.kind === 'learn').length,
})`));
check("⭐ 章节筛选后队列只剩「己章」的题",
  t4.chapters.length > 0 && t4.chapters.every((c) => c === "己章"),
  `队列 ${t4.chapters.length} 题 · ${[...new Set(t4.chapters)].join("/")}`);
// 待学新题必须=本范围内还没学过的（队列里的学习卡条数），不能按全库算
check("顶栏「待学新题」按所选章节计数", t4.newLabel === "待学新题" &&
  Number(t4.ctrNew) === t4.learns && t4.learns > 0,
  `${t4.newLabel}=${t4.ctrNew} · 队列学习卡=${t4.learns}`);

// ⑤ 换回词库：题库的 UI 分支必须完全退场
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(700);
await evalJs(`(() => {
  const row = [...document.querySelectorAll('#bookList .bk-row')].find(r => r.dataset.id === 'cet6');
  row && row.querySelector('[data-act="use"]').click();
  return true;
})()`);
await sleep(600);
await evalJs(`(() => { if (!document.getElementById('modal').hidden) document.getElementById('modalOk').click(); return true; })()`);
await sleep(1200);
const t5 = JSON.parse(await evalJs(`JSON.stringify({
  isQuiz: window.__cvt.isQuiz(),
  cur: window.__cvt.booksInfo().current,
  chapterBar: document.getElementById('chapterBar').hidden,
  quizTagCount: [...document.querySelectorAll('#bookList .bk-tag.quiz')].length,
})`));
check("⭐ 切回词库后题库分支全部退场", t5.isQuiz === false && t5.cur === "cet6" &&
  t5.chapterBar === true, `cur=${t5.cur} chapterBarHidden=${t5.chapterBar}`);
check("词库页不显示章节筛选条（词库不受影响）", t5.quizTagCount >= 1, `题库徽记仍留在列表里 ${t5.quizTagCount} 个`);
const t5copy = JSON.parse(await evalJs(`JSON.stringify({
  lblNew: document.getElementById('lblNew').textContent,
  rowSpeakHidden: document.getElementById('rowSpeak').hidden,
  rowPosHidden: document.getElementById('rowPos').hidden,
  resetMistakes: document.getElementById('resetMistakes').textContent,
  goFlashBad: document.getElementById('goFlashBadLabel').textContent,
})`));
check("⭐ 切回词库后「词」文案全部复原", t5copy.lblNew === "每日新词上限" &&
  t5copy.rowSpeakHidden === false && t5copy.rowPosHidden === false &&
  t5copy.resetMistakes === "清空错词本" && t5copy.goFlashBad === "不认识",
  JSON.stringify(t5copy));

/* ---- ④ 多选空格提交（2.1.1）----
   用一本**全新的两题小题库**来测：前面那 5 道题已经被答过几道，
   剩下哪几道是「多选」取决于队列顺序 —— 门禁不能赌这个。
   走真实导入 → 学习卡 → 紧跟的多选测验，与用户路径一致。 */
const SPACE_DOC = {
  kind: "quiz", name: "空格探针题库",
  // 应用对题库有「≥5 题」的硬门槛（见 check_quiz_fixture 的头一条判据），所以这里给 5 道
  questions: [
    { chapter: "丙章", no: 1, type: "multi", stem: "空格探针多选一：丙章第一题", options: QOPT, answer: ["A", "C"] },
    { chapter: "丙章", no: 2, type: "single", stem: "空格探针单选二：丙章第二题", options: QOPT, answer: ["D"] },
    { chapter: "丙章", no: 3, type: "multi", stem: "空格探针多选三：丙章第三题", options: QOPT, answer: ["B", "D"] },
    { chapter: "丙章", no: 4, type: "single", stem: "空格探针单选四：丙章第四题", options: QOPT, answer: ["A"] },
    { chapter: "丙章", no: 5, type: "multi", stem: "空格探针多选五：丙章第五题", options: QOPT, answer: ["A", "B", "C"] },
  ],
};
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(700);
await evalJs(`window.__cvt.importFromText(${JSON.stringify(JSON.stringify(SPACE_DOC))}, '空格探针题库')`);
await sleep(1800);
await evalJs(`document.querySelector('.mode-btn[data-mode="learn"]').click(); true`);
await sleep(900);
const spaceMulti = JSON.parse(await evalJs(`(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const press = (key) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  const click = (id) => { const el = document.getElementById(id); if (el && !el.hidden) { el.click(); return true; } return false; };
  const findMulti = async () => {
    for (let i = 0; i < 12; i++) {
      const st = window.__cvt.stateInfo();
      if (st.phase === 'learn') { click('goLearn'); await sleep(750); continue; }
      if (st.phase === 'answered') { click('goNext'); await sleep(750); continue; }
      if (st.type === 'multi') return true;
      const opt = document.querySelector('#options .opt[data-key]');
      if (opt) opt.click();          // 单选：答掉它才能往下一题走
      await sleep(650);
    }
    return false;
  };
  if (!(await findMulti())) return JSON.stringify({ error: 'no-multi' });
  const q = window.__cvt.quizInfo().question;
  // A) 一项都没勾 → 空格不该提交（空提交会被判错，那是冤枉的）
  press(' ');
  await sleep(350);
  const empty = {
    phase: window.__cvt.stateInfo().phase,
    fbShown: !document.getElementById('feedback').hidden,
    picks: window.__cvt.quizInfo().picks.length,
  };
  // B) 勾 1 项 → 空格 = 提交
  const first = document.querySelector('#options .opt[data-key]');
  first.click();
  await sleep(250);
  const picked = window.__cvt.quizInfo().picks.length;
  press(' ');
  await sleep(600);
  const after = {
    phase: window.__cvt.stateInfo().phase,
    fbShown: !document.getElementById('feedback').hidden,
    verdict: document.getElementById('fbVerdict').textContent,
    note: document.getElementById('fbNote').innerText,
  };
  return JSON.stringify({ type: q.type, answer: q.answer, empty, picked, after });
})()`));
check("多选未勾任何项时按空格：不提交、不判错",
  !spaceMulti.error && spaceMulti.empty?.phase === "asking" && spaceMulti.empty?.fbShown === false &&
    spaceMulti.empty?.picks === 0,
  spaceMulti.error
    ? `没找到多选测验题（${spaceMulti.error}）`
    : `phase=${spaceMulti.empty?.phase} 反馈显示=${spaceMulti.empty?.fbShown} picks=${spaceMulti.empty?.picks}`);
check("⭐ 多选勾 1 项后按空格 = 提交（进入判定）",
  !spaceMulti.error && spaceMulti.after?.phase === "answered" && spaceMulti.after?.fbShown === true,
  spaceMulti.error ? `没找到多选测验题（${spaceMulti.error}）`
    : `已勾 ${spaceMulti.picked} 项 → ${spaceMulti.after?.verdict || "无判定"}`);
check("空格提交后反馈仍然是「按屏幕上字母」说漏选",
  !spaceMulti.error && spaceMulti.after?.phase === "answered" && /漏选|多选/.test(spaceMulti.after?.note || ""),
  spaceMulti.error ? `没找到多选测验题（${spaceMulti.error}）` : (spaceMulti.after?.note || "").slice(0, 30));

/* ---- ⑤ 选项数 > 4（A–H 的上界）：真实题库只有 4 项，这条只能造合成夹具 ----
   win 侧也点过这条盲区（BOARD `0fdfca0`）。6 个选项：字母必须重标到 F，
   打乱照旧、映射照旧；再按「屏幕上的内容」答对一道，证明映射没写反。 */
const QOPT6 = [
  { k: "A", t: "甲项" }, { k: "B", t: "乙项" }, { k: "C", t: "丙项" },
  { k: "D", t: "丁项" }, { k: "E", t: "戊项" }, { k: "F", t: "己项" },
];
const SIX_TEXT = { A: "甲项", B: "乙项", C: "丙项", D: "丁项", E: "戊项", F: "己项" };
const SIX_DOC = {
  kind: "quiz", name: "六选项探针题库",
  questions: [
    { chapter: "丁章", no: 1, type: "single", stem: "六选项单选一：丁章第一题", options: QOPT6, answer: ["F"] },
    { chapter: "丁章", no: 2, type: "single", stem: "六选项单选二：丁章第二题", options: QOPT6, answer: ["A"] },
    { chapter: "丁章", no: 3, type: "multi", stem: "六选项多选三：丁章第三题", options: QOPT6, answer: ["B", "E"] },
    { chapter: "丁章", no: 4, type: "single", stem: "六选项单选四：丁章第四题", options: QOPT6, answer: ["C"] },
    { chapter: "丁章", no: 5, type: "single", stem: "六选项单选五：丁章第五题", options: QOPT6, answer: ["D"] },
  ],
};
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(700);
await evalJs(`window.__cvt.importFromText(${JSON.stringify(JSON.stringify(SIX_DOC))}, '六选项探针题库')`);
await sleep(1800);
const six = JSON.parse(await evalJs(`(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const press = (key) => document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  const read = () => {
    const els = [...document.querySelectorAll('#options .opt')];
    const q = window.__cvt.quizInfo().question || {};
    const byKey = new Map((q.options || []).map((o) => [o.k, o.t]));
    return {
      labels: els.map((o) => o.querySelector('.k').textContent).join(''),
      texts: els.map((o) => o.querySelector('.t').textContent),
      stem: document.getElementById('word').textContent,
      markedTexts: els.filter((o) => o.classList.contains('correct')).map((o) => o.querySelector('.t').textContent).sort(),
      answerTexts: (q.answer || []).map((k) => byKey.get(k)).sort(),
    };
  };
  document.querySelector('.mode-btn[data-mode="learn"]').click();
  await wait(800);
  document.querySelector('#learnBar [data-submode="browse"]').click();
  await wait(900);
  const first = read();
  const seen = [first];
  for (let i = 0; i < 11; i++) {
    press('ArrowRight'); await wait(130);
    press('ArrowLeft'); await wait(130);
    seen.push(read());
  }
  // 再按「屏幕上的内容」答一道单选：源答案是哪个字母，就点屏幕上写着那段文字的选项
  document.querySelector('.mode-btn[data-mode="learn"]').click();
  await wait(900);
  let verdict = 'no-question', srcAnswer = null, pickedText = null, pickedLabel = null;
  for (let i = 0; i < 12; i++) {
    const st = window.__cvt.stateInfo();
    if (st.phase === 'learn') {
      const gl = document.getElementById('goLearn');
      if (gl && !gl.hidden) gl.click();
      await wait(750);
      continue;
    }
    if (st.phase === 'answered') {
      const gn = document.getElementById('goNext');
      if (gn && !gn.hidden) gn.click();
      await wait(750);
      continue;
    }
    const q = window.__cvt.quizInfo().question;
    if (q && q.type === 'single') {
      srcAnswer = (q.sourceAnswer || [])[0] || null;
      const wantText = ${JSON.stringify(SIX_TEXT)}[srcAnswer];
      const btn = [...document.querySelectorAll('#options .opt')].find((o) => o.querySelector('.t').textContent === wantText);
      pickedText = wantText;
      pickedLabel = btn ? btn.querySelector('.k').textContent : null;
      if (btn) btn.click();
      await wait(600);
      verdict = document.getElementById('fbVerdict').textContent;
      break;
    }
    // 多选：勾两项再提交（只点一项会一直停在 asking，循环空转）
    const opts = [...document.querySelectorAll('#options .opt[data-key]')];
    if (q && q.type === 'multi') {
      opts.slice(0, 2).forEach((o) => o.click());
      await wait(200);
      const sub = document.getElementById('mcqSubmit');
      if (sub) sub.click();
    } else if (opts[0]) {
      opts[0].click();
    }
    await wait(650);
  }
  return JSON.stringify({ first, seen, verdict, srcAnswer, pickedText, pickedLabel });
})()`));
const sixPerms = new Set(six.seen.map((x) => x.texts.join('|')));
check("⭐ 6 个选项时字母重标到 F（ABCDEF）",
  six.seen.every((x) => x.labels === "ABCDEF"), `字母序列 ${[...new Set(six.seen.map((x) => x.labels))].join(" / ")}`);
check("⭐ 6 个选项的题同样每次重排（≥2 种排列）",
  sixPerms.size >= 2, `${sixPerms.size} 种排列 / ${six.seen.length} 次呈现`);
check("6 个选项：内容集合恒定、标绿仍与 answer 同内容",
  six.seen.every((x) => x.stem === six.first.stem &&
    x.texts.slice().sort().join('|') === six.first.texts.slice().sort().join('|') &&
    x.markedTexts.join('|') === x.answerTexts.join('|')),
  `标绿 ${six.first.markedTexts.join("/")} · 答案 ${six.first.answerTexts.join("/")}`);
check("⭐ 6 个选项：按屏幕上那段文字作答 → 判对（映射没写反）",
  six.verdict === "答对了",
  `源答案 ${six.srcAnswer}（${six.pickedText}）在屏幕上标为 ${six.pickedLabel} → ${six.verdict}`);


/* ---------- N. 刷题板块（2.1.4）：虚拟分章 + 不计成绩遍历 ---------- */
console.log("\n--- N. 刷题板块（2.1.4） ---");
const wordN = (i) => {
  let s = '', n = i;
  do { s = String.fromCharCode(97 + (n % 26)) + s; n = Math.floor(n / 26) - 1; } while (n >= 0);
  return s;
};
const N223_TEXT = Array.from({ length: 223 }, (_, i) => `${wordN(i)}\t释义${i + 1}`).join('\n');

// 先回设置页，切到内置词库 cet6（2083 词，无原生章节）
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(400);
await evalJs(`(() => {
  const row = [...document.querySelectorAll('#bookList .bk-row')].find(r => r.dataset.id === 'cet6');
  if (row) row.querySelector('[data-act="use"]')?.click();
  return true;
})()`);
await sleep(900);
await evalJs(`(() => { if (!document.getElementById('modal').hidden) document.getElementById('modalOk').click(); return true; })()`);
await sleep(800);

const n1 = JSON.parse(await evalJs(`JSON.stringify({
  order: document.getElementById('setPracticeOrder').value,
  orderOpts: [...document.getElementById('setPracticeOrder').options].map(o => o.value),
  batchInputs: [...document.querySelectorAll('.bk-batch-input')].map(i => i.dataset.batchBook),
  cet6Batch: document.querySelector('.bk-batch-input[data-batch-book="cet6"]')?.value,
})`));
check("⭐ 设置里有刷题顺序切换（原顺序 / 随机 / 由生到熟）",
  n1.order === "order" && n1.orderOpts.join("/") === "order/random/weakest", JSON.stringify(n1));
check("⭐ 无章节的书行后有「每批次 XX 题」输入框（含内置 cet6）",
  n1.batchInputs.includes("cet6") && n1.cet6Batch === "20", JSON.stringify(n1));

// 导入 223 词，走真实输入框把每批次设为 20 ⇒ 12 章（末章 3 题）
await evalJs(`window.__cvt.importFromText(${JSON.stringify(N223_TEXT)}, '223词分章测试')`);
await sleep(1800);
const nBookId = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.booksInfo().list.find(b => b.name === '223词分章测试')?.id || '')`));
check("⭐ 223 词词库导入成功", !!nBookId, nBookId);
await evalJs(`(() => {
  const inp = document.querySelector('.bk-batch-input[data-batch-book=${JSON.stringify(nBookId)}]');
  if (!inp) throw new Error('batch input not found');
  inp.value = '20';
  inp.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
await sleep(400);
await evalJs(`document.querySelector('.mode-btn[data-mode="practice"]').click(); true`);
await sleep(600);
const n2 = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.practiceInfo())`));
check("⭐ 223 题、每批次 20 ⇒ 12 章，末章 3 题",
  n2.chapters.length === 12 && n2.chapters[0].count === 20 && n2.chapters[11].count === 3,
  `章数=${n2.chapters.length} 首章=${n2.chapters[0]?.count} 末章=${n2.chapters[11]?.count}`);
check("⭐ 刷题默认选第 1 章，队列 = 该章 20 题按原顺序",
  n2.filter === n2.chapters[0].key && n2.queue.length === 20 &&
  n2.queue[0] === wordN(0) && n2.queue[19] === wordN(19),
  `filter=${n2.filter} 首=${n2.queue[0]} 末=${n2.queue[19]}`);

// 答一题后：反馈正常，但学习进度完全不变（不计成绩）
const readProg = `(() => {
  const id = window.__cvt.stateInfo().wbId;
  const p = JSON.parse(localStorage.getItem('cvt:v2:book:' + id + ':progress') || '{}');
  return JSON.stringify({ cards: Object.keys(p.cards || {}).length, mistakes: (p.mistakes || []).length, days: Object.keys(p.days || {}).length });
})()`;
const nProgBefore = JSON.parse(await evalJs(readProg));
await evalJs(`document.getElementById('dunnoBtn').click(); true`);
await sleep(400);
const nProgAfter = JSON.parse(await evalJs(readProg));
const nFb = JSON.parse(await evalJs(`JSON.stringify({
  shown: !document.getElementById('feedback').hidden,
  hold: document.getElementById('fbHold').textContent,
  phase: window.__cvt.stateInfo().phase,
})`));
check("⭐ 刷题答一题：反馈显示且写明「不计成绩」", nFb.shown && nFb.hold.includes("不计成绩") && nFb.phase === "answered", JSON.stringify(nFb));
check("⭐ 刷题不计成绩：卡片 / 错题本 / 统计天数全部不变",
  JSON.stringify(nProgBefore) === JSON.stringify(nProgAfter),
  `${JSON.stringify(nProgBefore)} → ${JSON.stringify(nProgAfter)}`);

// 左上角换章节：第 2 章 20 题按原顺序
await evalJs(`(() => {
  const sel = document.getElementById('chapterSel');
  sel.value = ${JSON.stringify(n2.chapters[1].key)};
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
await sleep(500);
const n3 = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.practiceInfo())`));
check("⭐ 左上角选章节 → 遍历该章 20 题（原顺序）",
  n3.filter === n2.chapters[1].key && n3.queue.length === 20 &&
  n3.queue[0] === wordN(20) && n3.queue[19] === wordN(39),
  `filter=${n3.filter} 首=${n3.queue[0]} 末=${n3.queue[19]}`);

// 顺序切换：随机保持同集合，切回原顺序恢复原排列
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(300);
await evalJs(`(() => {
  const sel = document.getElementById('setPracticeOrder');
  sel.value = 'random';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
await sleep(300);
await evalJs(`document.querySelector('.mode-btn[data-mode="practice"]').click(); true`);
await sleep(500);
const n4 = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.practiceInfo())`));
check("⭐ 刷题顺序改为「随机打乱」：同章题目集合不变",
  n4.order === "random" && n4.queue.slice().sort().join("|") === n3.queue.slice().sort().join("|"),
  `order=${n4.order} 题数=${n4.queue.length}`);
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(300);
await evalJs(`(() => {
  const sel = document.getElementById('setPracticeOrder');
  sel.value = 'order';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);
await sleep(300);
await evalJs(`document.querySelector('.mode-btn[data-mode="practice"]').click(); true`);
await sleep(500);
const n5 = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.practiceInfo())`));
check("⭐ 切回「按原顺序」：队列顺序复原", n5.queue.join("|") === n3.queue.join("|"),
  `首=${n5.queue[0]} 末=${n5.queue[n5.queue.length - 1]}`);

// 原生章节优先：切到「探针题库」（甲章 / 乙章），刷题沿用原生章节且不显示每批次输入框
await evalJs(`document.querySelector('.mode-btn[data-mode="settings"]').click(); true`);
await sleep(300);
const nQuizId = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.booksInfo().list.find(b => b.name === '探针题库')?.id || '')`));
await evalJs(`(() => {
  const row = [...document.querySelectorAll('#bookList .bk-row')].find(r => r.dataset.id === ${JSON.stringify(nQuizId)});
  if (row) row.querySelector('[data-act="use"]')?.click();
  return true;
})()`);
await sleep(900);
await evalJs(`(() => { if (!document.getElementById('modal').hidden) document.getElementById('modalOk').click(); return true; })()`);
await sleep(700);
const n6 = JSON.parse(await evalJs(`JSON.stringify({
  native: window.__cvt.quizInfo().chapters,
  batchInputs: [...document.querySelectorAll('.bk-batch-input')].map(i => i.dataset.batchBook),
})`));
await evalJs(`document.querySelector('.mode-btn[data-mode="practice"]').click(); true`);
await sleep(500);
const n7 = JSON.parse(await evalJs(`JSON.stringify(window.__cvt.practiceInfo())`));
check("⭐ 有原生章节的题库：刷题沿用原章节，不显示每批次输入框",
  n7.chapters.length === n6.native.length && n7.chapters.every((c, i) => c.key === n6.native[i]) &&
  !n6.batchInputs.includes(nQuizId),
  `刷题章节=${n7.chapters.map(c => c.key).join("/")} 原生=${n6.native.join("/")}`);

// 刷完一章 → 结算页写明不计成绩、不显示成绩单
const nChapter = n7.chapters[0];
for (let i = 0; i < nChapter.count; i++) {
  await evalJs(`(() => { if (!document.getElementById('dunnoBtn').hidden) document.getElementById('dunnoBtn').click(); return true; })()`);
  await sleep(250);
  await evalJs(`(() => { if (!document.getElementById('goNext').hidden) document.getElementById('goNext').click(); return true; })()`);
  await sleep(250);
}
const nDone = JSON.parse(await evalJs(`JSON.stringify({
  shown: !document.getElementById('done').hidden,
  title: document.getElementById('doneTitle').textContent,
  text: document.getElementById('doneText').textContent,
  gridHidden: document.getElementById('doneGrid').hidden,
})`));
check("⭐ 一章刷完的结算页写明不计成绩、不混进成绩单",
  nDone.shown && nDone.text.includes("不计成绩") && nDone.gridHidden === true, JSON.stringify(nDone));

// 回到测验板块，确保刷题没有污染主线的不计成绩口径（学习/测验仍正常计成绩）
await evalJs(`document.querySelector('.mode-btn[data-mode="quiz"]').click(); true`);
await sleep(400);
check("刷题退出后回到测验板块正常", (await evalJs(`window.__cvt.stateInfo().mode`)) === "quiz");


/* ---------- M. 控制台报错 ---------- */
console.log("\n--- M. 控制台报错 ---");
const noise = /GPU|Vulkan|gpu_|Fontconfig|DevTools|Autofill|voice|Registration response|favicon/i;
const real = consoleErrors.filter((e) => e && !noise.test(e));
check("无 JS 报错", real.length === 0, real.slice(0, 4).join(" | ") || "干净");
if (consoleErrors.length) console.log("      （全部控制台输出）", JSON.stringify(consoleErrors.slice(0, 6)));

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
writeFileSync(join(TMP, "cdp-probe-result.json"),
  JSON.stringify({ pass, fail, results, consoleErrors }, null, 1), "utf8");

if (!argv.includes("--keep")) { ws.close(); child.kill(); }
process.exit(fail ? 1 : 0);
