#!/usr/bin/env node
// 通用「会话开始」适配器：注入已确认的长期记忆，按宿主输出对应字段
import { loadState, memoryDigest } from '../lib/store.mjs';
import { heartbeat } from '../core/ingest.mjs';

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (buf += c));
    process.stdin.on('end', () => resolve(buf));
    setTimeout(() => resolve(buf), 3000).unref?.();
  });
}

export function buildContext(state) {
  const digest = memoryDigest(1200);
  const pending = Object.values(state.candidates).filter((c) => c.status === 'pending').length;
  const integrated = Object.values(state.candidates).filter((c) => c.status === 'integrated').length;
  const parts = [];
  if (digest) {
    parts.push(
      '【用户长期记忆】以下是用户已确认整合的长期记忆，回答时默认遵循，不必复述；与本轮任务无关时可忽略。',
      digest
    );
  }
  if (pending > 0) {
    parts.push(
      `【Agent Memory】另有 ${pending} 条候选记忆待用户确认（已整合 ${integrated} 条）。` +
        '仅在用户提到「记忆 / 整合 / 你记得」时提醒一句。'
    );
  }
  return { context: parts.join('\n\n'), pending, integrated };
}

const raw = await readStdin();
let p = {};
try {
  p = JSON.parse(raw || '{}');
} catch {}

const ev = String(p.hook_event_name || 'SessionStart');
const host =
  p.conversation_id || ev === 'sessionStart' ? 'cursor' : p.hook_event_name === 'SessionStart' ? 'claude' : 'unknown';

try {
  const state = loadState();
  const { context, pending } = buildContext(state);
  heartbeat({ hook: ev, host, session: p.session_id || p.conversation_id || '', ok: true, injected: context.length, pending });
  if (!context) process.exit(0);

  if (host === 'cursor') {
    // Cursor：additional_context 进入初始系统上下文
    process.stdout.write(JSON.stringify({ additional_context: context }));
  } else {
    // Claude Code / WorkBuddy：hookSpecificOutput.additionalContext
    process.stdout.write(
      JSON.stringify({
        continue: true,
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: context },
      })
    );
  }
} catch (err) {
  heartbeat({ hook: ev, host, ok: false, reason: String(err && err.message) });
}

process.exit(0);
