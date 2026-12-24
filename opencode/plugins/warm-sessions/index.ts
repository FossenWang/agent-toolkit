import { randomUUID } from "node:crypto"
import { Plugin } from "@opencode/plugin/effect"
import type { RpcRegistration } from "@opencode/plugin/effect/rpc"
import { Cause, Context, DateTime, Deferred, Effect, Fiber, Queue, Schema, Scope, Stream } from "effect"
import { WarmRpc, type ButtonState as WarmButtonState, type Snapshot as WarmSnapshot } from "./rpc.ts"

// warm-sessions：按会话保温 prompt cache。
// 设计前提：同一 data dir 只有一个 server 进程。插件实例 = (进程, location)。
// 会话对象只在“归本实例管理且 enabled”时存在；队列由实例持有，独立于会话对象。
// 设计文档：docs/opencode/plugins/warm-sessions.md

const DEFAULTS = {
  prompt: "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK",
  allow: false,
  warmOnCreate: false,
  intervalMs: 8 * 60_000,
  durationMs: 180 * 60_000,
  /** 部分 miss 比例阈值；日志 ping 样本呈双峰（命中 ≥0.91、miss ≤0.03），保留 0.8，两侧余量都足够。 */
  minHitRate: 0.8,
} as const

const SESSION_PREFIX = "session:"
const WARM_MARK = "🌞"
const STOP_MARK = "💤"
const MARKS = /^(?:🌞|💤)\s*/
type TitleMark = typeof WARM_MARK | typeof STOP_MARK
const SCAN_LIMIT = 100
/** timer 晚触发一点不算缓存已死；只有明显超过寿命才停。 */
const TIMER_GRACE_MS = 5_000
/** 连续 cache_miss 容忍次数；provider 偶发回收会误伤，连续的 miss ping 本身已重建缓存。 */
const MISS_TOLERANCE = 1
let opSeq = 0
const nextOpId = () => ++opSeq

// ------------------------------------------------------------------ 类型

type WarmWindow = { durationMs: number; intervalMs: number }

type WarmModelConfig = Partial<WarmWindow> & { allow?: boolean; warmOnCreate?: boolean }

type WarmConfig = WarmWindow & {
  allow: boolean
  warmOnCreate: boolean
  prompt: string
  minHitRate: number
  /** `providerID/modelID` -> 覆盖全局策略。 */
  models: Record<string, WarmModelConfig>
}

type ModelRef = { providerID: string; id: string; variant?: string }

type PingEvidence = { at: number; model: ModelRef }

/** 会话状态的持久化子集。 */
type StoredState = Pick<SessionState, "enabled" | "pingAnchorAt" | "pingModel">

type StopReason =
  | "no_request"
  | "expired"
  | "idle"
  | "compacted"
  | "cache_miss"
  | "ping_failed"
  | "model_changed"
  | "model_disallowed"

type PingMissLog = { read: number; total: number; hit: number; minHitRate: number }

type PingResult = { kind: "warm" } | { kind: "stop"; reason: "no_request" | "cache_miss"; log?: PingMissLog }

type IntervalSource = "model" | "global"

type WarmSettings = WarmWindow & {
  allow: boolean
  warmOnCreate: boolean
  intervalSource: IntervalSource
}

type WarmthResult = { kind: "warm"; at: number } | { kind: "stop"; reason: "no_request" | "idle" | "expired" }

type PingSummary = {
  at: number
  result: "warm" | "no_request" | "cache_miss" | "failed"
  hitRate?: number
  durationMs: number
  missStreak?: number
  error?: string
}

type HitRate = {
  latest?: number
  cumulative?: number
}

type SessionState = {
  enabled: boolean
  /** 最后一次成功 ping 的时间锚点；持久化。 */
  pingAnchorAt?: number
  /** ping 锚点所属模型；与 pingAnchorAt 成对，持久化。 */
  pingModel?: ModelRef
  /** 最近一次确认的请求锚点（Step.Streamed / 成功或带 usage 的 assistant）；乐观锚点失败时回退到这里。仅内存，不持久化。 */
  requestAnchorAt?: number
  /** 确认请求锚点所属模型；仅内存。 */
  requestAnchorModel?: ModelRef
  /** 最近一次真实模型请求的 dispatch 时刻；Step.Started 写入。 */
  lastRequestAt?: number
  /** 最近请求的模型；仅内存。 */
  lastRequestModel?: ModelRef
  /** 响应体是否正在流式返回（Step.Started → Step.Streamed）；tool 相位不单独建模。 */
  requestStreaming: boolean
  /** 连续 ping 缓存未命中次数；仅内存，不持久化。 */
  missStreak: number
  /** 已停止保温（原因只进日志）；仅用于推导标题标记。 */
  stopped: boolean
  /** 最近一次停止原因；仅内存，不持久化。 */
  stopReason?: StopReason
  /** 最近一次 ping 结果摘要；仅内存，不持久化。 */
  lastPing?: PingSummary
  /** 当前 context 的命中率摘要；仅内存，不持久化。 */
  hitRate?: HitRate
  /** 当前 context 命中率累计分子/分母；仅内存，用于增量更新。 */
  hitRateReadSum: number
  hitRateTotalSum: number
}

/** 事件 handler 类型；WarmRuntime 由插件边界注入，不在函数间透传。 */
type Handler<E> = (event: E) => Effect.Effect<void, unknown, WarmRuntime>

/** 命令结果通道：handler 结束（成功或失败）时结算命令的 Deferred。 */
type EventReply = Deferred.Deferred<void, unknown>

type EventPayload =
  | { type: "intent.enable"; reply: EventReply }
  | { type: "intent.disable"; reply: EventReply }
  | { type: "session.created" }
  | { type: "session.archived" }
  | { type: "session.deleted" }
  | { type: "title.changed" }
  | { type: "model.changed"; model?: ModelRef }
  | { type: "session.moved" }
  | { type: "step.started"; model?: ModelRef }
  | { type: "step.streamed" }
  | { type: "step.ended"; usage: TokenUsageInfo }
  | { type: "step.failed"; usage?: TokenUsageInfo }
  | { type: "compaction.started" }
  | { type: "drain" }
  | { type: "timer.fired"; timerId: number }
  | { type: "ping.succeeded"; pingId: number; model?: ModelRef; usage: TokenUsageInfo; durationMs: number }
  | { type: "ping.failed"; pingId: number; model?: ModelRef; error?: string; durationMs: number }

type EventType = EventPayload["type"]
type EventOf<K extends EventType> = Extract<EventPayload, { type: K }> & EventMeta

type EventMeta = {
  id: string
  sessionId: string
  at: number
}

type Event = EventMeta & EventPayload

/** 事件的路由字段：bind 时可整体绑定。 */
type EventScope = {
  sessionId: string
  /** 事实发生时刻；缺省由 emit 补 Date.now() */
  at?: number
}

/** emit 的入参：还没生成 id 的事件草稿。 */
type EventDraft = EventScope & EventPayload

type WarmSession = {
  id: string
  state: SessionState
  settings: WarmSettings
  /** 上次成功写入的标题标记；仅内存，不持久化。 */
  appliedMark?: TitleMark
}

const DONE: Fiber.Fiber<void> = Effect.runSync(Effect.forkDetach(Effect.void, { startImmediately: true }))

type SessionQueue = {
  id: string
  events: Queue.Queue<Event, Cause.Done>
  worker: Fiber.Fiber<void>
  timer?: { fiber: Fiber.Fiber<void>; id: number; at: number }
  /** 最近一次 ping；已结束的 fiber 也留着，pollUnsafe 判断是否在跑。 */
  ping: Fiber.Fiber<void>
  /** 当前有效 ping 结果的身份；失效后清空。 */
  pingId?: number
}

/** 插件实例依赖：handler、timer、ping 和命令共享同一个 WarmPlugin。 */
export class WarmRuntime extends Context.Service<WarmRuntime, WarmPlugin>()(
  "agent-toolkit/warm-sessions/WarmRuntime",
) {}

type WarmEffect<A, E = never> = Effect.Effect<A, E, WarmRuntime>

type SessionInfo = Effect.Success<ReturnType<Plugin.Context["session"]["get"]>>
type ContextMessage = Effect.Success<ReturnType<Plugin.Context["session"]["context"]>>[number]
type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
type TokenUsageInfo = Effect.Success<ReturnType<Plugin.Context["session"]["generate"]>>["tokens"]

/** session API 用品牌 ID；内部事件里是普通 string。 */
const sid = (sessionID: string): SessionID => sessionID as SessionID

// ------------------------------------------------------------------ 日志

const PLUGIN = "warm-sessions"

const logInfo = (event: string, fields: Record<string, unknown> = {}) =>
  Effect.logInfo(event, fields).pipe(Effect.annotateLogs({ plugin: PLUGIN }))

const logDebug = (event: string, fields: Record<string, unknown> = {}) =>
  Effect.logDebug(event, fields).pipe(Effect.annotateLogs({ plugin: PLUGIN }))

// ------------------------------------------------------------------ 队列

export class WarmPlugin {
  id: string
  directory: string
  /** 实例目录里的登记顺序；只接管更旧的实例。 */
  seq = 0
  ctx: Plugin.Context
  config: WarmConfig
  sessions = new Map<string, WarmSession>()
  /** sessionID -> 队列；队列由本实例持有，生命周期独立于 WarmSession。 */
  queues = new Map<string, SessionQueue>()
  /** setup 期间的事件，restore 后统一入队；undefined 表示 setup 已完成。 */
  pending?: Event[] = []
  /** 已在 drain：停止接收新命令/事件，等在途工作。 */
  draining = false
  /** 队列 worker 的宿主 scope；worker 在队列结束后自行退出。 */
  queueScope: Scope.Scope
  drainEffect?: Effect.Effect<void, never, WarmRuntime>
  takeoverEffect?: Effect.Effect<void, never, WarmRuntime>
  /** 命令 transform 的 dispose，drain 开始时先执行。 */
  commandDispose?: Effect.Effect<void>
  /** warm-sessions RPC 注册句柄；用于推送 changed 事件。 */
  rpc?: RpcRegistration<typeof WarmRpc>
  subscription?: Fiber.Fiber<void>

  constructor(ctx: Plugin.Context, queueScope: Scope.Scope) {
    this.id = randomUUID()
    this.directory = ctx.location.directory
    this.ctx = ctx
    this.config = readConfig(ctx.options)
    this.queueScope = queueScope
  }

  sameLocation(info: SessionInfo): boolean {
    return (
      info.location.directory === this.ctx.location.directory &&
      info.location.workspaceID === this.ctx.location.workspaceID
    )
  }

  ownsSession(session: WarmSession): boolean {
    return this.sessions.get(session.id) === session
  }

  /** 全局配置 + model 覆盖；只查插件 options，不依赖模型列表。 */
  resolveWindow(model: ModelRef | undefined): WarmSettings {
    const local = model === undefined ? undefined : this.config.models[`${model.providerID}/${model.id}`]
    const allow = local?.allow ?? this.config.allow
    const warmOnCreate = local?.warmOnCreate ?? this.config.warmOnCreate
    const intervalMs = local?.intervalMs ?? this.config.intervalMs
    const durationMs = local?.durationMs ?? this.config.durationMs
    const intervalSource: IntervalSource = local?.intervalMs === undefined ? "global" : "model"
    return { allow, warmOnCreate, intervalMs, durationMs, intervalSource }
  }

  /** 幂等创建会话队列；不看 `sessions`，没有 WarmSession 也能接收事件。drain 后拒绝新建。 */
  ensureQueue(sessionId: string): WarmEffect<SessionQueue, Error> {
    const warm = this
    return Effect.gen(function* () {
      const existing = warm.queues.get(sessionId)
      if (existing !== undefined) return existing
      if (warm.draining) return yield* Effect.fail(new Error("实例已关闭"))

      const events = yield* Queue.unbounded<Event, Cause.Done>()
      const queue: SessionQueue = { id: sessionId, events, worker: undefined as never, ping: DONE, pingId: undefined }
      queue.worker = yield* runQueueWorker(queue).pipe(Effect.forkIn(warm.queueScope))
      warm.queues.set(sessionId, queue)
      return queue
    })
  }

  /** 生产者唯一入口：补齐 at / id，按需入队。 */
  emit(draft: EventDraft): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      const at = draft.at ?? Date.now()
      const event = {
        ...draft,
        at,
        id: `${draft.type}:${draft.sessionId}:${at}`,
      } as Event

      if (warm.pending !== undefined) {
        warm.pending.push(event)
        return
      }

      yield* warm.enqueue(event)
    })
  }

  /** setup 结束：把 pending 一次性入队。 */
  flushPending(): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      const pending = warm.pending?.splice(0) ?? []
      warm.pending = undefined
      if (warm.draining) return

      yield* Effect.forEach(pending, (event) => warm.enqueue(event), { discard: true })
    })
  }

  /** 按需绑定路由字段，后续只传 payload；at 缺省时由 emit 补 Date.now()。 */
  bind(scope: EventScope): (payload: EventPayload) => WarmEffect<void> {
    return (payload) => this.emit({ ...scope, ...payload })
  }

  /** 唤醒空队列并等待所有 worker 排空；用于 takeover 和 cleanup。 */
  drainQueues(): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      warm.draining = true
      yield* warm.signalQueues()

      while (warm.queues.size > 0) {
        yield* Effect.forEach(
          [...warm.queues.values()],
          (queue) => Fiber.await(queue.worker),
          { discard: true },
        )
        if (warm.queues.size > 0) yield* warm.signalQueues()
      }
    })
  }

  /** 唤醒所有队列 worker：drain 时即使队列为空也要让 worker 走到退出判断。 */
  signalQueues(): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      yield* Effect.forEach(
        [...warm.queues.values()],
        (queue) =>
          Effect.sync(() => {
            const at = Date.now()
            Queue.offerUnsafe(queue.events, {
              type: "drain",
              sessionId: queue.id,
              at,
              id: `drain:${queue.id}:${at}`,
            } as Event)
          }),
        { discard: true },
      )
    })
  }

  enqueue(event: Event): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      const queue = warm.queues.get(event.sessionId)
      if (queue === undefined) return

      yield* Queue.offer(queue.events, event)
    })
  }

  endQueue(queue: SessionQueue): void {
    if (this.queues.get(queue.id) === queue) this.queues.delete(queue.id)
    Queue.endUnsafe(queue.events)
  }
}


/** 每会话串行消费；同一 session 只有一个 worker。 */
function runQueueWorker(queue: SessionQueue): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    while (true) {
      // 只有队列正常 end 才返回；fiber 中断继续向上抛。
      const event = yield* Queue.take(queue.events).pipe(
        Effect.catchIf(Cause.isDone, () => Effect.succeed(undefined)),
      )
      if (event === undefined) return

      yield* handleEvent(event)

      const idle = Queue.sizeUnsafe(queue.events) === 0 && queue.ping.pollUnsafe() !== undefined
      if (idle && (warm.draining || !warm.sessions.has(event.sessionId))) {
        warm.endQueue(queue)
        return
      }
    }
  })
}

const NOTIFY_EVENTS = new Set<EventType>([
  "intent.enable",
  "intent.disable",
  "session.archived",
  "session.deleted",
  "session.moved",
  "model.changed",
  "step.started",
  "step.streamed",
  "step.ended",
  "step.failed",
  "compaction.started",
  "timer.fired",
  "ping.succeeded",
  "ping.failed",
])

/** 推送保温按钮需要的轻量状态；完整 snapshot 只在面板打开时拉取。 */
function notifyChanged(sessionID: string): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const rpc = warm.rpc
    if (rpc === undefined) return
    const button = yield* buttonStateOf(sessionID).pipe(
      Effect.catchCause(() => Effect.succeed<WarmButtonState>({ sessionID, phase: "off" })),
    )
    yield* rpc.events.emit("changed", button).pipe(
      Effect.catchCause((cause) =>
        logInfo("rpc_emit_failed", { sessionID, error: String(Cause.squash(cause)) }),
      ),
    )
  })
}

function handleEvent(event: Event): WarmEffect<void> {
  const handler = handlers[event.type] as Handler<Event>
  const handled = Effect.suspend(() => handler(event)).pipe(
    Effect.catchCause((cause) =>
      logInfo("handler_failed", {
        id: event.id,
        type: event.type,
        error: String(Cause.squash(cause)),
      }),
    ),
    Effect.annotateLogs({ sessionID: event.sessionId }),
  )
  return NOTIFY_EVENTS.has(event.type)
    ? handled.pipe(Effect.andThen(notifyChanged(event.sessionId)))
    : handled
}

// ------------------------------------------------------------------ 实例目录

type InstanceRecord = {
  protocol: 1
  id: string
  directory: string
  workspaceID?: string
  seq: number
  stop: Deferred.Deferred<void>
  done: Deferred.Deferred<void>
}

type InstanceRegistry = {
  protocol: 1
  nextSeq: number
  records: Map<string, InstanceRecord>
}

const REGISTRY_KEY = Symbol.for("warm-sessions.instances")
const TAKEOVER_TIMEOUT_MS = 1_000

const isRegistry = (value: unknown): value is InstanceRegistry => {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return record.protocol === 1 && typeof record.nextSeq === "number" && record.records instanceof Map
}

const registryOf = (): InstanceRegistry => {
  const global = globalThis as typeof globalThis & { [key: symbol]: unknown }
  const existing = global[REGISTRY_KEY]
  if (isRegistry(existing)) return existing
  const created: InstanceRegistry = { protocol: 1, nextSeq: 0, records: new Map() }
  global[REGISTRY_KEY] = created
  return created
}

/** 登记实例，返回登记顺序；旧实例收到 stop 后 drain，再通知 done。 */
function registerInstance(): Effect.Effect<number, never, WarmRuntime | Scope.Scope> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const stop = yield* Deferred.make<void>()
    const done = yield* Deferred.make<void>()

    const registry = registryOf()
    const seq = ++registry.nextSeq
    registry.records.set(warm.id, {
      protocol: 1,
      id: warm.id,
      directory: warm.directory,
      workspaceID: warm.ctx.location.workspaceID,
      seq,
      stop,
      done,
    })

    yield* Deferred.await(stop).pipe(
      Effect.andThen(warm.takeoverEffect ?? Effect.void),
      Effect.andThen(Deferred.succeed(done, undefined)),
      Effect.forkScoped,
    )

    return seq
  })
}

function unregisterInstance(id: string): void {
  registryOf().records.delete(id)
}

/** 同 location、比我更旧的实例。 */
function olderInstances(directory: string, workspaceID: string | undefined, seq: number): InstanceRecord[] {
  return [...registryOf().records.values()].filter(
    (record) =>
      record.protocol === 1 &&
      record.directory === directory &&
      record.workspaceID === workspaceID &&
      record.seq < seq,
  )
}

/** 逐个请求旧实例交接；总上限 TAKEOVER_TIMEOUT_MS。 */
function takeOverInstances(records: InstanceRecord[]): Effect.Effect<void> {
  if (records.length === 0) return Effect.void

  return Effect.forEach(
    records,
    (record) => Deferred.succeed(record.stop, undefined).pipe(Effect.andThen(Deferred.await(record.done))),
    { discard: true },
  ).pipe(Effect.timeoutOption(TAKEOVER_TIMEOUT_MS), Effect.asVoid)
}

// ------------------------------------------------------------------ 纯辅助

const keyOf = (sessionID: string) => `${SESSION_PREFIX}${sessionID}`

const isModelRef = (value: unknown): value is ModelRef => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.providerID === "string" &&
    typeof record.id === "string" &&
    (record.variant === undefined || typeof record.variant === "string")
  )
}

const isStoredState = (value: unknown): value is StoredState => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.enabled !== "boolean") return false
  if (
    record.pingAnchorAt !== undefined &&
    !(typeof record.pingAnchorAt === "number" && Number.isFinite(record.pingAnchorAt))
  ) {
    return false
  }
  if (record.pingModel !== undefined && !isModelRef(record.pingModel)) return false
  if (record.pingModel !== undefined && record.pingAnchorAt === undefined) return false
  return true
}

const pingEvidenceOf = (state: Pick<SessionState, "pingAnchorAt" | "pingModel">): PingEvidence | undefined =>
  state.pingAnchorAt !== undefined && state.pingModel !== undefined
    ? { at: state.pingAnchorAt, model: state.pingModel }
    : undefined

const snapshotOf = (state: SessionState): StoredState => {
  const ping = pingEvidenceOf(state)
  return {
    enabled: state.enabled,
    ...(ping === undefined ? {} : { pingAnchorAt: ping.at, pingModel: ping.model }),
  }
}

const usageTotal = (usage: TokenUsageInfo): number =>
  usage.input + usage.cache.read + usage.cache.write

/** 当前 context 的命中率摘要：最近一条有效 assistant 消息 + 全部有效 assistant 消息累计。 */
function computeHitRate(messages: readonly ContextMessage[]): {
  hitRate?: HitRate
  readSum: number
  totalSum: number
} {
  let latest: number | undefined
  let readSum = 0
  let totalSum = 0
  for (const message of messages) {
    if (message.type !== "assistant" || message.tokens == null) continue
    const total = usageTotal(message.tokens)
    if (total <= 0) continue
    latest = message.tokens.cache.read / total
    readSum += message.tokens.cache.read
    totalSum += total
  }
  const hitRate: HitRate = {
    ...(latest === undefined ? {} : { latest }),
    ...(totalSum === 0 ? {} : { cumulative: readSum / totalSum }),
  }
  return {
    ...(latest === undefined && totalSum === 0 ? {} : { hitRate }),
    readSum,
    totalSum,
  }
}

/** 当前 context 中有效 assistant 请求的逐条摘要（趋势与悬停明细用）。 */
function computeRequests(messages: readonly ContextMessage[]): Array<WarmSnapshot["requests"][number]> {
  const requests: Array<WarmSnapshot["requests"][number]> = []
  messages.forEach((message, index) => {
    if (message.type !== "assistant" || message.tokens == null) return
    const total = usageTotal(message.tokens)
    if (total <= 0) return
    requests.push({
      index,
      ...(message.id === undefined ? {} : { id: message.id }),
      at: DateTime.toEpochMillis(message.time.created),
      input: message.tokens.input,
      cacheRead: message.tokens.cache.read,
      cacheWrite: message.tokens.cache.write,
      output: message.tokens.output,
      total,
      hitRate: message.tokens.cache.read / total,
    })
  })
  return requests
}

const modelVariant = (model: ModelRef) => model.variant ?? "default"

const sameModel = (left: ModelRef | undefined, right: ModelRef | undefined): boolean =>
  left !== undefined &&
  right !== undefined &&
  left.providerID === right.providerID &&
  left.id === right.id &&
  modelVariant(left) === modelVariant(right)

const sameOptionalModel = (left: ModelRef | undefined, right: ModelRef | undefined): boolean =>
  left === undefined ? right === undefined : right !== undefined && sameModel(left, right)

/** ping 证据只有模型匹配才有效；缺模型等价于没有锚点。 */
function validPingEvidence(
  ping: PingEvidence | undefined,
  model: ModelRef | undefined,
): PingEvidence | undefined {
  return ping !== undefined && sameModel(ping.model, model) ? ping : undefined
}

function modelFieldsOf(model: ModelRef | undefined) {
  return model === undefined ? {} : { providerID: model.providerID, modelID: model.id }
}



function pingLogFields(usage: TokenUsageInfo, minHitRate: number) {
  const total = usageTotal(usage)
  return {
    input: usage.input,
    output: usage.output,
    reasoning: usage.reasoning,
    cacheRead: usage.cache.read,
    cacheWrite: usage.cache.write,
    total,
    hitRate: total === 0 ? 0 : usage.cache.read / total,
    minHitRate,
  }
}

/** 只用 ping 自己的 usage 判断命中；分母就是这次 ping 的完整 prompt。 */
const evaluatePing = (usage: TokenUsageInfo, minHitRate: number): PingResult => {
  const total = usageTotal(usage)
  if (total <= 0) return { kind: "stop", reason: "no_request" }

  const hit = usage.cache.read / total
  if (hit < minHitRate) {
    return {
      kind: "stop",
      reason: "cache_miss",
      log: { read: usage.cache.read, total, hit, minHitRate },
    }
  }

  return { kind: "warm" }
}

const evaluateWarmth = (
  state: SessionState,
  now: number,
  window: WarmWindow,
  grace: number,
): WarmthResult => {
  const requestAt = state.lastRequestAt ?? state.requestAnchorAt
  if (requestAt === undefined) {
    return { kind: "stop", reason: "no_request" }
  }
  if (now >= requestAt + window.durationMs) return { kind: "stop", reason: "idle" }

  const cacheAt = Math.max(requestAt, state.pingAnchorAt ?? requestAt)
  if (now >= cacheAt + window.intervalMs + grace) {
    return { kind: "stop", reason: "expired" }
  }
  return { kind: "warm", at: cacheAt }
}

// ------------------------------------------------------------------ 存储

const readStored = (sessionID: string): WarmEffect<StoredState | undefined> =>
  Effect.gen(function* () {
    const warm = yield* WarmRuntime
    return yield* warm.ctx.storage.get(keyOf(sessionID)).pipe(
      Effect.map((value) => (isStoredState(value) ? value : undefined)),
    )
  })

const readStoredSafe = (sessionID: string): WarmEffect<StoredState | undefined> =>
  readStored(sessionID).pipe(Effect.catchCause(() => Effect.succeed(undefined)))

const writeStored = (sessionID: string, stored: StoredState): WarmEffect<void, unknown> =>
  Effect.gen(function* () {
    const warm = yield* WarmRuntime
    return yield* warm.ctx.storage.set(keyOf(sessionID), stored as Schema.Json)
  })

// ------------------------------------------------------------------ 会话对象

/** 唯一的会话创建入口：会话出现时保证队列已存在。 */
function createSession(
  sessionID: string,
  state: SessionState,
  settings: WarmSettings,
): WarmEffect<WarmSession, Error> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session: WarmSession = {
      id: sessionID,
      state,
      settings,
    }
    yield* warm.ensureQueue(sessionID)
    warm.sessions.set(sessionID, session)
    return session
  })
}

/** 唯一的会话销毁入口：撤销所有权；队列里的内部事件仍由 worker 处理完。 */
function closeSession(session: WarmSession): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const queue = warm.queues.get(session.id)
    if (queue !== undefined) queue.pingId = undefined
    yield* clearTimer(queue)
    if (warm.sessions.get(session.id) === session) warm.sessions.delete(session.id)
  })
}

// ------------------------------------------------------------------ 状态迁移

type RequestAnchors = Pick<
  SessionState,
  "requestAnchorAt" | "requestAnchorModel" | "lastRequestAt" | "lastRequestModel" | "requestStreaming"
> & {
  hitRate?: HitRate
  hitRateReadSum?: number
  hitRateTotalSum?: number
}

function stateOf(stored: StoredState, anchors: RequestAnchors): SessionState {
  return {
    enabled: stored.enabled,
    pingAnchorAt: stored.pingAnchorAt,
    pingModel: stored.pingModel,
    requestAnchorAt: anchors.requestAnchorAt,
    requestAnchorModel: anchors.requestAnchorModel,
    lastRequestAt: anchors.lastRequestAt,
    lastRequestModel: anchors.lastRequestModel,
    requestStreaming: anchors.requestStreaming,
    missStreak: 0,
    stopped: false,
    stopReason: undefined,
    lastPing: undefined,
    hitRate: anchors.hitRate,
    hitRateReadSum: anchors.hitRateReadSum ?? 0,
    hitRateTotalSum: anchors.hitRateTotalSum ?? 0,
  }
}

function dropEvidence(session: WarmSession): void {
  const { state } = session
  state.requestAnchorAt = undefined
  state.requestAnchorModel = undefined
  state.pingAnchorAt = undefined
  state.pingModel = undefined
  state.lastRequestAt = undefined
  state.lastRequestModel = undefined
  state.requestStreaming = false
  state.missStreak = 0
}

// ------------------------------------------------------------------ I/O

/** 标题标记只由现有状态推导，不保存额外状态。 */
const markOf = (state: SessionState): TitleMark | undefined =>
  !state.enabled ? undefined : state.stopped ? STOP_MARK : WARM_MARK

const markIn = (title: string): TitleMark | undefined => {
  const found = title.match(MARKS)?.[0].trim()
  return found === WARM_MARK || found === STOP_MARK ? found : undefined
}

/** 与上游 session-title-fallback 同规则：未命名或精确的 timestamp fallback 阶段不主动写标题。 */
function isUntitled(info: { title?: string; parentID?: string; time: { created: unknown } }): boolean {
  if (info.title === undefined) return true
  const created = DateTime.toEpochMillis(info.time.created as never)
  const fallback = `${info.parentID ? "Child" : "New"} session - ${new Date(created).toISOString()}`
  return info.title === fallback
}

function persist(session: WarmSession): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    return yield* warm.ctx.storage.set(keyOf(session.id), snapshotOf(session.state) as Schema.Json)
  })
}

/** 标题同步：期望值 vs 实际值，标记未变且非 force 时零 I/O；失败只记日志。 */
function syncTitle(session: WarmSession, force = false): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    if (!warm.ownsSession(session)) return

    const mark = markOf(session.state)
    if (!force && mark === session.appliedMark) return

    const current = yield* warm.ctx.session.get({ sessionID: sid(session.id) }).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    if (current === undefined) return
    if (isUntitled(current)) return

    const title = current.title ?? ""
    if (markIn(title) === mark) {
      session.appliedMark = mark
      return
    }

    const base = title.replace(MARKS, "").trim()
    const desired = mark ? `${mark}${base ? ` ${base}` : ""}` : base
    yield* warm.ctx.session.update({ sessionID: sid(session.id), title: desired }).pipe(
      Effect.tap(() => Effect.sync(() => (session.appliedMark = mark))),
      Effect.catchCause(() => Effect.void),
    )
  })
}

/** 剥离未管理会话标题上的插件标记；失败只记日志。 */
function stripTitleMark(sessionID: string, current?: SessionInfo): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const info = current ?? (yield* warm.ctx.session.get({ sessionID: sid(sessionID) }))
    if (isUntitled(info)) return

    const title = info.title ?? ""
    if (markIn(title) === undefined) return
    const desired = title.replace(MARKS, "").trim()
    yield* warm.ctx.session.update({ sessionID: sid(sessionID), title: desired })
  })
}

/** 取消归档：保持 Off，修正可能残留的 enabled:true 并剥离标题标记。 */
function handleUnarchived(sessionID: string): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    if (warm.sessions.has(sessionID)) return
    const stored = yield* readStored(sessionID)
    if (stored?.enabled === true) yield* settleDisabled(sessionID, pingEvidenceOf(stored))
    yield* stripTitleMark(sessionID)
  })
}

function clearTimer(queue: SessionQueue | undefined): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (queue?.timer !== undefined) yield* Fiber.interrupt(queue.timer.fiber)
    if (queue !== undefined) queue.timer = undefined
  })
}

function runTakeOver(): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    warm.draining = true
    yield* Effect.forEach([...warm.queues.values()], clearTimer, { discard: true })
    yield* logInfo("takeover", { sessions: warm.sessions.size })
    yield* drain()
  })
}

/** 唯一的关闭入口：停命令/订阅/timer，等队列和在途工作自然排空，再注销。 */
function runDrain(): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    warm.draining = true
    const dispose = warm.commandDispose
    warm.commandDispose = undefined
    if (dispose !== undefined) yield* dispose.pipe(Effect.catchCause(() => Effect.void))
    if (warm.subscription !== undefined) yield* Fiber.interrupt(warm.subscription)
    for (const queue of warm.queues.values()) yield* clearTimer(queue)

    yield* warm.drainQueues()

    warm.sessions.clear()
    warm.pending = undefined
    unregisterInstance(warm.id)
    yield* logInfo("drain_done")
  })
}

function drain(): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    return yield* (warm.drainEffect ?? Effect.void)
  })
}

function setTimer(session: WarmSession, at: number): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    if (warm.draining || !warm.ownsSession(session)) return
    const queue = warm.queues.get(session.id)
    if (queue === undefined) return
    const id = nextOpId()
    const fiber = Effect.sleep(Math.max(0, at - Date.now())).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          warm.emit({ sessionId: session.id, at: Date.now(), type: "timer.fired", timerId: id }),
        ),
      ),
    )
    yield* clearTimer(queue)
    const forked = yield* fiber.pipe(Effect.forkDetach)
    queue.timer = { fiber: forked, id, at }
  })
}

function ping(session: WarmSession, model: ModelRef | undefined): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const startedAt = Date.now()
    const pingId = nextOpId()
    const emit = warm.bind({ sessionId: session.id, at: startedAt })
    function* pingRequest() {
      const result = yield* warm.ctx.session.generate({ sessionID: sid(session.id), prompt: warm.config.prompt })
      yield* emit({
        type: "ping.succeeded",
        pingId,
        ...(model === undefined ? {} : { model }),
        usage: result.tokens,
        durationMs: Date.now() - startedAt,
      })
    }
    const fiber = yield* Effect.gen(pingRequest).pipe(
      Effect.catchCause((cause) =>
        emit({
          type: "ping.failed",
          pingId,
          ...(model === undefined ? {} : { model }),
          error: String(Cause.squash(cause)),
          durationMs: Date.now() - startedAt,
        }),
      ),
      Effect.withSpan("ping"),
      Effect.forkDetach,
    )
    const queue = warm.queues.get(session.id)
    if (queue !== undefined) {
      queue.ping = fiber
      queue.pingId = pingId
    }
  })
}

// ------------------------------------------------------------------ 状态判断

function stop(
  session: WarmSession,
  reason: StopReason,
  at: number,
  fields?: Record<string, unknown>,
): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const queue = warm.queues.get(session.id)
    if (queue !== undefined) queue.pingId = undefined
    session.state.stopped = true
    session.state.stopReason = reason
    session.state.requestStreaming = false
    yield* clearTimer(queue)
    yield* logInfo("stop", {
      reason,
      at,
      requestAnchorAt: session.state.requestAnchorAt,
      pingAnchorAt: session.state.pingAnchorAt,
      ...fields,
    })
  })
}

/** 从某个时间锚点续上下一发。 */
function armNext(session: WarmSession, at: number): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    if (!warm.ownsSession(session)) return
    const next = at + session.settings.intervalMs
    yield* setTimer(session, next)
    yield* logDebug("schedule", { at: next })
  })
}

/** 用现有锚点尝试继续保温；锚点可能已经过期。 */
function resume(
  session: WarmSession,
  now: number,
  grace = 0,
  settings: WarmSettings = session.settings,
): WarmEffect<void> {
  if (!settings.allow) return stop(session, "model_disallowed", now)
  const result = evaluateWarmth(session.state, now, settings, grace)
  return result.kind === "stop" ? stop(session, result.reason, now) : armNext(session, result.at)
}

function deactivate(session: WarmSession, reason: "off" | "archived", at: number): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const queue = warm.queues.get(session.id)
    if (queue !== undefined) queue.pingId = undefined
    yield* clearTimer(queue)
    const { state } = session
    state.enabled = false
    state.lastRequestAt = undefined
    state.stopped = false
    state.stopReason = undefined
    state.requestStreaming = false
    state.missStreak = 0
    yield* logInfo("disable", { reason, at })
  })
}

// ------------------------------------------------------------------ handlers

type HandlerTable = { [K in EventType]: Handler<EventOf<K>> }

/** 需要等待结果的命令事件（不含 reply）。 */
type IntentPayload = { type: "intent.enable" } | { type: "intent.disable" }

/** 命令侧：把 reply 塞进事件，返回可等待的结果。 */
function emitIntent(
  emit: (payload: EventPayload) => WarmEffect<void>,
  payload: IntentPayload,
): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const reply = yield* Deferred.make<void, unknown>()
    yield* emit({ ...payload, reply })
    return yield* Deferred.await(reply)
  })
}

function onIntentEnable(event: EventOf<"intent.enable">): WarmEffect<void> {
  return Deferred.complete(event.reply, runIntentEnable(event).pipe(Effect.withSpan("enable"))).pipe(
    Effect.asVoid,
  )
}

function runIntentEnable(event: EventOf<"intent.enable">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime

    const sessionID = event.sessionId
    const startedAt = event.at

    const existing = warm.sessions.get(sessionID)
    if (existing !== undefined && existing.state.enabled) {
      if (!existing.settings.allow) {
        return yield* Effect.fail(new Error("当前模型未允许保温，请在插件配置中开启 allow"))
      }
      yield* syncTitle(existing, true)
      return
    }

    const previous = yield* readStoredSafe(sessionID)
    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) })
    if (info.parentID) return
    if (info.time.archived != null) {
      return yield* Effect.fail(new Error("会话已归档，请先取消归档再开启保温"))
    }
    const settings = warm.resolveWindow(info.model)
    if (!settings.allow) {
      return yield* Effect.fail(new Error("当前模型未允许保温，请在插件配置中开启 allow"))
    }
    const anchors = yield* readRequestAnchorsSafe(sessionID, info.model)
    const ping = validPingEvidence(pingEvidenceOf(previous ?? {}), info.model)
    const stored: StoredState = {
      enabled: true,
      ...(ping === undefined ? {} : { pingAnchorAt: ping.at, pingModel: ping.model }),
    }
    yield* writeStored(sessionID, stored)
    // 缓存证据不足不拒绝开启：activateSession 的 resume 会把会话留在 Stopped（💤），等下一条真实请求恢复。
    yield* activateSession(sessionID, stored, info, anchors, startedAt, 0)
  })
}

function onIntentDisable(event: EventOf<"intent.disable">): WarmEffect<void> {
  return Deferred.complete(event.reply, runIntentDisable(event)).pipe(Effect.asVoid)
}

function runIntentDisable(event: EventOf<"intent.disable">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const sessionID = event.sessionId
    const stored = yield* readStored(sessionID)
    const session = warm.sessions.get(sessionID)
    const ping =
      session === undefined
        ? pingEvidenceOf(stored ?? {})
        : pingEvidenceOf(session.state) ?? pingEvidenceOf(stored ?? {})
    // 用户意图同步写透：即使插件立刻卸载，也不会再被保温。写失败则命令失败，运行时保持原状。
    yield* settleDisabled(sessionID, ping)
    if (session === undefined) return
    yield* deactivate(session, "off", event.at)
    yield* syncTitle(session)
    yield* closeSession(session)
  })
}

function archiveSession(sessionID: string): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) })
    if (info.time.archived != null) return yield* Effect.fail(new Error("会话已归档"))
    // 不碰保温运行时，只负责归档；停保温、去标记等清理由 session.archived 事件复用现有 onArchived。
    yield* warm.ctx.session.update({ sessionID: sid(sessionID), archived: true })
  })
}

function unarchiveSession(sessionID: string): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) })
    if (info.time.archived == null) return yield* Effect.fail(new Error("会话未归档"))
    // 不碰保温运行时，只负责取消归档；保持 Off 和清理残留由 session.unarchived 适配器复用现有 handleUnarchived。
    yield* warm.ctx.session.update({ sessionID: sid(sessionID), archived: false })
  })
}

function onStepStarted(event: EventOf<"step.started">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const model = event.model
    if (model === undefined) return
    const queue = warm.queues.get(session.id)
    if (!warm.resolveWindow(model).allow) {
      session.state.requestStreaming = false
      session.state.lastRequestAt = undefined
      session.state.lastRequestModel = undefined
      session.state.missStreak = 0
      session.state.stopped = true
      session.state.stopReason = "model_disallowed"
      yield* clearTimer(queue)
      yield* syncTitle(session)
      return
    }
    session.state.lastRequestAt = event.at
    session.state.lastRequestModel = model
    session.state.stopped = false
    session.state.stopReason = undefined
    session.state.requestStreaming = true
    session.state.missStreak = 0
    yield* clearTimer(queue)
    yield* syncTitle(session)
  })
}

function onStepStreamed(event: EventOf<"step.streamed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const { state } = session
    const at = state.lastRequestAt
    state.requestStreaming = false
    // 响应体结束即视为请求完成：锚点、排期和标题都在这里确定，不等 Ended。
    if (at === undefined) {
      yield* syncTitle(session)
      return
    }
    state.requestAnchorAt = at
    state.requestAnchorModel = state.lastRequestModel
    state.missStreak = 0
    state.stopped = false
    state.stopReason = undefined
    yield* armNext(session, at)
    yield* syncTitle(session)
  })
}

function onStepEnded(event: EventOf<"step.ended">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const total = usageTotal(event.usage)
    if (total <= 0) return
    const state = session.state
    state.hitRateReadSum += event.usage.cache.read
    state.hitRateTotalSum += total
    state.hitRate = {
      latest: event.usage.cache.read / total,
      cumulative: state.hitRateReadSum / state.hitRateTotalSum,
    }
  })
}

function onStepFailed(event: EventOf<"step.failed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const { state } = session
    // 见过 Streamed：请求已完成，失败发生在 tool 相位，不改变保温状态。
    if (!state.requestStreaming) return

    // 丢弃本次 Step.Started 的乐观锚点，回退到最近一次确认的锚点。
    state.lastRequestAt = state.requestAnchorAt
    state.lastRequestModel = state.requestAnchorModel
    state.stopped = false
    state.stopReason = undefined
    state.requestStreaming = false
    const settings =
      state.lastRequestModel === undefined ? session.settings : warm.resolveWindow(state.lastRequestModel)
    yield* resume(session, event.at, 0, settings)
    yield* syncTitle(session)
  })
}

function onCompactionStarted(event: EventOf<"compaction.started">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    yield* stop(session, "compacted", event.at)
    dropEvidence(session)
    session.state.hitRate = undefined
    session.state.hitRateReadSum = 0
    session.state.hitRateTotalSum = 0
    yield* syncTitle(session)
  })
}

function onTimerFired(event: EventOf<"timer.fired">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const { state } = session

    const queue = warm.queues.get(session.id)
    if (queue?.timer?.id !== event.timerId) {
      yield* logInfo("ping_skipped", { reason: "timer_stale" })
      return
    }
    if (state.requestStreaming) {
      yield* logInfo("ping_skipped", { reason: "streaming" })
      return
    }

    if (queue !== undefined && queue.ping.pollUnsafe() === undefined) {
      yield* logInfo("ping_skipped", { reason: "in_flight" })
      return
    }

    const info = yield* warm.ctx.session.get({ sessionID: sid(session.id) })
    if (!warm.sameLocation(info)) {
      yield* logInfo("ping_skipped", {
        reason: "location_changed",
        session: info.location.directory,
        ...modelFieldsOf(info.model),
      })
      yield* closeSession(session)
      return
    }
    session.settings = warm.resolveWindow(info.model)
    const requestModel = state.lastRequestModel ?? state.requestAnchorModel
    const evidenceModel = requestModel ?? state.pingModel
    if (evidenceModel !== undefined && !sameModel(evidenceModel, info.model)) {
      yield* stop(session, "model_changed", event.at)
      dropEvidence(session)
      yield* persist(session)
      yield* syncTitle(session)
      return
    }
    if (state.pingModel !== undefined && !sameModel(state.pingModel, info.model)) {
      state.pingAnchorAt = undefined
      state.pingModel = undefined
      state.missStreak = 0
    }
    if (!session.settings.allow) {
      yield* stop(session, "model_disallowed", event.at)
      yield* syncTitle(session)
      return
    }
    const result = evaluateWarmth(state, event.at, session.settings, TIMER_GRACE_MS)
    if (result.kind === "stop") {
      yield* stop(session, result.reason, event.at)
      yield* syncTitle(session)
      return
    }

    yield* ping(session, info.model)
    yield* logInfo("ping", {
      ...modelFieldsOf(info.model),
      intervalMs: session.settings.intervalMs,
      durationMs: session.settings.durationMs,
      intervalSource: session.settings.intervalSource,
      requestAnchorAt: state.requestAnchorAt,
      pingAnchorAt: state.pingAnchorAt,
      lastRequestAt: state.lastRequestAt,
      sinceLastRequestMs: event.at - (state.lastRequestAt ?? state.requestAnchorAt ?? event.at),
    })
  })
}

/** ping 的锚点在真实请求 dispatch 之后才算有效；否则只补排一次。 */
function stalePing(session: WarmSession, event: { at: number }): WarmEffect<boolean> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const { state } = session
    if (state.lastRequestAt === undefined || event.at >= state.lastRequestAt) return false
    const queue = warm.queues.get(session.id)
    if (queue !== undefined) queue.pingId = undefined
    yield* armNext(session, Math.max(event.at, state.lastRequestAt))
    return true
  })
}

function onPingSucceeded(event: EventOf<"ping.succeeded">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const queue = warm.queues.get(session.id)
    if (queue?.pingId !== event.pingId) return
    const { state } = session
    const fields = pingLogFields(event.usage, warm.config.minHitRate)
    if (yield* stalePing(session, event)) {
      yield* logInfo("ping_stale", { ...modelFieldsOf(event.model), ...fields, durationMs: event.durationMs })
      return
    }
    const result = evaluatePing(event.usage, warm.config.minHitRate)
    const missed = result.kind === "stop" && result.reason === "cache_miss"
    if (missed) state.missStreak += 1
    else if (result.kind === "warm") state.missStreak = 0
    state.lastPing = {
      at: event.at,
      result: result.kind === "stop" ? result.reason : "warm",
      hitRate: fields.hitRate,
      durationMs: event.durationMs,
      missStreak: state.missStreak,
    }
    const tolerated = missed && state.missStreak <= MISS_TOLERANCE
    const nextAt = Math.max(event.at, state.lastRequestAt ?? event.at) + session.settings.intervalMs
    yield* logInfo("ping_result", {
      ...modelFieldsOf(event.model),
      ...fields,
      result: result.kind === "stop" ? result.reason : "warm",
      missStreak: state.missStreak,
      ...(tolerated ? { tolerated: true } : {}),
      durationMs: event.durationMs,
      ...(result.kind === "stop" && !tolerated ? {} : { nextAt }),
    })
    if (result.kind === "stop" && !tolerated) {
      yield* stop(session, result.reason, event.at, missed ? { ...result.log, missStreak: state.missStreak } : result.log)
      yield* syncTitle(session)
      return
    }
    if (event.model !== undefined) {
      state.pingAnchorAt = event.at
      state.pingModel = event.model
    }
    state.stopped = false
    state.stopReason = undefined
    if (queue !== undefined) queue.pingId = undefined
    yield* persist(session)
    yield* armNext(session, Math.max(event.at, state.lastRequestAt ?? event.at))
    yield* syncTitle(session)
  })
}

function onPingFailed(event: EventOf<"ping.failed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const queue = warm.queues.get(session.id)
    if (queue?.pingId !== event.pingId) return
    if (yield* stalePing(session, event)) {
      yield* logInfo("ping_stale", {
        ...modelFieldsOf(event.model),
        durationMs: event.durationMs,
        error: event.error,
      })
      return
    }
    yield* logInfo("ping_failed", {
      ...modelFieldsOf(event.model),
      error: event.error,
      durationMs: event.durationMs,
    })
    session.state.lastPing = {
      at: event.at,
      result: "failed",
      durationMs: event.durationMs,
      missStreak: session.state.missStreak,
      ...(event.error === undefined ? {} : { error: event.error }),
    }
    yield* stop(session, "ping_failed", event.at, { error: event.error })
    yield* syncTitle(session)
  })
}

function onTitleChanged(event: EventOf<"title.changed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    yield* syncTitle(session, true)
  })
}

function onModelChanged(event: EventOf<"model.changed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    if (event.model !== undefined) {
      session.settings = warm.resolveWindow(event.model)
    }
    yield* logInfo("model_changed", {
      sessionID: event.sessionId,
      ...modelFieldsOf(event.model),
    })
  })
}

const handlers: HandlerTable = {
  "intent.enable": onIntentEnable,
  "intent.disable": onIntentDisable,
  "session.created": onSessionCreated,
  "session.archived": onArchived,
  "session.deleted": onDeleted,
  "session.moved": onMoved,
  "title.changed": onTitleChanged,
  "model.changed": onModelChanged,
  "step.started": onStepStarted,
  "step.streamed": onStepStreamed,
  "drain": () => Effect.void,
  "step.ended": onStepEnded,
  "step.failed": onStepFailed,
  "compaction.started": onCompactionStarted,
  "timer.fired": onTimerFired,
  "ping.succeeded": onPingSucceeded,
  "ping.failed": onPingFailed,
}

// ------------------------------------------------------------------ 适配器

/** 读 context，返回当前模型最近有效请求锚点。
 * 先找最后一条有效真实请求；它不属于当前模型则当前模型没有有效请求锚点。
 * 如果最后一条还在流式，再向前找同模型最近确认锚点作为失败回退。 */
function readRequestAnchors(sessionID: string, model: ModelRef | undefined): WarmEffect<RequestAnchors, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const messages = yield* warm.ctx.session.context({ sessionID: sid(sessionID) })
    const hit = computeHitRate(messages)
    const withHitRate = (anchors: RequestAnchors): RequestAnchors => ({
      ...anchors,
      ...(hit.hitRate === undefined ? {} : { hitRate: hit.hitRate }),
      hitRateReadSum: hit.readSum,
      hitRateTotalSum: hit.totalSum,
    })

    const find = (start: number, fallback: boolean, settledOnly = false) => {
      for (let index = start; index >= 0; index -= 1) {
        const message = messages[index]
        if (message?.type !== "assistant") continue
        const messageModel = (message as { model?: ModelRef }).model
        if (fallback && !sameModel(model, messageModel)) continue

        const at = DateTime.toEpochMillis(message.time.created)
        const hasUsage = message.tokens != null && usageTotal(message.tokens) > 0
        const failed = message.error !== undefined || message.finish === "error"
        if (!hasUsage && failed) continue

        const streaming =
          !hasUsage && message.time.completed === undefined && message.time.streamed === undefined
        if (settledOnly && streaming) continue
        return { index, at, model: messageModel, streaming }
      }
      return undefined
    }

    const latest = find(messages.length - 1, false)
    if (latest === undefined || !sameModel(model, latest.model)) return withHitRate({ requestStreaming: false })

    const last = {
      lastRequestAt: latest.at,
      lastRequestModel: latest.model,
      requestStreaming: latest.streaming,
    }
    if (!latest.streaming) {
      return withHitRate({
        requestAnchorAt: latest.at,
        requestAnchorModel: latest.model,
        ...last,
      })
    }

    const confirmed = find(latest.index - 1, true, true)
    if (confirmed === undefined) return withHitRate(last)
    return withHitRate({
      requestAnchorAt: confirmed.at,
      requestAnchorModel: confirmed.model,
      ...last,
    })
  })
}

/** 读锚点失败只记日志；调用方按“没有锚点”处理。 */
function readRequestAnchorsSafe(sessionID: string, model: ModelRef | undefined): WarmEffect<RequestAnchors> {
  return readRequestAnchors(sessionID, model).pipe(
    Effect.catchCause(() =>
      Effect.succeed({ requestStreaming: false, hitRateReadSum: 0, hitRateTotalSum: 0 }),
    ),
  )
}

const isSessionMissing = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false
  const record = error as Record<string, unknown>
  return record._tag === "Session.NotFoundError" || record.name === "SessionNotFoundError"
}

/** 启动时清理 disabled tombstone：只按 ping 证据判断缓存是否过期。 */
function cleanupTombstone(sessionID: string, stored: StoredState): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const ping = pingEvidenceOf(stored)
    if (ping === undefined) return yield* warm.ctx.storage.remove(keyOf(sessionID))
    if (Date.now() >= ping.at + warm.resolveWindow(ping.model).intervalMs) {
      return yield* warm.ctx.storage.remove(keyOf(sessionID))
    }
  })
}

function* restoreGetFailureFlow(sessionID: string, cause: Cause.Cause<unknown>) {
  const warm = yield* WarmRuntime
  const error = Cause.squash(cause)
  if (isSessionMissing(error)) {
    yield* warm.ctx.storage.remove(keyOf(sessionID)).pipe(Effect.catchCause(() => Effect.void))
  } else {
    yield* logInfo("restore_get_failed", { sessionID, error: String(error) })
  }
  return undefined
}

/** 创建或复用会话，应用存储事实与 context 锚点并恢复排期。 */
function activateSession(
  sessionID: string,
  stored: StoredState,
  info: SessionInfo,
  anchors: RequestAnchors,
  now: number,
  grace: number,
): WarmEffect<WarmSession, Error> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const settings = warm.resolveWindow(info.model)
    const state = stateOf(stored, anchors)
    if (!settings.allow) {
      state.requestAnchorAt = undefined
      state.requestAnchorModel = undefined
      state.lastRequestAt = undefined
      state.lastRequestModel = undefined
      state.requestStreaming = false
    }
    const session = warm.sessions.get(sessionID) ?? (yield* createSession(sessionID, state, settings))
    session.settings = settings
    session.state = state
    if (session.state.enabled) {
      yield* resume(session, now, grace)
      yield* syncTitle(session)
    }
    return session
  })
}

/** 读事实 → 创建会话 → 应用状态；失败就不创建。 */
function restoreSession(sessionID: string, stored: StoredState): WarmEffect<WarmSession | undefined, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const existing = warm.sessions.get(sessionID)
    if (existing !== undefined) return existing

    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) }).pipe(
      Effect.catchCause((cause) => Effect.gen(restoreGetFailureFlow.bind(null, sessionID, cause))),
    )
    if (info === undefined || info.parentID) return undefined
    if (!warm.sameLocation(info)) {
      yield* logInfo("restore_skipped", { sessionID, reason: "location", session: info.location.directory })
      return undefined
    }
    if (info.time.archived != null) {
      yield* settleDisabled(sessionID, pingEvidenceOf(stored)).pipe(Effect.catchCause(() => Effect.void))
      yield* stripTitleMark(sessionID, info)
      return undefined
    }

    const anchors = yield* readRequestAnchors(sessionID, info.model).pipe(
      Effect.catchCause(() => Effect.succeed(null)),
    )
    if (anchors === null || warm.draining) return undefined

    const ping = validPingEvidence(pingEvidenceOf(stored), info.model)
    const scopedStored: StoredState = {
      enabled: stored.enabled,
      ...(ping === undefined ? {} : { pingAnchorAt: ping.at, pingModel: ping.model }),
    }
    if (
      scopedStored.pingAnchorAt !== stored.pingAnchorAt ||
      !sameOptionalModel(scopedStored.pingModel, stored.pingModel)
    ) {
      yield* writeStored(sessionID, scopedStored).pipe(Effect.catchCause(() => Effect.void))
    }

    return yield* activateSession(sessionID, scopedStored, info, anchors, Date.now(), TIMER_GRACE_MS).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
  })
}

/** off / 归档的统一落盘：保留 ping 证据；不按时间判断是否值得保留。失败向上抛，由调用方决定策略。 */
function settleDisabled(sessionID: string, ping: PingEvidence | undefined): WarmEffect<void, unknown> {
  return writeStored(sessionID, {
    enabled: false,
    ...(ping === undefined ? {} : { pingAnchorAt: ping.at, pingModel: ping.model }),
  })
}

function restore(): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    let after: string | undefined
    do {
      const page = yield* warm.ctx.storage.scan({
        prefix: SESSION_PREFIX,
        limit: SCAN_LIMIT,
        ...(after === undefined ? {} : { after }),
      })
      for (const entry of page.entries) {
        const sessionID = entry.key.slice(SESSION_PREFIX.length)
        if (!sessionID) continue
        const stored = isStoredState(entry.value) ? entry.value : undefined
        if (stored === undefined) {
          yield* warm.ctx.storage.remove(entry.key).pipe(Effect.catchCause(() => Effect.void))
          continue
        }
        if (!stored.enabled) {
          yield* cleanupTombstone(sessionID, stored)
          continue
        }
        yield* restoreSession(sessionID, stored)
      }
      after = page.next
    } while (after !== undefined)
  })
}

/** 新会话自动开启保温：只写现有 enabled 记录，无请求锚点时停在 Stopped。 */
function onSessionCreated(event: EventOf<"session.created">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    if (warm.draining) return
    const sessionID = event.sessionId
    if (warm.sessions.has(sessionID)) return
    if ((yield* readStoredSafe(sessionID)) !== undefined) return

    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) })
    if (info.parentID) return
    if (!warm.sameLocation(info)) return
    if (info.time.archived != null) return
    const settings = warm.resolveWindow(info.model)
    if (!settings.allow || !settings.warmOnCreate) return

    const stored: StoredState = { enabled: true }
    yield* writeStored(sessionID, stored)
    yield* activateSession(sessionID, stored, info, { requestStreaming: false }, event.at, 0)
    yield* logInfo("auto_enable", modelFieldsOf(info.model))
  })
}

/** RPC snapshot：运行时状态优先；Off 会话读 tombstone 的 ping 证据并按当前模型解析配置。 */
function buildSnapshot(sessionID: string): WarmEffect<WarmSnapshot, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(sessionID)
    const stored = session === undefined ? yield* readStoredSafe(sessionID) : undefined
    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) })
    const settings = session?.settings ?? warm.resolveWindow(info.model)
    const state = session?.state
    const enabled = state?.enabled ?? false
    const phase: "off" | "scheduled" | "stopped" = !enabled
      ? "off"
      : state?.stopped
        ? "stopped"
        : "scheduled"
    const requestAnchorAt = state?.requestAnchorAt
    const pingAnchorAt = state?.pingAnchorAt ?? stored?.pingAnchorAt
    const nextPingAt = phase === "scheduled" ? warm.queues.get(sessionID)?.timer?.at : undefined
    const expiresAt = requestAnchorAt === undefined ? undefined : requestAnchorAt + settings.durationMs
    const messages = yield* warm.ctx.session.context({ sessionID: sid(sessionID) })
    const hit =
      state !== undefined
        ? { hitRate: state.hitRate, readSum: state.hitRateReadSum, totalSum: state.hitRateTotalSum }
        : computeHitRate(messages)
    const requests = computeRequests(messages)
    return {
      sessionID,
      enabled,
      phase,
      ...(state?.stopReason === undefined ? {} : { stopReason: state.stopReason }),
      ...(info.model === undefined ? {} : { model: info.model }),
      intervalMs: settings.intervalMs,
      durationMs: settings.durationMs,
      intervalSource: settings.intervalSource,
      ...(requestAnchorAt === undefined ? {} : { requestAnchorAt }),
      ...(pingAnchorAt === undefined ? {} : { pingAnchorAt }),
      ...(nextPingAt === undefined ? {} : { nextPingAt }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      missStreak: state?.missStreak ?? 0,
      ...(hit.hitRate === undefined ? {} : { hitRate: hit.hitRate }),
      ...(state?.lastPing === undefined ? {} : { lastPing: state.lastPing }),
      requests,
    }
  })
}

/** 保温按钮需要的轻量状态：phase + 命中率。 */
function buttonStateOf(sessionID: string): WarmEffect<WarmButtonState, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(sessionID)
    if (session !== undefined) {
      const state = session.state
      const phase: WarmButtonState["phase"] = !state.enabled
        ? "off"
        : state.stopped
          ? "stopped"
          : "scheduled"
      return {
        sessionID,
        phase,
        ...(state.hitRate === undefined ? {} : { hitRate: state.hitRate }),
      }
    }
    const hit = computeHitRate(yield* warm.ctx.session.context({ sessionID: sid(sessionID) }))
    return {
      sessionID,
      phase: "off",
      ...(hit.hitRate === undefined ? {} : { hitRate: hit.hitRate }),
    }
  })
}

/** 归档：落盘终态，关闭运行时。 */
function onArchived(event: EventOf<"session.archived">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const sessionID = event.sessionId
    const session = warm.sessions.get(sessionID)
    const at = event.at
    const stored = session === undefined ? yield* readStoredSafe(sessionID) : undefined
    const ping =
      session === undefined
        ? pingEvidenceOf(stored ?? {})
        : pingEvidenceOf(session.state) ?? pingEvidenceOf(stored ?? {})
    yield* settleDisabled(sessionID, ping).pipe(Effect.catchCause(() => Effect.void))
    if (session === undefined) return
    yield* deactivate(session, "archived", at)
    yield* syncTitle(session)
    yield* closeSession(session)
  })
}

/** 删除：移除记录并关闭运行时。 */
function onDeleted(event: EventOf<"session.deleted">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const session = warm.sessions.get(event.sessionId)
    yield* warm.ctx.storage.remove(keyOf(event.sessionId)).pipe(Effect.catchCause(() => Effect.void))
    if (session !== undefined) yield* closeSession(session)
  })
}

/** move：本实例不再拥有该 location 时关闭；目标实例各自恢复。 */
function onMoved(event: EventOf<"session.moved">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const info = yield* warm.ctx.session.get({ sessionID: sid(event.sessionId) }).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    const session = warm.sessions.get(event.sessionId)
    if (info === undefined || !warm.sameLocation(info)) {
      if (session !== undefined) yield* closeSession(session)
      return
    }

    const stored = yield* readStoredSafe(event.sessionId)
    if (stored?.enabled !== true) return

    yield* restoreSession(event.sessionId, stored)
  })
}

function parseDuration(value: unknown, fallback?: number): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
  if (typeof value !== "string") return fallback
  const match = /^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?|m|minutes?|h|hours?|d|days?)$/i.exec(value.trim())
  if (!match) return fallback
  const amount = Number(match[1])
  const unit = (match[2] ?? "").toLowerCase()
  const ms = unit.startsWith("ms")
    ? 1
    : unit.startsWith("s")
      ? 1000
      : unit.startsWith("m")
        ? 60_000
        : unit.startsWith("h")
          ? 3_600_000
          : 86_400_000
  return amount * ms
}

const DurationOption = Schema.Union([
  Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0)),
  Schema.String.check(
    Schema.isPattern(/^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?|m|minutes?|h|hours?|d|days?)$/i),
  ),
])

const ModelOptions = Schema.Struct({
  allow: Schema.optional(Schema.Boolean),
  warmOnCreate: Schema.optional(Schema.Boolean),
  interval: Schema.optional(DurationOption),
  duration: Schema.optional(DurationOption),
})

const Options = Schema.Struct({
  prompt: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  allow: Schema.optional(Schema.Boolean),
  warmOnCreate: Schema.optional(Schema.Boolean),
  interval: Schema.optional(DurationOption),
  duration: Schema.optional(DurationOption),
  minHitRate: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1))),
  models: Schema.optional(
    Schema.Record(Schema.String.check(Schema.isPattern(/^[^/]+\/.+$/)), ModelOptions),
  ),
})

const decodeOptions = Schema.decodeUnknownSync(Options)

function readConfig(options: Readonly<Record<string, unknown>> | undefined): WarmConfig {
  const raw = decodeOptions(options ?? {}, { onExcessProperty: "error" })
  const toMs = (value: string | number | undefined): number | undefined =>
    value === undefined ? undefined : typeof value === "number" ? value : parseDuration(value)!

  const models: Record<string, WarmModelConfig> = {}
  for (const [key, value] of Object.entries(raw.models ?? {})) {
    const intervalMs = toMs(value.interval)
    const durationMs = toMs(value.duration)
    models[key] = {
      ...(value.allow === undefined ? {} : { allow: value.allow }),
      ...(value.warmOnCreate === undefined ? {} : { warmOnCreate: value.warmOnCreate }),
      ...(intervalMs === undefined ? {} : { intervalMs }),
      ...(durationMs === undefined ? {} : { durationMs }),
    }
  }

  return {
    prompt: raw.prompt ?? DEFAULTS.prompt,
    allow: raw.allow ?? DEFAULTS.allow,
    warmOnCreate: raw.warmOnCreate ?? DEFAULTS.warmOnCreate,
    intervalMs: toMs(raw.interval) ?? DEFAULTS.intervalMs,
    durationMs: toMs(raw.duration) ?? DEFAULTS.durationMs,
    minHitRate: raw.minHitRate ?? DEFAULTS.minHitRate,
    models,
  }
}

// ------------------------------------------------------------------ 插件

const LIFECYCLE_EVENTS = new Set(["session.created", "session.archived", "session.deleted", "session.moved"])

const SIMPLE_EVENTS: Record<string, EventPayload> = {
  "session.step.streamed": { type: "step.streamed" },
  "session.compaction.started": { type: "compaction.started" },
  "session.created": { type: "session.created" },
  "session.archived": { type: "session.archived" },
  "session.moved": { type: "session.moved" },
  "session.deleted": { type: "session.deleted" },
}

type BusEvent = {
  type: string
  created: number
  data: { sessionID: string; started?: number; tokens?: TokenUsageInfo; model?: ModelRef }
}

/** 把 OpenCode 事件转换成内部事件；生命周期事件先确保队列存在。 */
function dispatchBusEvent(event: BusEvent): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    const at = event.type === "session.step.started" ? (event.data.started ?? event.created) : event.created
    const scope = { sessionId: event.data.sessionID, at }
    if (event.type === "session.forked") {
      if (!warm.sessions.has(event.data.sessionID)) yield* stripTitleMark(event.data.sessionID)
      return
    }
    if (event.type === "session.unarchived") {
      yield* handleUnarchived(event.data.sessionID)
      yield* notifyChanged(event.data.sessionID)
      return
    }
    if (event.type === "session.renamed") {
      if (!warm.sessions.has(event.data.sessionID)) return
      yield* warm.emit({ ...scope, type: "title.changed" })
      return
    }
    if (event.type === "session.model.selected") {
      if (!warm.sessions.has(event.data.sessionID)) return
      yield* warm.emit({
        ...scope,
        type: "model.changed",
        ...(event.data.model === undefined ? {} : { model: event.data.model }),
      })
      return
    }
    const payload =
      event.type === "session.step.started"
        ? {
            type: "step.started" as const,
            ...(event.data.model === undefined ? {} : { model: event.data.model }),
          }
        : event.type === "session.step.ended"
          ? { type: "step.ended" as const, usage: event.data.tokens as TokenUsageInfo }
          : event.type === "session.step.failed"
            ? { type: "step.failed" as const, ...(event.data.tokens === undefined ? {} : { usage: event.data.tokens }) }
            : SIMPLE_EVENTS[event.type]
    if (payload === undefined) return

    const lifecycle = LIFECYCLE_EVENTS.has(event.type)
    if (!lifecycle && warm.pending === undefined && !warm.sessions.has(event.data.sessionID)) return

    if (lifecycle) {
      if (warm.draining) return
      const queue = yield* warm.ensureQueue(event.data.sessionID).pipe(
        Effect.catchCause(() => Effect.succeed(undefined)),
      )
      if (queue === undefined) return
    }
    yield* warm.emit({ ...scope, ...payload })
  })
}

/** 校验实例后发 intent，并等 handler 结算。 */
function runIntent(sessionID: string, payload: IntentPayload): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    if (warm.draining) return yield* Effect.fail(new Error("实例已关闭"))
    const emit = warm.bind({ sessionId: sessionID })
    yield* warm.ensureQueue(sessionID)
    yield* emitIntent(emit, payload)
  })
}

/** 不经过会话队列的命令：只做会话事实校验和 session.update，清理由对应事件 handler 负责。 */
function runDirect(effect: WarmEffect<void, unknown>): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmRuntime
    if (warm.draining) return yield* Effect.fail(new Error("实例已关闭"))
    yield* effect
  })
}

export const setup = (
  ctx: Plugin.Context,
  onInstance?: (warm: WarmPlugin) => void,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const warm = new WarmPlugin(ctx, yield* Scope.make())
    onInstance?.(warm)

    yield* Effect.gen(function* () {
      warm.drainEffect = yield* Effect.cached(runDrain())
      warm.takeoverEffect = yield* Effect.cached(runTakeOver())
      yield* Effect.addFinalizer(() => drain())
      yield* activateFlow()
    }).pipe(
      Effect.catchCause((cause) =>
        drain().pipe(Effect.andThen(Effect.die(Cause.squash(cause)))),
      ),
      Effect.provideService(WarmRuntime, warm),
    )
  })

function* activateFlow() {
  const warm = yield* WarmRuntime

  const executeIntent = (sessionID: string, payload: IntentPayload) =>
    runIntent(sessionID, payload).pipe(Effect.provideService(WarmRuntime, warm))
  const executeDirect = (effect: WarmEffect<void, unknown>) =>
    runDirect(effect).pipe(Effect.provideService(WarmRuntime, warm))

  const rpc = yield* warm.ctx.rpc
    .register(WarmRpc, {
      status: ({ sessionID }, context) =>
        buttonStateOf(sessionID).pipe(
          Effect.provideService(WarmRuntime, warm),
          Effect.catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            return Effect.fail(context.error("failed", message, { message }))
          }),
        ),
      snapshot: ({ sessionID }, context) =>
        buildSnapshot(sessionID).pipe(
          Effect.provideService(WarmRuntime, warm),
          Effect.catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            return Effect.fail(context.error("failed", message, { message }))
          }),
        ),
      enable: ({ sessionID }, context) =>
        runIntent(sessionID, { type: "intent.enable" }).pipe(
          Effect.provideService(WarmRuntime, warm),
          Effect.as({}),
          Effect.catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            return Effect.fail(context.error("failed", message, { message }))
          }),
        ),
      disable: ({ sessionID }, context) =>
        runIntent(sessionID, { type: "intent.disable" }).pipe(
          Effect.provideService(WarmRuntime, warm),
          Effect.as({}),
          Effect.catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            return Effect.fail(context.error("failed", message, { message }))
          }),
        ),
    })
    .pipe(Effect.orDie)
  warm.rpc = rpc
  const command = yield* warm.ctx.command.transform((editor) => {
    editor.add({
      name: "keep-warm",
      description: "为当前会话保温 prompt cache",
      execute: (input) => executeIntent(input.sessionID, { type: "intent.enable" }),
    })
    editor.add({
      name: "stop-warm",
      description: "停止当前会话的保温",
      execute: (input) => executeIntent(input.sessionID, { type: "intent.disable" }),
    })
    editor.add({
      name: "archive-warm",
      description: "归档当前会话并停止保温",
      execute: (input) => executeDirect(archiveSession(input.sessionID)),
    })
    editor.add({
      name: "unarchive-warm",
      description: "取消归档当前会话（不恢复保温）",
      execute: (input) => executeDirect(unarchiveSession(input.sessionID)),
    })
  })
  warm.commandDispose = command.dispose

  // setup 期间事件进入 pending；生命周期事件先确保有队列。
  const subscription = warm.ctx.event
    .subscribe({
      types: [
        "session.step.started", "session.step.streamed", "session.step.ended", "session.step.failed",
        "session.compaction.started", "session.created", "session.archived", "session.deleted", "session.moved",
        "session.renamed", "session.model.selected", "session.forked", "session.unarchived",
      ],
    })
    .pipe(
      Stream.runForEach((event) => dispatchBusEvent(event as never)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : logInfo("event_stream_failed", { error: String(Cause.squash(cause)) }),
      ),
    )
  warm.subscription = yield* Effect.forkScoped(subscription)

  warm.seq = yield* registerInstance()

  yield* takeOverInstances(olderInstances(warm.directory, warm.ctx.location.workspaceID, warm.seq))

  yield* restore()

  yield* warm.flushPending()
}

export default Plugin.define({
  id: "warm-sessions",
  effect: setup,
})
