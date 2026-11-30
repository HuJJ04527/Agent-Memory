#!/usr/bin/env node
// SessionStart Hook：把已确认的全局记忆注入上下文，只注入摘要，不注入原始流水
import { loadState, memoryDigest, writeHeartbeat } from './lib/store.mjs';

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (buf += c));
    process.stdin.on('end', () => resolve(buf));
    setTimeout(() => resolve(buf), 3000).unref?.();
  });
}

const raw = await readStdin();
let input = {};
try {
  input = JSON.parse(raw || '{}');
} catch {}

const sid = input.session_id || '';

try {
  const state = loadState();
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
        '仅在用户提到「记忆 / 整合 / 你记得」等话题时提醒一句，不要主动打断当前任务。'
    );
  }

  const additionalContext = parts.join('\n\n');
  writeHeartbeat({
    hook: 'SessionStart',
    session: sid,
    ok: true,
    injected: additionalContext.length,
    pending,
  });

  if (additionalContext) {
    process.stdout.write(
      JSON.stringify({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext,
        },
      })
    );
  }
} catch (err) {
  writeHeartbeat({ hook: 'SessionStart', session: sid, ok: false, reason: String(err && err.message) });
}

process.exit(0);
