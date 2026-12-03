import { randomUUID } from "node:crypto"
import { Plugin } from "@opencode/plugin"

// warm-sessions 代码骨架：统一事件流 + 每会话 reducer。
// 只表达事件、状态、效果和适配器的分工，不包含业务实现。
// 设计文档：docs/opencode/plugins/warm-sessions.md

const DEFAULT_PROMPT =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK"

const DEFAULTS = {
  prompt: DEFAULT_PROMPT,
  /** ping 间隔；无 TTL 路径下同时作为假定缓存寿命。 */
  intervalMs: 25 * 60_000,
  /** 保温窗口，从最近一次真实请求锚点算。 */
  durationMs: 12 * 60 * 60_000,
} as const

/** 存储布局 A：每个会话一个 key，value 显式存 enabled。 */
const SESSION_PREFIX = "session:"

const WARM_MARK = "☀️"
const STOP_MARK = "💤"

type SessionID = string

type Config = {
  prompt: string
  intervalMs: number
  durationMs: number
}

type Usage = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

type StoredState = {
  enabled: boolean
  anchor?: number
}

type StopReason = "no_request" | "expired" | "idle" | "compacted" | "cache_miss"

type State = {
  enabled: boolean
  /** 最后一次成功 ping；持久化。 */
  pingAnchor?: number
  /** 最近一次真实请求；从 context / 事件重建，不持久化。 */
  realAnchor?: number
  /** 已开始、尚未成功结束的真实请求 dispatch 时间；不持久化。 */
  pendingAt?: number
  /** 运行时停止原因；不持久化。 */
  stopReason?: StopReason
  /** 丢弃重排后的旧 ping 结果；不持久化。 */
  generation: number
  /** 部分 miss 判定基线；不持久化，待调研后定。 */
  lastUsage?: Usage
}

// ------------------------------------------------------------------ 输入事件

type EventPayload =
  | { type: "intent.enable"; at: number }
  | { type: "intent.disable"; at: number; reason: "off" | "archived" }
  | {
      type: "state.restored"
      at: number
      stored?: StoredState
      /** 从 session.context 找到的最近真实请求锚点。 */
      realAnchor?: number
      /** 最新 completed compaction 的时间，作为锚点有效性的下界。 */
      compactionAt?: number
    }
  | { type: "request.started"; at: number }
  | { type: "request.succeeded"; at: number; usage?: Usage }
  | { type: "request.failed"; at: number; usage?: Usage }
  | { type: "compaction.started"; at: number }
  | { type: "compaction.ended"; at: number }
  | { type: "timer.fired"; now: number }
  | { type: "ping.succeeded"; at: number; usage: Usage; generation: number }
  | { type: "ping.failed"; at: number; generation: number; error?: string }
  | { type: "session.archived"; at: number }
  | { type: "session.deleted"; at: number }

/**
 * 输入事件。id 用来去重：外部事件用 OpenCode 的 eventID；
 * hook/timer 事件必须用稳定 key，不能每次随机生成，否则 reload 重叠会重复处理。
 */
type Event = EventPayload & { id: string }

// ------------------------------------------------------------------ 效果

type Effect =
  | { type: "schedule"; at: number }
  | { type: "cancelTimer" }
  | { type: "persist"; snapshot: StoredState }
  | { type: "removeStored" }
  | { type: "ping"; generation: number }
  | { type: "setTitle"; mark?: typeof WARM_MARK | typeof STOP_MARK }
  | { type: "log"; event: string; fields?: Record<string, unknown> }

type Result = {
  state: State
  effects: Effect[]
}

type Ctx = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

// ------------------------------------------------------------------ 纯核心

const keyOf = (sessionID: SessionID) => `${SESSION_PREFIX}${sessionID}`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isStoredState = (value: unknown): value is StoredState =>
  isRecord(value) &&
  typeof value.enabled === "boolean" &&
  (value.anchor === undefined || (typeof value.anchor === "number" && Number.isFinite(value.anchor)))

const freshState = (): State => ({ enabled: false, generation: 0 })

const readConfig = (options: Readonly<Record<string, unknown>> | undefined): Config => {
  // TODO(设计 §6)：照官方解析 interval / duration；MVP 只走无 TTL 路径。
  return {
    prompt: typeof options?.prompt === "string" ? options.prompt : DEFAULTS.prompt,
    intervalMs: DEFAULTS.intervalMs,
    durationMs: DEFAULTS.durationMs,
  }
}

/**
 * 纯 reducer：只决定状态和效果，不读 I/O、不读当前时间。
 * 每个分支的 TODO 对应设计文档的“事件目录 / 停止判据 / 持久化”。
 */
const reduce = (config: Config, state: State, event: Event): Result => {
  void config

  switch (event.type) {
    case "intent.enable":
      // TODO：enabled=true；清除 stopReason；读事实后 schedule 或 stop；persist。
      void event
      return { state, effects: [] }
    case "intent.disable":
      // TODO：enabled=false；cancelTimer；persist tombstone；setTitle 无标记。
      void event
      return { state, effects: [] }
    case "state.restored":
      // TODO：合并持久化快照与真实锚点；处理 compaction 下界；schedule 或 stop。
      void event
      return { state, effects: [] }
    case "request.started":
      // TODO：pendingAt=at；cancelTimer；不刷新锚点/窗口。
      void event
      return { state, effects: [] }
    case "request.succeeded":
      // TODO：有 tokens 才 realAnchor=pendingAt、刷新窗口、schedule；清 pendingAt。
      void event
      return { state, effects: [] }
    case "request.failed":
      // TODO：丢弃 pendingAt；不刷新锚点/窗口；失败/中断不作为缓存证据。
      void event
      return { state, effects: [] }
    case "compaction.started":
    case "compaction.ended":
      // TODO：stop(compacted)；cancelTimer；setTitle(💤)。
      void event
      return { state, effects: [] }
    case "timer.fired":
      // TODO：窗口/缓存检查；stop 或 ping(generation)。
      void event
      return { state, effects: [] }
    case "ping.succeeded":
      // TODO：旧 generation 丢弃；total=0/read=0/write>read 停；否则更新 pingAnchor、
      // persist、schedule；部分 miss 比例待调研。
      void event
      return { state, effects: [] }
    case "ping.failed":
      // TODO：不更新锚点；log；按官方排下一间隔；窗口继续。
      void event
      return { state, effects: [] }
    case "session.archived":
      // TODO：与 intent.disable(archived) 走同一分支。
      void event
      return { state, effects: [] }
    case "session.deleted":
      // TODO：结束生命周期；cancelTimer；removeStored。
      void event
      return { state, effects: [] }
  }
}

// ------------------------------------------------------------------ 运行时

type SessionRuntime = {
  state: State
  queue: Event[]
  draining: boolean
  /** 最近处理过的 eventID；reload 重叠时去重。TODO：限制大小。 */
  seen: Set<string>
  timer?: ReturnType<typeof setTimeout>
}

type Warm = {
  readonly ctx: Ctx
  readonly config: Config
  /** 本次插件实例标识；旧实例的 timer/事件不得生效。 */
  readonly instance: string
  readonly sessions: Map<SessionID, SessionRuntime>
}

const runtimeOf = (warm: Warm, sessionID: SessionID): SessionRuntime => {
  const existing = warm.sessions.get(sessionID)
  if (existing) return existing
  const created: SessionRuntime = { state: freshState(), queue: [], draining: false, seen: new Set() }
  warm.sessions.set(sessionID, created)
  return created
}

const runEffect = async (warm: Warm, sessionID: SessionID, effect: Effect): Promise<void> => {
  const runtime = runtimeOf(warm, sessionID)

  switch (effect.type) {
    case "schedule":
      // TODO：清旧 timer，按 effect.at 排一次 timer.fired；
      // 回调里校验 warm.instance 仍是当前实例，并生成稳定 eventID。
      void runtime
      void effect
      return
    case "cancelTimer":
      // TODO：clearTimeout；timer=undefined。
      void runtime
      return
    case "persist":
      // TODO：ctx.storage.set(keyOf(sessionID), effect.snapshot)。
      void effect
      return
    case "removeStored":
      // TODO：ctx.storage.remove(keyOf(sessionID))。
      return
    case "ping":
      // TODO：ctx.session.generate；结果投递 ping.succeeded/failed，带 generation
      // 和稳定 eventID（例如 instance + sessionID + generation + result）。
      void effect
      return
    case "setTitle":
      // TODO：在现有标题上增删 ☀️ / 💤，不覆盖手动改名。
      void effect
      return
    case "log":
      // TODO：用 OpenCode 日志记录；不写自定义日志文件。
      void effect
      return
  }
}

/** 事件入口：同一会话 FIFO，串行归约；效果异步执行。 */
const dispatch = (warm: Warm, sessionID: SessionID, event: Event): void => {
  const runtime = runtimeOf(warm, sessionID)
  if (runtime.seen.has(event.id)) return
  runtime.seen.add(event.id)
  runtime.queue.push(event)
  if (runtime.draining) return

  runtime.draining = true
  try {
    while (runtime.queue.length > 0) {
      const next = runtime.queue.shift()
      if (next === undefined) continue
      const result = reduce(warm.config, runtime.state, next)
      runtime.state = result.state
      for (const effect of result.effects) {
        void runEffect(warm, sessionID, effect).catch((error) => {
          // TODO：效果失败不能影响会话；记录日志后继续。
          void error
        })
      }
    }
  } finally {
    runtime.draining = false
  }
}

/** TODO(设计 §5)：分页 scan；读会话事实；投递 state.restored。 */
const restore = async (warm: Warm): Promise<void> => {
  void warm
}

// ------------------------------------------------------------------ 适配器

export default Plugin.define({
  id: "warm-sessions",
  async setup(ctx) {
    const warm: Warm = {
      ctx,
      config: readConfig(ctx.options),
      instance: randomUUID(),
      sessions: new Map(),
    }

    let localEventSeq = 0
    const localEvent = (payload: EventPayload, id?: string): Event => ({
      ...payload,
      id: id ?? `${warm.instance}:${++localEventSeq}`,
    })

    await restore(warm)

    await ctx.command.transform((editor) => {
      editor.add({
        name: "keep-warm",
        description: "为当前会话保温 prompt cache",
        async execute(input) {
          const argument = input.prompt.text.trim()
          const at = Date.now()

          if (argument === "off") {
            dispatch(warm, input.sessionID, localEvent({ type: "intent.disable", at, reason: "off" }))
            return
          }
          if (argument !== "") {
            // TODO：无效参数需要用户可见的错误；先不处理。
            return
          }
          dispatch(warm, input.sessionID, localEvent({ type: "intent.enable", at }))
        },
      })
    })

    await ctx.session.hook("context", async (event) => {
      // TODO：hook 没有 eventID；reload 去重需要稳定 key，例如 sessionID + 最后一条消息 id。
      dispatch(warm, event.sessionID, localEvent({ type: "request.started", at: Date.now() }))
    })

    await ctx.session.hook("compaction", async (event) => {
      // TODO：同上，compaction hook 也需要稳定去重 key。
      dispatch(warm, event.sessionID, localEvent({ type: "compaction.started", at: Date.now() }))
    })

    await ctx.session.hook("generate", async () => {
      // 自己的 ping 也会触发 generate hook；这里不处理。
    })

    // TODO(设计 §5)：事件适配器
    // session.archived -> dispatch(localEvent({ type: "session.archived", at }, event.id))
    // session.deleted  -> dispatch(localEvent({ type: "session.deleted", at }, event.id))
    // step.ended/failed -> request.succeeded/failed（带 usage；中断 tokens=null）
    // 外部事件的 event.id 用作去重键。

    return () => {
      for (const runtime of warm.sessions.values()) {
        if (runtime.timer !== undefined) clearTimeout(runtime.timer)
      }
      warm.sessions.clear()
    }
  },
})
