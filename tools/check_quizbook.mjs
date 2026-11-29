#!/usr/bin/env node
/**
 * 题库自检：导入前先把「选项字母与答案对不上」这类硬错挑出来。
 *
 *   node tools/check_quizbook.mjs <题库.json>
 *
 * 与应用里的解析器（web/app.js 的 parseQuizJson）**同判据**：
 * 题干非空、选项 ≥2 且字母不重复、答案非空且都落在选项里、
 * 单选恰好 1 个答案 / 多选至少 2 个、同章题干不重复、总题数 ≥5。
 *
 * 为什么单独做一个：应用只在导入那一刻报「跳过 N 道」，用户在导入前
 * 拿不到逐条原因；而题库多是脚本生成的，出错的往往是整批（比如字母口径变了）。
 */
import { readFileSync } from 'node:fs';

const MIN_QUESTIONS = 5;
const file = process.argv[2];
if (!file) {
  console.error('用法: node tools/check_quizbook.mjs <题库.json>');
  process.exit(2);
}

let doc;
try {
  doc = JSON.parse(readFileSync(file, 'utf8'));
} catch (e) {
  console.error(`[FAIL] 不是合法 JSON：${e.message}`);
  process.exit(1);
}

const arr = Array.isArray(doc) ? doc : doc.questions;
const problems = [];
if (!Array.isArray(arr)) {
  console.error('[FAIL] 找不到 questions 数组（题库 JSON 必须有它，或本身是数组）');
  process.exit(1);
}

const seen = new Set();
const chapters = new Map();
const types = new Map();
let ok = 0;

arr.forEach((q, i) => {
  const at = `第 ${i + 1} 题`;
  if (!q || typeof q !== 'object') { problems.push(`${at}：不是对象`); return; }
  const stem = String(q.stem || q.question || q.q || q.title || '').trim();
  const chapter = String(q.chapter || q.section || q.chapterName || '').trim();
  const opts = Array.isArray(q.options) ? q.options : (q.options && typeof q.options === 'object' ? Object.entries(q.options).map(([k, t]) => ({ k, t })) : null);
  if (!stem) { problems.push(`${at}：题干为空`); return; }
  if (!opts || opts.length < 2) { problems.push(`${at}：选项少于 2 个`); return; }

  const keys = opts.map((o) => String(
    o && typeof o === 'object'
      ? (o.k ?? o.key ?? o.letter ?? o.label ?? '')
      : String(o).replace(/^\s*([A-Z])\s*[、.．)）:：].*$/, '$1'),
  ).trim().toUpperCase());
  if (keys.some((k) => !k)) { problems.push(`${at}：有选项取不到字母`); return; }
  if (new Set(keys).size !== keys.length) { problems.push(`${at}：选项字母重复（${keys.join('')}）`); return; }

  const rawAns = q.answer ?? q.answers ?? q.correct ?? q.keys;
  const ansArr = Array.isArray(rawAns) ? rawAns : (rawAns == null ? [] : String(rawAns).split(/[\s,，、/|;；]+/));
  const answer = [...new Set(ansArr
    .map((x) => String(x).trim().toUpperCase())
    .flatMap((s) => (/^[A-Z]+$/.test(s) && s.length > 1 ? s.split('') : [s]))
    .filter(Boolean))];
  if (!answer.length) { problems.push(`${at}：没有答案`); return; }
  const bad = answer.filter((k) => !keys.includes(k));
  if (bad.length) { problems.push(`${at}：答案 ${bad.join('/')} 不在选项 ${keys.join('/')} 里`); return; }

  const type = String(q.type || '').toLowerCase();
  const isMulti = /multi|多选|多项/.test(type) || (!type && answer.length > 1);
  if (isMulti && answer.length < 2) problems.push(`${at}：标了多选却只有 1 个答案`);
  if (!isMulti && answer.length > 1) problems.push(`${at}：单选却给了 ${answer.length} 个答案`);

  const key = `${chapter}\u0000${stem.replace(/\s+/g, '')}`;
  if (seen.has(key)) { problems.push(`${at}：同章题干重复 —— ${stem.slice(0, 18)}`); return; }
  seen.add(key);

  chapters.set(chapter || '(未分章)', (chapters.get(chapter || '(未分章)') || 0) + 1);
  types.set(isMulti ? '多选' : '单选', (types.get(isMulti ? '多选' : '单选') || 0) + 1);
  ok++;
});

if (arr.length < MIN_QUESTIONS) problems.push(`总题数 ${arr.length} < ${MIN_QUESTIONS}（应用会拒收）`);

console.log(`题库：${file}`);
console.log(`题数：${arr.length}（有效 ${ok}）`);
console.log('章节：', [...chapters].map(([c, n]) => `${c} ${n}`).join(' · '));
console.log('题型：', [...types].map(([t, n]) => `${t} ${n}`).join(' · '));
if (problems.length) {
  console.log(`\n发现 ${problems.length} 个问题（应用会跳过这些题）：`);
  for (const p of problems.slice(0, 40)) console.log('  -', p);
  if (problems.length > 40) console.log(`  …还有 ${problems.length - 40} 条`);
  process.exit(1);
}
const single = types.get('单选') || 0;
const multi = types.get('多选') || 0;
console.log(`\n[PASS] 结构与判据全部通过（单选 ${single} · 多选 ${multi}）`);
