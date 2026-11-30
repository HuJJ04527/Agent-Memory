import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// 所有记忆集中存放，不散落在各工作区：用户偏好与具体项目目录无关。
export const MEM_HOME =
  process.env.AGENT_MEMORY_HOME || path.join(os.homedir(), '.workbuddy', 'memory-agent');

export const DIRS = {
  root: MEM_HOME,
  windows: path.join(MEM_HOME, 'windows'),
  state: path.join(MEM_HOME, 'state'),
  logs: path.join(MEM_HOME, 'logs'),
};

export const FILES = {
  memory: path.join(MEM_HOME, 'MEMORY.md'),
  index: path.join(DIRS.state, 'index.json'),
  heartbeat: path.join(MEM_HOME, 'heartbeat.json'),
  lock: path.join(DIRS.state, '.lock'),
};

export function ensureDirs() {
  for (const d of [DIRS.root, DIRS.windows, DIRS.state, DIRS.logs]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

// Windows 文件名安全化：非法字符、保留名、长度、尾部点号
export function safeSlug(title, fallback = '未命名对话') {
  let s = String(title || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.\s]+$/g, '')
    .slice(0, 40)
    .trim();
  if (!s) s = fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `_${s}`;
  return s;
}

export function nowIso(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export function stamp(ts) {
  const d = ts ? new Date(ts) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}
