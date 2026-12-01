#!/usr/bin/env node
// 通用「一轮结束」适配器：自动识别宿主，规范化后交给 core/ingest
// 支持：WorkBuddy / Claude Code（Stop + transcript）、Cursor（stop / afterAgentResponse 缓冲）、
//       Gemini CLI（AfterAgent 直接给 prompt 与 prompt_response）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseTranscript } from '../lib/transcript.mjs';
import { ingest, heartbeat } from '../core/ingest.mjs';
import { DIRS, ensureDirs, nowIso } from '../lib/paths.mjs';

const BUFFER = path.join(DIRS.root, 'state', 'buffers');
const RAW_DIR = path.join(DIRS.logs, 'raw');
// 会话记录根目录：可覆盖，便于测试与其他宿主接入
const PROJECTS_ROOT = process.env.AGENT_MEMORY_PROJECTS || path.join(os.homedir(), '.workbuddy', 'projects');

// 追加式执行日志：heartbeat 只保留最后一次，排查历史会丢
function hookLog(entry) {
  try {
    ensureDirs();
    fs.appendFileSync(path.join(DIRS.logs, 'hooks.log'), `${JSON.stringify({ at: nowIso(), ...entry })}\n`);
  } catch {}
}

// 原样保留一次输入，用于确认各宿主到底传了什么（只留最近 20 份）
function dumpRaw(raw, meta) {
  try {
    fs.mkdirSync(RAW_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(RAW_DIR, `hook-${Date.now()}.json`),
      JSON.stringify({ raw: String(raw).slice(0, 4000), ...meta }, null, 2),
      'utf8'
    );
    const old = fs.readdirSync(RAW_DIR).sort();
    while (old.length > 20) fs.rmSync(path.join(RAW_DIR, old.shift()), { force: true });
  } catch {}
}

// WorkBuddy 不通过 stdin 传参，而是把会话标识放进环境变量
function sessionFromEnv() {
  return String(process.env.CLAUDE_SESSION_ID || process.env.CODEBUDDY_SESSION_ID || '').trim();
}

// 用会话 ID 直接定位记录文件，比「猜最新文件」确定得多
function findTranscriptBySid(sid) {
  if (!sid) return null;
  const root = PROJECTS_ROOT;
  try {
    for (const proj of fs.readdirSync(root)) {
      const fp = path.join(root, proj, `${sid}.jsonl`);
      if (fs.existsSync(fp)) return { path: fp, sid };
    }
  } catch {}
  return null;
}

// 部分宿主不通过 stdin 传 transcript_path：退化为扫描最近写入的会话记录。
// Stop 触发的一刻，当前会话文件必然是最新写入的那个。
function discoverTranscript(maxAgeMin = 30) {
  const root = PROJECTS_ROOT;
  const cutoff = Date.now() - maxAgeMin * 60 * 1000;
  let best = null;
  let projects = [];
  try {
    projects = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const proj of projects) {
    const dir = path.join(root, proj);
    let files = [];
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      files = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const fp = path.join(dir, f);
      let st;
      try {
        st = fs.statSync(fp);
      } catch {
        continue;
      }
      if (st.mtimeMs < cutoff) continue;
      if (!best || st.mtimeMs > best.mtime) best = { path: fp, mtime: st.mtimeMs, sid: f.replace(/\.jsonl$/, '') };
    }
  }
  return best;
}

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

// 宿主可能不把 transcript_path 放进 stdin：先按环境变量会话 ID 定位，再兜底扫描
let discovered = false;
if (!p.transcript_path) {
  const envSid = sessionFromEnv();
  p.session_id = p.session_id || envSid;
  const found = findTranscriptBySid(envSid) || discoverTranscript();
  if (found) {
    p.transcript_path = found.path;
    p.session_id = p.session_id || found.sid;
    discovered = true;
  }
}
dumpRaw(raw, {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  keys: Object.keys(p),
  discovered,
  // 只记变量名，值可能含凭据
  envKeys: Object.keys(process.env).filter((k) => /SESSION|TRANSCRIPT|PROJECT|CODEBUDDY|CLAUDE|WORKBUDDY/i.test(k)),
});
hookLog({ hook: 'turn-end', received: Object.keys(JSON.parse(raw || '{}')), discovered, file: p.transcript_path || null });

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
    hookLog({ hook: 'Stop', ok: false, reason: 'missing session_id/transcript_path', keys: Object.keys(p) });
    heartbeat({ hook: 'turn-end', host, ok: false, reason: 'missing session_id/transcript_path' });
    out({});
  }
  const parsed = parseTranscript(p.transcript_path);
  const r = parsed.exists
    ? ingest({ host, sid: p.session_id, title: parsed.title, messages: parsed.messages })
    : { ok: false, reason: 'transcript not found' };
  hookLog({ hook: 'Stop', host, session: p.session_id, ok: !!r.ok, newTurns: r.newTurns ?? 0, reason: r.reason });
  heartbeat({ hook: 'Stop', host, session: p.session_id, ...r });
  out({});
} catch (err) {
  heartbeat({ hook: ev || 'turn-end', host, ok: false, reason: String(err && err.message) });
  out({});
}
