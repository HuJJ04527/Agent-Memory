#!/usr/bin/env node
// 自检：确认 Hook 是否真的被触发过（Hook 失败是静默的，必须靠心跳证明）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DIRS, FILES, MEM_HOME } from './lib/paths.mjs';
import { loadState } from './lib/store.mjs';

const HOME = os.homedir();
const lines = [];
const ok = (m) => lines.push(`[ok]   ${m}`);
const warn = (m) => lines.push(`[warn] ${m}`);
const bad = (m) => lines.push(`[fail] ${m}`);

lines.push(`记忆目录: ${MEM_HOME}`);

for (const d of [DIRS.root, DIRS.windows, DIRS.state]) {
  if (fs.existsSync(d)) ok(`目录存在 ${d}`);
  else bad(`目录缺失 ${d}（尚未触发过 Hook）`);
}

if (fs.existsSync(FILES.heartbeat)) {
  const hb = JSON.parse(fs.readFileSync(FILES.heartbeat, 'utf8'));
  const age = Math.round((Date.now() - new Date(hb.at).getTime()) / 1000);
  const tag = age < 300 ? ok : warn;
  tag(`最近一次 Hook：${hb.hook || '?'} · ${hb.host || '?'} · ${age}s 前 · ${hb.ok ? '成功' : `失败(${hb.reason || ''})`}`);
} else {
  bad('没有心跳文件：Hook 从未被触发（配置未生效或未重启客户端）');
}

// 执行流水：heartbeat 只保留最后一次，历史看这里
const hooksLog = path.join(DIRS.logs, 'hooks.log');
if (fs.existsSync(hooksLog)) {
  const rows = fs
    .readFileSync(hooksLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .slice(-6)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  if (rows.length) {
    const stops = rows.filter((r) => r.hook === 'Stop' && r.ok === true).length;
    ok(`Hook 流水 ${rows.length} 条（其中 Stop 成功 ${stops} 条）`);
    for (const r of rows.slice(-3)) {
      const t = String(r.at || '').slice(11, 19);
      const detail = r.hook === 'Stop' ? `新增 ${r.newTurns ?? 0} 轮${r.discovered ? ' · 自动发现会话' : ''}` : `收到字段 ${(r.received || []).join(',') || '无'}`;
      lines.push(`       ${t} ${r.hook || '?'} ${r.ok === false ? `失败(${r.reason || ''})` : '成功'} · ${detail}`);
    }
  }
} else {
  warn('尚无执行流水（hooks.log 会在第一次触发后生成）');
}

const state = loadState();
const cands = Object.values(state.candidates);
const byHost = {};
for (const s of Object.values(state.sessions)) byHost[s.host || 'unknown'] = (byHost[s.host || 'unknown'] || 0) + 1;
ok(`已记录窗口 ${Object.keys(state.sessions).length} 个${Object.keys(byHost).length ? `（${Object.entries(byHost).map(([h, n]) => `${h} ${n}`).join('，')}）` : ''}`);
ok(`候选记忆 ${cands.length} 条（待确认 ${cands.filter((c) => c.status === 'pending').length}）`);

const files = fs.existsSync(DIRS.windows) ? fs.readdirSync(DIRS.windows).filter((f) => f.endsWith('.md')) : [];
ok(`窗口文件 ${files.length} 个`);
if (fs.existsSync(FILES.memory)) ok(`全局记忆 MEMORY.md 存在（${fs.statSync(FILES.memory).size} 字节）`);
else warn('全局记忆 MEMORY.md 尚未创建（还没有整合过任何碎片）');

const HOSTS = [
  ['WorkBuddy', path.join(HOME, '.workbuddy', 'settings.json')],
  ['Claude Code', path.join(HOME, '.claude', 'settings.json')],
  ['Cursor', path.join(HOME, '.cursor', 'hooks.json')],
  ['Gemini CLI', path.join(HOME, '.gemini', 'settings.json')],
];
let registered = 0;
for (const [name, file] of HOSTS) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (raw.includes('turn-end.mjs') || raw.includes('collect.mjs')) {
      ok(`${name} 已注册 hooks`);
      registered += 1;
    }
  } catch {}
}

// WorkBuddy 插件市场：只有走「插件」页安装后，hooks 才会由宿主加载
const WB_MARKET = path.join(HOME, '.workbuddy', 'plugins', 'marketplaces', 'agent-memory-local');
if (fs.existsSync(WB_MARKET)) {
  ok(`WorkBuddy 本地插件市场已就绪 → ${WB_MARKET}`);
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(HOME, '.workbuddy', 'plugins', 'installed_plugins.json'), 'utf8'));
    if (Object.keys(reg.plugins || {}).some((k) => k.startsWith('agent-memory@'))) ok('WorkBuddy 已安装 agent-memory 插件');
    else warn('WorkBuddy 插件尚未安装：插件页 → + → 填入上面的本地市场目录 → 安装 agent-memory');
  } catch {}
} else {
  warn('WorkBuddy 本地插件市场未生成（node scripts/install.mjs --host workbuddy）');
}

// DeepSeek Harness：cordis 插件 + profile patch
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const dshProfile = path.join(DSH_HOME, 'profiles', 'desktop');
const dshPlugin = path.join(dshProfile, 'agent-memory', 'index.js');
const dshPatch = path.join(dshProfile, 'cordis.patch.yml');
let dshInstalled = false;
try {
  dshInstalled = fs.existsSync(dshPlugin) && fs.readFileSync(dshPatch, 'utf8').includes('agent-memory');
} catch {}
if (dshInstalled) ok('DeepSeek Harness 已部署插件并写入 cordis.patch.yml（重启 Harness 生效）');
else if (fs.existsSync(path.join(DSH_HOME, 'profiles')))
  warn('DeepSeek Harness 未安装（node scripts/install.mjs --host deepseek）');

if (!registered && !dshInstalled) warn('没有任何宿主注册 hooks（若只走 MCP 接入，可忽略）');

const MCPS = [
  ['WorkBuddy', path.join(HOME, '.workbuddy', 'mcp.json')],
  ['Cursor', path.join(HOME, '.cursor', 'mcp.json')],
  ['Gemini CLI', path.join(HOME, '.gemini', 'settings.json')],
];
const mcpOn = MCPS.filter(([, f]) => {
  try {
    return fs.readFileSync(f, 'utf8').includes('agent-memory');
  } catch {
    return false;
  }
}).map(([n]) => n);
ok(`MCP 接入：${mcpOn.length ? mcpOn.join('，') : '未配置（无 Hook 的客户端需要它）'}`);

process.stdout.write(lines.join('\n') + '\n');
