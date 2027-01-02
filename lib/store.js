/**
 * 本地学习进度文件。默认 `$DSH_HOME/dsh-tutorflow/state.json`。
 *
 * 写入用「临时文件 + 改名」，读按 mtime 重新取，两个进程不会各持一份旧数据。
 * 读出来的旧版（v1）状态会被迁移成 v2，不丢已有掌握度与错题。
 */
import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { emptyState } from './engine.js'
import { migrateRow } from './mastery.js'

export function resolveDataDir(env = process.env, homeDir = '') {
  if (env.TUTORFLOW_HOME) return env.TUTORFLOW_HOME
  const root = env.DSH_HOME || homeDir || path.join(defaultHome(), '.dsh')
  return path.join(root, 'dsh-tutorflow')
}

function defaultHome() {
  return process.env.HOME || process.env.USERPROFILE || tmpdir()
}

export function createStore(dir = resolveDataDir()) {
  const file = path.join(dir, 'state.json')
  const lockFile = path.join(dir, 'state.lock')
  let cache = null
  let lockDepth = 0
  let recovery = null

  // 跨进程互斥：锁文件带唯一 token，创建用「写临时文件 + link」原子落位，
  // 锁内容一出现就是完整的，不会出现空锁被误判陈旧。释放与回收都校验
  // 所有权（token+pid+inode），绝不删掉别人的新锁；等待超时报错，不无锁硬写。
  let lockToken = null
  function acquireLock() {
    if (lockDepth > 0) { lockDepth += 1; return }
    mkdirSync(dir, { recursive: true })
    const deadline = Date.now() + 5000
    const token = randomUUID()
    for (;;) {
      const tmp = path.join(dir, `state.lock.${process.pid}.${token}.tmp`)
      try {
        writeFileSync(tmp, JSON.stringify({ pid: process.pid, token, at: Date.now() }))
        try {
          linkSync(tmp, lockFile)
        } catch (err) {
          if (err.code === 'EEXIST') throw err
          // 个别文件系统不支持硬链接：退回 O_EXCL 创建（空锁窗口由陈旧判定兜住）。
          const fd = openSync(lockFile, 'wx')
          try { writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() })) } finally { closeSync(fd) }
        }
        lockToken = token
        lockDepth = 1
        return
      } catch (err) {
        if (err.code !== 'EEXIST') throw err
        if (reclaimStaleLock()) continue
        if (Date.now() >= deadline) throw new Error('tutorflow: 状态文件被其他进程占用，等待锁超时，本次未写入')
        sleepSync(15)
      } finally {
        try { rmSync(tmp, { force: true }) } catch { /* 临时文件清理失败不影响锁 */ }
      }
    }
  }
  function readLock() {
    try {
      const st = statSync(lockFile)
      let info = null
      try { info = JSON.parse(readFileSync(lockFile, 'utf8')) } catch { info = null }
      return { ino: st.ino, dev: st.dev, mtimeMs: st.mtimeMs, info }
    } catch { return null }
  }
  function lockIsStale(lock) {
    if (!lock) return false
    const info = lock.info
    // 内容不可解析：可能是旧版锁或损坏，只在足够旧时回收，刚出现的绝不误判。
    if (!info || typeof info !== 'object') return Date.now() - lock.mtimeMs > 30000
    if (info.pid && info.pid !== process.pid) {
      try { process.kill(info.pid, 0) } catch { return true } // 持有进程已死，可回收
      // 进程还活着就不抢锁（哪怕很久）：安全优先于活性，等待方超时报错。
      // 唯一例外是极旧锁，防 pid 被系统复用给无关进程导致永久锁死。
      return Number.isFinite(Number(info.at)) && Date.now() - Number(info.at) > 30 * 60 * 1000
    }
    // 本进程其他 store 实例持有的锁：同 pid 不同 token，不能当陈旧回收。
    if (info.token && info.token !== lockToken) return false
    return Date.now() - lock.mtimeMs > 30000
  }
  function reclaimStaleLock() {
    const observed = readLock()
    if (!observed || !lockIsStale(observed)) return false
    // 原子认领：只有成功 rename 的进程才回收；rename 后核对 inode/token
    // 与观察到的陈旧锁一致，不一致说明抢到的是别人的新锁，必须原样恢复。
    const claim = path.join(dir, `state.lock.claim.${process.pid}.${randomUUID()}`)
    try { renameSync(lockFile, claim) } catch { return false }
    let claimed = null
    try {
      const st = statSync(claim)
      let info = null
      try { info = JSON.parse(readFileSync(claim, 'utf8')) } catch { info = null }
      claimed = { ino: st.ino, dev: st.dev, info }
    } catch { claimed = null }
    const sameLock = claimed && claimed.ino === observed.ino && claimed.dev === observed.dev
      && (claimed.info?.token || null) === (observed.info?.token || null)
    if (!sameLock) {
      // 误抢新锁：用 link 原子恢复（不覆盖已存在的锁），恢复后删认领副本。
      try { linkSync(claim, lockFile) } catch { /* 已有新锁占位，认领副本不能再恢复 */ }
      try { rmSync(claim, { force: true }) } catch { /* ignore */ }
      return false
    }
    try { rmSync(claim, { force: true }) } catch { /* ignore */ }
    return true
  }
  function releaseLock() {
    if (lockDepth > 1) { lockDepth -= 1; return }
    lockDepth = 0
    const token = lockToken
    lockToken = null
    if (!token) return
    // 只释放自己 token 的锁：锁已被回收/替换时绝不删别人的新锁。
    const current = readLock()
    if (current?.info?.token === token && current.info.pid === process.pid) {
      try { rmSync(lockFile, { force: true }) } catch { /* 已被回收 */ }
    }
  }
  function withLock(fn) {
    acquireLock()
    try { return fn() } finally { releaseLock() }
  }

  function quarantine(reason) {
    // 损坏文件绝不静默清零：原样隔离备份，调用方能感知发生了恢复。
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = path.join(dir, `state.corrupt-${stamp}.json`)
    try { renameSync(file, backup) } catch { try { copyFileSync(file, backup) } catch { /* 备份失败也不覆盖原文件 */ } }
    cache = null
    recovery = { backup, reason: String(reason?.message || reason || 'parse-error'), at: new Date().toISOString() }
    const state = emptyState()
    state.recoveryNotice = recovery
    return state
  }

  function read() {
    let st
    try { st = statSync(file) } catch { return emptyState() }
    if (cache && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return clone(cache.data)
    let parsed
    try {
      parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('state is not an object')
    } catch (err) {
      return withLock(() => {
        // 锁内复查：可能已被别的进程修好/隔离。
        try {
          const again = JSON.parse(readFileSync(file, 'utf8'))
          if (again && typeof again === 'object' && !Array.isArray(again)) return normalize(again)
        } catch { /* 仍损坏，隔离 */ }
        return existsSync(file) ? quarantine(err) : emptyState()
      })
    }
    const data = normalize(parsed)
    cache = { mtimeMs: st.mtimeMs, size: st.size, data }
    return clone(data)
  }

  function write(state, expectedRev) {
    return withLock(() => {
      // 乐观并发：调用方给了期望版本号时，文件已被别人推进就拒绝覆盖，
      // 由上层在锁内重读重算（transact），不在这里重放有副作用的动作。
      if (expectedRev !== undefined && existsSync(file)) {
        let currentRev = 0
        try { currentRev = Number(JSON.parse(readFileSync(file, 'utf8'))._rev) || 0 } catch { currentRev = -1 }
        if (currentRev !== expectedRev) {
          const err = new Error('tutorflow: 状态已被其他进程更新，拒绝覆盖')
          err.code = 'TUTORFLOW_CONFLICT'
          throw err
        }
      }
      const next = { ...state, _rev: (Number(state?._rev) || 0) + 1 }
      const payload = JSON.stringify(next, null, 2)
      const tmp = path.join(dir, `state.${process.pid}.${Date.now()}.tmp`)
      writeFileSync(tmp, payload)
      renameSync(tmp, file)
      const st = statSync(file)
      cache = { mtimeMs: st.mtimeMs, size: st.size, data: JSON.parse(payload) }
      return next._rev
    })
  }

  /** 锁内 read→fn→write 全程互斥，多进程不丢更新；fn 返回 {state, result}。 */
  function transact(fn) {
    return withLock(() => {
      const before = read()
      const out = fn(before)
      if (out?.state) write(out.state, Number(before?._rev) || 0)
      return out?.result
    })
  }

  function reset() {
    return withLock(() => {
      let backup = null
      if (existsSync(file)) {
        backup = path.join(dir, `state.backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
        try { copyFileSync(file, backup) } catch { backup = null }
      }
      cache = null
      write(emptyState())
      return backup
    })
  }
  function backup() {
    return withLock(() => {
      if (!existsSync(file)) return null
      const dest = path.join(dir, `state.backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
      copyFileSync(file, dest)
      return dest
    })
  }
  function exportJson() {
    return JSON.stringify(read(), null, 2)
  }
  return { dir, file, read, write, reset, backup, exportJson, transact, withLock, get recovery() { return recovery } }
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* 不支持就忙等一轮 */ }
}

/**
 * 补齐缺字段，并把 v1 的记录迁移到 v2。
 * @param {unknown} data 磁盘上的原始 JSON。
 */
export function normalize(data) {
  const base = emptyState()
  if (!data || typeof data !== 'object' || Array.isArray(data)) return base
  const merged = { ...base, ...data }
  merged.version = 2
  merged._rev = finiteInt(data._rev, 0)
  merged.planVersion = Math.max(0, finiteInt(data.planVersion, 0))
  merged.preferences = { ...base.preferences, ...(isObject(data.preferences) ? data.preferences : {}) }
  const focus = isObject(data.focus) ? data.focus : {}
  merged.focus = {
    ...base.focus, ...focus,
    used: Array.isArray(focus.used) ? focus.used.filter((x) => typeof x === 'string') : [],
    representationCursor: finiteInt(focus.representationCursor, 0),
    support: finiteNum(focus.support, 0),
    wrongStreak: finiteInt(focus.wrongStreak, 0),
    partialStreak: finiteInt(focus.partialStreak, 0),
    probes: finiteInt(focus.probes, 0),
    hintLevel: ['light', 'idea', 'formula', 'solution'].includes(focus.hintLevel) ? focus.hintLevel : null,
    prediction: isObject(focus.prediction) ? focus.prediction : null,
  }
  merged.mistakes = Array.isArray(data.mistakes) ? data.mistakes.filter(isObject) : []
  merged.exercises = Array.isArray(data.exercises) ? data.exercises.filter(isObject) : []
  merged.history = Array.isArray(data.history) ? data.history.filter(isObject) : []
  merged.processedAnswers = Array.isArray(data.processedAnswers) ? data.processedAnswers.filter(isObject).slice(-50) : []
  merged.processedRevokes = Array.isArray(data.processedRevokes) ? data.processedRevokes.filter(isObject).slice(-50) : []
  merged.evidenceSeq = Math.max(0, finiteInt(data.evidenceSeq, 0))
  merged.lastEvidenceUndo = isObject(data.lastEvidenceUndo) ? data.lastEvidenceUndo : null
  merged.exam = isObject(data.exam) ? data.exam : null
  merged.materials = isObject(data.materials) ? data.materials : null
  merged.lastChart = isObject(data.lastChart) ? data.lastChart : null
  merged.complexity = Math.max(1, Math.min(5, finiteInt(data.complexity, 2)))
  merged.stepIndex = Math.max(0, finiteInt(data.stepIndex, 0))
  merged.styleCursor = Math.max(0, finiteInt(data.styleCursor, 0))
  merged.mastery = migrateMastery(data.mastery)
  merged.plan = normalizePlan(data.plan)
  if (merged.plan) merged.stepIndex = Math.min(merged.stepIndex, merged.plan.steps.length)
  return merged
}

function isObject(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v) }
function finiteNum(v, fallback) { const n = Number(v); return Number.isFinite(n) ? n : fallback }
function finiteInt(v, fallback) { return Math.trunc(finiteNum(v, fallback)) }

function migrateMastery(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [key, row] of Object.entries(raw)) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const isLegacy = !('evidence' in row) && ('attempts' in row || 'score' in row)
    const merged = isLegacy
      ? migrateRow(row.label || key, row)
      : {
          ...migrateRow(row.label || key, { score: row.score, attempts: row.evidence, wrong: row.wrong }),
          ...row,
        }
    // 数值字段逐个兜底：NaN/Infinity/字符串数字都不能进账本。
    for (const f of ['score', 'confidence', 'evidence', 'correct', 'independent', 'assisted', 'partial', 'wrong', 'reviews', 'ease', 'intervalDays', 'selfReports', 'confidentWrong', 'guessedCorrect', 'hesitantCorrect', 'confidentCorrect', 'calibrationError', 'calibrationBias', 'predictions', 'predictionHits', 'predictionMisses', 'confidentPredictionMisses']) {
      merged[f] = finiteNum(merged[f], f === 'score' ? 30 : f === 'ease' ? 2.3 : 0)
    }
    merged.score = Math.max(0, Math.min(100, merged.score))
    merged.errors = isObject(row.errors)
      ? Object.fromEntries(Object.entries(row.errors).filter(([, v]) => Number.isFinite(Number(v))).map(([k, v]) => [k, Number(v)]))
      : {}
    merged.days = Array.isArray(row.days) ? row.days.filter((d) => typeof d === 'string') : []
    out[key] = merged
  }
  return out
}

function normalizePlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) || !Array.isArray(plan.steps)) return null
  const rawSteps = plan.steps.filter(isObject)
  if (!rawSteps.length) return null
  const cursor = Math.max(0, Math.min(rawSteps.length, finiteInt(plan.cursor, 0)))
  return {
    ...plan,
    cursor,
    steps: rawSteps.map((step, index) => ({
      ...step,
      id: typeof step.id === 'string' && step.id ? step.id : `s${index + 1}`,
      label: typeof step.label === 'string' && step.label ? step.label : (typeof step.concept === 'string' && step.concept ? step.concept : `第 ${index + 1} 步`),
      difficulty: Math.max(1, Math.min(5, finiteInt(step.difficulty, 2))),
      representations: Array.isArray(step.representations) && step.representations.length ? step.representations.filter((x) => typeof x === 'string') : ['直观', '类比', '图形', '推导'],
      asked: Math.max(0, finiteInt(step.asked, 0)),
      correct: Math.max(0, finiteInt(step.correct, 0)),
      wrong: Math.max(0, finiteInt(step.wrong, 0)),
      evidence: Math.max(0, finiteNum(step.evidence, 0)),
      status: typeof step.status === 'string' && step.status ? step.status : (index < cursor ? 'done' : index === cursor ? 'active' : 'pending'),
    })),
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}
