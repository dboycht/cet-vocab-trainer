/**
 * 真实题库夹具门禁 —— 用「用户真正要刷的那份题库」跑一遍应用的真实导入与章节筛选。
 *
 * 为什么要有它：合成夹具只能证明解析器不崩；用户拿真实题库（194 题 / 11 章 / 单选+多选）
 * 走真实路径才暴露得了「去重吞题」「多选判分口径」「章节筛选把计数算错」这类问题。
 * 夹具本身**不进公开仓**（私有仓 dev-sync 的 `share/fixtures/`），所以本门禁是「有夹具才跑」：
 *
 *   CVT_QUIZ_FIXTURE="D:/.../中国近现代史纲要·章节测验.json" node tools/verify.mjs
 *   node tools/check_quiz_fixture.mjs --file <题库.json>      # 单独跑
 *
 * 判据（全部由夹具自身推出，不写死题数/章数）：
 *   ① 夹具 ≥ 5 题、kind=quiz（低于 5 道应用会拒收）
 *   ② tools/check_quizbook.mjs 对同一份夹具 exit 0（结构硬错先拦掉）
 *   ③ 真实导入后：书数 +1、kind=quiz、题数 == JSON 条数、章节集合 == JSON 集合
 *   ④ 逐章筛选：学习队列里没有别章的题，且队列项数 == 2 × min(20, 该章题数)
 *      （学习模式下每道新题占两项：学习卡 + 紧跟的「学完立刻考」）
 *   ⑤ 切回「全部章节」后复原，章节条可见
 *   ⑥ 全程无未捕获异常 / console.error
 *
 * 退出码：0 全绿 / 1 有红 / 3 没有夹具（SKIP，不算失败，但汇总里会写明）。
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const BATCH = 20;                 // 应用「一批 20 个新词」
const PORT = 8795;
const CDP_PORT = 9475;
const URL_ = `http://127.0.0.1:${PORT}/`;
const PROFILE = mkdtempSync(join(tmpdir(), "cvt-qqf-"));

/* ---------------- 夹具从哪来 ---------------- */
const argv = process.argv.slice(2);
const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const FIXTURE = argOf("--file") || process.env.CVT_QUIZ_FIXTURE || "";

if (!FIXTURE) {
  console.log("[SKIP] 没有提供真实题库夹具（不造假绿：这一道本机没跑）");
  console.log("       给法：CVT_QUIZ_FIXTURE=<题库.json> node tools/verify.mjs");
  console.log("       夹具在私有仓 dev-sync 的 cet-vocab-trainer/share/fixtures/（不进公开仓）");
  process.exit(3);
}
if (!existsSync(FIXTURE)) {
  console.log(`[SKIP] 夹具路径不存在：${FIXTURE}`);
  process.exit(3);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name, ok, detail = "") => {
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  ok ? pass++ : fail++;
};

/* ---------------- ① 夹具本体 ---------------- */
const raw = readFileSync(FIXTURE, "utf8");
let bank;
try { bank = JSON.parse(raw); } catch (e) {
  console.log(`\n${FIXTURE}`);
  check("夹具是合法 JSON", false, e.message.slice(0, 120));
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(1);
}
const Q = Array.isArray(bank.questions) ? bank.questions : [];
const chapterCounts = new Map();
for (const q of Q) chapterCounts.set(q.chapter, (chapterCounts.get(q.chapter) || 0) + 1);
const jsonChapters = [...chapterCounts.keys()];

console.log(`\n夹具：${FIXTURE}`);
console.log(`  ${Buffer.byteLength(raw)} B · ${Q.length} 题 · ${jsonChapters.length} 章`);
check("夹具 kind=quiz", bank.kind === "quiz", String(bank.kind));
check("夹具题数 ≥ 5（低于 5 应用会拒收）", Q.length >= 5, String(Q.length));
check("夹具每章都有 chapter 字段", jsonChapters.every((c) => typeof c === "string" && c), `${jsonChapters.length} 章`);

/* ---------------- ② 静态自检工具同判据 ---------------- */
const chk = (() => {
  try {
    const out = execFileSync(process.execPath, [join(HERE, "check_quizbook.mjs"), FIXTURE], { encoding: "utf8" });
    return { code: 0, out };
  } catch (e) { return { code: e.status, out: (e.stdout || "") + (e.stderr || "") }; }
})();
const tail = chk.out.trim().split("\n").filter(Boolean).slice(-1)[0] || "";
check("check_quizbook.mjs 对同一份夹具 exit 0", chk.code === 0, tail.slice(0, 140));

/* ---------------- 起临时服务 ---------------- */
const server = spawn(process.execPath, [join(ROOT, "server.mjs"), "--port", String(PORT), "--no-open"],
  { cwd: ROOT, stdio: "ignore" });
let up = false;
for (let i = 0; i < 60; i++) {
  await sleep(250);
  try { const r = await fetch(URL_); if (r.ok) { up = true; break; } } catch { /* 等 */ }
}
const cleanup = () => {
  try { server.kill(); } catch { /* 已退 */ }
  try { rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 忽略 */ }
};
if (!up) { cleanup(); console.error(`\n[FAIL] 临时服务起不来（端口 ${PORT}）`); process.exit(1); }

/* ---------------- 起浏览器 + CDP ---------------- */
const CANDIDATES = [
  process.env.CVT_BROWSER,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
].filter(Boolean);
const browser = CANDIDATES.find((p) => p && existsSync(p));
if (!browser) { cleanup(); console.error("[FAIL] 找不到 Chrome/Edge/Chromium（可用 CVT_BROWSER 指定）"); process.exit(1); }

const chrome = spawn(browser, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--disable-extensions", "--hide-scrollbars", "--mute-audio", "--no-sandbox",
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${PROFILE}`,
  "--window-size=1360,940", "about:blank",
], { stdio: "ignore" });

let wsUrl = null;
for (let i = 0; i < 60; i++) {
  await sleep(300);
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    const page = list.find((t) => t.type === "page");
    if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break; }
  } catch { /* 等 */ }
}
const bail = (msg) => { try { chrome.kill(); } catch { /* 已退 */ } cleanup(); console.error("[FAIL] " + msg); process.exit(1); };
if (!wsUrl) bail("连不上 CDP");

const ws = new WebSocket(wsUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const pending = new Map();
const errors = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === "Runtime.exceptionThrown") errors.push(msg.params?.exceptionDetails?.text || "exception");
  if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
    errors.push((msg.params.args || []).map((a) => a.value ?? a.description).join(" ") || "console.error");
  }
};
const send = (method, params = {}) => new Promise((res) => {
  const id = ++seq;
  pending.set(id, res);
  ws.send(JSON.stringify({ id, method, params }));
});
const evaluate = async (expression) => {
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error("页面异常: " + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
  return r.result?.result?.value;
};

await send("Runtime.enable");
await send("Page.enable");
await send("Page.navigate", { url: URL_ });
for (let i = 0; i < 80; i++) {
  await sleep(250);
  try { if (await evaluate('!!(window.__cvt && document.readyState === "complete")')) break; } catch { /* 等 */ }
}

/* ---------------- ③ 真实导入 ---------------- */
const before = await evaluate("window.__cvt.booksInfo()");
const name = (bank.name || "夹具题库").slice(0, 40);
const imported = await evaluate(`window.__cvt.importFromText(${JSON.stringify(raw)}, ${JSON.stringify(name)})`);
const after = await evaluate("window.__cvt.booksInfo()");
const book = after.list.find((b) => b.name === name) || after.list[after.list.length - 1];

check("导入调用返回真值（走真实解析 + 入库 + 注册）", !!imported, String(imported));
check("书列表 +1", after.list.length === before.list.length + 1, `${before.list.length} → ${after.list.length}`);
check("新书 kind=quiz", book?.kind === "quiz", JSON.stringify(book && { name: book.name, kind: book.kind, count: book.count }));
check("新书题数 == JSON 条数", book?.count === Q.length, `${book?.count} vs ${Q.length}`);
check("导入后自动切到新书", after.current === book?.id, String(after.current));

const info = await evaluate("window.__cvt.quizInfo()");
check("quizInfo.kind=quiz", info.kind === "quiz", info.kind);
check("quizInfo.count == JSON 条数", info.count === Q.length, `${info.count} vs ${Q.length}`);
check("章节集合与 JSON 完全一致",
  JSON.stringify([...info.chapters].sort()) === JSON.stringify([...jsonChapters].sort()),
  `${info.chapters.length} 章`);

/* ---------------- ④ 逐章筛选 ---------------- */
const perChapter = await evaluate(`(async () => {
  const out = [];
  const sel = document.getElementById('chapterSel');
  const learnTab = document.querySelector('.mode-btn[data-mode="learn"]');
  for (const ch of window.__cvt.quizInfo().chapters) {
    learnTab.click();
    await new Promise((r) => setTimeout(r, 60));
    sel.value = ch;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 80));
    const qc = window.__cvt.queueChapters();
    out.push({ ch, filter: window.__cvt.quizInfo().chapter, queue: qc.length,
               outside: qc.filter((c) => c !== ch).length });
  }
  sel.value = '';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 80));
  return out;
})()`);

const expectLen = (ch) => 2 * Math.min(BATCH, chapterCounts.get(ch));
const wrongChapter = perChapter.filter((r) => r.filter !== r.ch || r.outside !== 0);
const wrongSize = perChapter.filter((r) => r.queue !== expectLen(r.ch));
check("每章筛选后队列只含该章的题", wrongChapter.length === 0,
  wrongChapter.length
    ? wrongChapter.slice(0, 2).map((r) => `${r.ch}: filter=${r.filter}, outside=${r.outside}`).join(" | ")
    : `${perChapter.length} 章全对`);
check("每章队列项数 == 2 × min(20, 该章题数)", wrongSize.length === 0,
  wrongSize.length
    ? wrongSize.slice(0, 3).map((r) => `${r.ch}: ${r.queue} vs ${expectLen(r.ch)}`).join(" | ")
    : perChapter.map((r) => r.queue).join("/"));

/* ---------------- ⑤⑥ 复原 + 无异常 ---------------- */
const back = await evaluate(`(() => {
  const sel = document.getElementById('chapterSel');
  sel.value = '';
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  const q = window.__cvt.quizInfo();
  return { chapter: q.chapter, chapters: q.chapters.length, count: q.count,
           barHidden: document.getElementById("chapterBar").hidden };
})()`);
check("切回「全部章节」后复原",
  back.chapter === "" && back.chapters === jsonChapters.length && back.count === Q.length,
  JSON.stringify(back));
check("题库书显示章节条", back.barHidden === false, `chapterBar.hidden=${back.barHidden}`);
check("全程无 JS 异常 / console.error", errors.length === 0, errors.slice(0, 2).join(" | ") || "干净");

try { ws.close(); } catch { /* 忽略 */ }
try { chrome.kill(); } catch { /* 已退 */ }
cleanup();

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
