import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-adapter-'));
const home = path.join(tmp, 'mem');

function runAdapter(script, payload) {
  return execFileSync('node', [path.join(root, 'scripts', 'adapters', script)], {
    input: JSON.stringify(payload),
    env: { ...process.env, AGENT_MEMORY_HOME: home },
    encoding: 'utf8',
  });
}
const files = () => fs.readdirSync(path.join(home, 'windows'));
const read = (f) => fs.readFileSync(path.join(home, 'windows', f), 'utf8');

const results = [];
const check = (name, cond, detail = '') => {
  results.push(!!cond);
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  ${detail}`}`);
};

// ---- Gemini CLI：AfterAgent 直接给 prompt / prompt_response ----
const gemini = {
  hook_event_name: 'AfterAgent',
  session_id: 'gem-001',
  cwd: '/tmp/demo',
  timestamp: new Date().toISOString(),
  prompt: '以后写 Python 都用类型注解，别再省略',
  prompt_response: '明白，后续统一加类型注解。',
  stop_hook_active: false,
};
const out1 = runAdapter('turn-end.mjs', gemini);
check('Gemini：无输出污染 stdout', out1.trim() === '{"continue":true}', out1);
check('Gemini：生成窗口文件', files().length === 1, JSON.stringify(files()));
let body = read(files()[0]);
check('Gemini：写入 prompt', body.includes('类型注解'), '');
check('Gemini：写入 response', body.includes('后续统一加类型注解'), '');
check('Gemini：标题取自首句', files()[0].startsWith('以后写 Python 都用类型注解'), files()[0]);
check('Gemini：抽出候选', body.includes('C-0001'), '');

runAdapter('turn-end.mjs', gemini);
body = read(files()[0]);
check('Gemini：重复事件幂等', (body.match(/^### /gm) || []).length === 2, `${(body.match(/^### /gm) || []).length}`);

// ---- Cursor：三段式缓冲 ----
const cid = 'cur-777';
runAdapter('turn-end.mjs', { hook_event_name: 'beforeSubmitPrompt', conversation_id: cid, prompt: '我不喜欢圆角太大的卡片，统一 8px' });
runAdapter('turn-end.mjs', { hook_event_name: 'afterAgentResponse', conversation_id: cid, text: '记下了，卡片圆角统一 8px。' });
runAdapter('turn-end.mjs', { hook_event_name: 'stop', conversation_id: cid, status: 'completed', loop_count: 0 });
const curFile = files().find((f) => f.includes('cur-777'));
check('Cursor：生成窗口文件', !!curFile, JSON.stringify(files()));
body = curFile ? read(curFile) : '';
check('Cursor：合并 prompt 与 response', body.includes('8px') && body.includes('统一 8px。'), '');
check('Cursor：缓冲已清理', !fs.existsSync(path.join(home, 'state', 'buffers', `${cid}.json`)), '');

// ---- Claude Code：Stop + transcript ----
const tp = path.join(tmp, 'claude.jsonl');
fs.writeFileSync(
  tp,
  [
    { type: 'message', id: 'x1', role: 'user', timestamp: Date.now(), content: [{ type: 'input_text', text: '我在海口，时间按东八区算' }] },
    { type: 'message', id: 'x2', role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: '好的。' }] },
  ]
    .map((r) => JSON.stringify(r))
    .join('\n'),
  'utf8'
);
runAdapter('turn-end.mjs', { hook_event_name: 'Stop', session_id: 'cc-999', transcript_path: tp, stop_hook_active: false });
check('Claude：生成窗口文件', files().some((f) => f.includes('cc-999')), JSON.stringify(files()));

// ---- WorkBuddy：压缩摘要包必须被剥掉，不能污染窗口文件 ----
const wbp = path.join(tmp, 'wb.jsonl');
fs.writeFileSync(
  wbp,
  [
    {
      type: 'message',
      id: 'w1',
      role: 'user',
      timestamp: Date.now(),
      content: [
        {
          type: 'input_text',
          text:
            '<cb_summary>\nSummary of the conversation so far:\n### summary-title-should-not-appear\n' +
            '<previous_user_message>以后都用英文</previous_user_message>\n</cb_summary>\n\n' +
            '<system-reminder data-role="user-context">\n<craft_mode>Agent</craft_mode>\n</system-reminder>',
        },
      ],
    },
    { type: 'message', id: 'w2', role: 'user', timestamp: Date.now(), content: [{ type: 'input_text', text: '继续做地图视图' }] },
    { type: 'message', id: 'w3', role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: '好，先看现状。' }] },
  ]
    .map((r) => JSON.stringify(r))
    .join('\n'),
  'utf8'
);
const before = new Set(files());
runAdapter('turn-end.mjs', { hook_event_name: 'Stop', session_id: 'wb-777', transcript_path: wbp, stop_hook_active: false });
const wbf = files().find((f) => f.includes('wb-777'));
const wbbody = wbf ? read(wbf) : '';
check('WorkBuddy：生成窗口文件', !!wbf, JSON.stringify(files()));
check('WorkBuddy：压缩摘要不进流水', !wbbody.includes('summary-title-should-not-appear'), '');
check('WorkBuddy：摘要里的旧发言不抽成候选', !/C-\d{4}` `\[要求\]`[\s\S]{0,40}英文/.test(wbbody), '');
check('WorkBuddy：保留真实新一轮发言', wbbody.includes('继续做地图视图'), '');
void before;

// ---- WorkBuddy 实况：宿主不传 stdin，会话标识只在环境变量里 ----
const projRoot = path.join(tmp, 'projects');
const projDir = path.join(projRoot, 'c-demo-project');
fs.mkdirSync(projDir, { recursive: true });
const envSid = 'wb-env-999';
fs.writeFileSync(
  path.join(projDir, `${envSid}.jsonl`),
  [
    { type: 'message', id: 'e1', role: 'user', timestamp: Date.now(), content: [{ type: 'input_text', text: '地图视图先按城市聚合' }] },
    { type: 'message', id: 'e2', role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: '好。' }] },
  ]
    .map((r) => JSON.stringify(r))
    .join('\n'),
  'utf8'
);
execFileSync('node', [path.join(root, 'scripts', 'adapters', 'turn-end.mjs')], {
  input: '', // 空 stdin：WorkBuddy 的真实行为
  env: { ...process.env, AGENT_MEMORY_HOME: home, AGENT_MEMORY_PROJECTS: projRoot, CLAUDE_SESSION_ID: envSid },
  encoding: 'utf8',
});
const envFile = files().find((f) => f.includes(envSid.slice(0, 8)));
check('空 stdin：按环境变量会话 ID 定位并落盘', !!envFile, JSON.stringify(files()));
check('空 stdin：内容来自对应会话', !!envFile && read(envFile).includes('按城市聚合'), '');
const hookLogFile = path.join(home, 'logs', 'hooks.log');
check('每次执行留追加日志', fs.existsSync(hookLogFile) && fs.readFileSync(hookLogFile, 'utf8').includes(envSid), '');

// 幂等：同一会话再触发不重复写
execFileSync('node', [path.join(root, 'scripts', 'adapters', 'turn-end.mjs')], {
  input: '',
  env: { ...process.env, AGENT_MEMORY_HOME: home, AGENT_MEMORY_PROJECTS: projRoot, CLAUDE_SESSION_ID: envSid },
  encoding: 'utf8',
});
const hb = JSON.parse(fs.readFileSync(path.join(home, 'heartbeat.json'), 'utf8'));
check('空 stdin：重复触发不重复写', hb.newTurns === 0, JSON.stringify(hb));

// ---- 召回：按宿主输出不同字段 ----
fs.writeFileSync(
  path.join(home, 'MEMORY.md'),
  '# 用户长期记忆（整合版）\n\n## 偏好\n\n- 2026-11-30 · 卡片圆角统一 8px — 来源 cur-777\n',
  'utf8'
);
const cc = JSON.parse(runAdapter('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 'cc-999' }) || '{}');
check('Claude：注入 hookSpecificOutput', !!cc.hookSpecificOutput?.additionalContext?.includes('8px'), JSON.stringify(cc).slice(0, 120));

const cu = JSON.parse(runAdapter('session-start.mjs', { hook_event_name: 'sessionStart', conversation_id: 'cur-1' }) || '{}');
check('Cursor：注入 additional_context', String(cu.additional_context || '').includes('8px'), JSON.stringify(cu).slice(0, 120));

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} 通过`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
