#!/usr/bin/env node
// 列出候选记忆，供 Agent 在用户要求「看看有哪些记忆」时读取
import { loadState } from './lib/store.mjs';
import { stamp } from './lib/paths.mjs';

const args = process.argv.slice(2);
const getArg = (name, def = '') => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const asJson = args.includes('--json');
const wantStatus = getArg('status', 'pending');
const sessionFilter = getArg('session', '');

const state = loadState();
let list = Object.values(state.candidates);
if (wantStatus !== 'all') list = list.filter((c) => c.status === wantStatus);
if (sessionFilter) {
  const matched = state.sessions[sessionFilter]
    ? [sessionFilter]
    : Object.entries(state.sessions)
        .filter(([, s]) => String(s.slug || '').includes(sessionFilter))
        .map(([sid]) => sid);
  list = list.filter((c) => matched.includes(c.sid));
}
list.sort((a, b) => a.id.localeCompare(b.id));

if (asJson) {
  process.stdout.write(
    JSON.stringify(
      list.map((c) => ({
        id: c.id,
        type: c.type,
        time: stamp(new Date(c.ts)),
        text: c.text,
        status: c.status,
        session: String(c.sid || '').slice(0, 8),
      })),
      null,
      2
    )
  );
} else {
  if (!list.length) {
    process.stdout.write('（没有符合条件的候选记忆）\n');
  } else {
    for (const c of list) {
      process.stdout.write(
        `${c.id}\t[${c.type}]\t${stamp(new Date(c.ts))}\t${c.status}\tS${String(c.sid || '').slice(
          0,
          8
        )}\t${c.text}\n`
      );
    }
  }
}
