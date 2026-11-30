// DeepSeek Harness 插件适配测试：用假的 cordis ctx 跑通 注册 / 召回 / 落盘 / 幂等
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-dsh-'));
const home = path.join(tmp, 'mem');
process.env.AGENT_MEMORY_HOME = home; // paths.mjs 在导入时读取，必须先设再动态 import

const plugin = await import(pathToFileURL(path.join(root, 'scripts', 'adapters', 'dsh-plugin.mjs')).href);

const results = [];
const check = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  ${detail}`}`);
};

function makeCtx() {
  const registered = [];
  const sections = [];
  const handlers = new Map();
  return {
    registered,
    sections,
    handlers,
    systemPrompt: { section: (s) => (sections.push(s), () => {}) },
    tools: { register: (t) => (registered.push(t), () => {}) },
    on: (ev, fn) => (handlers.set(ev, fn), () => {}),
    logger: () => ({ warn() {} }),
  };
}

function makeSession(id, events) {
  return {
    id,
    events,
    get seq() {
      return this.events.length;
    },
    snapshotEvents(from, to) {
      return this.events.slice(from, to);
    },
  };
}

function msg(seq, role, text, extra = {}) {
  return {
    type: role === 'user' ? 'user/message' : 'assistant/message',
    seq,
    time: Date.now() + seq,
    data: { role, content: [{ type: 'text', text }], ...extra },
  };
}

const ctx = makeCtx();
plugin.apply(ctx, {});

check('插件名', plugin.name === 'agent-memory', plugin.name);
check('声明注入服务', Array.isArray(plugin.inject) && plugin.inject.includes('tools'), JSON.stringify(plugin.inject));
check('注册 1 个提示词段', ctx.sections.length === 1, String(ctx.sections.length));
check('提示词段 order 落在 persona 之后', ctx.sections[0]?.order === 10300, String(ctx.sections[0]?.order));
check(
  '注册 5 个工具',
  ctx.registered.length === 5 &&
    ['memory_recall', 'memory_capture', 'memory_pending', 'memory_integrate', 'memory_search'].every((n) =>
      ctx.registered.some((t) => t.name === n)
    ),
  ctx.registered.map((t) => t.name).join(',')
);
check(
  '工具带 JSON Schema 参数与文本渲染',
  ctx.registered.every((t) => t.parameters?.type === 'object' && typeof t.output?.render === 'function'),
  ''
);

// ---- 召回注入 ----
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(
  path.join(home, 'MEMORY.md'),
  '# 用户长期记忆（整合版）\n\n## 偏好\n\n- 2026-11-30 · 卡片圆角统一 8px — 来源 cur-777\n',
  'utf8'
);
const sectionText = ctx.sections[0].text({});
check('提示词段带上已确认记忆', sectionText.includes('卡片圆角统一 8px'), sectionText.slice(0, 120));
check('提示词段声明禁止自动整合', sectionText.includes('禁止自动整合'), '');

const recall = await ctx.registered.find((t) => t.name === 'memory_recall').execute({}, {});
check('memory_recall 返回记忆正文', recall.includes('8px'), String(recall).slice(0, 80));

// ---- 落盘：turn/end ----
const emit = (session, event) => ctx.handlers.get('session/event')(session, event);
const sid = 'session-9f2c1a4e-0000-4000-8000-000000000000';
const events = [
  msg(0, 'user', '<system-reminder data-role="user-context">注入块</system-reminder>以后所有卡片圆角统一 8px'),
  msg(1, 'assistant', '好，统一 8px。'),
];
const session = makeSession(sid, events);
for (const e of events) emit(session, e);
emit(session, { type: 'turn/end', seq: 2, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } });

const windows = () => fs.readdirSync(path.join(home, 'windows'));
check('生成窗口文件', windows().length === 1, JSON.stringify(windows()));
const file = path.join(home, 'windows', windows()[0]);
let body = fs.readFileSync(file, 'utf8');
check('窗口文件名用 session id 前 8 位（已去前缀）', windows()[0].includes('9f2c1a4e'), windows()[0]);
check('写入用户发言', body.includes('以后所有卡片圆角统一 8px'), '');
check('写入助手回复', body.includes('好，统一 8px。'), '');
check('剥掉 system-reminder', !body.includes('注入块'), '');
check('抽出候选记忆', body.includes('C-0001'), '');

// ---- 幂等：同一 turn/end 重复触发 ----
emit(session, { type: 'turn/end', seq: 2, time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } } });
body = fs.readFileSync(file, 'utf8');
check('重复触发不重复落盘', (body.match(/^### /gm) || []).length === 2, String((body.match(/^### /gm) || []).length));

// ---- 第二轮只追加新消息 ----
events.push(msg(2, 'user', '另外以后周报都用 Markdown 表格'));
events.push(msg(3, 'assistant', '收到。'));
emit(session, events[2]);
emit(session, events[3]);
emit(session, { type: 'turn/end', seq: 4, time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } } });
body = fs.readFileSync(file, 'utf8');
check('第二轮追加', body.includes('以后周报都用 Markdown 表格'), '');
check('总量为 4 条消息', (body.match(/^### /gm) || []).length === 4, String((body.match(/^### /gm) || []).length));

// ---- 标题跟随 ----
emit(session, { type: 'session/title', seq: 5, time: Date.now(), data: { title: '卡片圆角规范讨论', messageSeqs: [], source: { kind: 'llm' } } });
events.push(msg(5, 'user', '继续'));
emit(session, events[4]);
emit(session, { type: 'turn/end', seq: 6, time: Date.now(), data: { turn: 3, reason: { kind: 'completed' } } });
check('标题变化后文件跟随改名', windows().some((f) => f.startsWith('卡片圆角规范讨论')), JSON.stringify(windows()));

// ---- 心跳 ----
check('写入心跳', fs.existsSync(path.join(home, 'heartbeat.json')), '');
const hb = JSON.parse(fs.readFileSync(path.join(home, 'heartbeat.json'), 'utf8'));
check('心跳标注宿主', hb.host === 'deepseek-harness', hb.host);

// ---- 集成闸门：无编号不写 MEMORY.md ----
const before = fs.readFileSync(path.join(home, 'MEMORY.md'), 'utf8');
const noop = await ctx.registered.find((t) => t.name === 'memory_integrate').execute({ ids: ['C-9999'] }, {});
check('无效编号不写入', noop.includes('没有匹配到') && fs.readFileSync(path.join(home, 'MEMORY.md'), 'utf8') === before, noop);

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
