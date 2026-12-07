#!/usr/bin/env node
// 维护手册里那些「改了要同步」的话，能判的都在这儿判——不能判的（比如「同一事实只写一处」）才留给评审。
//
// 用法：node scripts/check-maintain.mjs        # 全部通过退出 0，有违例退出 1，脚本自身读不到东西退出 2
//
// 判七件事：
// 1. 版本三处同号（直接复用 scripts/version.mjs，别在这里再写一遍解析）
// 2. 断言总数：SPEC.md / README.md / README.en.md 里写的数字 == package/test/e2e.mjs 里真正调用的 ok() 条数
//    （数字漂过一次：SPEC 已写 v0.3.3，包还是 0.3.2，断言数 70/73 也对不上）
// 3. 文档预算：AGENTS.md ≤ 200 行、MAINTAINING.md ≤ 160 行——手册一旦变成第二本 SPEC 就没人读
// 4. 引用可查：维护类文档里反引号写的仓库内路径必须存在；不许写「文件:行号」（行号会烂）
//    三处工具声明是否逐字一致不在这里判：e2e 真起 `dk mcp` 对拍过（比读源码正则可靠）
// 5. 提示词同形：L1 受管块三处逐字同；MCP 的 initialize.instructions 也要写两个时机
// 6. 文档地图：每个 .md 都要在 MAINTAINING.md 里有一席之地
// 7. 工具清单：SPEC §3 与中英 README 的工具数与名字必须等于实际 MCP tools/list（以 mcp.rs 的 tool_specs 为准；「六个工具」曾活了一整版）
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const bad = [];

// 1. 版本三处同号
const ver = spawnSync(process.execPath, [join(root, 'scripts/version.mjs')], { encoding: 'utf8' });
if (ver.status !== 0) bad.push('版本三处不同号：' + (ver.stderr || ver.stdout).trim().split('\n').join(' | '));

// 2. 断言总数
// 只认「当前」那一处数字：SPEC.md 的「N 条断言全过」，README.md 的「N 条断言」，README.en.md 的「N assertions」。
// §10 与 §12 里还有一堆历史数字（「32 → 33」「原 26 条」），那些是记录，不是判据，不能一起比。
const e2e = read('package/test/e2e.mjs');
const actual = (e2e.match(/(^|[^\w.])ok\(/g) || []).length;
const current = {
  'SPEC.md': /(\d+) 条断言全过/,
  'README.md': /(\d+) 条断言/,
  'README.en.md': /(\d+) assertions/,
};
for (const [file, re] of Object.entries(current)) {
  const m = read(file).match(re);
  if (!m) bad.push(file + ' 里找不到断言总数的当前值（判据是「N 条断言全过」/「N 条断言」/「N assertions」）');
  else if (Number(m[1]) !== actual) bad.push(file + ' 写的是 ' + m[1] + ' 条，e2e.mjs 实际调用 ok() ' + actual + ' 次');
}

// 3. 文档预算
const budget = { 'AGENTS.md': 200, 'MAINTAINING.md': 160 };
for (const [file, limit] of Object.entries(budget)) {
  const lines = read(file).split('\n').length;
  if (lines > limit) bad.push(file + ' 有 ' + lines + ' 行，超过预算 ' + limit + ' 行：内容该下沉到 SPEC.md 或删');
}

// 4. 引用可查
const docs = ['AGENTS.md', 'MAINTAINING.md', 'README.md', 'README.en.md'];
const PATH_RE = /^[\w.\-/]+\.(md|rs|mjs|js|toml|yml|yaml|json)$/;
for (const file of docs) {
  const text = read(file);
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const token = m[1].trim();
    if (!PATH_RE.test(token) || !token.includes('/')) continue;
    // 只判「以本仓库真实顶层目录开头」的路径：README 里的 src/a.rs 是示意路径，不是这里的文件
    const top = token.split('/')[0];
    if (!existsSync(join(root, top))) continue;
    if (!existsSync(join(root, token))) bad.push(file + ' 引用的路径不存在：' + token);
  }
  // 行号引用：文档里钉行号，代码一动就谎报
  const lineRef = text.match(/[\w.\-/]+\.(?:md|rs|mjs|js|toml|yml):\d+/);
  if (lineRef) bad.push(file + ' 里写了行号引用（' + lineRef[0] + '）：改成写函数名或小节名');
}

// 5. 提示词同形：L1 受管块三处逐字同；MCP 的 initialize.instructions 也要写两个时机、且两条路都在（dk_map 检索 / dk_get 改前）。
//    三处手工同步，漂一处就是「SPEC 说一套、dk_init 写另一套、用户仓库里第三套」的静默不一致。
const norm = (s) => s.replace(/\r\n/g, '\n');
const blockOf = (s) => { const m = norm(s).match(/<!-- dk:begin -->\n([\s\S]*?)\n<!-- dk:end -->/); return m ? m[1] : null };
const l1 = [
  blockOf(read('AGENTS.md')),
  (() => { const m = norm(read('crates/dk-core/src/agents.rs')).match(/pub const BLOCK: &str = "<!-- dk:begin -->\n([\s\S]*?)\n<!-- dk:end -->";/); return m ? m[1] : null })(),
  // SPEC 的权威副本连标记一起写进代码块；只在 §6.2 小节内找含 dk:begin 的那个代码块，再过 blockOf 取正文。
  (() => {
    const sec = norm(read('SPEC.md')).split('### 6.2')[1]?.split(/\n### /)[0] || '';
    const code = [...sec.matchAll(/```\n([\s\S]*?)\n```/g)].map((m) => m[1]).find((b) => b.includes('<!-- dk:begin -->'));
    return code ? blockOf(code) : null;
  })(),
];
if (l1.some((x) => x === null)) bad.push('L1 受管块有一处找不到（AGENTS.md / agents.rs BLOCK / SPEC §6.2）');
else if (!l1.every((x) => x === l1[0])) bad.push('L1 受管块三处不同字（AGENTS.md / agents.rs BLOCK / SPEC §6.2 必须逐字一致）');
// MCP 的 initialize.instructions 是 L2 的另一种载体（第四个载体，不另算一层），也得含两个时机。
// 判据定位到 instructions 字段本身：扫全文会让「在注释里塞关键词」也过（对照 prompt.test.mjs 与 e2e.mjs 都钉具体变量）。
const mcpSrc = read('crates/dk-core/src/mcp.rs');
// 字段值可能含合法转义双引号：按 JSON 字符串取出再 parse，别用 [^"]* 贪取（实测会误报）。
const instrCell = (mcpSrc.match(/"instructions": "((?:[^"\\]|\\.)*)"/) || [])[1];
let mcpInstr = '';
try { mcpInstr = instrCell ? JSON.parse('"' + instrCell + '"') : '' } catch { mcpInstr = '' }
if (!mcpInstr || !/找该读的文件.*dk_map/.test(mcpInstr) || !/改某个文件前.*dk_get.*R.*新鲜度/.test(mcpInstr)) bad.push('mcp.rs 的 initialize.instructions 没写两个时机（检索 dk_map / 改前 dk_get 看 R 与新鲜度）');

// 6. 每个 .md 都要在维护手册的文档地图里有一席之地，否则新增的文档没人知道它在哪一层
const map = read('MAINTAINING.md');
for (const file of ['AGENTS.md', 'MAINTAINING.md', 'README.md', 'README.en.md', 'SPEC.md', 'package/README.md', 'skills/dk/SKILL.md']) {
  if (!map.includes('`' + file + '`')) bad.push('MAINTAINING.md 的文档地图里没有 ' + file);
}

// 7. 工具清单：文档声明的工具数与名字必须等于实际 MCP tools/list（mcp.rs 的 tool_specs 就是 tools/list 的定义处）
//    「六个工具」曾活了一整版：SPEC §3 与中英 README 都写六个，实现与 e2e 已是七个（v0.4.0 加了 dk_store）。
const toolSet = (re, text) => new Set([...text.matchAll(re)].map((m) => m[1]));
const actualTools = toolSet(/"name":\s*"(dk_[a-z_]+)"/g, mcpSrc);
const pluginTools = toolSet(/name:\s*'(dk_[a-z_]+)'/g, read('package/index.js'));
const spec3 = norm(read('SPEC.md')).split('## 3. 工具面')[1]?.split(/\n## /)[0] || '';
const specTools = toolSet(/^### (dk_[a-z_]+)\s*$/gm, spec3);
const readmeTools = toolSet(/^\| \x60(dk_[a-z_]+)\x60/gm, read('README.md'));
const readmeEnTools = toolSet(/^\| \x60(dk_[a-z_]+)\x60/gm, read('README.en.md'));
const toolNames = (s) => [...s].sort().join(', ');
const sameToolSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));
for (const [label, set] of [['插件壳 SPECS', pluginTools], ['SPEC §3', specTools], ['README.md 工具表', readmeTools], ['README.en.md 工具表', readmeEnTools]]) {
  if (sameToolSet(actualTools, set)) continue;
  const miss = [...actualTools].filter((x) => !set.has(x));
  const extra = [...set].filter((x) => !actualTools.has(x));
  const delta = [miss.length ? '缺 ' + miss.join(',') : '', extra.length ? '多 ' + extra.join(',') : ''].filter(Boolean).join('；') || '数量/集合不符';
  bad.push('工具清单不一致：实际 mcp.rs tool_specs 有 ' + actualTools.size + ' 个（' + toolNames(actualTools) + '）；' + label + ' 写了 ' + set.size + ' 个（' + toolNames(set) + '）；差异：' + delta);
}

if (bad.length) {
  for (const line of bad) console.error('✗ ' + line);
  console.error('\n维护一致性检查未通过：' + bad.length + ' 条');
  process.exit(1);
}
console.log('维护一致性 OK：版本三处同号、断言 ' + actual + ' 条对得上、工具 ' + actualTools.size + ' 个三处一致、文档预算、引用可查、提示词同形、文档地图');
