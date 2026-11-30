#!/usr/bin/env node
// 多宿主安装器
//   - WorkBuddy / Claude Code / Cursor / Gemini CLI：注册 settings.json 里的生命周期 hooks
//   - DeepSeek Harness (dsh)：把 cordis 插件部署进 profile，并写 cordis.patch.yml
// 用法：
//   node scripts/install.mjs --host workbuddy|claude|cursor|gemini|deepseek|all [--with-mcp] [--dry-run]
//   node scripts/install.mjs --uninstall --host all
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const posix = (p) => p.replace(/\\/g, '/');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const val = (f, d = '') => {
  const i = args.indexOf(f);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const uninstall = has('--uninstall');
const dryRun = has('--dry-run');
const withMcp = has('--with-mcp');
const hostArg = val('--host', 'all');
const hosts = hostArg === 'all' ? ['workbuddy', 'claude', 'cursor', 'gemini', 'deepseek'] : hostArg.split(',');

const cmd = (script) => `node "${posix(path.join(root, 'scripts', 'adapters', script))}"`;
const TURN_END = cmd('turn-end.mjs');
const SESSION_START = cmd('session-start.mjs');
const OUR_SCRIPTS = ['turn-end.mjs', 'session-start.mjs', 'collect.mjs', 'recall.mjs'];

const HOME = os.homedir();
const TARGETS = {
  workbuddy: { label: 'WorkBuddy', file: path.join(HOME, '.workbuddy', 'settings.json'), format: 'claude' },
  claude: { label: 'Claude Code', file: path.join(HOME, '.claude', 'settings.json'), format: 'claude' },
  cursor: { label: 'Cursor', file: path.join(HOME, '.cursor', 'hooks.json'), format: 'cursor' },
  gemini: { label: 'Gemini CLI', file: path.join(HOME, '.gemini', 'settings.json'), format: 'gemini' },
};

const EVENTS = {
  claude: {
    SessionStart: [{ type: 'command', command: SESSION_START, timeout: 20 }],
    Stop: [{ type: 'command', command: TURN_END, timeout: 30 }],
  },
  gemini: {
    SessionStart: [{ type: 'command', command: SESSION_START, timeout: 20000 }],
    AfterAgent: [{ type: 'command', command: TURN_END, timeout: 30000 }],
  },
  cursor: {
    sessionStart: [{ command: SESSION_START }],
    beforeSubmitPrompt: [{ command: TURN_END }],
    afterAgentResponse: [{ command: TURN_END }],
    stop: [{ command: TURN_END }],
    sessionEnd: [{ command: TURN_END }],
  },
};

const isOurs = (obj) => OUR_SCRIPTS.some((s) => JSON.stringify(obj).includes(s));

function readJson(file) {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, 'utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

function writeJson(file, data) {
  if (dryRun) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-${Date.now()}`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function applyHost(name) {
  const t = TARGETS[name];
  if (!t) return `未知宿主：${name}`;
  const doc = readJson(t.file);
  doc.hooks ||= {};
  const spec = EVENTS[t.format];

  // 先清掉本插件写入的旧条目，避免重复
  for (const ev of Object.keys(doc.hooks)) {
    doc.hooks[ev] = (doc.hooks[ev] || []).filter((g) => !isOurs(g));
    if (!doc.hooks[ev].length) delete doc.hooks[ev];
  }

  if (!uninstall) {
    for (const [ev, list] of Object.entries(spec)) {
      const groups =
        t.format === 'cursor'
          ? list.map((c) => ({ ...c }))
          : [{ hooks: list.map((c) => ({ ...c })) }];
      doc.hooks[ev] = [...(doc.hooks[ev] || []), ...groups];
    }
    if (t.format === 'gemini') {
      doc.hooksConfig = { ...(doc.hooksConfig || {}), enabled: true };
    }
  }

  writeJson(t.file, doc);
  return `${t.label}: ${uninstall ? '已移除' : '已注册'} → ${t.file}`;
}

// ---------- WorkBuddy：打成本地插件市场，交给「插件 → +」一键接入 ----------
// WorkBuddy 的 Hook 插件按 plugin.json 声明加载 hooks.json；本地市场目录结构为
// <root>/.codebuddy-plugin/marketplace.json + plugins/<name>/.codebuddy-plugin/plugin.json
const WB_MARKET_DIR = path.join(HOME, '.workbuddy', 'plugins', 'marketplaces', 'agent-memory-local');
const PLUGIN_FILES = ['.codebuddy-plugin', 'hooks', 'skills', 'scripts', 'README.md'];

function prepareWorkbuddyMarketplace() {
  if (dryRun) return `WorkBuddy: [dry-run] 将生成本地市场 ${WB_MARKET_DIR}`;
  if (uninstall) {
    fs.rmSync(WB_MARKET_DIR, { recursive: true, force: true });
    return `WorkBuddy: 已移除本地市场 ${WB_MARKET_DIR}`;
  }

  const pluginDir = path.join(WB_MARKET_DIR, 'plugins', PLUGIN_MANIFEST.name);
  fs.rmSync(WB_MARKET_DIR, { recursive: true, force: true });
  fs.mkdirSync(pluginDir, { recursive: true });
  for (const item of PLUGIN_FILES) {
    const src = path.join(root, item);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(pluginDir, item);
    if (fs.statSync(src).isDirectory()) copyDir(src, dst);
    else fs.copyFileSync(src, dst);
  }
  const marketMeta = path.join(WB_MARKET_DIR, '.codebuddy-plugin');
  fs.mkdirSync(marketMeta, { recursive: true });
  fs.writeFileSync(
    path.join(marketMeta, 'marketplace.json'),
    JSON.stringify(
      {
        name: 'agent-memory-local',
        description: 'Agent Memory 本地插件市场（由 scripts/install.mjs 生成）',
        owner: { name: PLUGIN_MANIFEST.author?.name || '' },
        metadata: { version: PLUGIN_MANIFEST.version || '0.0.0' },
        plugins: [
          {
            name: PLUGIN_MANIFEST.name,
            source: `./plugins/${PLUGIN_MANIFEST.name}`,
            description: PLUGIN_MANIFEST.description,
            version: PLUGIN_MANIFEST.version,
            category: PLUGIN_MANIFEST.category,
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );
  return `WorkBuddy: 已生成本地插件市场 → ${WB_MARKET_DIR}\n          接下去在 WorkBuddy「插件 → +」里填这个目录，安装 agent-memory 后重启`;
}

// ---------- DeepSeek Harness（dsh）----------
// dsh 的扩展面不是 settings.json hooks，而是 profile 里的 cordis 插件：
// profile 目录 = $DSH_HOME/profiles/<name>，用户可写的补丁层是 cordis.patch.yml。
const DSH_HOME = process.env.DSH_HOME || path.join(HOME, '.dsh');
const DSH_PROFILE = val('--profile', 'desktop');
const dshProfileDir = path.join(DSH_HOME, 'profiles', DSH_PROFILE);
const dshPatchFile = path.join(dshProfileDir, 'cordis.patch.yml');
const DSH_PLUGIN_DIR = path.join(dshProfileDir, 'agent-memory');
const DSH_ENTRY =
  '- insert:\n' +
  '    - id: agent-memory\n' +
  '      name: ./agent-memory/index.js\n' +
  '      config:\n' +
  '        injectMemory: true\n' +
  '        capture: true\n' +
  '        tools: true\n';

const PLUGIN_MANIFEST = JSON.parse(
  fs.readFileSync(path.join(root, '.codebuddy-plugin', 'plugin.json'), 'utf8')
);

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) copyDir(src, dst);
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
}

// 按顶层列表项切块，丢掉包含 id: agent-memory 的整块（兼容 insert 与旧的直写条目）
function stripDshEntry(text) {
  const lines = text.split('\n');
  const blocks = [];
  let current = [];
  for (const line of lines) {
    if (/^- /.test(line) && current.length) {
      blocks.push(current);
      current = [];
    }
    current.push(line);
  }
  if (current.length) blocks.push(current);
  const kept = blocks.filter((b) => !/\bid:\s*agent-memory\b/.test(b.join('\n')));
  return kept
    .map((b) => b.join('\n'))
    .join('\n')
    .replace(/\n{3,}$/g, '\n\n');
}

function installDeepseek() {
  const label = 'DeepSeek Harness';
  if (!fs.existsSync(dshProfileDir)) {
    return `${label}: 跳过（未找到 profile 目录 ${dshProfileDir}，可用 --profile 指定）`;
  }
  if (dryRun) {
    const op = uninstall ? '移除' : '写入';
    return `${label}: [dry-run] 将${op} ${DSH_PLUGIN_DIR} 与 ${dshPatchFile}`;
  }

  if (uninstall) {
    fs.rmSync(DSH_PLUGIN_DIR, { recursive: true, force: true });
    if (fs.existsSync(dshPatchFile)) {
      fs.copyFileSync(dshPatchFile, `${dshPatchFile}.bak-${Date.now()}`);
      fs.writeFileSync(dshPatchFile, stripDshEntry(fs.readFileSync(dshPatchFile, 'utf8')), 'utf8');
    }
    return `${label}: 已移除插件与补丁条目（重启后生效）`;
  }

  // 1) 部署插件：把 scripts/ 整套拷进 profile，仓库挪位置也不影响已装好的宿主
  fs.rmSync(DSH_PLUGIN_DIR, { recursive: true, force: true });
  fs.mkdirSync(DSH_PLUGIN_DIR, { recursive: true });
  copyDir(path.join(root, 'scripts'), path.join(DSH_PLUGIN_DIR, 'scripts'));
  fs.writeFileSync(
    path.join(DSH_PLUGIN_DIR, 'index.js'),
    "export * from './scripts/adapters/dsh-plugin.mjs';\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(DSH_PLUGIN_DIR, 'package.json'),
    JSON.stringify(
      {
        name: 'dsh-plugin-agent-memory',
        version: PLUGIN_MANIFEST.version || '0.0.0',
        private: true,
        type: 'module',
        main: 'index.js',
        description: PLUGIN_MANIFEST.description,
      },
      null,
      2
    ),
    'utf8'
  );
  fs.writeFileSync(
    path.join(DSH_PLUGIN_DIR, 'INSTALL.json'),
    JSON.stringify({ source: root, installedAt: new Date().toISOString() }, null, 2),
    'utf8'
  );

  // 2) 写补丁层：先移除旧条目再追加，保证幂等
  if (fs.existsSync(dshPatchFile)) {
    fs.copyFileSync(dshPatchFile, `${dshPatchFile}.bak-${Date.now()}`);
  }
  const base = fs.existsSync(dshPatchFile) ? stripDshEntry(fs.readFileSync(dshPatchFile, 'utf8')) : '';
  const head = base.trim() ? `${base.trimEnd()}\n\n` : '';
  fs.writeFileSync(dshPatchFile, `${head}${DSH_ENTRY}`, 'utf8');

  return `${label}: 已部署 → ${DSH_PLUGIN_DIR}\n          补丁 → ${dshPatchFile}（重启 Harness 后生效）`;
}

const log = [];
for (const h of hosts) {
  if (h === 'deepseek') {
    log.push(installDeepseek());
    continue;
  }
  log.push(applyHost(h));
  if (h === 'workbuddy') log.push(prepareWorkbuddyMarketplace());
}

if (withMcp) {
  const server = { command: 'node', args: [posix(path.join(root, 'scripts', 'mcp-server.mjs'))] };
  const mcpTargets = {
    workbuddy: path.join(HOME, '.workbuddy', 'mcp.json'),
    cursor: path.join(HOME, '.cursor', 'mcp.json'),
    gemini: path.join(HOME, '.gemini', 'settings.json'),
  };
  if (hosts.includes('workbuddy')) {
    const doc = readJson(mcpTargets.workbuddy);
    doc.mcpServers = { ...(doc.mcpServers || {}), 'agent-memory': server };
    writeJson(mcpTargets.workbuddy, doc);
    log.push(`WorkBuddy MCP: 已写入 → ${mcpTargets.workbuddy}（需在连接器管理里信任一次）`);
  }
  if (hosts.includes('cursor')) {
    const doc = readJson(mcpTargets.cursor);
    doc.mcpServers = { ...(doc.mcpServers || {}), 'agent-memory': server };
    writeJson(mcpTargets.cursor, doc);
    log.push(`Cursor MCP: 已写入 → ${mcpTargets.cursor}`);
  }
  if (hosts.includes('gemini')) {
    const doc = readJson(mcpTargets.gemini);
    doc.mcpServers = { ...(doc.mcpServers || {}), 'agent-memory': server };
    writeJson(mcpTargets.gemini, doc);
    log.push(`Gemini MCP: 已写入 → ${mcpTargets.gemini}`);
  }
  if (hosts.includes('claude')) {
    log.push(`Claude Code MCP: 手动执行 → claude mcp add agent-memory -- node "${posix(server.args[0])}"`);
  }
}

process.stdout.write(
  [
    ...log,
    dryRun ? '\n[dry-run] 未写入任何文件' : '',
    uninstall ? '' : '\n注意：hooks 需重启对应客户端（或新开会话）后生效。',
    uninstall ? '' : 'MCP 接入对 Cline / Windsurf / Continue 同样可用，配置为同一条 stdio 命令。',
  ]
    .filter(Boolean)
    .join('\n') + '\n'
);
