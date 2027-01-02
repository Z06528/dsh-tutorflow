import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { renderChart } from '../lib/charts.js'
import { LAPLACE_EXAM } from '../lib/curriculum.js'
import { dispatch, emptyState, formatCoach } from '../lib/engine.js'
import { applyEvidence, calibrationOf, classifyEvidence, computeStatus, dueForReview, normalizeConcept, normalizeSelfConfidence, summarize } from '../lib/mastery.js'
import { normalizeQuestion } from '../lib/plan.js'
import { classify } from '../lib/taxonomy.js'
import { createStore, normalize } from '../lib/store.js'
import { apply, createTutorTools, name } from '../index.js'
import { recallLocal, recallSessions } from '../lib/recall.js'
import { chartWorth, normalizeErrorType, selectMove } from '../lib/moves.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const forbidden = /openai\.com|googleapis\.com|jsdelivr\.net|unpkg\.com|fonts\.gstatic|cdnjs\.cloudflare/

function questions(s) {
  return (String(s || '').match(/？/g) || []).length
}

/** 走一步：把当前步骤的检查题当作学生回答。 */
function answerCurrent(state, override = {}) {
  const step = state.plan.steps[state.plan.cursor]
  return dispatch(state, { type: 'answer', text: override.text ?? step.check, ...override })
}

/* ------------------------------------------------------------------ *
 * 一、原有概率论特色功能：不能退化
 * ------------------------------------------------------------------ */

test('连续型随机变量：只问一个问题，不倒出整章', () => {
  const { result } = dispatch(emptyState(), { type: 'start', topic: '概率密度函数', note: '我不理解概率密度函数' })
  assert.equal(result.phase, 'diagnose')
  assert.equal(result.mode, 'scaffold')
  assert.match(result.say, /先不要着急记公式/)
  assert.equal(result.ask, '连续型随机变量和离散型随机变量最大的区别是什么？')
  assert.equal(questions(result.say), 0)
  assert.equal(questions(result.ask), 1)
  assert.equal(result.reveal, false)
  assert.equal(result.revealText, null)
  assert.doesNotMatch(result.say, /正态分布的公式|φ\(x\)/)
  assert.ok(result.forbid.length >= 3)
})

test('答错会定位误解，换讲法，并且不推进', () => {
  let { state, result } = dispatch(emptyState(), { type: 'start', topic: '连续型随机变量' })
  ;({ state, result } = dispatch(state, { type: 'answer', text: '连续型可以取无穷多个值，所以每个点概率更大' }))
  assert.equal(result.judgement, 'wrong')
  assert.equal(result.advance, false)
  assert.equal(result.reveal, false)
  assert.equal(result.style, '类比')
  assert.match(result.misconception, /正概率|无穷/)
  assert.match(result.say, /硬币|水/)
  assert.equal(questions(result.ask), 1)
  assert.equal(state.stepIndex, 0)
  assert.equal(state.mistakes.length, 1)
  assert.equal(result.revealText, null)
  assert.doesNotMatch(result.say, /0\.632/)
  assert.doesNotMatch(result.revealText || '', /0\.632/)
})

test('正态分布本地 SVG 可区分参数，且不含外链', () => {
  const narrow = renderChart({ kind: 'normal_pdf', mu: 0, sigma: 1, shadeFrom: -1, shadeTo: 1 })
  const wide = renderChart({ kind: 'normal_pdf', mu: 0, sigma: 2 })
  const cdf = renderChart({ kind: 'normal_cdf', mu: 0, sigma: 1 })
  const area = renderChart({ kind: 'integral', expr: '(1/2)*exp(-abs(x))', xMin: -4, xMax: 4, a: -1, b: 1 })
  for (const chart of [narrow, wide, cdf, area]) {
    assert.equal(chart.ok, true)
    assert.match(chart.svg, /<svg/)
    assert.match(chart.svg, /viewBox/)
    assert.match(chart.svg, /<path/)
    assert.doesNotMatch(chart.svg, /https?:\/\/(?!www\.w3\.org)/)
  }
  assert.notEqual(narrow.svg, wide.svg)
  assert.match(narrow.svg, /fill-opacity/)
  assert.match(area.svg, /fill-opacity/)
  const titled = renderChart({ kind: 'concept_map', title: 'A<B & C', chain: '离散|连续' })
  assert.equal(titled.ok, true)
  assert.match(titled.svg, /A&lt;B &amp; C/)
  assert.doesNotMatch(titled.svg, /A<B/)
})

test('拉普拉斯考题：逐步引导，提示分级，解答最后才出现', () => {
  let { state, result } = dispatch(emptyState(), {
    type: 'start',
    topic: '这道题',
    problem: '设随机变量 X 的概率密度函数为 f(x)=(1/2)e^{-|x|}，求 EX、DX 与 P(|X|<1)。',
  })
  assert.equal(result.mode, 'exam')
  assert.equal(result.reveal, false)
  assert.equal(questions(result.ask), 1)
  assert.doesNotMatch(result.say + result.ask, /0\.632|Γ\(3\)/)
  ;({ state, result } = dispatch(state, { type: 'answer', text: '我把每一点的函数值当作概率' }))
  assert.equal(result.judgement, 'wrong')
  assert.equal(result.advance, false)
  assert.match(result.misconception, /密度值当成概率/)
  const light = dispatch(state, { type: 'hint', level: 'light' }).result
  const idea = dispatch(state, { type: 'hint', level: 'idea' }).result
  const formula = dispatch(state, { type: 'hint', level: 'formula' }).result
  const solution = dispatch(state, { type: 'hint', level: 'solution' }).result
  assert.doesNotMatch(light.say, /x\^2|0\.632/)
  assert.match(idea.say, /对称/)
  assert.doesNotMatch(idea.say, /0\.632/)
  assert.match(formula.say, /x\^2/)
  assert.doesNotMatch(formula.say, /0\.632/)
  assert.equal(solution.reveal, true)
  assert.match(solution.revealText, /0\.632/)
  assert.match(solution.revealText, /通用方法/)
  assert.equal(light.revealText, null)
})

test('重新打开存储后能恢复进度', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tutorflow-'))
  try {
    const first = createStore(dir)
    let { state } = dispatch(first.read(), { type: 'start', topic: '概率密度函数', subject: '概率论' })
    first.write(state)
    ;({ state } = dispatch(first.read(), { type: 'answer', text: '每个点概率更大' }))
    first.write(state)
    const second = createStore(dir)
    const restored = second.read()
    assert.equal(restored.topic, '连续型随机变量')
    assert.equal(restored.subject, '概率论')
    assert.equal(restored.stepIndex, 0)
    assert.equal(restored.mistakes.length, 1)
    assert.ok(restored.mastery[normalizeConcept('连续与离散的区别')])
    const again = dispatch(restored, { type: 'answer', text: '单点概率是0，概率落在区间上' })
    assert.equal(again.result.judgement, 'correct')
    assert.equal(again.result.advance, true)
    assert.equal(again.state.stepIndex, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('切换模式会改变策略', () => {
  const started = dispatch(emptyState(), { type: 'start', topic: '导数的定义' })
  const brief = dispatch(started.state, { type: 'mode', mode: 'brief' })
  const explore = dispatch(started.state, { type: 'mode', mode: 'explore' })
  const spoken = dispatch(started.state, { type: 'answer', text: '请切换到查漏补缺模式' })
  assert.equal(brief.result.mode, 'brief')
  assert.equal(brief.result.strategy.allowFormula, true)
  assert.equal(explore.result.mode, 'explore')
  assert.equal(explore.result.strategy.allowFormula, false)
  assert.notEqual(brief.result.say, explore.result.say)
  assert.equal(spoken.result.mode, 'gap')
  assert.match(spoken.result.say, /查漏补缺|薄弱|记录/)
})

/* ------------------------------------------------------------------ *
 * 二、通用性：没有课程库也必须能教
 * ------------------------------------------------------------------ */

const CROSS = [
  { q: '什么是矩阵的特征值？', type: 'concept', subject: '数学' },
  { q: '什么是中心极限定理？', type: 'principle', subject: '统计' },
  { q: '为什么飞机能够飞起来？', type: 'principle', subject: '物理' },
  { q: 'Python 装饰器是什么？', type: 'code', subject: '计算机' },
  { q: '什么是经济学里的机会成本？', type: 'concept', subject: '经济' },
  { q: '为什么天空是蓝色的？', type: 'principle', subject: '日常科学' },
  { q: '为什么人类需要睡眠？', type: 'open', subject: '生物' },
]

test('七个跨学科问题都不依赖课程库，且都只问一个问题', () => {
  for (const item of CROSS) {
    const { state, result } = dispatch(emptyState(), { type: 'start', question: item.q })
    assert.equal(state.knowledgeType, item.type, `${item.q} 的知识类型`)
    assert.ok(result.plan, `${item.q} 应当有一条路线`)
    assert.ok(result.plan.steps.length >= 2, `${item.q} 的路线至少两步`)
    assert.equal(questions(result.ask), 1, `${item.q} 只能问一个问题`)
    assert.equal(result.reveal, false)
    assert.doesNotMatch(result.say, /\?|？/, `${item.q} 的讲解动作里不能带问句`)
    assert.notEqual(result.phase, 'idle')
    // 路线骨架来自知识类型，而不是某个具体课程
    assert.equal(state.plan.source, 'scaffold')
  }
})

test('同一套框架能按知识类型给出不同形状的路线', () => {
  const shapes = new Set()
  for (const item of CROSS) {
    const { state } = dispatch(emptyState(), { type: 'start', question: item.q })
    shapes.add(state.plan.steps.map((step) => step.goal).join('/'))
  }
  assert.ok(shapes.size >= 3, `不同知识类型应给出不同路线，实际只有 ${shapes.size} 种`)
})

test('陌生知识点的完整闭环：诊断 → 讲解 → 判错 → 换讲法 → 判对 → 推进', () => {
  let { state, result } = dispatch(emptyState(), { type: 'start', question: '为什么飞机能够飞起来？' })
  assert.equal(state.phase, 'diagnose')
  assert.equal(state.awaiting, 'placement')

  ;({ state, result } = dispatch(state, { type: 'answer', text: '完全没学过，只知道机翼上面是弯的' }))
  assert.equal(state.level, 'beginner')
  assert.equal(state.phase, 'explain')
  assert.equal(questions(result.ask), 1)
  const firstStyle = result.style

  ;({ state, result } = dispatch(state, { type: 'answer', text: '上面空气走得更快所以压力更小', verdict: 'incorrect', confidence: 0.9, errorType: 'concept', evidence: '把流速当成原因，说不出压力差的来源' }))
  assert.equal(result.advance, false)
  assert.equal(result.errorType, 'concept')
  assert.notEqual(result.style, firstStyle, '答错必须换一种表征')
  assert.equal(questions(result.ask), 1)

  ;({ state, result } = dispatch(state, { type: 'answer', text: '机翼把空气往下推，空气反过来把机翼往上推', verdict: 'correct', confidence: 0.9 }))
  assert.equal(result.judgement, 'correct')
  assert.equal(result.advance, false, '答对一次不能直接过')
  assert.equal(result.moveKind, 'verify')
  assert.equal(questions(result.ask), 1)

  ;({ state, result } = dispatch(state, { type: 'answer', text: '如果机翼不改变气流方向，就没有升力', verdict: 'correct', confidence: 0.9 }))
  assert.equal(result.advance, true)
  assert.ok(state.plan.cursor >= 1)
})

test('诊断阶段学生给出的说法会被当成假设，而不是被无视', () => {
  const started = dispatch(emptyState(), { type: 'start', question: '为什么飞机能够飞起来？' })
  const placed = dispatch(started.state, {
    type: 'answer',
    text: '上面空气走得更快，所以压力更小，飞机就被托起来了',
    verdict: 'incorrect', confidence: 0.9,
    errorType: 'concept',
    evidence: '把流速当成原因',
  })
  assert.equal(placed.state.level, 'unknown')
  assert.match(placed.result.say, /假设|不要.*否定|不要.*纠正/)
  assert.notEqual(placed.result.ask, started.result.ask)
  assert.doesNotMatch(placed.result.ask, /印象/)
  assert.equal(placed.result.advance, false)
  assert.ok(placed.result.priorBelief)
  assert.match(placed.result.priorBelief, /空气/)
  // 状态说明（没学过）仍然走零基础分支
  const beginner = dispatch(started.state, { type: 'answer', text: '没学过，只知道机翼上面是弯的' })
  assert.equal(beginner.state.level, 'beginner')
  assert.equal(beginner.result.priorBelief, null)
})

test('学生说不知道时，不会再追问他懂什么', () => {
  const started = dispatch(emptyState(), { type: 'start', question: '为什么天空是蓝色的？' })
  assert.equal(started.state.awaiting, 'placement')
  const placed = dispatch(started.state, { type: 'answer', text: '不知道，只是听说过散射这个词' })
  assert.equal(placed.state.level, 'beginner')
  assert.doesNotMatch(placed.result.ask, /印象|知道什么|懂什么/)
  assert.match(placed.result.say, /场景|画面|看得见/)
  assert.equal(questions(placed.result.ask), 1)
})

test('快速事实类问题不会被强行变成课堂', () => {  const { state, result } = dispatch(emptyState(), { type: 'start', question: '光速是多少？' })
  assert.equal(state.knowledgeType, 'fact')
  assert.equal(result.mode, 'brief')
  assert.equal(result.phase, 'answer')
  assert.equal(result.constraints.allowDirectAnswer, true)
  assert.equal(questions(result.ask), 1)

  const done = dispatch(state, { type: 'answer', text: '够了，谢谢' })
  assert.equal(done.result.phase, 'mastered')
})

test('开放式问题走多视角路线，并且答错能被分型', () => {
  const started = dispatch(emptyState(), { type: 'start', question: '远程办公该不该长期推行？' })
  assert.equal(started.state.knowledgeType, 'open')
  assert.match(started.result.plan.steps.map((s) => s.goal).join('/'), /边界|可能|证据|综合/)
  const answered = dispatch(started.state, { type: 'answer', text: '我觉得看情况', verdict: 'partial', confidence: 0.9, errorType: 'expression' })
  assert.equal(answered.result.advance, false)
  assert.match(answered.result.say, /句式|说不清|表达/)
  assert.equal(questions(answered.result.ask), 1)
})

/* ------------------------------------------------------------------ *
 * 三、答案判断：从关键词改成结构化语义判断
 * ------------------------------------------------------------------ */

test('错误分型决定补法：算错不重讲概念', () => {
  const started = dispatch(emptyState(), { type: 'start', question: '什么是矩阵的特征值？' })
  const wrong = dispatch(started.state, { type: 'answer', text: 'det(A-λI)=0 解得', verdict: 'incorrect', confidence: 0.9, errorType: 'computation' })
  assert.equal(wrong.result.errorType, 'computation')
  assert.equal(wrong.result.errorLabel, '概念对了但算错')
  assert.match(wrong.result.say, /算|那一行/)
  assert.equal(questions(wrong.result.ask), 1)
})

test('模型不给判定时，绝不默认答对', () => {
  let { state } = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' })
  const vague = dispatch(state, { type: 'answer', text: '嗯……大概是放弃的东西吧' })
  assert.notEqual(vague.result.judgement, 'correct')
  assert.equal(vague.result.advance, false)
  const unsure = dispatch(state, { type: 'answer', text: '不知道' })
  assert.equal(unsure.result.judgement, 'unclear')
  assert.equal(unsure.result.moveKind, 'probe')
  assert.equal(unsure.result.advance, false)
})

test('连续两次卡在同一处会把问题变小，而不是重复解释', () => {
  const started = dispatch(emptyState(), { type: 'start', question: 'Python 装饰器是什么？' })
  const placed = dispatch(started.state, { type: 'answer', text: '写过函数，装饰器只见过 @ 符号' })
  const first = dispatch(placed.state, { type: 'answer', text: '就是加个 @ 吧', verdict: 'incorrect', confidence: 0.9, errorType: 'concept' })
  const second = dispatch(first.state, { type: 'answer', text: '功能性包装？', verdict: 'incorrect', confidence: 0.9, errorType: 'concept' })
  assert.equal(first.result.moveKind, 'reteach')
  assert.equal(second.result.moveKind, 'simplify')
  assert.equal(second.result.support, -1)
  assert.notEqual(second.result.style, first.result.style)
  assert.equal(questions(second.result.ask), 1)
})

test('表征轮换不重复：连续答错依次换到三种不同讲法', () => {
  let { state } = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' })
  const seen = []
  for (let i = 0; i < 3; i += 1) {
    const step = dispatch(state, { type: 'answer', text: '就是花钱买的东西', verdict: 'incorrect', confidence: 0.9, errorType: 'concept', callId: `rot-${i}` })
    seen.push(step.result.style)
    state = step.state
  }
  assert.equal(new Set(seen).size, seen.length, `讲法应当轮换，实际为 ${seen.join('/')}`)
})

/* ------------------------------------------------------------------ *
 * 四、学习记忆：服务长期学习，而不只是记分
 * ------------------------------------------------------------------ */

test('一次答对不算掌握，跨天到过场才算', () => {
  let { state } = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' })
  const key = normalizeConcept('机会成本')
  ;({ state } = answerCurrent(state, { verdict: 'correct', confidence: 0.9, callId: 'mastery-1' }))
  const first = state.mastery[key]
  assert.ok(first, '应当记录掌握度')
  assert.ok(first.confidence < 0.45, `单次答对置信度应当很低，实际 ${first.confidence}`)
  assert.notEqual(first.status, 'mastered')
  assert.notEqual(first.status, 'solid')
  ;({ state } = answerCurrent(state, { verdict: 'correct', confidence: 0.9, callId: 'mastery-2' }))
  const second = state.mastery[key]
  assert.ok(second.evidence >= 2)
  assert.ok(second.confidence > first.confidence)
})

test('掌握度记录错误类型，并能给出最弱项与复习排期', () => {
  let { state } = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' })
  ;({ state } = answerCurrent(state, { verdict: 'incorrect', confidence: 0.9, errorType: 'concept', callId: 'err-1' }))
  ;({ state } = answerCurrent(state, { verdict: 'incorrect', confidence: 0.9, errorType: 'concept', callId: 'err-2' }))
  const key = normalizeConcept('机会成本')
  assert.equal(state.mastery[key].errors.concept, 2)
  const summary = summarize(state.mastery)
  assert.equal(summary.learned, 1)
  assert.equal(summary.dominantError, 'concept')
  assert.ok(summary.weak.length >= 1)
  const due = dueForReview(state.mastery, Date.now() + 3 * 86400000, 5)
  assert.equal(due.length, 1, '答错的点第二天应当排进复习')
  assert.equal(due[0].label, '机会成本')
})

test('v1 旧状态能被迁移，掌握度和错题不丢', () => {
  const v1 = {
    version: 1,
    mode: 'scaffold',
    subject: '概率论',
    topic: '连续型随机变量',
    mastery: { 连续与离散的区别: { score: 58, attempts: 3, wrong: 1 } },
    mistakes: [{ concept: '连续与离散的区别', note: '旧记录' }],
    preferences: { pace: 'slow', language: 'zh' },
  }
  const migrated = normalize(v1)
  assert.equal(migrated.version, 2)
  const row = migrated.mastery['连续与离散的区别']
  assert.equal(row.score, 58)
  assert.equal(row.evidence, 3)
  assert.equal(row.wrong, 1)
  assert.ok(row.status)
  assert.equal(migrated.mistakes.length, 1)
  assert.equal(migrated.preferences.pace, 'slow')
})

test('复习动作能把最该复习的知识点取出来', () => {
  let { state } = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' })
  ;({ state } = answerCurrent(state, { verdict: 'incorrect', confidence: 0.9, errorType: 'concept' }))
  const review = dispatch(state, { type: 'progress', action: 'review' })
  assert.equal(review.result.concept, '机会成本')
  assert.match(review.result.say, /复习/)
  assert.equal(questions(review.result.ask), 1)
})

/* ------------------------------------------------------------------ *
 * 五、路线：模型自拟 + 引擎校验
 * ------------------------------------------------------------------ */

test('模型自拟路线会被校验形状并接管骨架', () => {
  const started = dispatch(emptyState(), { type: 'start', question: 'Python 装饰器是什么？' })
  const planned = dispatch(started.state, {
    type: 'plan',
    topic: 'Python 装饰器',
    approach: '先讲函数是对象，再讲包装',
    steps: [
      { concept: '函数是一等对象', goal: '先接受函数能当参数', check: '函数能不能作为参数传给另一个函数？' },
      { concept: '闭包', goal: '理解外层变量被记住', check: '内层函数为什么还能用到外层变量？' },
      { concept: '装饰器语法', goal: '看懂 @ 做了什么', check: '@deco 等价于哪一行代码？' },
    ],
  })
  assert.equal(planned.result.planErrors?.length || 0, 0)
  assert.equal(planned.state.plan.source, 'model')
  assert.equal(planned.state.plan.steps.length, 3)
  assert.equal(planned.result.step.index, 0)
  assert.equal(planned.result.ask, '函数能不能作为参数传给另一个函数？')
  assert.equal(questions(planned.result.ask), 1)
})

test('路线校验：超过八步报错，重复概念去重，多问句收敛成一问', () => {
  const started = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' })
  const tooLong = dispatch(started.state, {
    type: 'plan',
    steps: Array.from({ length: 9 }, (_, i) => ({ concept: `概念${i}`, check: `第${i}个问题？` })),
  })
  assert.ok(tooLong.result.planErrors?.length >= 1)

  const messy = dispatch(started.state, {
    type: 'plan',
    steps: [
      { concept: '机会成本', check: '它是什么？为什么重要？' },
      { concept: '机会成本', check: '重复的那一步？' },
      { concept: '边际成本', check: '它和机会成本有什么不同？' },
    ],
  })
  assert.equal(messy.state.plan.steps.length, 2)
  assert.match(messy.result.planWarnings.join(''), /重复|多个问句/)
  assert.equal(questions(messy.result.ask), 1)
})

/* ------------------------------------------------------------------ *
 * 六、可视化：跨学科通用图型
 * ------------------------------------------------------------------ */

test('通用图型都能本地画出来，且不含外链', () => {
  const specs = [
    { kind: 'bar', labels: 'A|B|C', values: '3,7,5', title: '三种方案对比' },
    { kind: 'series', curves: 'sin(x),cos(x)', xMin: -3, xMax: 3, title: '两条曲线' },
    { kind: 'series', data: '1,2;2,5;3,4', title: '一组数据' },
    { kind: 'table', headers: '概念|定义|例子', rows: '机会成本|放弃的最好选项|辞职考研', title: '对照表' },
    { kind: 'tree', tree: '力学>升力>压力差|力学>阻力', title: '结构树' },
    { kind: 'timeline', events: '1903:首次飞行|1930:升力理论', title: '时间线' },
    { kind: 'code', code: 'def f():\n    return 1', trace: '1:定义函数|2:返回 1', title: '执行追踪' },
  ]
  for (const spec of specs) {
    const chart = renderChart(spec)
    assert.equal(chart.ok, true, `${spec.kind} 应当能画：${chart.error || ''}`)
    assert.match(chart.svg, /<svg/)
    assert.match(chart.svg, /viewBox/)
    assert.doesNotMatch(chart.svg, /https?:\/\/(?!www\.w3\.org)/)
    assert.ok(chart.dataUri.startsWith('data:image/svg+xml'))
  }
})

test('图画不成时返回可读错误，不抛异常', () => {
  const bad = renderChart({ kind: 'bar' })
  assert.equal(bad.ok, false)
  assert.ok(bad.error)
  const unknown = renderChart({ kind: 'nope' })
  assert.equal(unknown.ok, false)
  const plotted = dispatch(emptyState(), { type: 'plot', kind: 'function', expr: 'x^2' })
  assert.equal(plotted.result.ok, true)
  assert.ok(plotted.result.chart.svg)
})

/* ------------------------------------------------------------------ *
 * 七、插件装载与规范
 * ------------------------------------------------------------------ */

test('插件可装载也可卸下，不改全局对象', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tutorflow-plugin-'))
  const before = Object.getOwnPropertyNames(Object.prototype).slice()
  const registered = []
  const sections = []
  const skills = []
  const disposers = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    tools: {
      register(def) {
        registered.push(def)
        return () => {
          const i = registered.indexOf(def)
          if (i >= 0) registered.splice(i, 1)
        }
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {
          const i = sections.indexOf(section)
          if (i >= 0) sections.splice(i, 1)
        }
      },
    },
    skills: {
      register(skill) {
        skills.push(skill)
        return () => {
          const i = skills.indexOf(skill)
          if (i >= 0) skills.splice(i, 1)
        }
      },
    },
  }
  try {
    apply(ctx, { dataDir: dir })
    assert.equal(name, 'tutorflow')
    assert.deepEqual(registered.map((t) => t.name).sort(), [
      'tutorflow_answer', 'tutorflow_hint', 'tutorflow_ingest', 'tutorflow_mode', 'tutorflow_plan', 'tutorflow_plot', 'tutorflow_progress', 'tutorflow_recall', 'tutorflow_start',
    ])
    assert.equal(sections.length, 1)
    assert.equal(sections[0].interpolate, false)
    assert.equal(skills[0].name, 'tutorflow')
    const start = registered.find((t) => t.name === 'tutorflow_start')
    assert.equal(start.isConcurrencySafe(), false)
    return start.execute({ topic: '概率密度函数' }).then((value) => {
      assert.equal(value.ask.includes('最大的区别'), true)
      const block = start.output.render({}, value)
      assert.equal(block[0].type, 'text')
      assert.match(block[0].text, /TutorFlow/)
      const prompt = sections[0].text()
      assert.match(prompt, /一次只问一个问题/)
      assert.match(prompt, /换个说法|换一种讲法|换讲法|表征/)
      for (const dispose of disposers) dispose()
      assert.equal(registered.length, 0)
      assert.equal(sections.length, 0)
      assert.equal(skills.length, 0)
      assert.deepEqual(Object.getOwnPropertyNames(Object.prototype), before)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('所有工具的参数与输出 schema 都在 DSH 支持的子集内', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tutorflow-schema-'))
  const tools = []
  const ctx = {
    effect(fn) { fn() },
    tools: { register(def) { tools.push(def); return () => {} } },
    systemPrompt: { section() { return () => {} } },
    skills: { register() { return () => {} } },
  }
  try {
    apply(ctx, { dataDir: dir })
    assert.equal(tools.length, 9)
    for (const tool of tools) {
      assertSupportedSchema(tool.parameters, `${tool.name}.parameters`)
      assertSupportedSchema(tool.output.schema, `${tool.name}.output`)
      assert.equal(tool.parameters.type, 'object')
      for (const key of tool.parameters.required || []) {
        assert.ok(Object.hasOwn(tool.parameters.properties, key), `${tool.name}: required 里的 ${key} 必须出现在 properties`)
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** 复刻 DSH 0.2.x 的受支持 schema 子集校验。 */
function assertSupportedSchema(schema, label) {
  const constraints = ['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const']
  const annotations = ['description', 'title', 'default', 'examples']
  const types = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
  const visit = (node, at) => {
    assert.equal(typeof node, 'object', `${at} 必须是 schema 对象`)
    assert.ok(node !== null && !Array.isArray(node), `${at} 不能是数组`)
    for (const key of Object.keys(node)) {
      assert.ok(constraints.includes(key) || annotations.includes(key), `${at}.${key} 不在 DSH 支持的子集里`)
    }
    if (Object.hasOwn(node, 'description')) assert.equal(typeof node.description, 'string')
    const hasType = Object.hasOwn(node, 'type')
    const hasOneOf = Object.hasOwn(node, 'oneOf')
    assert.ok(!(hasType && hasOneOf), `${at} 不能同时声明 type 与 oneOf`)
    if (hasOneOf) {
      assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2, `${at}.oneOf 至少两个分支`)
      for (const [i, branch] of node.oneOf.entries()) visit(branch, `${at}.oneOf[${i}]`)
      return
    }
    assert.ok(hasType, `${at} 需要 type 或 oneOf`)
    assert.ok(types.includes(node.type), `${at}.type 必须是单一类型字符串`)
    if (node.type === 'object') {
      if (Object.hasOwn(node, 'properties')) {
        assert.equal(typeof node.properties, 'object')
        for (const [key, child] of Object.entries(node.properties)) visit(child, `${at}.properties.${key}`)
      }
      if (Object.hasOwn(node, 'required')) {
        assert.ok(Array.isArray(node.required))
        for (const key of node.required) {
          assert.ok(Object.hasOwn(node.properties || {}, key), `${at}.required 里的 ${key} 必须出现在 properties`)
        }
      }
      if (Object.hasOwn(node, 'additionalProperties')) assert.equal(typeof node.additionalProperties, 'boolean')
    }
    if (node.type === 'array' && Object.hasOwn(node, 'items')) visit(node.items, `${at}.items`)
    if (Object.hasOwn(node, 'enum')) assert.ok(Array.isArray(node.enum) && node.enum.length > 0)
  }
  visit(schema, label)
  assert.ok(label)
}

test('源码不依赖境外 API 或 CDN', () => {
  const files = walk(root).filter((f) => /\.(js|mjs|yml|md|json)$/.test(f) && !f.includes(`${path.sep}test${path.sep}`))
  assert.ok(files.length > 8)
  for (const file of files) {
    const text = readFileSync(file, 'utf8')
    assert.doesNotMatch(text, forbidden, file)
    if ((file.endsWith('.js') || file.endsWith('.mjs')) && !file.endsWith('client.browser.js')) {
      assert.doesNotMatch(text, /\bfetch\s*\(/, file)
    }
  }
  const original = globalThis.fetch
  globalThis.fetch = () => { throw new Error('network') }
  try {
    const chart = renderChart({ kind: 'normal_pdf', mu: 1, sigma: 0.5 })
    assert.equal(chart.ok, true)
    const { result } = dispatch(emptyState(), { type: 'start', question: '为什么天空是蓝色的？' })
    assert.ok(formatCoach(result).length > 0)
  } finally {
    globalThis.fetch = original
  }
})

test('工具返回的指令一定只含一个问句，且不会泄露完整解答', () => {
  let { state, result } = dispatch(emptyState(), { type: 'start', question: '为什么天空是蓝色的？' })
  const seen = [result]
  for (let i = 0; i < 4; i += 1) {
    const step = state.plan.steps[state.plan.cursor] || state.plan.steps[state.plan.steps.length - 1]
    const next = dispatch(state, { type: 'answer', text: i % 2 === 0 ? '可能是空气把光散射了' : '不知道', verdict: i % 2 === 0 ? 'partial' : 'unclear' })
    state = next.state
    seen.push(next.result)
    assert.ok(step)
  }
  for (const item of seen) {
    assert.ok(questions(item.ask) <= 1, `只允许一个问题：${item.ask}`)
    assert.equal(item.revealText, null)
    assert.ok(item.forbid.length >= 3)
  }
})

test('模型能力分档：小模型档下引擎承担判定与路线', () => {
  const started = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' })
  const small = dispatch(started.state, { type: 'progress', action: 'set', modelTier: 'small' })
  assert.equal(small.state.preferences.modelTier, 'small')
  const step = small.state.plan.steps[small.state.plan.cursor]
  const answered = dispatch(small.state, { type: 'answer', text: '放弃掉的那个最好的选择', verdict: 'correct', confidence: 0.9 })
  assert.equal(answered.result.constraints.tier, 'small')
  assert.equal(answered.result.constraints.needsVerdict, false)
  assert.ok(formatCoach(answered.result).includes('小模型'))
  assert.equal(answered.result.advance, false, '小模型档下更不能靠一次答对放行')
  assert.equal(questions(answered.result.ask), 1)
  assert.ok(step)
})

test('学生反问时先回答再收回主线，不当成答错', () => {
  const started = dispatch(emptyState(), { type: 'start', question: '什么是矩阵的特征值？' })
  const asked = dispatch(started.state, { type: 'answer', text: '那如果矩阵不是方阵，就没有特征值了吧？', verdict: 'partial', confidence: 0.9, errorType: 'concept' })
  assert.equal(asked.result.moveKind, 'answer-back')
  assert.equal(asked.result.advance, false)
  assert.equal(asked.result.judgement, null)
  assert.match(asked.result.say, /追问|直接.*回答/)
  assert.equal(questions(asked.result.ask), 1)
  // 试探性作答（有问号但没有疑问词）仍然按回答处理
  const tentative = dispatch(started.state, { type: 'answer', text: '功能性包装？', verdict: 'incorrect', confidence: 0.9, errorType: 'concept' })
  assert.notEqual(tentative.result.moveKind, 'answer-back')
})

test('同一个点卡太久会诚实收束，而不是换第七种说法', () => {
  let { state } = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' })
  let last = null
  for (let i = 0; i < 7; i += 1) {
    last = dispatch(state, { type: 'answer', text: '还是不太明白', verdict: 'unclear', confidence: 0.9 })
    state = last.state
    if (last.result.moveKind === 'unsettled') break
  }
  assert.equal(last.result.moveKind, 'unsettled')
  assert.match(last.result.say, /六轮|收|下次/)
  assert.equal(last.result.advance, true)
  assert.equal(state.plan.steps[0].status, 'unsettled')
})

test('定位问题不会被原样重复问一遍', () => {
  const started = dispatch(emptyState(), { type: 'start', question: 'Python 装饰器是什么？' })
  const firstAsk = started.result.ask
  const placed = dispatch(started.state, { type: 'answer', text: '写过函数，装饰器只见过 @ 符号' })
  assert.notEqual(placed.result.ask, firstAsk)
  assert.equal(questions(placed.result.ask), 1)
})

test('开放式的「为什么需要」不会被当成单因果链的原理题', () => {
  const sleep = classify('为什么人类需要睡眠？')
  assert.equal(sleep.knowledgeType, 'open')
  const lift = classify('为什么飞机能够飞起来？')
  assert.equal(lift.knowledgeType, 'principle')
  const route = dispatch(emptyState(), { type: 'start', question: '为什么人类需要睡眠？' })
  assert.match(route.result.plan.steps.map((s) => s.goal).join('/'), /边界|可能|证据|综合/)
})

test('问句开头的引号不会被吃掉', () => {
  const q = normalizeQuestion('「矩阵的特征值」里最容易搞混的是哪两样东西？')
  assert.equal(q, '「矩阵的特征值」里最容易搞混的是哪两样东西？')
  assert.equal(normalizeQuestion('  ，先说说你的想法？'), '先说说你的想法？')
})

test('识别用户意图：只想快速知道 vs 想系统学', () => {
  const quick = classify('快速说一下机会成本是啥，别展开')
  assert.equal(quick.intent, 'quick')
  const learn = classify('我想系统学一下机会成本，从头讲')
  assert.equal(learn.intent, 'learn')
  const exam = classify('这道题怎么求特征值？设 A 为三阶矩阵，求其特征值。')
  assert.ok(learn.knowledgeType === 'concept' || learn.knowledgeType === 'mixed')
  assert.ok(exam.looksLikeProblem || exam.intent === 'exam')
})

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

void writeFileSync
void LAPLACE_EXAM

test('回忆：本地记录能找回知识点与错题，且不改状态', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tutorflow-recall-'))
  try {
    const store = createStore(dir)
    let { state } = dispatch(emptyState(), { type: 'start', question: '什么是概率密度函数？' })
    state = dispatch(state, { type: 'answer', text: '密度就是概率', verdict: 'incorrect', confidence: 0.9, errorType: 'concept' }).state
    store.write(state)
    const before = readFileSync(store.file, 'utf8')
    const hits = recallLocal(store.read(), '概率密度')
    assert.ok(hits.length >= 1)
    assert.ok(hits.some((h) => h.kind === 'mistake' || h.kind === 'mastery' || h.kind === 'plan' || h.kind === 'topic'))
    const recall = createTutorTools(store).find((t) => t.name === 'tutorflow_recall')
    const value = await recall.execute({ query: '概率密度' })
    assert.equal(value.recall.sessions, null)
    assert.match(recall.output.render({}, value)[0].text, /回忆检索/)
    assert.equal(readFileSync(store.file, 'utf8'), before)
    const none = await recall.execute({ query: '不存在的知识点xyz' })
    assert.match(none.say, /不要假装记得/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('回忆：DSH 0.4 会话搜索只搜当前工作区并排除当前会话', async () => {
  let seen = null
  const service = {
    capabilities: () => ({ enabled: true, maxLimit: 10, indexedFields: ['prompt', 'response'] }),
    search: async (query) => {
      seen = query
      return { items: [{ title: '上次的课', match: { field: 'response', snippet: '概率密度是单位长度上的概率', time: 1 } }], hasMore: false, complete: true }
    },
  }
  const hits = await recallSessions(service, { query: '概率密度', cwd: '/work', sessionId: 's1', limit: 5 })
  assert.equal(hits.length, 1)
  assert.deepEqual(seen.scope, { kind: 'workspace', paths: ['/work'] })
  assert.deepEqual(seen.excludeSessionIds, ['s1'])
  assert.deepEqual(seen.fields, ['prompt', 'response'])
  assert.equal(await recallSessions(undefined, { query: 'x', cwd: '/work' }), null)
  assert.equal(await recallSessions(service, { query: 'x' }), null)
})

test('适配 DSH 0.4：版本范围放宽且客户端注册侧栏入口', () => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.version, '0.7.3')
  assert.match(pkg.engines.dsh, /<0\.5\.0-0/)
  for (const range of Object.values(pkg.peerDependencies)) assert.match(range, /<0\.5\.0-0/)
  const client = readFileSync(path.join(root, 'client.browser.js'), 'utf8')
  assert.match(client, /sidebar\.footer\.action/)
  assert.match(client, /conversation\.session\.header\.actions/)
  // 绘图区间先校验再采样；左右端保留原始输入，负号与空值可输入
  assert.ok(client.indexOf("右端必须大于左端") < client.indexOf('var pts = []'))
  assert.equal(client.includes('Number(v) || 0'), false)
})

test('主动配图：全部知识类型都有建议图型，措辞默认画', () => {
  assert.equal(chartWorth('concept'), 'concept_map')
  assert.equal(chartWorth('open'), 'table')
  assert.equal(chartWorth('mixed'), 'concept_map')
  assert.equal(chartWorth('skill'), 'flowchart')
  assert.equal(chartWorth('fact'), null)
  const prompt = readFileSync(path.join(root, 'lib/prompt.js'), 'utf8')
  assert.match(prompt, /主动配图/)
  assert.equal(prompt.includes('图只在确实帮助理解时才画'), false)
  const coach = formatCoach({ modeLabel:'x', mode:'teach', phase:'teach', knowledgeType:'concept', say:'讲', forbid:[], chartSuggestion:'concept_map' })
  assert.match(coach, /默认配一张图/)
  assert.match(coach, /what-if/)
})

test('独立完成才算掌握：靠提示答对打折且不能堆出已掌握', () => {
  const day = 86400000
  let assisted = null
  for (let i = 0; i < 6; i += 1) {
    assisted = applyEvidence(assisted, { label: '导数', verdict: 'correct', confidence: 0.9, hintLevel: 'formula', at: Date.now() + i * day })
  }
  assert.equal(assisted.assisted, 6)
  assert.equal(assisted.independent, 0)
  assert.notEqual(assisted.status, 'mastered')
  assert.notEqual(assisted.status, 'solid')

  const solo = applyEvidence(null, { label: '导数', verdict: 'correct', confidence: 0.9, at: Date.now() })
  const helped = applyEvidence(null, { label: '导数', verdict: 'correct', confidence: 0.9, hintLevel: 'formula', at: Date.now() })
  assert.ok(helped.score < solo.score)
  assert.ok(helped.intervalDays <= solo.intervalDays)
  assert.equal(solo.independent, 1)

  // 旧记录没有 independent 字段：按 correct 估算，不打回去
  assert.equal(computeStatus({ evidence: 4, score: 90, days: ['a', 'b'], reviews: 1, correct: 4 }), 'mastered')
})

test('靠提示答对后还要无提示确认：证据打折、提示被消费', () => {
  let { state } = dispatch(emptyState(), { type: 'start', topic: '概率密度函数', note: '我不理解概率密度函数' })
  ;({ state } = dispatch(state, { type: 'hint', level: 'formula' }))
  let result
  ;({ state, result } = dispatch(state, { type: 'answer', text: '密度是单位长度上的概率', verdict: 'correct', confidence: 0.9 }))
  assert.equal(result.advance, false)
  const row = Object.values(state.mastery)[0]
  assert.equal(row.assisted, 1)
  assert.equal(row.independent, 0)
  assert.equal(state.focus.hintLevel, null)
  assert.equal(state.exercises.at(-1).hintLevel, 'formula')
  ;({ state, result } = dispatch(state, { type: 'answer', text: '换个区间也是面积算概率', verdict: 'correct', confidence: 0.9 }))
  const row2 = Object.values(state.mastery)[0]
  assert.equal(row2.independent, 1)
  assert.equal(state.exercises.at(-1).hintLevel, null)
})

test('资料摄入：划重点与老师交代排最前，每步带出处，多的排队', () => {
  const concepts = [
    { concept: '附录里的冷门公式', priority: 'later', source: '课件附录' },
    { concept: '链式法则', priority: 'should', source: '课件第3章', check: '复合函数求导先对哪一层求？' },
    { concept: '链式法则', source: '划重点 p.42', examHint: true },
    { concept: '洛必达法则', source: '最后一节课老师交代', examHint: true, check: '用洛必达之前先要确认什么？' },
    ...Array.from({ length: 7 }, (_, i) => ({ concept: `概念${i + 1}`, source: '题目集' })),
  ]
  const { state, result } = dispatch(emptyState(), {
    type: 'ingest',
    topic: '高数期末复习',
    subject: '数学',
    purpose: 'exam',
    sources: [
      { kind: 'slides', title: '第3章课件' },
      { kind: 'notes', title: '划重点', emphasis: '链式法则划了三遍' },
      { kind: 'transcript', title: '最后一节课录音', emphasis: '老师说洛必达必考' },
      { kind: 'page_image', title: '拍的书页' },
    ],
    concepts,
  })
  // 必考在前；同概念合并出处并升级为 must；一批最多八步，其余排队
  assert.equal(state.plan.source, 'materials')
  assert.equal(state.plan.steps.length, 8)
  assert.equal(state.plan.steps[0].concept, '链式法则')
  assert.equal(state.plan.steps[0].priority, 'must')
  assert.match(state.plan.steps[0].source, /课件第3章/)
  assert.match(state.plan.steps[0].source, /划重点 p\.42/)
  assert.equal(state.plan.steps[1].concept, '洛必达法则')
  assert.equal(result.materials.total, 10)
  assert.equal(result.materials.queued.length, 2)
  assert.match(result.say, /不要提前讲/)
  assert.match(result.say, /出处/)
  assert.equal(questions(result.ask), 1)
  const coach = formatCoach(result)
  assert.match(coach, /这一步出处/)
  assert.match(coach, /资料包排队中/)
  // continue 继续排队的下一批，不用重新盘点
  const next = dispatch(state, { type: 'ingest', continue: true })
  assert.equal(next.state.plan.steps.length, 2)
  assert.equal(next.result.materials.queued.length, 0)
  assert.match(next.result.say, /下一组/)
})

test('资料摄入：识别不确定的先核对，空清单不硬讲', () => {
  const { result } = dispatch(emptyState(), {
    type: 'ingest',
    topic: '马原复习',
    purpose: 'exam',
    sources: [{ kind: 'page_image', title: '拍的书页 p.88' }],
    concepts: [{ concept: '剩余价值率', source: '拍的书页 p.88', uncertain: true, examHint: true }],
  })
  assert.match(result.say, /待核对/)
  assert.match(result.say, /不要编/)
  assert.match(result.ask, /核对/)
  assert.equal(questions(result.ask), 1)

  const empty = dispatch(emptyState(), { type: 'ingest', concepts: [] })
  assert.equal(empty.result.moveKind, 'ingest-error')
  assert.match(empty.result.say, /盘点/)
  assert.equal(empty.state.plan, null)

  const prompt = readFileSync(path.join(root, 'lib/prompt.js'), 'utf8')
  assert.match(prompt, /tutorflow_ingest/)
  assert.match(prompt, /不要编造看不清的内容/)
  const skill = readFileSync(path.join(root, 'skills/tutorflow/SKILL.md'), 'utf8')
  assert.match(skill, /tutorflow_ingest/)
  const tools = createTutorTools(createStore(mkdtempSync(path.join(tmpdir(), 'tutorflow-'))))
  assert.ok(tools.some((t) => t.name === 'tutorflow_ingest'))
  assert.equal(tools.length, 9)
})

test('确定度三维：猜对不算独立证据，自信答错标误解风险', () => {
  assert.equal(normalizeSelfConfidence('猜的'), 'guess')
  assert.equal(normalizeSelfConfidence(0.9), 'confident')
  assert.equal(normalizeSelfConfidence('没说'), null)
  assert.equal(classifyEvidence({ verdict: 'correct', confidence: 0.9, selfConfidence: 'guess' }).countsIndependent, false)
  assert.equal(classifyEvidence({ verdict: 'incorrect', confidence: 0.9, selfConfidence: 'confident' }).kind, 'confident_wrong')

  const guessed = applyEvidence(null, { label: '导数', verdict: 'correct', confidence: 0.9, selfConfidence: 'guess', at: Date.now() })
  assert.equal(guessed.independent, 0)
  assert.equal(guessed.guessedCorrect, 1)
  const solo = applyEvidence(null, { label: '导数', verdict: 'correct', confidence: 0.9, selfConfidence: 'confident', at: Date.now() })
  assert.equal(solo.independent, 1)
  assert.ok(guessed.score < solo.score)
  assert.ok(guessed.intervalDays <= solo.intervalDays)

  // 猜对堆不出「稳了」：独立证据为 0
  let row = null
  for (let i = 0; i < 6; i += 1) row = applyEvidence(row, { label: '极限', verdict: 'correct', confidence: 0.9, selfConfidence: 'guess', at: Date.now() + i * 86400000 })
  assert.equal(row.independent, 0)
  assert.notEqual(row.status, 'solid')
  assert.notEqual(row.status, 'mastered')

  const wrong = applyEvidence(null, { label: '极限', verdict: 'incorrect', confidence: 0.9, selfConfidence: 'confident', errorType: 'concept', at: Date.now() })
  assert.equal(wrong.confidentWrong, 1)
  assert.equal(wrong.misconceptionRisk, true)
  const fixed = applyEvidence(wrong, { label: '极限', verdict: 'correct', confidence: 0.9, selfConfidence: 'hesitant', at: Date.now() + 86400000 })
  assert.equal(fixed.misconceptionRisk, false)
  assert.equal(fixed.hesitantCorrect, 1)

  // 没自报行为不变：旧调用照常记独立答对
  const plain = applyEvidence(null, { label: '导数', verdict: 'correct', confidence: 0.9, at: Date.now() })
  assert.equal(plain.independent, 1)
  assert.equal(plain.selfReports, 0)
})

test('校准度：自报与实际对照，样本少不下结论，误解风险复习优先', () => {
  let row = null
  row = applyEvidence(row, { label: '积分', verdict: 'incorrect', confidence: 0.9, selfConfidence: 'confident', at: Date.now() })
  assert.equal(calibrationOf(row), null)
  row = applyEvidence(row, { label: '积分', verdict: 'incorrect', confidence: 0.9, selfConfidence: 'confident', at: Date.now() + 86400000 })
  const cal = calibrationOf(row)
  assert.equal(cal.tendency, 'overconfident')
  assert.ok(cal.score < 0.5)

  const now = Date.now()
  const risky = applyEvidence(null, { label: '甲概念', verdict: 'incorrect', confidence: 0.9, selfConfidence: 'confident', at: now - 2 * 86400000 })
  const plainWrong = applyEvidence(null, { label: '乙概念', verdict: 'incorrect', confidence: 0.9, at: now - 2 * 86400000 })
  const due = dueForReview({ a: risky, b: plainWrong }, now, 2)
  assert.equal(due[0].label, '甲概念')
  assert.equal(summarize({ a: risky }).weak[0].misconceptionRisk, true)
})

test('引擎三维分支：猜对不推进、自信答错先问依据，工具带 studentConfidence', () => {
  let { state } = dispatch(emptyState(), { type: 'start', topic: '概率密度函数', note: '我不理解概率密度函数' })
  let result
  ;({ state, result } = dispatch(state, { type: 'answer', text: '密度是单位长度上的概率', verdict: 'correct', confidence: 0.9, studentConfidence: 'guess' }))
  assert.equal(result.advance, false)
  assert.match(result.say, /猜对/)
  assert.match(result.say, /变式|换一个条件/)
  const row = Object.values(state.mastery)[0]
  assert.equal(row.guessedCorrect, 1)
  assert.equal(row.independent, 0)
  assert.equal(state.exercises.at(-1).evidenceKind, 'guessed_correct')

  let s2 = dispatch(emptyState(), { type: 'start', topic: '概率密度函数', note: '我不理解概率密度函数' }).state
  ;({ state: s2, result } = dispatch(s2, { type: 'answer', text: '密度就是某一点的概率，我确定', verdict: 'incorrect', confidence: 0.9, errorType: 'concept', studentConfidence: 'confident' }))
  assert.equal(result.advance, false)
  assert.match(result.say, /自信答错/)
  assert.match(result.say, /依据/)
  assert.equal(Object.values(s2.mastery)[0].misconceptionRisk, true)

  const prompt = readFileSync(path.join(root, 'lib/prompt.js'), 'utf8')
  assert.match(prompt, /确定度/)
  assert.match(prompt, /重点先行/)
  const skill = readFileSync(path.join(root, 'skills/tutorflow/SKILL.md'), 'utf8')
  assert.match(skill, /studentConfidence/)
  assert.match(skill, /可读性/)
  const tools = createTutorTools(createStore(mkdtempSync(path.join(tmpdir(), 'tutorflow-'))))
  const answer = tools.find((t) => t.name === 'tutorflow_answer')
  assert.ok(JSON.stringify(answer).includes('studentConfidence'))
})

test('先猜后讲记账：猜错不扣分、自信猜错标风险、猜对不算独立证据', async () => {
  const { applyPrediction } = await import('../lib/mastery.js')
  const miss = applyPrediction(null, { label: '甲概念', verdict: 'incorrect', confidence: 0.9, selfConfidence: 'guess' })
  assert.equal(miss.score, 30)
  assert.equal(miss.predictions, 1)
  assert.equal(miss.predictionMisses, 1)
  assert.equal(miss.misconceptionRisk, false)
  assert.equal(miss.wrong, 0)

  const confidentMiss = applyPrediction(null, { label: '甲概念', verdict: 'incorrect', confidence: 0.9, selfConfidence: 'confident' })
  assert.equal(confidentMiss.score, 30)
  assert.equal(confidentMiss.confidentPredictionMisses, 1)
  assert.equal(confidentMiss.misconceptionRisk, true)

  const hit = applyPrediction(null, { label: '甲概念', verdict: 'correct', confidence: 0.9, selfConfidence: 'confident' })
  assert.equal(hit.predictionHits, 1)
  assert.equal(hit.independent, 0)
  assert.equal(hit.evidence, 0)
  assert.equal(hit.selfReports, 1)

  const noGuess = applyPrediction(null, { label: '甲概念', verdict: 'unclear', confidence: 0.9 })
  assert.equal(noGuess.predictions, 1)
  assert.equal(noGuess.predictionHits + noGuess.predictionMisses, 0)
})

test('引擎先猜后讲：新步先下注，猜错走对照不推进，之后正常记账', () => {
  let { state, result } = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' })
  ;({ state, result } = dispatch(state, {
    type: 'plan',
    topic: '机会成本',
    steps: [
      { concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 2 },
      { concept: '沉没成本', goal: '已付出不可回收', check: '沉没成本该不该影响决策？', difficulty: 3 },
    ],
  }))
  assert.equal(result.awaitingPrediction, true)
  assert.match(result.say, /先猜后讲/)
  assert.match(result.say, /能对照判定/)

  ;({ state, result } = dispatch(state, { type: 'answer', text: '我猜机会成本就是花掉的钱，我很确定', verdict: 'incorrect', confidence: 0.9, errorType: 'concept', studentConfidence: 'confident' }))
  assert.equal(result.moveKind, 'predict-contrast')
  assert.equal(result.advance, false)
  assert.match(result.say, /并排/)
  assert.match(result.say, /自信猜错/)
  assert.equal(result.awaitingPrediction, false)
  const row = Object.values(state.mastery)[0]
  assert.equal(row.predictions, 1)
  assert.equal(row.misconceptionRisk, true)
  assert.equal(row.wrong, 0)
  assert.equal(state.focus.wrongStreak, 0)

  // 对照之后同一检查题的正式回答走正常记账。
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值选项', verdict: 'correct', confidence: 0.9 }))
  assert.notEqual(result.moveKind, 'predict-contrast')
  assert.equal(Object.values(state.mastery)[0].correct, 1)
})

test('先猜后讲边界：零基础与难度 1 不硬猜', () => {
  let { state, result } = dispatch(emptyState(), { type: 'start', question: '为什么天空是蓝色的？' })
  ;({ state, result } = dispatch(state, { type: 'answer', text: '不知道，只是听说过散射这个词' }))
  assert.equal(state.level, 'beginner')
  assert.equal(result.awaitingPrediction, false)
  assert.doesNotMatch(result.say, /先猜后讲/)

  let s2 = dispatch(emptyState(), { type: 'start', question: '什么是机会成本？' }).state
  const planned = dispatch(s2, {
    type: 'plan',
    topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 1 }],
  })
  assert.equal(planned.result.awaitingPrediction, false)
})


/* ------------------------------------------------------------------ *
 * 核心引擎审计修复（0.7.1）：证据防重复/防误判/防丢失
 * ------------------------------------------------------------------ */

test('H3 状态文件损坏隔离备份不静默清零，M6 reset 需确认且 export 真导出', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tutorflow-corrupt-'))
  try {
    const store = createStore(dir)
    store.write({ ...emptyState(), topic: '旧记录' })
    writeFileSync(store.file, '{损坏的 json')
    const recovered = store.read()
    assert.equal(recovered.topic, '')
    assert.ok(recovered.recoveryNotice?.backup, '应给出可感知恢复信息')
    assert.ok(readdirSync(dir).some((f) => f.startsWith('state.corrupt-')), '坏文件应被隔离备份')
    // 隔离后写入新状态不影响备份里的原始损坏内容
    store.write({ ...emptyState(), topic: '新记录' })
    assert.equal(store.read().topic, '新记录')
    assert.ok(readdirSync(dir).some((f) => f.startsWith('state.corrupt-')))
    // reset 无确认不清，带确认才清
    let out = dispatch(store.read(), { type: 'progress', action: 'reset' })
    assert.equal(out.state.topic, '新记录')
    assert.equal(out.result.progressAction, 'reset-unconfirmed')
    out = dispatch(out.state, { type: 'progress', action: 'export' })
    assert.match(out.result.exportJson, /新记录/)
    out = dispatch(out.state, { type: 'progress', action: 'reset', confirm: 'reset' })
    assert.equal(out.state.topic, '')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('H4+M2 看完解答按 solution 记 assisted，提示只升不降', () => {
  let { state } = dispatch(emptyState(), { type: 'start', topic: '概率密度函数', note: '我不理解概率密度函数' })
  ;({ state } = dispatch(state, { type: 'hint', level: 'formula' }))
  ;({ state } = dispatch(state, { type: 'hint', level: 'light' }))
  assert.equal(state.focus.hintLevel, 'formula', '降级提示不能洗白深度')
  ;({ state } = dispatch(state, { type: 'hint', level: 'solution' }))
  assert.equal(state.focus.hintLevel, 'solution')
  ;({ state } = dispatch(state, { type: 'answer', text: '密度是单位长度上的概率', verdict: 'correct', confidence: 0.9 }))
  const row = Object.values(state.mastery)[0]
  assert.equal(row.assisted, 1)
  assert.equal(row.independent, 0)
})

test('H1+H2 callId 幂等不重复记账，低置信判定降级，correctsPrevious 可撤销', () => {
  let { state } = dispatch(emptyState(), { type: 'start', topic: '概率密度函数', note: '我不理解概率密度函数' })
  let result
  ;({ state, result } = dispatch(state, { type: 'answer', text: '密度是单位长度上的概率', verdict: 'correct', confidence: 0.9, callId: 'a1' }))
  const ev1 = Object.values(state.mastery)[0].evidence
  ;({ state, result } = dispatch(state, { type: 'answer', text: '密度是单位长度上的概率', verdict: 'correct', confidence: 0.9, callId: 'a1' }))
  assert.equal(result.duplicate, true)
  assert.equal(Object.values(state.mastery)[0].evidence, ev1, '重复调用不重复记账')
  // 低置信误判不进账
  const before = Object.values(state.mastery).reduce((n, r) => n + r.evidence + r.wrong, 0)
  ;({ state, result } = dispatch(state, { type: 'answer', text: '密度和概率是一回事', verdict: 'incorrect', errorType: 'concept', confidence: 0.05, studentConfidence: 'confident' }))
  assert.equal(result.judgement, 'unclear')
  assert.equal(Object.values(state.mastery).reduce((n, r) => n + r.evidence + r.wrong, 0), before, '低置信判定不污染账本')
  // 纠正通道：记一条错账再撤销
  ;({ state } = dispatch(state, { type: 'answer', text: '密度就是某一点的概率', verdict: 'incorrect', errorType: 'concept', confidence: 0.9 }))
  assert.equal(Object.values(state.mastery).reduce((n, r) => n + r.wrong, 0), 1)
  ;({ state, result } = dispatch(state, { type: 'answer', text: '', correctsPrevious: true }))
  assert.equal(result.corrected, true)
  assert.equal(Object.values(state.mastery).reduce((n, r) => n + r.wrong, 0), 0, '撤销后恢复记账前')
})

test('H5 锁文件+版本号：并发 transact 不丢更新，陈旧锁可回收，版本冲突拒绝覆盖', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tutorflow-lock-'))
  try {
    const a = createStore(dir)
    const b = createStore(dir)
    a.write({ ...emptyState(), topic: '初始' })
    a.transact((s) => ({ state: { ...s, subject: '数学' }, result: null }))
    b.transact((s) => ({ state: { ...s, chapter: '第一章' }, result: null }))
    const final = a.read()
    assert.equal(final.subject, '数学')
    assert.equal(final.chapter, '第一章', '后写者不能覆盖先写者字段')
    assert.throws(() => a.write({ ...final, topic: '覆盖' }, 0), /拒绝覆盖/)
    // 陈旧锁（死进程）可回收
    writeFileSync(path.join(dir, 'state.lock'), JSON.stringify({ pid: 999999, at: Date.now() - 60000 }))
    b.write({ ...b.read(), topic: '回收后' })
    assert.equal(a.read().topic, '回收后')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('M3+M9+M10 输入防御：坏状态不抛错不 NaN，非法 verdict 不推进不记账', () => {
  const bad = normalize({
    history: 'nope', exercises: [null, { ok: 1 }], mistakes: 42,
    plan: { cursor: 99, steps: [null, { concept: '甲', difficulty: 'x', asked: 'y' }, 'junk'] },
    mastery: { x: { label: '甲', score: 'NaN', evidence: 'z', errors: { concept: '2', bad: 'no' }, days: [1, '2027-01-01'] } },
    focus: { hintLevel: 'bogus', wrongStreak: 'x' },
  })
  assert.equal(bad.plan.steps.length, 1)
  assert.equal(bad.plan.cursor, 1)
  assert.ok(Number.isFinite(bad.mastery.x.score))
  assert.equal(bad.focus.hintLevel, null)
  const out = dispatch(bad, { type: 'progress', action: 'get' })
  assert.ok(out.result.say)
  assert.equal(selectMove({ step: null, mode: 'scaffold', verdict: 'foo', confidence: 0.9, evidenceAtStep: 99, evidenceRequired: 0 }).kind, 'probe')
  const row = applyEvidence(null, { label: '甲', verdict: 'foo', confidence: 0.9 })
  assert.equal(row.evidence, 0, '非法 verdict 不记账')
  const row2 = applyEvidence(null, { label: '甲', verdict: 'incorrect', confidence: 0.9, errorType: '任意键' })
  assert.deepEqual(row2.errors, {}, 'errorType 白名单外不进画像')
  let capped = null
  for (let i = 0; i < 45; i += 1) capped = applyEvidence(capped, { label: '甲', verdict: 'correct', confidence: 0.9, at: Date.now() + i * 86400000 })
  assert.ok(capped.evidence <= 40, 'MAX_EVIDENCE 生效')
})

/* ------------------------------------------------------------------ *
 * 边界修复（0.7.2）：证据不误记、状态不乱变、并发不丢数据
 * ------------------------------------------------------------------ */

test('无可靠 verdict 不记账：启发式改 unclear 且不消费 callId，课程包判定保留', () => {
  let { state, result } = dispatch(emptyState(), {
    type: 'plan', topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 1 }],
  })
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本就是放弃的东西的价值吧', callId: 'nv1' }))
  assert.equal(result.judgement, 'unclear', '无判定不能默认 partial')
  assert.equal(Object.values(state.mastery).reduce((n, r) => n + r.evidence, 0), 0, '不污染 mastery')
  assert.equal(state.processedAnswers.length, 0, 'unclear 不消费 callId')
  // 模型补上可靠判定后，同一 callId 可以重记
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值选项', verdict: 'correct', confidence: 0.9, callId: 'nv1' }))
  assert.notEqual(result.duplicate, true)
  assert.equal(Object.values(state.mastery)[0].correct, 1)
  // 课程包 signals 的可靠判定不受影响
  let pack = dispatch(emptyState(), { type: 'start', topic: '概率密度函数', subject: '概率论' }).state
  pack = dispatch(pack, { type: 'answer', text: '每个点概率更大' }).state
  const again = dispatch(pack, { type: 'answer', text: '单点概率是0，概率落在区间上' })
  assert.equal(again.result.judgement, 'correct')
})

test('课程结束后误调用 answer 不重开课、不改变教学状态', () => {
  let { state } = dispatch(emptyState(), {
    type: 'plan', topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 1 }],
  })
  state = { ...state, phase: 'mastered', awaiting: null, plan: { ...state.plan, cursor: state.plan.steps.length } }
  const before = JSON.stringify({ plan: state.plan, mastery: state.mastery, phase: state.phase, awaiting: state.awaiting, topic: state.topic })
  const out = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: 0.9, callId: 'late1' })
  assert.equal(out.result.phase, 'mastered')
  assert.equal(out.result.courseEnded, true)
  assert.equal(JSON.stringify({ plan: out.state.plan, mastery: out.state.mastery, phase: out.state.phase, awaiting: out.state.awaiting, topic: out.state.topic }), before)
  assert.equal(out.state.processedAnswers.length, 0)
  const idle = dispatch(emptyState(), { type: 'answer', text: '随便答一句', verdict: 'correct', confidence: 0.9 })
  assert.equal(idle.result.phase, 'idle')
  assert.equal(idle.state.plan, null)
  assert.deepEqual(idle.state.mastery, {})
})

test('路线变化/姿态切换/重讲后旧 prediction 作废，不再当预测记账', () => {
  const planAction = (difficulty) => ({
    type: 'plan', topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty }],
  })
  // 路线变化：同 stepId 换成难度 1 的新路线，旧预测不能生效
  let { state, result } = dispatch(emptyState(), planAction(2))
  assert.equal(result.awaitingPrediction, true)
  ;({ state, result } = dispatch(state, planAction(1)))
  assert.equal(result.awaitingPrediction, false)
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: 0.9 }))
  assert.notEqual(result.moveKind, 'predict-contrast')
  assert.equal(Object.values(state.mastery)[0].predictions || 0, 0)
  assert.equal(Object.values(state.mastery)[0].correct, 1)
  // 姿态切换作废
  ;({ state, result } = dispatch(emptyState(), planAction(2)))
  ;({ state } = dispatch(state, { type: 'mode', mode: 'brief' }))
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: 0.9 }))
  assert.notEqual(result.moveKind, 'predict-contrast')
  // 重讲（已讲过）作废
  ;({ state, result } = dispatch(emptyState(), planAction(2)))
  ;({ state } = dispatch(state, { type: 'answer', text: '听不懂，换个说法' }))
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: 0.9 }))
  assert.notEqual(result.moveKind, 'predict-contrast')
  assert.equal(Object.values(state.mastery)[0].predictions || 0, 0)
})

test('callId 与撤销一致：撤销释放 callId，同/新 callId 重答都走通，重复撤销不误伤', () => {
  let { state, result } = dispatch(emptyState(), {
    type: 'plan', topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 1 }],
  })
  ;({ state } = dispatch(state, { type: 'answer', text: '就是花掉的钱', verdict: 'incorrect', confidence: 0.9, errorType: 'concept', callId: 'x1' }))
  assert.equal(Object.values(state.mastery)[0].wrong, 1)
  ;({ state, result } = dispatch(state, { type: 'answer', text: '', correctsPrevious: true }))
  assert.equal(result.corrected, true)
  assert.equal(state.processedAnswers.length, 0, '撤销同步释放 callId')
  // 同 callId 按更正判定重答
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: 0.9, callId: 'x1' }))
  assert.notEqual(result.duplicate, true)
  assert.equal(Object.values(state.mastery)[0].correct, 1)
  // 再撤销、重复撤销不误伤，随后新 callId 也能记
  ;({ state } = dispatch(state, { type: 'answer', text: '', correctsPrevious: true }))
  ;({ state, result } = dispatch(state, { type: 'answer', text: '', correctsPrevious: true }))
  assert.notEqual(result.corrected, true)
  assert.equal(state.processedAnswers.length, 0)
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: 0.9, callId: 'x2' }))
  assert.equal(Object.values(state.mastery)[0].correct, 1)
  // 预测证据同样可撤销并释放 callId
  let p = dispatch(emptyState(), {
    type: 'plan', topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 2 }],
  })
  p = dispatch(p.state, { type: 'answer', text: '我猜是花掉的钱', verdict: 'incorrect', confidence: 0.9, callId: 'p1' })
  assert.equal(Object.values(p.state.mastery)[0].predictions, 1)
  p = dispatch(p.state, { type: 'answer', text: '', correctsPrevious: true })
  assert.equal(p.result.corrected, true)
  p = dispatch(p.state, { type: 'answer', text: '我猜是花掉的钱', verdict: 'incorrect', confidence: 0.9, callId: 'p1' })
  assert.notEqual(p.result.duplicate, true)
  assert.equal(Object.values(p.state.mastery)[0].predictions, 1, '撤销后重记只算一次')
})

test('文件锁所有权：释放不删别人的新锁，陈旧锁带 token 可回收', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tutorflow-lockown-'))
  try {
    const store = createStore(dir)
    store.write({ ...emptyState(), topic: '初始' })
    const lockFile = path.join(dir, 'state.lock')
    store.withLock(() => {
      // 模拟锁已被回收并被别的进程重新持有
      writeFileSync(lockFile, JSON.stringify({ pid: 424242, token: 'other-token', at: Date.now() }))
    })
    assert.ok(existsSync(lockFile), '释放时不能删掉别人的新锁')
    assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).token, 'other-token')
    // 陈旧锁（死进程 + token）可回收
    writeFileSync(lockFile, JSON.stringify({ pid: 999999, token: 'stale-token', at: Date.now() - 60000 }))
    store.write({ ...store.read(), topic: '回收后' })
    assert.equal(store.read().topic, '回收后')
    assert.equal(existsSync(lockFile), false, '自己的锁正常释放')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('文件锁真多进程竞争：并发 transact 不丢更新', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tutorflow-mp-'))
  try {
    createStore(dir).write({ ...emptyState(), counter: 0 })
    const script = `
      import { createStore } from ${JSON.stringify(path.join(root, 'lib/store.js'))}
      const store = createStore(process.argv[1])
      for (let i = 0; i < 20; i += 1) {
        store.transact((s) => ({ state: { ...s, counter: (s.counter || 0) + 1 }, result: null }))
      }
    `
    const run = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir], { stdio: ['ignore', 'pipe', 'pipe'] })
      let err = ''
      child.stderr.on('data', (d) => { err += d })
      child.on('error', reject)
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err || `exit ${code}`))))
    })
    await Promise.all([run(), run(), run(), run()])
    assert.equal(createStore(dir).read().counter, 80, '4 进程 × 20 次递增不能丢更新')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('未知错误类型记 unknown，不冒充 concept 污染画像', () => {
  assert.equal(normalizeErrorType('某种没见过的错法'), 'unknown')
  assert.equal(normalizeErrorType('unknown'), 'unknown')
  assert.equal(normalizeErrorType('概念没建立'), 'concept')
  let { state, result } = dispatch(emptyState(), {
    type: 'plan', topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 1 }],
  })
  ;({ state, result } = dispatch(state, { type: 'answer', text: '就是花掉的钱', verdict: 'incorrect', confidence: 0.9 }))
  assert.equal(result.errorType, 'unknown', '模型没给错误类型时不硬归 concept')
  const row = Object.values(state.mastery)[0]
  assert.equal(row.errors.unknown, 1)
  assert.equal(row.errors.concept, undefined)
  assert.match(result.say, /看不准|诊断/)
  // 画像：unknown 不抢主导类型
  const mixed = applyEvidence(row, { label: row.label, verdict: 'incorrect', confidence: 0.9, errorType: 'computation' })
  assert.equal(summarize({ a: mixed }).dominantError, 'computation')
  assert.equal(selectMove({ step: null, mode: 'scaffold', verdict: 'incorrect', confidence: 0.9, errorType: 'unknown', concept: '机会成本' }).kind, 'reteach')
})

/* ------------------------------------------------------------------ *
 * 幂等与可信度边界（0.7.3）：撤销不误删、缺 confidence 不记账、指纹窗兜底
 * ------------------------------------------------------------------ */

test('撤销幂等：撤销 A 后提交 B，再重试撤销 A 不误删 B', () => {
  let { state, result } = dispatch(emptyState(), {
    type: 'plan', topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 1 }],
  })
  // 证据 A：误判记账，返回 evidenceId
  ;({ state, result } = dispatch(state, { type: 'answer', text: '就是花掉的钱', verdict: 'incorrect', confidence: 0.9, errorType: 'concept', callId: 'ev-a-call' }))
  const evidenceA = result.evidenceId
  assert.ok(evidenceA, '记账返回 evidenceId')
  assert.equal(Object.values(state.mastery)[0].wrong, 1)
  // 带 targetEvidenceId + revokeId 精确撤销 A
  ;({ state, result } = dispatch(state, { type: 'answer', text: '', correctsPrevious: true, targetEvidenceId: evidenceA, revokeId: 'revoke-a' }))
  assert.equal(result.corrected, true)
  assert.equal(Object.values(state.mastery).reduce((n, r) => n + r.wrong, 0), 0, 'A 已撤销')
  // 提交证据 B
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: 0.9, callId: 'ev-b-call' }))
  const evidenceB = result.evidenceId
  assert.ok(evidenceB && evidenceB !== evidenceA)
  assert.equal(Object.values(state.mastery)[0].correct, 1)
  // 重试撤销 A（同 revokeId）：幂等返回，B 不被删
  ;({ state, result } = dispatch(state, { type: 'answer', text: '', correctsPrevious: true, targetEvidenceId: evidenceA, revokeId: 'revoke-a' }))
  assert.equal(result.duplicate, true)
  assert.notEqual(result.corrected, true)
  assert.equal(Object.values(state.mastery)[0].correct, 1, '重试撤销 A 不能误删 B')
  // 换新 revokeId 再撤销已不存在的 A：同样幂等返回，不回退删最新证据 B
  ;({ state, result } = dispatch(state, { type: 'answer', text: '', correctsPrevious: true, targetEvidenceId: evidenceA, revokeId: 'revoke-a-2' }))
  assert.equal(result.duplicate, true)
  assert.equal(Object.values(state.mastery)[0].correct, 1, '目标已撤销时绝不回退删除最新证据')
  assert.equal(state.lastEvidenceUndo.evidenceId, evidenceB, 'B 的撤销快照仍在')
  // 只给 revokeId 不给 targetEvidenceId：拒绝执行，不误删
  ;({ state, result } = dispatch(state, { type: 'answer', text: '', correctsPrevious: true, revokeId: 'revoke-no-target' }))
  assert.notEqual(result.corrected, true)
  assert.equal(Object.values(state.mastery)[0].correct, 1)
  // 精确撤销 B 仍走通
  ;({ state, result } = dispatch(state, { type: 'answer', text: '', correctsPrevious: true, targetEvidenceId: evidenceB, revokeId: 'revoke-b' }))
  assert.equal(result.corrected, true)
  assert.equal(Object.values(state.mastery).reduce((n, r) => n + (r.correct || 0), 0), 0)
})

test('缺失 confidence 的明确 verdict 降级 unclear 不记账，补上后同 callId 可重记', () => {
  let { state, result } = dispatch(emptyState(), {
    type: 'plan', topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 1 }],
  })
  // verdict=correct 但缺 confidence
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', callId: 'nc1' }))
  assert.equal(result.judgement, 'unclear', '缺 confidence 不能全额记账')
  assert.equal(Object.values(state.mastery).reduce((n, r) => n + r.evidence, 0), 0, '不更新掌握度证据')
  assert.equal(state.processedAnswers.length, 0, '不消费 callId')
  assert.equal(result.evidenceId, null)
  // confidence 显式 null / 0 同样不记账（Number(null)=0 的坑）
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: null, callId: 'nc1' }))
  assert.equal(result.judgement, 'unclear')
  ;({ state, result } = dispatch(state, { type: 'answer', text: '就是花掉的钱', verdict: 'incorrect', confidence: 0, errorType: 'concept', callId: 'nc2' }))
  assert.equal(result.judgement, 'unclear')
  assert.equal(Object.values(state.mastery).reduce((n, r) => n + r.evidence + r.wrong, 0), 0)
  // 补上 confidence 后同一 callId 重记成功
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: 0.9, callId: 'nc1' }))
  assert.notEqual(result.duplicate, true)
  assert.equal(Object.values(state.mastery)[0].correct, 1)
  assert.ok(result.evidenceId)
})

test('无 callId 指纹兜底：时间窗内相同答案去重，超窗后可再成新证据', () => {
  let { state, result } = dispatch(emptyState(), {
    type: 'plan', topic: '机会成本',
    steps: [{ concept: '机会成本定义', goal: '放弃的最高价值', check: '机会成本是什么？', difficulty: 1 }],
  })
  const t0 = 1800000000000
  const answer = { type: 'answer', text: '就是花掉的钱', verdict: 'incorrect', confidence: 0.9, errorType: 'concept' }
  ;({ state, result } = dispatch(state, { ...answer, now: t0 }))
  assert.equal(Object.values(state.mastery)[0].wrong, 1)
  // 窗内（30 秒后）相同答案、无 callId：视为重试去重（标点/空格差异也算同一回答）
  ;({ state, result } = dispatch(state, { ...answer, text: '就是 花掉的钱', now: t0 + 30000 }))
  assert.equal(result.duplicate, true, '时间窗内相同答案去重')
  assert.equal(Object.values(state.mastery)[0].wrong, 1, '不重复记账')
  // 窗外（61 秒后）相同答案：合法重复作答，成为新证据
  ;({ state, result } = dispatch(state, { ...answer, now: t0 + 61000 }))
  assert.notEqual(result.duplicate, true, '超窗后相同答案允许再成新证据')
  assert.equal(Object.values(state.mastery)[0].wrong, 2)
  // 窗内不同答案不受影响
  ;({ state, result } = dispatch(state, { type: 'answer', text: '机会成本是放弃的最高价值', verdict: 'correct', confidence: 0.9, now: t0 + 62000 }))
  assert.notEqual(result.duplicate, true)
  assert.equal(Object.values(state.mastery)[0].correct, 1)
})
