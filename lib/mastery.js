/**
 * 长期学习记忆。
 *
 * 它要回答的不是「这个学生考了几分」，而是四件能指导教学的事：
 *   - 哪些知识点他见过了、掌握到什么程度（带置信度，一次答对不算掌握）
 *   - 他错在哪一类（概念 / 步骤 / 计算 / 审题 / 记忆 / 表达）
 *   - 哪个知识点现在最该复习（按遗忘曲线排期）
 *   - 哪些说法曾经误导过他（误区记录）
 *
 * 全部是对纯数据的操作，时间可以注入，方便测试。
 */

/** 状态名与阈值。 */
const MAX_EVIDENCE = 40

/**
 * 靠提示答对的证据权重：提示越深，这次答对越不能证明独立掌握。
 * 借鉴 NotClass / SenPai：独立完成与靠提示练完分开记，只有前者能把状态推到「稳了/已掌握」。
 */
export const HINT_WEIGHT = { light: 0.8, idea: 0.6, formula: 0.45, solution: 0.25 }

export function hintWeight(level) {
  return HINT_WEIGHT[level] ?? 1
}

/**
 * 学生自报确定度。老大定调：人对自己的判断有局限——说懂了未必真懂，
 * 说不会也可能只是不自信。自报只能参考，必须与机器的客观证据
 * （对错、提示深度、变式与隔天保持）互相校验，所以这里只把它当
 * 三维记账的一维：确定度 × 提示深度 × 对错，并长期记校准度。
 * predicted 是该档位隐含的「我觉得自己答对的概率」，用来算校准误差。
 */
export const SELF_CONFIDENCE = {
  guess: { predicted: 0.35, label: '猜的' },
  hesitant: { predicted: 0.65, label: '没把握' },
  confident: { predicted: 0.9, label: '确定' },
}

/** 归一学生自报：枚举、中文说法、0–1 数字都收，认不出返回 null（不记账、不猜）。 */
export function normalizeSelfConfidence(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 0.45 ? 'guess' : value < 0.8 ? 'hesitant' : 'confident'
  }
  const s = String(value).trim().toLowerCase()
  if (SELF_CONFIDENCE[s]) return s
  if (/猜|蒙|guess/.test(s)) return 'guess'
  if (/没把握|不确定|犹豫|hesitant|unsure/.test(s)) return 'hesitant'
  if (/确定|自信|肯定|confident|sure/.test(s)) return 'confident'
  return null
}

/**
 * 三维分类：这次证据算什么。
 * - 自信答错：误解牢固，不只是「错了一次」，要优先掰回、复习提前。
 * - 猜对：脆弱，不算独立证据，必须撤提示换条件再确认。
 * - 犹豫答对：临门一脚，算独立但打折，轻推一把再确认。
 * - 自信独立答对：硬证据。
 * 没自报时行为与旧版完全一致（factor 1、独立计数不变）。
 */
export function classifyEvidence({ verdict, hintLevel = null, selfConfidence = null } = {}) {
  const self = normalizeSelfConfidence(selfConfidence)
  const base = { selfConfidence: self, kind: 'plain', factor: 1, countsIndependent: !hintLevel, misconceptionRisk: false, needsVariant: false }
  if (!self) return base
  if (verdict === 'correct') {
    if (self === 'guess') return { ...base, kind: 'guessed_correct', factor: 0.5, countsIndependent: false, needsVariant: true }
    if (self === 'hesitant') return { ...base, kind: 'hesitant_correct', factor: 0.85, needsVariant: true }
    return { ...base, kind: hintLevel ? 'assisted_correct' : 'confident_correct' }
  }
  if (verdict === 'incorrect' && self === 'confident') {
    return { ...base, kind: 'confident_wrong', factor: 1.2, countsIndependent: false, misconceptionRisk: true }
  }
  if (verdict === 'incorrect' && self === 'guess') return { ...base, kind: 'guessed_wrong', countsIndependent: false }
  return { ...base, countsIndependent: false }
}

/**
 * 校准度：自报与实际表现对不对得上。样本太少不下结论（返回 null），
 * 单次不固化偏好。bias > 0 偏过度自信，< 0 偏不自信。
 */
export function calibrationOf(row) {
  const n = row?.selfReports || 0
  if (n < 2) return null
  const score = Number((1 - Math.sqrt((row.calibrationError || 0) / n)).toFixed(2))
  const bias = Number(((row.calibrationBias || 0) / n).toFixed(2))
  return { samples: n, score, bias, tendency: bias > 0.15 ? 'overconfident' : bias < -0.15 ? 'underconfident' : 'calibrated' }
}

/** 把知识点名归一，避免「概率密度函数」和「概率密度 函数」被存成两条。 */
export function normalizeConcept(label) {
  const raw = String(label || '').normalize('NFKC').trim()
  if (!raw) return 'untitled'
  const key = raw
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[，。；：、·.,;:!?！？"'“”‘’()（）[\]【】{}<>《》]/g, '')
    .slice(0, 60)
  return key || 'untitled'
}

function dayOf(at) {
  const d = at instanceof Date ? at : new Date(at)
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : new Date(0).toISOString().slice(0, 10)
}

function isoOf(at) {
  const d = at instanceof Date ? at : new Date(at)
  return Number.isFinite(d.getTime()) ? d.toISOString() : new Date(0).toISOString()
}

function clamp(n, a, b) {
  return Math.max(a, Math.min(b, n))
}

/** 新建一条掌握记录。 */
export function emptyRow(label, subject = '') {
  return {
    key: normalizeConcept(label),
    label: String(label || '').slice(0, 120),
    subject: String(subject || '').slice(0, 40),
    score: 30,
    confidence: 0,
    evidence: 0,
    correct: 0,
    independent: 0,
    assisted: 0,
    selfReports: 0,
    confidentWrong: 0,
    guessedCorrect: 0,
    hesitantCorrect: 0,
    confidentCorrect: 0,
    calibrationError: 0,
    calibrationBias: 0,
    predictions: 0,
    predictionHits: 0,
    predictionMisses: 0,
    confidentPredictionMisses: 0,
    misconceptionRisk: false,
    lastSelfConfidence: null,
    partial: 0,
    wrong: 0,
    errors: {},
    days: [],
    firstAt: null,
    lastAt: null,
    ease: 2.3,
    intervalDays: 0,
    dueAt: null,
    reviews: 0,
    status: 'unknown',
  }
}

/**
 * 记录一次证据，并更新掌握度、置信度与复习排期。
 * @param {object} row 现有记录（可为空）。
 * @param {object} evidence {verdict, errorType, at, label, subject, hintLevel} hintLevel 为本次答对前用过的提示级别，无提示传 null。
 * @returns {object} 新记录（不修改入参）。
 */
const ERROR_TYPE_SET = new Set(['concept', 'procedure', 'computation', 'reading', 'recall', 'expression', 'unknown'])

export function applyEvidence(row, evidence) {
  // 输入防御：非法 verdict 不记账（不默认当答错），原样返回。
  if (!evidence || !['correct', 'partial', 'incorrect'].includes(evidence.verdict)) {
    return row ? { ...row, errors: { ...(row.errors || {}) }, days: [...(row.days || [])] } : emptyRow(evidence?.label, evidence?.subject)
  }
  const at = isoOf(evidence.at || Date.now())
  const verdict = evidence.verdict
  const next = { ...emptyRow(evidence.label || row?.label, evidence.subject || row?.subject), ...(row || {}) }
  // 旧记录没有独立/靠提示计数：独立数按已有答对数估算，不把旧状态打回去。
  if (row && row.independent === undefined) next.independent = row.correct || 0
  if (row && row.assisted === undefined) next.assisted = 0
  next.errors = { ...(row?.errors || {}) }
  next.days = [...(row?.days || [])]

  const cls = classifyEvidence({ verdict, hintLevel: evidence.hintLevel || null, selfConfidence: evidence.selfConfidence })
  const weight = verdict === 'correct' ? hintWeight(evidence.hintLevel) * cls.factor : 1
  // 移动平均：朝 100 / 60 / 0 靠近。越往后每次的冲击越小，避免一次发挥把分数拉满。
  // 靠提示答对按提示深度打折、猜对再打折；自信答错拉得更狠——误解牢固比不会更危险。
  const pull = (verdict === 'correct' ? 0.32 : verdict === 'partial' ? 0.18 : 0.4) * (verdict === 'correct' ? weight : cls.factor)
  if (!Number.isFinite(next.score)) next.score = 30
  if (!Number.isFinite(next.ease)) next.ease = 2.3
  next.score = clamp(Math.round(next.score + (verdict === 'correct' ? 100 - next.score : verdict === 'partial' ? 60 - next.score : 0 - next.score) * pull), 0, 100)

  next.evidence = Math.min(MAX_EVIDENCE, (Number.isFinite(row?.evidence) ? row.evidence : 0) + 1)
  if (verdict === 'correct') {
    next.correct = (row?.correct || 0) + 1
    if (evidence.hintLevel) next.assisted = (row?.assisted || 0) + 1
    // 猜对不算独立证据：自报是猜的，就不能拿这次答对去堆「稳了/已掌握」。
    else if (cls.countsIndependent) next.independent = (row?.independent ?? row?.correct ?? 0) + 1
  }
  else if (verdict === 'partial') next.partial = (row?.partial || 0) + 1
  else next.wrong = (row?.wrong || 0) + 1

  // 自报记账与校准：只记有自报的这次，旧记录字段缺失按 0 起，不打回已有状态。
  if (cls.selfConfidence) {
    const predicted = SELF_CONFIDENCE[cls.selfConfidence].predicted
    const outcome = verdict === 'correct' ? 1 : verdict === 'partial' ? 0.5 : 0
    next.selfReports = (row?.selfReports || 0) + 1
    next.calibrationError = Number(((row?.calibrationError || 0) + (predicted - outcome) ** 2).toFixed(4))
    next.calibrationBias = Number(((row?.calibrationBias || 0) + (predicted - outcome)).toFixed(4))
    next.lastSelfConfidence = cls.selfConfidence
    if (cls.kind === 'confident_wrong') next.confidentWrong = (row?.confidentWrong || 0) + 1
    if (cls.kind === 'guessed_correct') next.guessedCorrect = (row?.guessedCorrect || 0) + 1
    if (cls.kind === 'hesitant_correct') next.hesitantCorrect = (row?.hesitantCorrect || 0) + 1
    if (cls.kind === 'confident_correct') next.confidentCorrect = (row?.confidentCorrect || 0) + 1
  }
  // 误解风险：自信答错立起，无提示独立答对（且不是猜的）才撤下。
  if (cls.misconceptionRisk) next.misconceptionRisk = true
  else if (verdict === 'correct' && cls.countsIndependent) next.misconceptionRisk = false
  else next.misconceptionRisk = Boolean(row?.misconceptionRisk)

  if (verdict !== 'correct' && ERROR_TYPE_SET.has(evidence.errorType)) {
    next.errors[evidence.errorType] = (next.errors[evidence.errorType] || 0) + 1
  }

  const day = dayOf(at)
  if (!next.days.includes(day)) next.days = [...next.days, day].slice(-12)
  if (!next.firstAt) next.firstAt = at
  next.lastAt = at

  // 间隔重复：答对拉长间隔，答错打回 1 天。跨天到场才算「复习过一次」。
  const wasDue = row?.dueAt ? new Date(row.dueAt).getTime() <= new Date(at).getTime() : false
  if (wasDue && verdict !== 'incorrect') next.reviews = (row?.reviews || 0) + 1
  if (verdict === 'correct') {
    next.ease = clamp(Number((next.ease + 0.1).toFixed(2)), 1.3, 2.8)
    const grown = row?.evidence ? Math.max(2, Math.round(Math.max(1, row.intervalDays || 1) * next.ease)) : 2
    // 靠提示答对不配拉长复习间隔：按权重缩短，早点回来独立确认一次。
    next.intervalDays = weight < 1 ? Math.max(1, Math.round(grown * weight)) : grown
  } else if (verdict === 'partial') {
    next.ease = clamp(Number((next.ease - 0.15).toFixed(2)), 1.3, 2.8)
    next.intervalDays = Math.max(1, Math.round((row?.intervalDays || 1) * 0.6))
  } else {
    // 自信答错的误解更牢固：ease 多扣一点，复习回来得更勤。
    next.ease = clamp(Number((next.ease - (cls.misconceptionRisk ? 0.3 : 0.2)).toFixed(2)), 1.3, 2.8)
    next.intervalDays = 1
  }
  next.intervalDays = Math.max(1, Math.min(365, Math.round(next.intervalDays) || 1))
  next.dueAt = new Date(new Date(at).getTime() + next.intervalDays * 86400000).toISOString()

  next.confidence = computeConfidence(next, at)
  next.status = computeStatus(next)
  return next
}

/**
 * 置信度：证据条数 × 是否跨天到场 × 时效。
 * 一次答对最多给到 0.3 左右，这就是「不要仅凭一次答对认定掌握」的机械保证。
 */
export function computeConfidence(row, now = Date.now()) {
  const n = row?.evidence || 0
  if (!n) return 0
  const breadth = Math.min(1, n / 4)
  const spread = Math.min(1, (row.days?.length || 0) / 2)
  const ageDays = row.lastAt ? (new Date(now).getTime() - new Date(row.lastAt).getTime()) / 86400000 : 999
  const freshness = ageDays <= 1 ? 1 : ageDays <= 7 ? 0.9 : ageDays <= 30 ? 0.7 : 0.5
  return Number((breadth * (0.55 + 0.45 * spread) * freshness).toFixed(2))
}

/** 掌握状态。只有证据够多、分数够高、且跨天到场过，才允许叫「已掌握」。 */
export function computeStatus(row) {
  const e = row?.evidence || 0
  const s = row?.score ?? 30
  const days = row?.days?.length || 0
  if (!e) return 'unknown'
  if (s < 40) return 'shaky'
  if (e < 2) return 'introduced'
  // 旧记录没有 independent 字段时按 correct 估算，不把已有的「稳了」打回去。
  const independent = row.independent ?? row.correct ?? 0
  if (s >= 85 && e >= 4 && days >= 2 && (row.reviews || 0) >= 1 && independent >= 2) return 'mastered'
  if (s >= 70 && e >= 3 && days >= 2 && independent >= 1) return 'solid'
  return 'practicing'
}

export const STATUS_LABEL = {
  unknown: '没接触',
  introduced: '刚接触',
  shaky: '不牢',
  practicing: '在练',
  solid: '稳了',
  mastered: '已掌握',
}

/**
 * 写入状态（纯函数风格：返回新的 mastery 对象）。
 * @param {object} mastery 现有 map。
 * @param {object} evidence 证据。
 */
export function recordMastery(mastery, evidence) {
  const key = normalizeConcept(evidence.label)
  const out = { ...(mastery || {}) }
  out[key] = applyEvidence(out[key], evidence)
  return out
}

/**
 * 先猜后讲的预测记账：猜是定向手段，不是考试。
 * - 猜错不扣分、不拉低掌握分——惩罚猜测只会让学生不敢猜，先猜就废了。
 * - 自信猜错是误解信号：标 misconceptionRisk 让复习提前，但同样不扣分。
 * - 猜对不算独立证据、不涨分：还没讲，可能是蒙的或旧知识，讲后变式确认才算。
 * - 自报确定度照常进校准度样本：自报与实际对照，预测轮也是真实样本。
 * verdict 为 unclear（说不知道/拒绝猜）时只记一次预测，不记命中也不记未中。
 */
export function applyPrediction(row, evidence) {
  const at = isoOf(evidence.at || Date.now())
  const next = { ...emptyRow(evidence.label || row?.label, evidence.subject || row?.subject), ...(row || {}) }
  if (row && row.independent === undefined) next.independent = row.correct || 0
  if (row && row.assisted === undefined) next.assisted = 0
  next.errors = { ...(row?.errors || {}) }
  next.days = [...(row?.days || [])]
  const self = normalizeSelfConfidence(evidence.selfConfidence)
  next.predictions = (row?.predictions || 0) + 1
  if (evidence.verdict === 'correct') next.predictionHits = (row?.predictionHits || 0) + 1
  else if (evidence.verdict === 'incorrect' || evidence.verdict === 'partial') {
    next.predictionMisses = (row?.predictionMisses || 0) + 1
    if (self === 'confident' && evidence.verdict === 'incorrect') {
      next.confidentPredictionMisses = (row?.confidentPredictionMisses || 0) + 1
      next.misconceptionRisk = true
    }
  }
  if (self && evidence.verdict !== 'unclear') {
    const predicted = SELF_CONFIDENCE[self].predicted
    const outcome = evidence.verdict === 'correct' ? 1 : evidence.verdict === 'partial' ? 0.5 : 0
    next.selfReports = (row?.selfReports || 0) + 1
    next.calibrationError = Number(((row?.calibrationError || 0) + (predicted - outcome) ** 2).toFixed(4))
    next.calibrationBias = Number(((row?.calibrationBias || 0) + (predicted - outcome)).toFixed(4))
    next.lastSelfConfidence = self
  }
  const day = dayOf(at)
  if (!next.days.includes(day)) next.days = [...next.days, day].slice(-12)
  if (!next.firstAt) next.firstAt = at
  next.lastAt = at
  next.confidence = computeConfidence(next, at)
  next.status = computeStatus(next)
  return next
}

export function recordPrediction(mastery, evidence) {
  const key = normalizeConcept(evidence.label)
  const out = { ...(mastery || {}) }
  out[key] = applyPrediction(out[key], evidence)
  return out
}

/** 最该复习的若干条：已到期优先，然后按分数与置信度排。 */
export function dueForReview(mastery, now = Date.now(), limit = 3) {
  const rows = Object.values(mastery || {})
  const scored = rows
    .filter((row) => (row.evidence || 0) > 0 && row.status !== 'mastered')
    .map((row) => {
      const due = row.dueAt ? new Date(row.dueAt).getTime() : 0
      const overdueDays = due ? Math.max(0, (new Date(now).getTime() - due) / 86400000) : 0
      // 自信答错立起的误解风险优先回来掰：同等到期时排前面。
      const riskBoost = row.misconceptionRisk ? 2 + Math.min(2, (row.confidentWrong || 0) * 0.5) : 0
      return { row, overdueDays, priority: overdueDays * 2 + (100 - (row.score || 0)) / 10 + (1 - (row.confidence || 0)) + riskBoost }
    })
    .sort((a, b) => b.priority - a.priority)
  return scored.filter((item) => item.overdueDays > 0).slice(0, limit).map((item) => item.row)
}

/** 最薄弱的若干个知识点。 */
export function weakest(mastery, limit = 3) {
  return Object.values(mastery || {})
    .filter((row) => (row.evidence || 0) > 0)
    .sort((a, b) => (a.score || 0) - (b.score || 0) || (b.wrong || 0) - (a.wrong || 0))
    .slice(0, limit)
}

/** 错误画像：哪一类错得最多。 */
export function errorProfile(mastery) {
  const totals = {}
  for (const row of Object.values(mastery || {})) {
    for (const [type, count] of Object.entries(row.errors || {})) {
      totals[type] = (totals[type] || 0) + count
    }
  }
  const sorted = Object.entries(totals).sort((a, b) => b[1] - a[1])
  // unknown 只说明还没诊断清，不抢「主导错误类型」：有已知类型时以已知为准。
  const dominant = sorted.find(([type]) => type !== 'unknown')?.[0] || sorted[0]?.[0] || 'none'
  return { totals, dominant, sorted }
}

/** 汇总成给人看的一段。 */
export function summarize(mastery, now = Date.now()) {
  const rows = Object.values(mastery || {}).filter((row) => (row.evidence || 0) > 0)
  const solid = rows.filter((row) => row.status === 'solid' || row.status === 'mastered')
  const weak = weakest(mastery, 5)
  const due = dueForReview(mastery, now, 5)
  return {
    learned: rows.length,
    solid: solid.length,
    weak: weak.map((row) => ({ label: row.label, score: row.score, status: row.status, statusLabel: STATUS_LABEL[row.status] || row.status, independent: row.independent ?? row.correct ?? 0, assisted: row.assisted || 0, confidentWrong: row.confidentWrong || 0, guessedCorrect: row.guessedCorrect || 0, misconceptionRisk: Boolean(row.misconceptionRisk), calibration: calibrationOf(row) })),
    due: due.map((row) => ({ label: row.label, dueAt: row.dueAt, score: row.score })),
    dominantError: errorProfile(mastery).dominant,
  }
}

/** 兼容旧状态文件：把 v1 的 {score, attempts, wrong} 转成新行。 */
export function migrateRow(label, old) {
  const row = emptyRow(label)
  if (!old || typeof old !== 'object') return row
  const attempts = Number(old.attempts) || 0
  const wrong = Number(old.wrong) || 0
  const score = Number.isFinite(Number(old.score)) ? Number(old.score) : 30
  return {
    ...row,
    score: clamp(Math.round(score), 0, 100),
    evidence: attempts,
    correct: Math.max(0, attempts - wrong),
    // 旧记录不知道当时用没用提示，按独立答对估算，避免迁移把已有状态打回去。
    independent: Math.max(0, attempts - wrong),
    assisted: 0,
    wrong,
    confidence: attempts ? Math.min(0.5, (Math.min(1, attempts / 4) * 0.55)) : 0,
    status: attempts ? computeStatus({ evidence: attempts, score, days: [], reviews: 0 }) : 'unknown',
    firstAt: null,
    lastAt: null,
    dueAt: null,
    days: [],
  }
}

export { MAX_EVIDENCE }
