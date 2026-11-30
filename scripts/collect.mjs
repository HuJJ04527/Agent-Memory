#!/usr/bin/env node
// Stop Hook（WorkBuddy / Claude Code）：把本轮内容确定性追加到当前窗口的 memory 文件
import { parseTranscript } from './lib/transcript.mjs';
import { ingest, heartbeat } from './core/ingest.mjs';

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

if ((input.hook_event_name || 'Stop') !== 'Stop' || input.stop_hook_active) process.exit(0);
if (!input.session_id || !input.transcript_path) {
  heartbeat({ hook: 'Stop', host: 'workbuddy', ok: false, reason: 'missing session_id/transcript_path' });
  process.exit(0);
}

try {
  const parsed = parseTranscript(input.transcript_path);
  if (!parsed.exists) {
    heartbeat({ hook: 'Stop', host: 'workbuddy', ok: false, reason: 'transcript not found' });
    process.exit(0);
  }
  const result = ingest({
    host: 'workbuddy',
    sid: input.session_id,
    title: parsed.title,
    messages: parsed.messages,
  });
  heartbeat({ hook: 'Stop', host: 'workbuddy', session: input.session_id, ...result });
} catch (err) {
  heartbeat({ hook: 'Stop', host: 'workbuddy', ok: false, reason: String(err && err.message) });
}

process.exit(0);
