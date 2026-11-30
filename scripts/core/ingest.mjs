// 统一入口：无论哪个宿主，都先把事件规范化成 { host, sid, title, messages }，再落到同一套存储里
import fs from 'node:fs';
import { safeSlug, nowIso } from '../lib/paths.mjs';
import { extractCandidates, normalizeForDedupe } from '../lib/transcript.mjs';
import {
  loadState,
  saveState,
  withLock,
  windowPath,
  renderHeader,
  appendTurns,
  syncCandidates,
  pushCandidate,
  rememberSeen,
  touchUpdated,
  writeHeartbeat,
} from '../lib/store.mjs';

function hash(str) {
  let h = 0;
  for (let i = 0; i < str.length; i += 1) h = (h * 31 + str.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

// 没有 aiTitle 的宿主，用首条用户消息生成可读标题
export function deriveTitle(messages) {
  const first = messages.find((m) => m.role === 'user');
  if (!first) return '未命名对话';
  const t = first.text.replace(/\s+/g, ' ').trim();
  return t.length > 20 ? `${t.slice(0, 20)}…` : t;
}

export function ingest({ host = 'unknown', sid, title, messages = [] }) {
  if (!sid) return { ok: false, reason: 'missing session id' };
  return withLock(() => {
    const state = loadState();
    state.sessions ||= {};

    const finalTitle = (title || '').trim() || deriveTitle(messages);
    const slug = safeSlug(finalTitle);
    const prev = state.sessions[sid] || {};
    const createdAt = prev.createdAt || nowIso();

    if (prev.file && prev.slug && prev.slug !== slug) {
      const from = windowPath(prev.slug, sid);
      const to = windowPath(slug, sid);
      if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to);
    }

    const file = windowPath(slug, sid);
    if (!fs.existsSync(file)) fs.writeFileSync(file, renderHeader(sid, finalTitle, createdAt), 'utf8');

    const sess = prev.seenIds ? prev : { ...prev, seenIds: [] };
    const seen = new Set(sess.seenIds || []);
    const fresh = [];
    for (const m of messages) {
      const id = m.id || `${host}-${m.role}-${hash(m.text || '')}`;
      if (seen.has(id)) continue;
      fresh.push({ ...m, id });
      seen.add(id);
    }

    let content = fs.readFileSync(file, 'utf8');
    content = appendTurns(content, fresh);
    rememberSeen(sess, fresh.map((m) => m.id));

    let added = 0;
    for (const cand of extractCandidates(fresh)) {
      const norm = normalizeForDedupe(cand.text);
      if (norm.length < 8) continue;
      if (pushCandidate(state, { sid, ...cand, norm })) added += 1;
    }

    const mine = Object.values(state.candidates).filter((c) => c.sid === sid);
    content = syncCandidates(content, mine);
    content = touchUpdated(content, nowIso());
    fs.writeFileSync(file, content, 'utf8');

    state.sessions[sid] = {
      ...sess,
      host,
      file,
      slug,
      title: finalTitle,
      createdAt,
      updatedAt: nowIso(),
      messageCount: (sess.messageCount || 0) + fresh.length,
    };
    saveState(state);

    return {
      ok: true,
      file,
      host,
      newTurns: fresh.length,
      candidates: added,
      pending: mine.filter((c) => c.status === 'pending').length,
    };
  });
}

export function heartbeat(payload) {
  writeHeartbeat(payload);
}
