/**
 * TutorFlow 宿主插件（DeepSeek Harness 0.2.x–0.4.x）。
 *
 * 注册九个教学工具、一段系统提示、一个运行时技能。
 * 它自己不调用任何模型——讲解内容由宿主当前配置的模型生成，
 * 这个插件负责把「像一位好老师那样教」所需要的形状、状态和记忆管起来。
 */
import { dispatch, emptyState, formatCoach } from './lib/engine.js'
import { promptSectionText, skillBody } from './lib/prompt.js'
import { createStore, resolveDataDir } from './lib/store.js'
import { recallLocal, recallSessions } from './lib/recall.js'

export const name = 'tutorflow'
export const inject = ['tools', 'systemPrompt', 'skills']

const COACH_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  description: 'TutorFlow coach directive. Follow say, ask, and forbid. Do not add a second question.',
}

const MODE_ENUM = ['scaffold', 'exam', 'gap', 'brief', 'explore']
const INTENT_ENUM = ['learn', 'quick', 'exam', 'review', 'explore']
const KNOWLEDGE_ENUM = ['concept', 'principle', 'procedure', 'code', 'math', 'data', 'open', 'fact', 'skill', 'mixed']
const VERDICT_ENUM = ['correct', 'partial', 'wrong', 'incorrect', 'unclear']
const ERROR_ENUM = ['concept', 'procedure', 'computation', 'reading', 'recall', 'expression', 'unknown', 'none']
const HINT_ENUM = ['light', 'idea', 'formula', 'solution']
const PLOT_ENUM = ['function', 'normal_pdf', 'normal_cdf', 'integral', 'coordinate', 'concept_map', 'flowchart', 'discrete_vs_continuous', 'bar', 'series', 'table', 'tree', 'timeline', 'code']

function tool({ name: toolName, description, properties, required, run }) {
  return {
    name: toolName,
    description,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties,
      required: required || [],
    },
    isConcurrencySafe: () => false,
    presentCall() {
      return { card: 'generic', title: 'TutorFlow', kind: 'other' }
    },
    output: {
      schema: COACH_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: formatCoach(value) }]
      },
    },
    async execute(args, exec) {
      return run(args && typeof args === 'object' ? args : {}, exec)
    },
  }
}

const STEP_ITEM = {
  type: 'object',
  additionalProperties: false,
  properties: {
    concept: { type: 'string', description: '这一步要建立或检验的知识点，用学生听得懂的名字。' },
    goal: { type: 'string', description: '这一步要达成什么，一句话。' },
    check: { type: 'string', description: '检验这一步是否真懂的那一个问题。只写一个问句。' },
    move: { type: 'string', description: '可选的讲解动作，例如 anchor / explain / check / trace。' },
    difficulty: { type: 'integer', description: '1 到 5。' },
  },
  required: ['concept'],
}

/**
 * 构造九个工具。
 * @param {object} store createStore 返回的存储对象。
 * @param {object} [host] 宿主可选能力：sessionSearch 为 DSH 0.4 的会话全文搜索服务
 *   （或返回它的函数），没有时 tutorflow_recall 只查本地学习记录。
 */
export function createTutorTools(store, host = {}) {
  const commit = (action) => {
    // 锁内 read→dispatch→write：多进程不丢更新；reset 确认后先备份再清。
    if (action.type === 'progress' && action.action === 'reset' && action.confirm === 'reset') store.backup?.()
    if (typeof store.transact === 'function') return store.transact((before) => dispatch(before, action))
    const { state, result } = dispatch(store.read(), action)
    store.write(state)
    return result
  }
  return [
    tool({
      name: 'tutorflow_start',
      description:
        '开始或切换一个学习话题。学生提出任何想弄懂的问题（不限学科）、贴来一道题、或要求从头学时先调用。'
        + '会判断这是要快速答案还是要系统学、属于哪一类知识，并给出这条路线上的第一个教学动作和唯一那个问题。'
        + '课程库之外的话题同样适用。',
      properties: {
        question: { type: 'string', description: '学生原话或问题的完整表述，越长越好判断。' },
        topic: { type: 'string', description: '话题简称。不填则由 question 里提取。' },
        subject: { type: 'string', description: '学科。不填由引擎判断，例如物理、经济、计算机。' },
        chapter: { type: 'string', description: '章节，可不填。' },
        mode: { type: 'string', enum: MODE_ENUM, description: '教学姿态。不填由意图推断。' },
        intent: { type: 'string', enum: INTENT_ENUM, description: '学生的意图。你比关键词更懂上下文时可以直接指定。' },
        knowledgeType: { type: 'string', enum: KNOWLEDGE_ENUM, description: '知识类型。不填由引擎判断。' },
        problem: { type: 'string', description: '题目原文。有它就走解题带练。' },
        note: { type: 'string', description: '学生补充的话，例如没学过、听不懂、只要结论。' },
        level: { type: 'string', enum: ['beginner', 'partial', 'advanced', 'unknown'], description: '你判断的学生基础。' },
      },
      required: [],
      run: (args) => commit({ type: 'start', ...args }),
    }),
    tool({
      name: 'tutorflow_plan',
      description:
        '为一个话题提交你自己拟的教学路线，覆盖引擎给的通用骨架。每步只要一个概念名和一道检查题。'
        + '路线会被校验：最多八步、概念不重复、每题只问一个问句。返回第一步该做的动作。'
        + '小模型可以跳过这个工具，引擎骨架足以支撑完整教学。',
      properties: {
        topic: { type: 'string', description: '话题。不填沿用当前话题。' },
        approach: { type: 'string', description: '一句话说明这条路线的讲法要点。' },
        knowledgeType: { type: 'string', enum: KNOWLEDGE_ENUM, description: '知识类型。' },
        steps: { type: 'array', items: STEP_ITEM, description: '教学路线，三到六步最合适。' },
      },
      required: ['steps'],
      run: (args) => commit({ type: 'plan', ...args }),
    }),
    tool({
      name: 'tutorflow_ingest',
      description:
        '资料摄入：学生丢来一堆资料（PPT/课件、题目、书上划的重点、课堂录音转写、拍下的书页图片、笔记）想让你带着学时，先把资料读完盘点，'
        + '再调用本工具提交概念清单。盘点分工：课件定顺序；划重点、以及录音里老师交代的考试内容标 priority=must（或 examHint=true）排最前；'
        + '题目优先写成对应概念的 check 检查题，不要先给答案；拍的书页先识别、回原页核对，看不清或拿不准的标 uncertain=true，绝不要编造看不清的内容。'
        + '每步写清 source 出处。引擎按优先级分批排路线（每批最多八步，其余排队），返回第一步；一批讲完后传 continue=true 继续下一批，不用重新提交清单。',
      properties: {
        topic: { type: 'string', description: '这批资料的主题，例如「概率论期末复习」。' },
        subject: { type: 'string', description: '学科。' },
        chapter: { type: 'string', description: '章节，可不填。' },
        purpose: { type: 'string', enum: ['exam', 'learn', 'review'], description: 'exam 按考试优先级排，learn 系统学，review 复习。不填按 learn。' },
        knowledgeType: { type: 'string', enum: KNOWLEDGE_ENUM, description: '知识类型。不填沿用当前判断。' },
        continue: { type: 'boolean', description: '继续上一批资料排队的概念时传 true，不用再提交 concepts。' },
        sources: {
          type: 'array',
          description: '资料来源清单。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              kind: { type: 'string', enum: ['slides', 'problems', 'notes', 'transcript', 'page_image', 'text', 'other'], description: 'slides 课件/PPT，problems 题目，notes 笔记/划重点，transcript 录音转写，page_image 拍的书页，text 文本资料。' },
              title: { type: 'string', description: '这份资料的名字或范围，例如「第3章课件」「最后一节课录音」。' },
              emphasis: { type: 'string', description: '这份资料里被强调的内容，例如老师交代的考试范围、划的重点。' },
            },
            required: ['kind'],
          },
        },
        concepts: {
          type: 'array',
          description: '盘点出的概念清单。同一概念在多份资料出现时可以重复提交，引擎会合并出处并取最高优先级。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              concept: { type: 'string', description: '概念名，用学生听得懂的名字。' },
              goal: { type: 'string', description: '这一步要达成什么，一句话。' },
              check: { type: 'string', description: '检查题，只写一个问句。有原题优先用原题改写，不要带答案。' },
              source: { type: 'string', description: '出处，例如「划重点 p.42」「最后一节课老师交代」「课件第3章」。' },
              priority: { type: 'string', enum: ['must', 'should', 'later'], description: 'must 必考/重点，should 应会，later 了解即可。' },
              examHint: { type: 'boolean', description: '老师明确交代会考时传 true，等同 must。' },
              uncertain: { type: 'boolean', description: '拍的书页/转写识别不确定时传 true，引擎会先让学生核对再讲。' },
              difficulty: { type: 'integer', description: '1 到 5。' },
            },
            required: ['concept'],
          },
        },
      },
      required: [],
      run: (args) => commit({ type: 'ingest', ...args }),
    }),
    tool({
      name: 'tutorflow_answer',
      description:
        '记录并分析学生的回答，返回下一个教学动作。你要给出自己的判定与错误类型：引擎据此决定是换讲法、把问题变小、'
        + '退回更基础的一层，还是换条件再确认一次。答对一次不会直接进入下一步。不在考题里时也可以先用它做诊断。',
      properties: {
        text: { type: 'string', description: '学生原话。' },
        verdict: { type: 'string', enum: VERDICT_ENUM, description: '你的判定。拿不准就填 unclear，引擎会继续追问而不是放行。' },
        judgement: { type: 'string', enum: VERDICT_ENUM, description: 'verdict 的旧名字，二者等价。' },
        errorType: { type: 'string', enum: ERROR_ENUM, description: '错在哪一类：概念、步骤、计算、审题、记忆、表达；看不准就填 unknown，不要硬归概念。' },
        evidence: { type: 'string', description: '一句话说清缺了什么，会写进记忆。' },
        confidence: { type: 'number', description: '0 到 1，你对这次判定的把握（模型的把握，不是学生的）。给明确 verdict（correct/partial/incorrect）时必须带 confidence：缺失或低于 0.4 引擎会把判定降级为 unclear 追问、不记账，防误判污染掌握度。' },
        callId: { type: 'string', description: '幂等键：为这一次学生回答生成一个稳定 ID，宿主/模型重试同一回答时复用同一个 callId，引擎不会重复记账推进。不传时引擎用同一步+回答指纹+60 秒时间窗兜底去重，超窗后相同答案可再成新证据。' },
        correctsPrevious: { type: 'boolean', description: '撤销已记账证据（判定误判时用）。传 true 时只撤销不记新账，撤销后按更正判定重新调用本工具。请同时带 targetEvidenceId 与 revokeId 精确指定要撤销的那条。' },
        targetEvidenceId: { type: 'string', description: '撤销目标证据 ID：记账时返回的 evidenceId。带上时只撤销指定证据，目标已撤销/不存在则幂等返回，绝不误删最新证据。' },
        revokeId: { type: 'string', description: '撤销请求幂等键：为这一次撤销生成稳定 ID，重试复用同一 revokeId 不会重复执行。必须与 targetEvidenceId 一起传。' },
        studentConfidence: { type: 'string', enum: ['guess', 'hesitant', 'confident'], description: '学生自报确定度：guess 猜的 / hesitant 没把握 / confident 确定。关键检查题顺带问一句即可，不要每题审问；学生没说就不要填、更不要替他猜。自报只作参考，引擎会与对错、提示深度对照记账并长期算校准度。' },
      },
      required: ['text'],
      run: (args) => commit({ type: 'answer', text: args.text, verdict: args.verdict, judgement: args.judgement, errorType: args.errorType, evidence: args.evidence, confidence: args.confidence, studentConfidence: args.studentConfidence, callId: args.callId, correctsPrevious: args.correctsPrevious, targetEvidenceId: args.targetEvidenceId, revokeId: args.revokeId }),
    }),
    tool({
      name: 'tutorflow_hint',
      description:
        '分级提示。light 只指方向，idea 给思路骨架，formula 给关键关系式，solution 才给完整解答。'
        + '前三级不要越过一级去说后面的内容；给了完整解答之后必须收一句可迁移的方法。',
      properties: {
        level: { type: 'string', enum: HINT_ENUM, description: '提示等级。' },
      },
      required: ['level'],
      run: (args) => commit({ type: 'hint', level: args.level }),
    }),
    tool({
      name: 'tutorflow_plot',
      description:
        '用本地 SVG 画出当前讲解真正需要的那一张图，不访问网络。支持函数曲线、正态密度与分布函数、积分区域、坐标、'
        + '知识结构、流程图、离散连续对照，以及跨学科通用的柱状图、多曲线对照、表格、结构树、时间线、代码执行追踪。'
        + '主动调用：讲到关系、变化、结构、对照、流程就配图，不要等学生要求；图确实帮不上忙才不画。',
      properties: {
        kind: { type: 'string', enum: PLOT_ENUM, description: '图形类型。' },
        title: { type: 'string', description: '图题，写清这张图在说明什么。' },
        caption: { type: 'string', description: '图下的一句话说明。' },
        expr: { type: 'string', description: '函数表达式，变量 x。例如 exp(-x^2/2) 或 (1/2)*exp(-abs(x))。' },
        curves: { type: 'string', description: '多条曲线，用逗号分隔的表达式，例如 "sin(x),cos(x)"。' },
        data: { type: 'string', description: '数据点，每对 x,y 用逗号，行之间用分号。例如 "1,2;2,5;3,4"。' },
        labels: { type: 'string', description: '柱状图的标签，用 | 分隔。' },
        values: { type: 'string', description: '柱状图的数值，用逗号分隔。' },
        unit: { type: 'string', description: '纵轴单位。' },
        headers: { type: 'string', description: '表格表头，用 | 分隔。' },
        rows: { type: 'string', description: '表格行，每行用 | 分隔，换行或 ;; 分行。' },
        tree: { type: 'string', description: '结构树，用 "根>子>孙" 表达层级，多条用 | 分隔。' },
        events: { type: 'string', description: '时间线事件，格式 "时间:事件"，多条用 | 分隔。' },
        code: { type: 'string', description: '要追踪的代码，多行文本。' },
        trace: { type: 'string', description: '执行追踪注释，格式 "行号:说明"，多条用 | 分隔。' },
        mu: { type: 'number', description: '正态均值。' },
        sigma: { type: 'number', description: '正态标准差，必须为正。' },
        shadeFrom: { type: 'number', description: '阴影左端。' },
        shadeTo: { type: 'number', description: '阴影右端。' },
        a: { type: 'number', description: '积分下限。' },
        b: { type: 'number', description: '积分上限。' },
        xMin: { type: 'number', description: '横轴左端。' },
        xMax: { type: 'number', description: '横轴右端。' },
        chain: { type: 'string', description: '线性知识结构，用 | 分隔。' },
        steps: { type: 'string', description: '流程步骤，用 | 分隔。' },
        points: {
          type: 'array',
          description: '坐标点，每条带 x、y 与可选 label。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              x: { type: 'number' },
              y: { type: 'number' },
              label: { type: 'string' },
            },
            required: ['x', 'y'],
          },
        },
      },
      required: ['kind'],
      run: (args) => commit({ type: 'plot', ...args }),
    }),
    tool({
      name: 'tutorflow_mode',
      description:
        '切换课堂姿态：scaffold 系统学习，exam 解题带练，gap 查漏补缺，brief 快速解释，explore 自主探索。'
        + '姿态只改课堂气氛和长度，不限制你能怎么讲。',
      properties: {
        mode: { type: 'string', enum: MODE_ENUM, description: '目标姿态。' },
        reason: { type: 'string', description: '学生原话。' },
      },
      required: ['mode'],
      run: (args) => commit({ type: 'mode', mode: args.mode, reason: args.reason }),
    }),
    tool({
      name: 'tutorflow_progress',
      description:
        '查看、导出、清除或复习本地学习记录。记录写在 DSH_HOME/dsh-tutorflow/state.json，和当前对话是否还在无关。'
        + '包含掌握度与置信度、错题类型、该复习的知识点。也能设置节奏和模型能力档。',
      properties: {
        action: { type: 'string', enum: ['get', 'export', 'reset', 'set', 'review'], description: 'get 查看，export 导出，reset 清除，set 更新设置，review 开始复习最该复习的那个。' },
        subject: { type: 'string', description: '学科。' },
        chapter: { type: 'string', description: '章节。' },
        pace: { type: 'string', enum: ['slow', 'normal'], description: '节奏。' },
        modelTier: { type: 'string', enum: ['small', 'standard', 'strong'], description: '模型能力档。small 时引擎承担更多判断。' },
        confirm: { type: 'string', description: 'action=reset 时必须传 "reset" 才真的清除（会先备份旧文件）；不传只提示确认、不清记录。' },
      },
      required: ['action'],
      run: (args) => commit({ type: 'progress', ...args }),
    }),
    tool({
      name: 'tutorflow_recall',
      description:
        '回忆以前学过的内容：查本地学习记录里的知识点掌握度、错题与当前路线；宿主是 DSH 0.4 且启用会话全文搜索时，'
        + '还会搜当前工作区以前的会话里讲过的话。学生问「上次讲的那个」「我之前错在哪」、或新话题与旧知识相关时先调用，'
        + '把旧知识接上再往下教。只读，不改变学习状态。',
      properties: {
        query: { type: 'string', description: '要回忆的知识点或关键词，例如「概率密度」或「链式法则」。' },
        limit: { type: 'integer', description: '最多返回几条，默认 8，上限 20。' },
      },
      required: ['query'],
      run: async (args, exec) => {
        const query = String(args.query || '').trim()
        const limit = Math.max(1, Math.min(20, Number(args.limit) || 8))
        const state = safeRead(store)
        const local = recallLocal(state, query, limit)
        let sessions = null
        try {
          const service = typeof host.sessionSearch === 'function' ? host.sessionSearch() : host.sessionSearch
          sessions = await recallSessions(service, {
            query,
            cwd: exec?.agent?.session?.header?.cwd,
            sessionId: exec?.agent?.session?.id,
            signal: exec?.signal,
            limit: Math.min(5, limit),
          })
        } catch {
          sessions = null
        }
        return {
          mode: state.mode || 'scaffold',
          modeLabel: '回忆',
          phase: state.phase || 'idle',
          knowledgeType: state.knowledgeType || 'concept',
          subject: state.subject || '',
          say: local.length || sessions?.length
            ? '把下面找到的旧记录接上：先用一句话提醒学生上次学到哪、错在哪，再决定是复习还是往下讲。不要把记录原文念出来。'
            : '本地记录和以前的会话里都没有找到相关内容。不要假装记得，按新话题正常开始教学。',
          forbid: ['不要编造学生以前学过或错过的内容。', '不要一次抛出多条旧记录逐条盘问。'],
          ask: '',
          recall: { query, local, sessions },
        }
      },
    }),
  ]
}

export function apply(ctx, options = {}) {
  const store = options.store || createStore(options.dataDir || resolveDataDir())
  const effect = (fn) => {
    if (typeof ctx.effect === 'function') ctx.effect(fn)
    else {
      const dispose = fn()
      return dispose
    }
  }
  for (const definition of createTutorTools(store, { sessionSearch: () => (typeof ctx.get === 'function' ? ctx.get('sessionSearch') : ctx.sessionSearch) })) {
    effect(() => ctx.tools.register(definition))
  }
  if (ctx.systemPrompt?.section) {
    effect(() => ctx.systemPrompt.section({
      name: 'tutorflow',
      order: 55,
      interpolate: false,
      text: () => promptSectionText(safeRead(store)),
    }))
  }
  if (ctx.skills?.register) {
    effect(() => ctx.skills.register({
      name: 'tutorflow',
      description: '像私人教师那样讲任何科目：先判断要不要上课，再一步一步讲、一次只问一个问题、按回答调整。',
      content: skillBody(),
      source: 'runtime',
    }))
  }
  return { dataDir: store.dir }
}

function safeRead(store) {
  try { return store.read() } catch { return emptyState() }
}
