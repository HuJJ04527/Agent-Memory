import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-test-'));
const home = path.join(tmp, 'mem');
const transcript = path.join(tmp, 'session.jsonl');

const SID = 'abcd1234-0000-0000-0000-000000000000';
const USER_TEXT = '以后所有项目都用 TypeScript，不要再给我 JavaScript 版本';

function writeTranscript(title, extraUser) {
  const recs = [
    { type: 'session-meta', timestamp: Date.now(), meta: { 'codebuddy.ai/hostKind': 'test' } },
    {
      id: 'u1',
      type: 'message',
      role: 'user',
      timestamp: Date.now() - 60000,
      content: [
        {
          type: 'input_text',
          text: `<system-reminder data-role="user-context"><user_info>IDE Theme: dark</user_info></system-reminder>\n<user_query>${USER_TEXT}</user_query>`,
        },
      ],
    },
    {
      id: 'a1',
      type: 'message',
      role: 'assistant',
      timestamp: Date.now() - 30000,
      content: [{ type: 'text', text: '好，后续统一用 TypeScript。' }],
    },
  ];
  if (extraUser) {
    recs.push({
      id: 'u2',
      type: 'message',
      role: 'user',
      timestamp: Date.now(),
      content: [{ type: 'input_text', text: extraUser }],
    });
  }
  if (title) {
    recs.push({ type: 'ai-title', aiTitle: title, timestamp: Date.now(), sessionId: SID });
  }
  fs.writeFileSync(transcript, recs.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function run(script, stdin = {}, args = []) {
  return execFileSync('node', [path.join(root, 'scripts', script), ...args], {
    input: JSON.stringify(stdin),
    env: { ...process.env, AGENT_MEMORY_HOME: home },
    encoding: 'utf8',
  });
}

const results = [];
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : `  ${detail}`}`);
};

const stopInput = { hook_event_name: 'Stop', session_id: SID, transcript_path: transcript, cwd: tmp };

// 1. 首轮：无标题 → 兜底命名，剥掉 system-reminder
writeTranscript('', '');
run('collect.mjs', stopInput);

let files = fs.readdirSync(path.join(home, 'windows'));
check('生成窗口记忆文件', files.length === 1, JSON.stringify(files));
let body = fs.readFileSync(path.join(home, 'windows', files[0]), 'utf8');
check('标题缺失时用首句命名', files[0].startsWith('以后所有项目都用'), files[0]);
check('写入用户原话', body.includes('TypeScript'), '');
check('剥掉 system-reminder', !body.includes('IDE Theme: dark'), '');
check('抽出候选记忆', body.includes('[要求]') && body.includes('C-0001'), '');
check('记录助手回复', body.includes('后续统一用 TypeScript'), '');

// 2. 重复触发：幂等，不重复追加
run('collect.mjs', stopInput);
body = fs.readFileSync(path.join(home, 'windows', fs.readdirSync(path.join(home, 'windows'))[0]), 'utf8');
const turnCount = () => (body.match(/^### /gm) || []).length;
check('重复触发不重复写入', turnCount() === 2, `实际轮次 ${turnCount()}`);
const state1 = JSON.parse(fs.readFileSync(path.join(home, 'state', 'index.json'), 'utf8'));
check('全局候选去重', Object.keys(state1.candidates).length === 1, JSON.stringify(Object.keys(state1.candidates)));

// 3. 标题生成后：文件跟随改名
writeTranscript('Agent Memory 插件设计', '');
run('collect.mjs', stopInput);
files = fs.readdirSync(path.join(home, 'windows'));
check('标题生成后重命名', files.length === 1 && files[0].startsWith('Agent Memory 插件设计__'), JSON.stringify(files));

// 4. 新增一轮
writeTranscript('Agent Memory 插件设计', '我住在海南海口，记得以后按东八区算时间。这个方案可行吗？');
run('collect.mjs', stopInput);
body = fs.readFileSync(path.join(home, 'windows', files[0]), 'utf8');
check('追加新轮次', body.includes('海南海口'), '');
check('抽出个人信息类候选', body.includes('[个人信息]'), '');
const midState = JSON.parse(fs.readFileSync(path.join(home, 'state', 'index.json'), 'utf8'));
check('疑问句不入候选', !Object.values(midState.candidates).some((c) => c.text.includes('可行吗')), '');

// 5. 未确认前不得写入全局
check('未确认时全局记忆为空', !fs.existsSync(path.join(home, 'MEMORY.md')));

// 6. 整合指定编号
const out = run('integrate.mjs', {}, ['--ids', 'C-0001']);
const memory = fs.readFileSync(path.join(home, 'MEMORY.md'), 'utf8');
check('按编号整合到全局', memory.includes('TypeScript') && memory.includes('来源 abcd1234'), memory.slice(0, 200));
check('整合后回到长期要求分区', /## 长期要求[\s\S]*TypeScript/.test(memory), '');
body = fs.readFileSync(path.join(home, 'windows', files[0]), 'utf8');
check('窗口文件勾选已整合', /- \[x\] `C-0001`/.test(body), '');
check('未选中的仍待确认', /- \[ \] `C-0002`/.test(body), '');

// 7. 召回注入
const recall = run('recall.mjs', { hook_event_name: 'SessionStart', session_id: SID, transcript_path: transcript, source: 'startup' });
const payload = JSON.parse(recall || '{}');
const ctx = payload.hookSpecificOutput?.additionalContext || '';
check('SessionStart 注入已确认记忆', ctx.includes('TypeScript'), ctx.slice(0, 120));
check('注入内容含待确认条数', ctx.includes('候选记忆'), ctx.slice(0, 200));

// 8. 心跳
const hb = JSON.parse(fs.readFileSync(path.join(home, 'heartbeat.json'), 'utf8'));
check('写入心跳', hb.hook === 'SessionStart' && hb.ok === true, JSON.stringify(hb));

// 9. 非法标题安全化
writeTranscript('a/b:c*d?e"f<g>h|i', '');
run('collect.mjs', { ...stopInput, session_id: 'ffff0000-1111-2222-3333-444444444444' });
const safeFiles = fs.readdirSync(path.join(home, 'windows')).filter((f) => f.startsWith('a-b-c-d-e'));
check('非法文件名字符被替换', safeFiles.length === 1, JSON.stringify(fs.readdirSync(path.join(home, 'windows'))));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
console.log(`测试目录：${tmp}`);
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
