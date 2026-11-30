// DeepSeek Harness 插件入口（cordis 插件）
//
// dsh 没有 CodeBuddy 那套 settings.json hooks，它的扩展面是 cordis 插件：
//   - ctx.systemPrompt.section()  每轮组装提示词时注入已确认的长期记忆
//   - ctx.tools.register()        注册 memory_* 工具
//   - ctx.on('session/event')     监听 turn/end，把本轮对话落进窗口记忆
//
// 这里只做「宿主字段 → 统一消息格式」的翻译，落盘一律走 core/ingest + lib/store。
// 插件内不 import 任何 @deepseek-ai/* 包：第三方插件装在 profile 目录下，
// 那些包只在宿主进程的 asar 里可解析，静态 import 会直接加载失败。
import { cleanText } from '../lib/transcript.mjs';
import { ingest, heartbeat } from '../core/ingest.mjs';
import { loadState, memoryDigest, ensureMemoryFile } from '../lib/store.mjs';
import { TOOL_SPECS, callTool } from '../core/tools.mjs';

export const name = 'agent-memory';
/** 需要宿主提供的服务；缺一个就不挂载，避免半残状态。 */
export const inject = ['tools', 'systemPrompt'];

const SECTION_ORDER = 10300; // 落在第一方指导与 persona 后缀之后
const TEXT_BLOCK_TYPES = new Set(['text', 'input_text', 'output_text']);

function blocksToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && TEXT_BLOCK_TYPES.has(b.type))
    .map((b) => b.text || '')
    .join('\n');
}

function messageText(data) {
  return cleanText(blocksToText(data && data.content));
}

/** dsh 的 session id 形如 session-<uuid>，去掉前缀后前 8 位才有区分度。 */
function shortSid(session) {
  return String(session.id || '').replace(/^session-/, '') || 'unknown';
}

function renderMemorySection(options) {
  const parts = [];
  let digest = '';
  try {
    ensureMemoryFile();
    digest = memoryDigest(options.limit || 1200);
  } catch {}
  if (digest) {
    parts.push(
      '## 用户长期记忆（本地，已由用户确认）',
      '',
      '以下是用户确认整合过的长期记忆，默认遵循，不必复述；与本轮任务无关时忽略。',
      '',
      digest
    );
  }
  let pending = 0;
  try {
    pending = Object.values(loadState().candidates).filter((c) => c.status === 'pending').length;
  } catch {}
  parts.push(
    '',
    '## 记忆维护规则',
    '',
    '- 用户说「看看有哪些记忆 / 有什么要整合的」：调用 `memory_pending`，按类型分组列成表格，问要整合哪些编号。',
    '- 只有用户明确给出编号（或说「全都要」并复述确认后）才调用 `memory_integrate`；**禁止自动整合**。',
    '- 需要回忆历史细节时调用 `memory_search`；不要凭印象编造用户的过往。',
    pending > 0 ? `- 当前有 ${pending} 条候选记忆待确认，仅在用户提到记忆相关话题时提一句。` : ''
  );
  return parts.filter((p) => p !== '').join('\n');
}

/** 把一段会话里尚未落盘的消息写进窗口记忆。 */
function captureSession(session, cursor, logger) {
  const sid = shortSid(session);
  const from = cursor.seq || 0;
  const to = typeof session.seq === 'number' ? session.seq : 0;
  if (to <= from) return { ok: true, newTurns: 0 };

  const events = session.snapshotEvents(from, to);
  const messages = [];
  for (const event of events) {
    if (event.type !== 'user/message' && event.type !== 'assistant/message') continue;
    const role = event.type === 'user/message' ? 'user' : 'assistant';
    const text = messageText(event.data);
    if (!text) continue;
    messages.push({ id: `${sid}:${event.seq}`, role, ts: event.time || Date.now(), text });
  }
  cursor.seq = to;
  if (!messages.length) return { ok: true, newTurns: 0 };

  // 只喂增量消息时，ingest 会把「本轮第一句」当标题，导致每轮都改名；
  // 这里把首轮用户发言定成兜底标题，等真实的 session/title 到了再跟随改名。
  if (!cursor.fallbackTitle) {
    const first = messages.find((m) => m.role === 'user');
    if (first) cursor.fallbackTitle = first.text;
  }

  return ingest({ host: 'deepseek-harness', sid, title: cursor.title || cursor.fallbackTitle || '', messages });
}

/**
 * @param {any} ctx cordis 上下文
 * @param {{ injectMemory?: boolean, capture?: boolean, limit?: number, tools?: boolean }} [config]
 */
export function apply(ctx, config = {}) {
  const options = {
    injectMemory: config.injectMemory !== false,
    capture: config.capture !== false,
    tools: config.tools !== false,
    limit: Number(config.limit) || 1200,
  };
  const log = (msg) => {
    try {
      ctx.logger?.('agent-memory')?.warn?.(msg);
    } catch {}
  };

  if (options.injectMemory) {
    ctx.systemPrompt.section({
      name: 'agent-memory',
      order: SECTION_ORDER,
      text: () => renderMemorySection(options),
    });
  }

  if (options.tools) {
    for (const spec of TOOL_SPECS) {
      ctx.tools.register({
        name: spec.name,
        description: spec.description,
        parameters: spec.inputSchema,
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: String(value ?? '') }],
        },
        async execute(args) {
          try {
            return callTool(spec.name, args || {}, { host: 'deepseek-harness' });
          } catch (err) {
            return `工具执行失败：${String(err && err.message)}`;
          }
        },
      });
    }
  }

  if (options.capture) {
    const cursors = new Map();
    ctx.on('session/event', (session, event) => {
      if (!session || !event) return;
      let cursor = cursors.get(session.id);
      if (!cursor) {
        cursor = { seq: 0, title: '' };
        cursors.set(session.id, cursor);
      }
      if (event.type === 'session/title') {
        cursor.title = String((event.data && event.data.title) || '');
        return;
      }
      if (event.type !== 'turn/end') return;
      try {
        const r = captureSession(session, cursor, log);
        heartbeat({
          hook: 'turn/end',
          host: 'deepseek-harness',
          session: shortSid(session),
          ...r,
        });
      } catch (err) {
        // 记忆是旁路能力，永远不能把宿主的一轮对话搞挂
        heartbeat({ hook: 'turn/end', host: 'deepseek-harness', ok: false, reason: String(err && err.message) });
        log(String(err && err.message));
      }
    });
    ctx.on('dispose', () => cursors.clear());
  }

  heartbeat({ hook: 'plugin-loaded', host: 'deepseek-harness', ok: true });
}
