#!/usr/bin/env node
// Agent Memory MCP Server（stdio）：跨宿主的通用接入层
// 任何支持 MCP 的 Agent（Claude Code / Cursor / Cline / Windsurf / Continue / Codex / Gemini CLI / WorkBuddy）
// 都能通过这 5 个工具读写同一套本地 Markdown 记忆。
// 工具实现放在 core/tools.mjs，与 DeepSeek Harness 插件共用。
import { createInterface } from 'node:readline';
import { TOOL_SPECS, callTool } from './core/tools.mjs';

const SERVER = { name: 'agent-memory', version: '0.3.0' };
const PROTOCOL = '2024-11-05';

const TOOLS = TOOL_SPECS.map((t) => ({
  name: t.name,
  description: t.description,
  inputSchema: t.inputSchema,
}));

function text(s) {
  return { content: [{ type: 'text', text: s }] };
}

// 宿主关掉管道时不要抛未捕获异常（EPIPE），静默退出即可
process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
});

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
}
function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`);
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try {
    msg = JSON.parse(s);
  } catch {
    return;
  }
  const { id, method, params } = msg;
  if (method && method.startsWith('notifications/')) return;

  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: PROTOCOL,
      capabilities: { tools: {} },
      serverInfo: SERVER,
    });
  }
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    try {
      const { name, arguments: args } = params || {};
      return reply(id, text(callTool(name, args || {}, { host: 'mcp' })));
    } catch (err) {
      return replyError(id, -32603, String(err && err.message));
    }
  }
  if (id !== undefined) replyError(id, -32601, `不支持的方法：${method}`);
});

rl.on('close', () => process.exit(0));
