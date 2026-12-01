import fs from 'node:fs';
import path from 'node:path';
import { DIRS, FILES, ensureDirs, nowIso, stamp } from './paths.mjs';

const CAND_START = '<!-- candidates:start -->';
const CAND_END = '<!-- candidates:end -->';
const SEEN_CAP = 400;

const SECTIONS = {
  个人信息: '画像',
  要求: '长期要求',
  决策: '关键决策',
  喜好: '偏好',
};

export function loadState() {
  ensureDirs();
  if (!fs.existsSync(FILES.index)) {
    return { version: 1, sessions: {}, counters: { candidate: 0 }, candidates: {} };
  }
  try {
    const s = JSON.parse(fs.readFileSync(FILES.index, 'utf8'));
    s.sessions ||= {};
    s.counters ||= { candidate: 0 };
    s.candidates ||= {};
    return s;
  } catch {
    return { version: 1, sessions: {}, counters: { candidate: 0 }, candidates: {} };
  }
}

// 原子写：先写临时文件再改名，避免读到半截
export function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, file);
}

export function saveState(state) {
  writeAtomic(FILES.index, JSON.stringify(state, null, 2));
}

// 多窗口并发写同一目录时用目录锁串行化
export function withLock(fn) {
  ensureDirs();
  const deadline = Date.now() + 4000;
  let got = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(FILES.lock);
      got = true;
      break;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120);
    }
  }
  try {
    return fn();
  } finally {
    if (got) {
      try {
        fs.rmdirSync(FILES.lock);
      } catch {}
    }
  }
}

export function writeHeartbeat(payload) {
  try {
    ensureDirs();
    writeAtomic(FILES.heartbeat, JSON.stringify({ at: nowIso(), ...payload }, null, 2));
  } catch {}
}

export function windowPath(slug, sid) {
  return path.join(DIRS.windows, `${slug}__${sid.slice(0, 8)}.memory.md`);
}

export function renderHeader(sid, title, createdAt) {
  return [
    '---',
    `session_id: ${sid}`,
    `title: ${title || '未命名对话'}`,
    `created: ${createdAt}`,
    'generator: agent-memory',
    '---',
    '',
    `# ${title || '未命名对话'}`,
    '',
    '> 本文件由 Agent Memory 自动维护：对话流水逐轮追加；「候选记忆」只有经你确认整合后，才会写入全局 MEMORY.md。',
    '',
    '## 对话流水',
    '',
    CAND_START,
    '## 候选记忆',
    '',
    '_（暂无）_',
    '',
    CAND_END,
    '',
  ].join('\n');
}

export function appendTurns(content, turns) {
  if (!turns.length) return content;
  const clip = (text, role) => {
    const cap = role === 'assistant' ? 1500 : 4000;
    if (text.length <= cap) return text;
    let cut = text.slice(0, cap);
    // 尽量落在行边界，避免把 ** 或表格切成半个标记
    const nl = cut.lastIndexOf('\n');
    if (nl > cap * 0.5) cut = cut.slice(0, nl);
    return `${cut}\n\n…（原文 ${text.length} 字，已截断；完整内容见会话记录）`;
  };
  const lines = [];
  for (const t of turns) {
    lines.push(`### ${stamp(t.ts)} · ${t.role === 'user' ? '用户' : '助手'}`, '');
    lines.push(clip(t.text, t.role), '');
  }
  const idx = content.indexOf(CAND_START);
  if (idx === -1) return content + lines.join('\n');
  return content.slice(0, idx) + lines.join('\n') + content.slice(idx);
}

export function renderCandidates(cands) {
  if (!cands.length) return `${CAND_START}\n## 候选记忆\n\n_（暂无）_\n\n${CAND_END}\n`;
  const lines = [
    CAND_START,
    '## 候选记忆',
    '',
    '> 由规则从你的发言中初步筛出，可能有噪音。需要写进全局记忆时，告诉我编号即可。',
    '',
  ];
  for (const c of cands) {
    const box = c.status === 'integrated' ? 'x' : ' ';
    const tail =
      c.status === 'integrated'
        ? ` → 已整合 ${stamp(c.integratedAt ? new Date(c.integratedAt) : undefined)}`
        : c.status === 'dropped'
        ? ' → 已忽略'
        : '';
    lines.push(`- [${box}] \`${c.id}\` \`[${c.type}]\` ${stamp(new Date(c.ts))} ${c.text}${tail}`);
  }
  lines.push('', CAND_END, '');
  return lines.join('\n');
}

export function syncCandidates(content, cands) {
  const block = renderCandidates(cands);
  const s = content.indexOf(CAND_START);
  const e = content.indexOf(CAND_END);
  if (s === -1 || e === -1) return `${content.trimEnd()}\n\n${block}`;
  return content.slice(0, s) + block + content.slice(e + CAND_END.length + 1);
}

export function touchUpdated(content, iso) {
  return content.replace(/^---\n([\s\S]*?)\n---/, (m, body) => {
    const kept = body.replace(/^updated: .*$/m, '').trimEnd();
    return `---\n${kept}\nupdated: ${iso}\n---`;
  });
}

export function newCandidateId(state) {
  state.counters.candidate = (state.counters.candidate || 0) + 1;
  return `C-${String(state.counters.candidate).padStart(4, '0')}`;
}

export function rememberSeen(session, ids) {
  const seen = session.seenIds || [];
  for (const id of ids) if (!seen.includes(id)) seen.push(id);
  session.seenIds = seen.slice(-SEEN_CAP);
}

export function pushCandidate(state, { sid, type, text, ts, norm }) {
  state.candidates ||= {};
  for (const c of Object.values(state.candidates)) {
    if (c.norm === norm) return null; // 全局去重，避免同一句话在多个窗口重复入候选
  }
  if (memoryContains(norm)) return null; // 已整合的内容不再入候选
  const id = newCandidateId(state);
  state.candidates[id] = { id, sid, type, text, ts, norm, status: 'pending' };
  return state.candidates[id];
}

export function memoryContains(norm) {
  if (!norm || !fs.existsSync(FILES.memory)) return false;
  const body = fs.readFileSync(FILES.memory, 'utf8').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').toLowerCase();
  const probe = norm.slice(0, 40);
  return probe.length >= 8 && body.includes(probe);
}

const EMPTY_MEMORY = `# 用户长期记忆（整合版）

> 由 Agent Memory 维护。这里只包含你确认整合的记忆碎片；原始对话见同目录 windows/ 下各窗口文件。
> 格式：\`- 时间 · 内容 — 来源 session\`

## 画像

## 长期要求

## 偏好

## 关键决策
`;

export function ensureMemoryFile() {
  ensureDirs();
  if (!fs.existsSync(FILES.memory)) writeAtomic(FILES.memory, EMPTY_MEMORY);
}

export function integrateCandidates(state, ids, { sid, note } = {}) {
  ensureMemoryFile();
  let body = fs.readFileSync(FILES.memory, 'utf8');
  const done = [];
  for (const id of ids) {
    const c = state.candidates[id];
    if (!c || c.status === 'integrated') continue;
    const section = SECTIONS[c.type] || '偏好';
    const line = `- ${stamp(new Date(c.ts))} · ${c.text} — 来源 ${(c.sid || sid || '').slice(0, 8)}${
      note ? `（${note}）` : ''
    }`;
    const re = new RegExp(`(^## ${section}\\n)`, 'm');
    if (re.test(body)) {
      body = body.replace(re, `$1\n${line}\n`);
    } else {
      body = `${body.trimEnd()}\n\n## ${section}\n\n${line}\n`;
    }
    c.status = 'integrated';
    c.integratedAt = new Date().toISOString();
    done.push(id);
  }
  writeAtomic(FILES.memory, body.replace(/\n{3,}/g, '\n\n'));
  return done;
}

export function memoryDigest(limit = 1200) {
  if (!fs.existsSync(FILES.memory)) return '';
  const body = fs.readFileSync(FILES.memory, 'utf8');
  const content = body
    .split('\n')
    .filter((l) => !l.startsWith('>') && !l.startsWith('#'))
    .join('\n')
    .trim();
  if (!content) return '';
  const trimmed = content.length > limit ? `${content.slice(0, limit)}…` : content;
  return trimmed;
}
