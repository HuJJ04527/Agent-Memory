import fs from 'node:fs';

const TEXT_BLOCK_TYPES = new Set(['input_text', 'text', 'output_text']);

// 剥掉宿主注入的上下文，避免把 SOUL/USER/系统提示词再抄进记忆文件
export function cleanText(raw) {
  if (!raw) return '';
  let t = String(raw);
  // 压缩摘要包（上下文超限时宿主注入的历史汇总）：不是用户说的话，整段丢弃。
  // 只处理「以它开头」的未闭合摘要，避免正文里正常提到这个标签时误吞后文。
  t = t.replace(/<cb_summary[^>]*>[\s\S]*?<\/cb_summary>/gi, ' ');
  if (/^\s*<cb_summary[^>]*>/i.test(t)) t = t.replace(/<cb_summary[^>]*>[\s\S]*$/i, ' ');
  // summary 内层嵌套了 system-reminder，非贪婪匹配一次剥不干净，循环到稳定
  let prev;
  do {
    prev = t;
    t = t.replace(/<system-reminder[\s\S]*?<\/system-reminder>/gi, ' ');
  } while (t !== prev);
  t = t.replace(/<identity_context[\s\S]*?<\/identity_context>/gi, ' ');
  t = t.replace(/<\/?user_query[^>]*>/gi, ' ');
  t = t.replace(/<\/?message_quote[^>]*>/gi, ' ');
  t = t.replace(/<\/?original_text[^>]*>/gi, ' ');
  t = t.replace(/<!\[CDATA\[|\]\]>/g, ' ');
  t = t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

function blocksToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b && TEXT_BLOCK_TYPES.has(b.type))
    .map((b) => b.text || '')
    .join('\n');
}

// 读取 JSONL 会话记录，返回消息序列与标题
export function parseTranscript(file) {
  const out = { messages: [], title: '', exists: false };
  if (!file || !fs.existsSync(file)) return out;
  out.exists = true;

  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (const line of lines) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }

    if (rec.type === 'ai-title' && rec.aiTitle) {
      out.title = rec.aiTitle; // 后出现的覆盖先出现的
      continue;
    }
    if (rec.type === 'session-meta') {
      const arr = rec.meta && rec.meta['codebuddy.ai/sessionTitle'];
      const last = Array.isArray(arr) ? arr[arr.length - 1] : null;
      if (last && last.aiTitle) out.title = last.aiTitle;
      continue;
    }

    if (rec.type !== 'message') continue;
    const role = rec.role === 'assistant' ? 'assistant' : rec.role === 'user' ? 'user' : null;
    if (!role) continue;

    const text = cleanText(blocksToText(rec.content));
    if (!text) continue;
    out.messages.push({
      id: rec.id || `${role}-${rec.timestamp || ''}-${text.slice(0, 24)}`,
      role,
      ts: rec.timestamp || Date.now(),
      text,
    });
  }
  return out;
}

// 规则抽取候选记忆：零模型调用、确定性、可离线解释
const RULES = [
  {
    type: '个人信息',
    re: /(我叫|我的名字|我是(做|干)?.{0,6}(的|工作|工程师|设计师|学生|老师)|我住在|我家在|我在.{1,10}(工作|上班|读书|读研|上学|定居)|我今年|我(的)?生日|我有.{0,4}(孩子|娃))/,
  },
  {
    type: '决策',
    re: /(决定|定了|就这么定|就按|确定用|最终选|采用|方案(就)?定|方案已定|改成|改为|放弃|不用了|换成|结论是|锁定)/,
  },
  {
    type: '要求',
    re: /(以后|之后|今后|下次|每次|一律|必须|务必|不要|别再用|记得|记住|统一用|都要|只能|禁止|不许)/,
  },
  {
    type: '喜好',
    re: /(喜欢|不喜欢|讨厌|偏好|更愿意|更倾向|习惯|受不了|最好|优先|别给我|看着烦)/,
  },
];

// 疑问句不是记忆；只按句尾和句首特征判断，避免误伤「可自行决定是否整合」这类陈述句
const QUESTION = /[？?]\s*$|(吗|呢)[。！!]?$|^(怎么|如何|为什么|为啥|多少|多久|哪些|哪个)/;

export function classify(text) {
  for (const r of RULES) if (r.re.test(text)) return r.type;
  return null;
}

export function normalizeForDedupe(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[\s，。！？、,.!?;；:："'“”‘’()（）\[\]【】<>《》-]/g, '')
    .toLowerCase()
    .slice(0, 120);
}

// 只从用户发言里抽，且剔除代码块与超短句
export function extractCandidates(messages, maxPerMessage = 2) {
  const found = [];
  for (const m of messages) {
    if (m.role !== 'user') continue;
    const body = m.text.replace(/```[\s\S]*?```/g, ' ');
    const sentences = body
      .split(/(?<=[。！？!?\n])/)
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter((s) => s.length >= 6 && s.length <= 300);
    let hit = 0;
    for (const s of sentences) {
      if (QUESTION.test(s)) continue;
      const type = classify(s);
      if (!type) continue;
      found.push({ type, text: s.slice(0, 200), ts: m.ts, msgId: m.id });
      if (++hit >= maxPerMessage) break;
    }
  }
  return found;
}
