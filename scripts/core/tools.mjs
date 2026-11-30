// 宿主无关的工具层：MCP server、DeepSeek Harness 插件、未来的其他接入都调用这里，
// 避免同一套记忆操作被实现两遍后行为漂移。
import fs from 'node:fs';
import path from 'node:path';
import { DIRS, FILES, stamp } from '../lib/paths.mjs';
import { loadState, saveState, integrateCandidates, ensureMemoryFile, memoryDigest } from '../lib/store.mjs';
import { ingest } from './ingest.mjs';

// 参数用 JSON Schema 描述：MCP 直接当 inputSchema 用，dsh 工具注册也吃 JSON Schema。
export const TOOL_SPECS = [
  {
    name: 'memory_recall',
    description:
      '读取用户已确认的长期记忆（画像 / 长期要求 / 偏好 / 关键决策）。开始一个新任务前调用，避免重复询问用户已确认过的偏好。',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'number', description: '返回字数上限，默认 1200' } },
    },
  },
  {
    name: 'memory_capture',
    description:
      '把一轮对话写入当前会话的窗口记忆，并自动抽取候选记忆条目。每轮回复结束后调用；重复调用同一内容不会重复写入。',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: '会话唯一标识；缺省时按当天日期归档' },
        title: { type: 'string', description: '会话名称，用于生成文件名' },
        messages: {
          type: 'array',
          description: '本轮消息，按时间顺序',
          items: {
            type: 'object',
            properties: {
              role: { type: 'string', enum: ['user', 'assistant'] },
              text: { type: 'string' },
            },
            required: ['role', 'text'],
          },
        },
      },
      required: ['messages'],
    },
  },
  {
    name: 'memory_pending',
    description: '列出等待用户确认的候选记忆。只读，不会写入任何内容。',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['pending', 'integrated', 'dropped', 'all'] } },
    },
  },
  {
    name: 'memory_integrate',
    description:
      '把用户明确选中的候选记忆写入全局长期记忆。必须先向用户展示候选并拿到编号，禁止自动调用。',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '候选编号，如 ["C-0001","C-0003"]' },
        note: { type: 'string' },
      },
      required: ['ids'],
    },
  },
  {
    name: 'memory_search',
    description: '在历史窗口记忆与全局记忆中检索关键词，返回命中片段与所在文件。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        scope: { type: 'string', enum: ['all', 'memory', 'windows'] },
        limit: { type: 'number' },
      },
      required: ['query'],
    },
  },
];

function searchText(query, scope = 'all', limit = 10) {
  const q = String(query || '').toLowerCase();
  if (!q) return '请提供检索关键词。';
  const hits = [];
  const pushFrom = (file, label) => {
    const body = fs.readFileSync(file, 'utf8');
    const lines = body.split('\n');
    lines.forEach((line, i) => {
      if (!line.toLowerCase().includes(q)) return;
      const ctx = lines.slice(Math.max(0, i - 1), i + 2).join(' ').trim();
      hits.push(`[${label}] ${path.basename(file)}\n  ${ctx.slice(0, 220)}`);
    });
  };
  if (scope !== 'windows' && fs.existsSync(FILES.memory)) pushFrom(FILES.memory, '全局');
  if (scope !== 'memory' && fs.existsSync(DIRS.windows)) {
    for (const f of fs.readdirSync(DIRS.windows).filter((x) => x.endsWith('.md'))) {
      pushFrom(path.join(DIRS.windows, f), '窗口');
    }
  }
  if (!hits.length) return `未命中「${query}」。`;
  return `命中 ${hits.length} 处（最多显示 ${limit}）：\n\n${hits.slice(0, limit).join('\n\n')}`;
}

/**
 * 执行一个记忆工具，返回纯文本结果。
 * @param {string} name 工具名
 * @param {object} args 已校验的参数
 * @param {{ host?: string }} [options] 调用来源，写窗口文件时记录下来
 */
export function callTool(name, args = {}, options = {}) {
  const host = options.host || 'unknown';
  const state = loadState();
  switch (name) {
    case 'memory_recall': {
      const d = memoryDigest(args.limit || 1200);
      const pending = Object.values(state.candidates).filter((c) => c.status === 'pending').length;
      return (d || '（尚无已确认的长期记忆）') + (pending ? `\n\n待确认候选：${pending} 条` : '');
    }
    case 'memory_capture': {
      const msgs = (args.messages || []).map((m) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        text: String(m.text || ''),
        ts: m.ts || Date.now(),
      }));
      const sid = args.session_id || `mcp-${new Date().toISOString().slice(0, 10)}`;
      const r = ingest({ host, sid, title: args.title, messages: msgs });
      return r.ok
        ? `已写入 ${r.newTurns} 条消息到 ${r.file}\n新增候选 ${r.candidates} 条，待确认 ${r.pending} 条。`
        : `写入失败：${r.reason}`;
    }
    case 'memory_pending': {
      const want = args.status || 'pending';
      let list = Object.values(state.candidates);
      if (want !== 'all') list = list.filter((c) => c.status === want);
      if (!list.length) return '没有符合条件的候选记忆。';
      return list
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((c) => `${c.id} [${c.type}] ${stamp(new Date(c.ts))} ${c.status} — ${c.text}`)
        .join('\n');
    }
    case 'memory_integrate': {
      ensureMemoryFile();
      const ids = (args.ids || []).map((s) => String(s).trim().toUpperCase());
      const done = integrateCandidates(state, ids, { note: args.note });
      saveState(state);
      if (!done.length) return '没有匹配到可整合的候选编号，未写入任何内容。';
      return `已整合 ${done.length} 条到全局记忆：${done.join(', ')}`;
    }
    case 'memory_search':
      return searchText(args.query, args.scope, args.limit || 10);
    default:
      throw new Error(`未知工具：${name}`);
  }
}

/** 待确认候选数量（注入提示词时用）。 */
export function pendingCount(state = loadState()) {
  return Object.values(state.candidates).filter((c) => c.status === 'pending').length;
}
