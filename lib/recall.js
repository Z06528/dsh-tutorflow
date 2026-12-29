/**
 * 跨会话回忆：把「以前学过什么、错在哪」找回来。
 *
 * 两层来源，互不依赖：
 *   1. 本地学习记录（state.json）——任何 DSH 版本都可用，只读，不改状态。
 *   2. DSH 0.4 的会话全文搜索（ctx.sessionSearch）——宿主提供时才用，
 *      且只搜当前工作区内的会话（与官方 session_search 工具同一边界），
 *      旧版或未启用搜索时静默降级为只有本地记录。
 */

function norm(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
}

function snippet(text, query, span = 90) {
  const raw = String(text || '')
  const at = norm(raw).indexOf(norm(query))
  if (at < 0) return raw.slice(0, span)
  // norm 去掉了空白，下标与原文可能错位；保守地从命中附近截取。
  const start = Math.max(0, Math.min(at, raw.length) - 30)
  return (start > 0 ? '…' : '') + raw.slice(start, start + span) + (start + span < raw.length ? '…' : '')
}

/**
 * 在本地学习记录里找与 query 相关的知识点、错题与作答。
 * @param {object} state 学习状态（v2）。
 * @param {string} query 检索词。
 * @param {number} limit 最多返回条数。
 * @returns {Array<{kind: string, label: string, detail: string, at: string|null}>}
 */
export function recallLocal(state, query, limit = 8) {
  const q = norm(query)
  if (!q || !state || typeof state !== 'object') return []
  const hits = []
  const push = (kind, label, detail, at) => hits.push({ kind, label: String(label || '').slice(0, 120), detail: String(detail || '').slice(0, 240), at: at || null })

  for (const row of Object.values(state.mastery || {})) {
    if (!row || typeof row !== 'object') continue
    if (norm(row.label).includes(q) || norm(row.subject).includes(q) || norm(row.key).includes(q)) {
      const errors = Object.entries(row.errors || {}).filter(([, n]) => n > 0).map(([k, n]) => `${k}×${n}`).join('、')
      push('mastery', row.label, `掌握 ${row.score ?? '?'} 分 / ${row.status || 'unknown'}，证据 ${row.evidence || 0} 次${errors ? `，错误类型 ${errors}` : ''}${row.dueAt ? `，复习到期 ${String(row.dueAt).slice(0, 10)}` : ''}`, row.lastAt)
    }
  }
  for (const m of [...(state.mistakes || [])].reverse()) {
    if (norm(m.concept).includes(q) || norm(m.note).includes(q) || norm(m.text).includes(q)) {
      push('mistake', m.concept, `${m.errorType || '错题'}：${snippet(m.note || m.text, query)}`, m.at)
    }
  }
  for (const step of state.plan?.steps || []) {
    if (norm(step.label || step.concept).includes(q) || norm(step.goal).includes(q)) {
      push('plan', step.label || step.concept, `当前路线中的一步（${step.status || 'pending'}）${step.goal ? `：${step.goal}` : ''}`, state.plan?.updatedAt)
    }
  }
  if (norm(state.topic).includes(q) || norm(state.question).includes(q)) {
    push('topic', state.topic || query, snippet(state.question, query), state.updatedAt)
  }
  return hits.slice(0, Math.max(1, limit))
}

/**
 * 用 DSH 0.4 会话全文搜索找以前的讲解。不可用时返回 null（不是错误）。
 * 只搜调用方所在工作区，并排除当前会话，避免把刚说过的话当「回忆」。
 * @param {object|undefined} service ctx.sessionSearch（可选）。
 * @param {object} opts {query, cwd, sessionId, signal, limit}
 * @returns {Promise<Array<{title: string, field: string, snippet: string, at: number}>|null>}
 */
export async function recallSessions(service, { query, cwd, sessionId, signal, limit = 5 } = {}) {
  if (!service || typeof service.search !== 'function' || !cwd || !String(query || '').trim()) return null
  let caps
  try { caps = service.capabilities() } catch { return null }
  if (!caps?.enabled) return null
  const wanted = ['prompt', 'response', 'tool-result']
  const indexed = Array.isArray(caps.indexedFields) ? wanted.filter((f) => caps.indexedFields.includes(f)) : wanted
  const max = Number.isInteger(caps.maxLimit) && caps.maxLimit > 0 ? caps.maxLimit : limit
  const result = await service.search({
    query: String(query).trim(),
    scope: { kind: 'workspace', paths: [cwd] },
    ...(sessionId ? { excludeSessionIds: [sessionId] } : {}),
    ...(indexed.length ? { fields: indexed } : {}),
    limit: Math.max(1, Math.min(limit, max)),
  }, { signal, preferContentExcerpt: true })
  return (result?.items || []).map((hit) => ({
    title: String(hit.title || '未命名会话').slice(0, 120),
    field: hit.match?.field || '',
    snippet: String(hit.match?.snippet || '').slice(0, 240),
    at: hit.match?.time || hit.createdAt || null,
  }))
}
