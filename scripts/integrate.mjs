#!/usr/bin/env node
// 把用户确认的候选记忆写入全局 MEMORY.md（人工闸门：不传 --ids 不会写入任何内容）
import fs from 'node:fs';
import { loadState, saveState, withLock, integrateCandidates, syncCandidates, ensureMemoryFile } from './lib/store.mjs';
import { stamp } from './lib/paths.mjs';

const args = process.argv.slice(2);
const getArg = (name, def = '') => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const idsArg = getArg('ids', '');
const session = getArg('session', '');
const note = getArg('note', '');
const dropArg = getArg('drop', '');
const dropAll = args.includes('--drop-all-pending');

const state = loadState();
ensureMemoryFile();

const splitIds = (s) =>
  String(s)
    .split(/[,，\s]+/)
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);

let ids = splitIds(idsArg);
if (args.includes('--all')) {
  ids = Object.values(state.candidates)
    .filter((c) => c.status === 'pending' && (!session || c.sid === session))
    .map((c) => c.id);
}

if (dropAll) {
  for (const c of Object.values(state.candidates)) {
    if (c.status === 'pending' && (!session || c.sid === session)) c.status = 'dropped';
  }
} else {
  for (const id of splitIds(dropArg)) {
    if (state.candidates[id]) state.candidates[id].status = 'dropped';
  }
}

const done = withLock(() => {
  const changed = ids.length ? integrateCandidates(state, ids, { sid: session, note }) : [];
  saveState(state);
  return changed;
});

// 同步窗口文件里的候选区勾选状态
const touched = new Set(
  [...done, ...splitIds(dropArg)].map((id) => state.candidates[id] && state.candidates[id].sid).filter(Boolean)
);
for (const sid of touched) {
  const sess = state.sessions[sid];
  if (!sess || !sess.file || !fs.existsSync(sess.file)) continue;
  const mine = Object.values(state.candidates).filter((c) => c.sid === sid);
  const content = syncCandidates(fs.readFileSync(sess.file, 'utf8'), mine);
  fs.writeFileSync(sess.file, content, 'utf8');
}
saveState(state);

const pendingLeft = Object.values(state.candidates).filter((c) => c.status === 'pending').length;
if (done.length) {
  process.stdout.write(`已整合 ${done.length} 条到 MEMORY.md：${done.join(', ')}\n`);
  for (const id of done) {
    const c = state.candidates[id];
    process.stdout.write(`  - ${id} [${c.type}] ${stamp(new Date(c.ts))} ${c.text}\n`);
  }
} else {
  process.stdout.write('未写入任何内容（没有匹配到可整合的候选编号）\n');
}
process.stdout.write(`剩余待确认：${pendingLeft} 条\n`);
