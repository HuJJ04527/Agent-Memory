#!/usr/bin/env node
// 通用「一轮结束」适配器：自动识别宿主，规范化后交给 core/ingest
// 支持：WorkBuddy / Claude Code（Stop + transcript）、Cursor（stop / afterAgentResponse 缓冲）、
//       Gemini CLI（AfterAgent 直接给 prompt 与 prompt_response）
import fs from 'node:fs';
import path from 'node:path';
import { parseTranscript } from '../lib/transcript.mjs';
import { ingest, heartbeat } from '../core/ingest.mjs';
import { DIRS, ensureDirs } from '../lib/paths.mjs';

const BUFFER = path.join(DIRS.root, 'state', 'buffers');

function readStdin() {
  return new Promise((resolve) => {
    let buf = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (buf += c));
    process.stdin.on('end', () => resolve(buf));
    setTimeout(() => resolve(buf), 3000).unref?.();
  });
}

function readBuffer(key) {
  const f = path.join(BUFFER, `${key}.json`);
  if (!fs.existsSync(f)) return {};
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return {};
  }
}

function writeBuffer(key, data) {
  ensureDirs();
  fs.mkdirSync(BUFFER, { recursive: true });
  fs.writeFileSync(path.join(BUFFER, `${key}.json`), JSON.stringify(data), 'utf8');
}

function clearBuffer(key) {
  try {
    fs.rmSync(path.join(BUFFER, `${key}.json`));
  } catch {}
}

// 宿主识别：字段名差异是最稳的判据
export function detectHost(p) {
  const ev = String(p.hook_event_name || '');
  if (p.prompt !== undefined && p.prompt_response !== undefined) return 'gemini';
  if (ev === 'AfterAgent') return 'gemini';
  if (p.conversation_id || p.generation_id) return 'cursor';
  if (['beforeSubmitPrompt', 'afterAgentResponse', 'stop', 'sessionStart', 'sessionEnd'].includes(ev))
    return 'cursor';
  if (ev === 'Stop' || p.transcript_path) {
    const tp = String(p.transcript_path || '');
    if (tp.includes('.workbuddy')) return 'workbuddy';
    return 'claude';
  }
  return 'unknown';
}

function out(obj) {
  if (obj && Object.keys(obj).length) process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

const raw = await readStdin();
let p = {};
try {
  p = JSON.parse(raw || '{}');
} catch {}

const host = detectHost(p);
const ev = String(p.hook_event_name || '');
const now = Date.now();

try {
  if (host === 'gemini') {
    if (ev !== 'AfterAgent') out({ continue: true });
    const messages = [
      { role: 'user', text: String(p.prompt || ''), ts: now },
      { role: 'assistant', text: String(p.prompt_response || ''), ts: now },
    ].filter((m) => m.text.trim());
    const r = ingest({ host, sid: p.session_id, messages });
    heartbeat({ hook: 'AfterAgent', host, session: p.session_id, ...r });
    out({ continue: true });
  }

  if (host === 'cursor') {
    const sid = p.conversation_id || p.session_id;
    if (!sid) out({});
    if (ev === 'beforeSubmitPrompt') {
      writeBuffer(sid, { prompt: String(p.prompt || ''), ts: now });
      out({ continue: true });
    }
    if (ev === 'afterAgentResponse') {
      writeBuffer(sid, { ...readBuffer(sid), response: String(p.text || ''), ts: now });
      out({});
    }
    if (ev === 'stop' || ev === 'sessionEnd') {
      const b = readBuffer(sid);
      const messages = [
        { role: 'user', text: b.prompt || '', ts: b.ts || now },
        { role: 'assistant', text: b.response || '', ts: b.ts || now },
      ].filter((m) => m.text.trim());
      const r = messages.length
        ? ingest({ host, sid, messages })
        : { ok: false, reason: 'empty buffer' };
      heartbeat({ hook: ev, host, session: sid, ...r });
      clearBuffer(sid);
      out({});
    }
    out({});
  }

  // claude / workbuddy：都是 Stop + transcript_path
  if (p.stop_hook_active) out({});
  if (!p.session_id || !p.transcript_path) {
    heartbeat({ hook: 'turn-end', host, ok: false, reason: 'missing session_id/transcript_path' });
    out({});
  }
  const parsed = parseTranscript(p.transcript_path);
  const r = parsed.exists
    ? ingest({ host, sid: p.session_id, title: parsed.title, messages: parsed.messages })
    : { ok: false, reason: 'transcript not found' };
  heartbeat({ hook: 'Stop', host, session: p.session_id, ...r });
  out({});
} catch (err) {
  heartbeat({ hook: ev || 'turn-end', host, ok: false, reason: String(err && err.message) });
  out({});
}
