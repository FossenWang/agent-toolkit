import { randomUUID } from "node:crypto"
import { Plugin } from "@opencode/plugin/effect"
import type { CommandEditor } from "@opencode/plugin/effect/command"
import { Cause, DateTime, Deferred, Effect, Fiber, Option, Queue, Schema, Scope, Stream } from "effect"

// warm-sessions：按会话保温 prompt cache。
// 设计前提：同一 data dir 只有一个 server 进程。插件实例 = (进程, location)。
// 会话对象只在“归本实例管理且 enabled”时存在；队列由 WarmBus 持有，独立于会话对象。
// 设计文档：docs/opencode/plugins/warm-sessions.md

const DEFAULTS = {
  prompt: "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK",
  interval: "auto" as "auto" | number,
  durationMs: 30 * 60_000,
  /** 部分 miss 比例阈值；暂定值，待真实样本校准。 */
  minHitRate: 0.8,
} as const

const SESSION_PREFIX = "session:"
const WARM_MARK = "☀️"
const STOP_MARK = "💤"
const MARKS = /^(?:☀️|💤)\s*/
const SCAN_LIMIT = 100
/** timer 晚触发一点不算缓存已死；只有明显超过寿命才停。 */
const TIMER_GRACE_MS = 5_000

// ------------------------------------------------------------------ 类型

type WarmConfig = { prompt: string; interval: "auto" | number; durationMs: number; minHitRate: number }

type StoredState = {
  enabled: boolean
  /** 最后一次成功 ping 的时间锚点。 */
  pingAnchorAt?: number
}

type StopReason = "no_request" | "expired" | "idle" | "compacted" | "cache_miss" | "ping_failed"

type PingMissLog = { read: number; total: number; hit: number; minHitRate: number }

type PingResult = { kind: "warm" } | { kind: "stop"; reason: "no_request" | "cache_miss"; log?: PingMissLog }

type WarmWindow = { durationMs: number; intervalMs: number }

type IntervalSource = "model" | "model-auto" | "auto-ttl" | "auto-fallback" | "global"

type WarmSettings = WarmWindow & { intervalSource: IntervalSource; ttlMs?: number }

type ModelInfo = Effect.Success<ReturnType<Plugin.Context["model"]["list"]>>["data"][number]

type WarmthResult = { kind: "warm"; at: number } | { kind: "stop"; reason: "no_request" | "idle" | "expired" }

type SessionState = {
  enabled: boolean
  /** 最后一次成功 ping 的时间锚点；持久化。 */
  pingAnchorAt?: number
  /** 最近一次有 usage 证据的真实请求时间锚点；从 context / 事件重建，不持久化。 */
  requestAnchorAt?: number
  /** 最近一次真实模型请求的 dispatch 时刻；Step.Started 写入。 */
  lastRequestAt?: number
  /** 响应体是否正在流式返回（Step.Started → Step.Streamed）；tool 相位不单独建模。 */
  requestStreaming: boolean
  /** 已停止保温（原因只进日志）；仅用于推导标题标记。 */
  stopped: boolean
}

/** 事件 handler 类型。 */
type Handler<E> = (event: E) => Effect.Effect<void, unknown>

/** 命令结果通道：handler 结束（成功或失败）时结算命令的 Deferred。 */
type EventReply = Deferred.Deferred<void, unknown>

type EventPayload =
  | { type: "intent.enable"; reply: EventReply }
  | { type: "intent.disable"; reply: EventReply }
  | { type: "session.archived" }
  | { type: "session.deleted" }
  | { type: "session.moved" }
  | { type: "step.started" }
  | { type: "step.streamed" }
  | { type: "step.ended"; usage: TokenUsageInfo }
  | { type: "step.failed"; usage?: TokenUsageInfo }
  | { type: "compaction.started" }
  | { type: "drain" }
  | { type: "timer.fired"; timer: object }
  | { type: "ping.succeeded"; ping: object; usage: TokenUsageInfo }
  | { type: "ping.failed"; ping: object; error?: string }

type EventType = EventPayload["type"]
type EventOf<K extends EventType> = Extract<EventPayload, { type: K }> & EventMeta

type EventMeta = {
  id: string
  warmId: string
  sessionId: string
  at: number
}

type Event = EventMeta & EventPayload

/** 事件的路由字段：bind 时可整体绑定。 */
type EventScope = {
  warmId: string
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
  model?: SessionInfo["model"]
  ping?: object
  timer?: { fiber: Fiber.Fiber<void>; token: object }
}

const DONE: Fiber.Fiber<void> = Effect.runSync(Effect.forkDetach(Effect.void, { startImmediately: true }))

type SessionQueue = {
  id: string
  events: Queue.Queue<Event, Cause.Done>
  worker: Fiber.Fiber<void>
  /** 最近一次 ping；已结束的 fiber 也留着，pollUnsafe 判断是否在跑。 */
  ping: Fiber.Fiber<void>
  /** 会话已关闭：只消费剩余事件，不再接收新事件。 */
  closing: boolean
}

type WarmPlugin = {
  id: string
  directory: string
  /** 实例目录里的登记顺序；只接管更旧的实例。 */
  seq: number
  ctx: Plugin.Context
  config: WarmConfig
  sessions: Map<string, WarmSession>
  /** setup 期间的事件，restore 后统一入队；undefined 表示 setup 已完成。 */
  pending?: Event[]
  /** 已在 drain：停止接收新命令/事件，等在途工作。 */
  draining: boolean
  drainEffect?: Effect.Effect<void>
  takeoverEffect?: Effect.Effect<void>
  /** 命令 transform 的 dispose，drain 开始时先执行。 */
  commandDispose?: Effect.Effect<void>
  subscription?: Fiber.Fiber<void>
}

type SessionInfo = Effect.Success<ReturnType<Plugin.Context["session"]["get"]>>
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

// ------------------------------------------------------------------ bus

/** 模块级总线：实例注册表 + 按 sessionID 的会话队列。 */
export class WarmBus {
  readonly warms = new Map<string, WarmPlugin>()
  /** sessionID -> 队列；队列由 bus 持有，跨 warm 共享。 */
  readonly queues = new Map<string, SessionQueue>()
  /** 队列 worker 的宿主 scope；worker 在队列结束后自行退出。 */
  private readonly scope = Effect.runSync(Scope.make())

  register(warm: WarmPlugin): void {
    this.warms.set(warm.id, warm)
  }

  unregister(warmId: string): void {
    this.warms.delete(warmId)
    for (const queue of [...this.queues.values()]) {
      if (this.hasRuntime(queue.id)) continue
      queue.closing = true
      if (Queue.sizeUnsafe(queue.events) === 0) this.endQueue(queue)
    }
  }

  get(warmId: string): WarmPlugin | undefined {
    return this.warms.get(warmId)
  }

  /** 幂等创建会话队列；不看 `sessions`，没有 WarmSession 也能接收事件。 */
  ensureQueue(warm: WarmPlugin, sessionId: string): Effect.Effect<SessionQueue> {
    const existing = this.queues.get(sessionId)
    if (existing !== undefined) {
      existing.closing = false
      return Effect.succeed(existing)
    }

    return Effect.gen({ self: this }, function* () {
      const events = yield* Queue.unbounded<Event, Cause.Done>()
      const queue: SessionQueue = { id: sessionId, events, worker: undefined as never, ping: DONE, closing: false }
      queue.worker = yield* this.runWorker(warm, queue).pipe(Effect.forkIn(this.scope))
      this.queues.set(sessionId, queue)
      return queue
    })
  }

  /** 会话关闭：没有其他 warm 管理时才停收，只 drain 剩余事件。 */
  closeQueue(sessionId: string): void {
    const queue = this.queues.get(sessionId)
    if (queue === undefined) return
    if (this.hasRuntime(sessionId)) return
    queue.closing = true
  }

  /** 生产者唯一入口：补齐 at / id，按需入队。 */
  emit(draft: EventDraft): Effect.Effect<void> {
    const at = draft.at ?? Date.now()
    const event = {
      ...draft,
      at,
      id: `${draft.type}:${draft.warmId}:${draft.sessionId}:${at}`,
    } as Event

    const warm = this.warms.get(event.warmId)
    if (warm === undefined) return Effect.void

    if (warm.pending !== undefined) {
      warm.pending.push(event)
      return Effect.void
    }

    return this.enqueue(event)
  }

  /** setup 结束：把 pending 一次性入队。 */
  flushPending(warmId: string): Effect.Effect<void> {
    const warm = this.warms.get(warmId)
    if (warm === undefined) return Effect.void

    const pending = warm.pending?.splice(0) ?? []
    warm.pending = undefined
    if (warm.draining) return Effect.void

    return Effect.forEach(pending, (event) => this.enqueue(event), { discard: true })
  }

  /** 按需绑定路由字段，后续只传 payload；at 缺省时由 emit 补 Date.now()。 */
  bind(scope: EventScope): (payload: EventPayload) => Effect.Effect<void> {
    return (payload) => this.emit({ ...scope, ...payload })
  }

  queueOf(sessionId: string): SessionQueue | undefined {
    return this.queues.get(sessionId)
  }

  private enqueue(event: Event): Effect.Effect<void> {
    const queue = this.queueOf(event.sessionId)
    if (queue === undefined || queue.closing) return Effect.void

    return Queue.offer(queue.events, event).pipe(Effect.asVoid)
  }

  private endQueue(queue: SessionQueue): void {
    if (this.queues.get(queue.id) === queue) this.queues.delete(queue.id)
    Queue.endUnsafe(queue.events)
  }

  /** 每会话串行消费；同一 session 只有一个 worker。 */
  private runWorker(warm: WarmPlugin, queue: SessionQueue): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* () {
      while (true) {
        // 只有队列正常 end 才返回；fiber 中断继续向上抛。
        const event = yield* Queue.take(queue.events).pipe(
          Effect.catchIf(Cause.isDone, () => Effect.succeed(undefined)),
        )
        if (event === undefined) return

        yield* this.handle(event)

        const idle = Queue.sizeUnsafe(queue.events) === 0 && queue.ping.pollUnsafe() !== undefined
        if (idle && (warm.draining || !this.hasRuntime(event.sessionId))) {
          this.endQueue(queue)
          return
        }
      }
    })
  }

  private handle(event: Event): Effect.Effect<void> {
    const handler = handlers[event.type] as Handler<Event>
    return handler(event).pipe(
      Effect.catchCause((cause) =>
        logInfo("handler_failed", {
          id: event.id,
          type: event.type,
          error: String(Cause.squash(cause)),
        }),
      ),
      Effect.annotateLogs({ sessionID: event.sessionId }),
    )
  }

  private hasRuntime(sessionId: string): boolean {
    for (const warm of this.warms.values()) {
      if (warm.sessions.has(sessionId)) return true
    }
    return false
  }
}

const bus = new WarmBus()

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
function registerInstance(warm: WarmPlugin): Effect.Effect<number, never, Scope.Scope> {
  return Effect.gen(function* () {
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
      Effect.andThen(takeOverWarm(warm)),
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

const isStoredState = (value: unknown): value is StoredState => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.enabled === "boolean" &&
    (record.pingAnchorAt === undefined ||
      (typeof record.pingAnchorAt === "number" && Number.isFinite(record.pingAnchorAt)))
  )
}

/** 没有请求锚点时，持久化的 ping 锚点可能属于旧前缀，必须丢弃。 */
const snapshotForEnable = (previous: StoredState | undefined, requestAnchorAt: number | undefined): StoredState => ({
  enabled: true,
  ...(requestAnchorAt !== undefined && previous?.pingAnchorAt !== undefined ? { pingAnchorAt: previous.pingAnchorAt } : {}),
})

const snapshotOf = (state: SessionState): StoredState => ({
  enabled: state.enabled,
  ...(state.pingAnchorAt === undefined ? {} : { pingAnchorAt: state.pingAnchorAt }),
})

/** 离线记录只值这个锚点：超过假定缓存寿命就没有保留价值。 */
const offlineIntervalMs = (config: WarmConfig): number =>
  config.interval === "auto" ? 4 * 60_000 : config.interval

const anchorUsable = (anchorAt: number | undefined, config: WarmConfig, now = Date.now()): boolean =>
  anchorAt !== undefined && now < anchorAt + offlineIntervalMs(config)

const usageTotal = (usage: TokenUsageInfo): number =>
  usage.input + usage.cache.read + usage.cache.write

function modelFields(session: WarmSession) {
  return session.model === undefined
    ? {}
    : { providerID: session.model.providerID, modelID: session.model.id }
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
  if (state.requestAnchorAt === undefined || requestAt === undefined) {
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

const readStored = (
  warm: WarmPlugin,
  sessionID: string,
): Effect.Effect<StoredState | undefined> =>
  warm.ctx.storage.get(keyOf(sessionID)).pipe(
    Effect.map((value) => (isStoredState(value) ? value : undefined)),
  )

const readStoredSafe = (
  warm: WarmPlugin,
  sessionID: string,
): Effect.Effect<StoredState | undefined> =>
  readStored(warm, sessionID).pipe(
    Effect.catchCause((cause) =>
      logInfo("storage_read_failed", {
        sessionID,
        error: String(Cause.squash(cause)),
      }).pipe(Effect.as(undefined)),
    ),
  )

const writeStored = (
  warm: WarmPlugin,
  sessionID: string,
  stored: StoredState,
): Effect.Effect<void, unknown> =>
  warm.ctx.storage.set(keyOf(sessionID), stored as Schema.Json)

/** 只有 session 所在 location 的实例才管理它。 */
const sameLocation = (warm: WarmPlugin, info: SessionInfo): boolean =>
  info.location.directory === warm.ctx.location.directory &&
  info.location.workspaceID === warm.ctx.location.workspaceID

// ------------------------------------------------------------------ 上下文解析

const warmOf = (event: { warmId: string }): WarmPlugin | undefined => bus.get(event.warmId)

const contextOf = (
  event: { warmId: string; sessionId: string },
): { warm: WarmPlugin; session: WarmSession } | undefined => {
  const warm = warmOf(event)
  if (warm === undefined) return undefined
  const session = warm.sessions.get(event.sessionId)
  if (session === undefined) return undefined
  return { warm, session }
}

const stillValid = (warm: WarmPlugin, session: WarmSession): boolean =>
  bus.get(warm.id) === warm && warm.sessions.get(session.id) === session

// ------------------------------------------------------------------ 会话对象

/** 唯一的会话创建入口：会话出现时保证队列已存在。 */
function createSession(
  warm: WarmPlugin,
  sessionID: string,
  stored: StoredState,
  settings: WarmSettings,
): Effect.Effect<WarmSession> {
  const session: WarmSession = {
    id: sessionID,
    state: { enabled: stored.enabled, requestStreaming: false, stopped: false },
    settings,
  }
  return bus
    .ensureQueue(warm, sessionID)
    .pipe(Effect.andThen(Effect.sync(() => warm.sessions.set(sessionID, session))), Effect.as(session))
}

/** 唯一的会话销毁入口。 */
function closeSession(warm: WarmPlugin, session: WarmSession): Effect.Effect<void> {
  return clearTimer(session).pipe(
    Effect.andThen(Effect.sync(() => forgetSession(warm, session))),
  )
}

function forgetSession(warm: WarmPlugin, session: WarmSession): void {
  bus.closeQueue(session.id)
  if (warm.sessions.get(session.id) === session) warm.sessions.delete(session.id)
}

// ------------------------------------------------------------------ 状态迁移

type StateFacts = { enabled: boolean; pingAnchorAt?: number; requestAnchorAt?: number }

function setRequestStreaming(session: WarmSession, active: boolean): void {
  session.state.requestStreaming = active
}

function applyFacts(session: WarmSession, facts: StateFacts): void {
  const { state } = session
  state.enabled = facts.enabled
  state.pingAnchorAt = facts.pingAnchorAt
  state.requestAnchorAt = facts.requestAnchorAt
  state.lastRequestAt = facts.requestAnchorAt
  state.stopped = false
  setRequestStreaming(session, false)
}

function beginRequest(session: WarmSession, at: number): void {
  session.state.lastRequestAt = at
  setRequestStreaming(session, true)
}

/** 请求体结束：tool 相位不单独建模，只是 requestStreaming = false。 */
function endRequest(session: WarmSession): void {
  setRequestStreaming(session, false)
}

function abandonRequest(session: WarmSession): void {
  session.state.stopped = false
  setRequestStreaming(session, false)
}

function commitPing(session: WarmSession, at: number): void {
  session.state.pingAnchorAt = at
  session.state.stopped = false
  session.ping = undefined
}

function markStopped(session: WarmSession): void {
  session.state.stopped = true
  session.ping = undefined
  setRequestStreaming(session, false)
}

function dropEvidence(session: WarmSession): void {
  const { state } = session
  session.ping = undefined
  state.requestAnchorAt = undefined
  state.pingAnchorAt = undefined
  state.lastRequestAt = undefined
  setRequestStreaming(session, false)
}

function markDisabled(session: WarmSession): void {
  const { state } = session
  session.ping = undefined
  state.enabled = false
  state.lastRequestAt = undefined
  state.stopped = false
  setRequestStreaming(session, false)
}

// ------------------------------------------------------------------ I/O

/** 标题标记只由现有状态推导，不保存额外状态。 */
const markOf = (state: SessionState): typeof WARM_MARK | typeof STOP_MARK | undefined =>
  !state.enabled ? undefined : state.stopped ? STOP_MARK : WARM_MARK

/** 派生写失败只记日志，不影响后续状态迁移。 */
function persist(warm: WarmPlugin, session: WarmSession): Effect.Effect<void> {
  return warm.ctx.storage.set(keyOf(session.id), snapshotOf(session.state) as Schema.Json).pipe(
    Effect.catchCause((cause) =>
      logInfo("write_failed", { sessionID: session.id, error: String(Cause.squash(cause)) }),
    ),
  )
}

/** 标题只在状态迁移时更新；失败只记日志。 */
function setTitle(
  warm: WarmPlugin,
  session: WarmSession,
  before: ReturnType<typeof markOf>,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!stillValid(warm, session)) return

    const mark = markOf(session.state)
    if (mark === before) return

    const current = yield* warm.ctx.session.get({ sessionID: sid(session.id) }).pipe(
      Effect.catchCause((cause) =>
        logInfo("title_failed", { sessionID: session.id, error: String(Cause.squash(cause)) }).pipe(Effect.as(undefined)),
      ),
    )
    if (current === undefined) return

    const title = current.title ?? ""
    const base = title.replace(MARKS, "").trim()
    const next = mark ? `${mark}${base ? ` ${base}` : ""}` : base
    if (next === title) return

    yield* warm.ctx.session.update({ sessionID: sid(session.id), title: next }).pipe(
      Effect.catchCause((cause) =>
        logInfo("title_failed", { sessionID: session.id, error: String(Cause.squash(cause)) }),
      ),
    )
  })
}

function clearTimer(session: WarmSession): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (session.timer !== undefined) yield* Fiber.interrupt(session.timer.fiber)
    session.timer = undefined
  })
}

/** 新实例请求交接：先让旧实例进入 draining，再走 drain。 */
function takeOverWarm(warm: WarmPlugin): Effect.Effect<void> {
  return warm.takeoverEffect ?? Effect.void
}

function runTakeOver(warm: WarmPlugin): Effect.Effect<void> {
  return Effect.gen(function* () {
    warm.draining = true
    yield* Effect.forEach(warm.sessions.values(), clearTimer, { discard: true })
    yield* logInfo("takeover", { sessions: warm.sessions.size })
    yield* drain(warm)
  })
}

/** 唤醒所有队列 worker：drain 时即使队列为空也要让 worker 走到退出判断。 */
function signalQueues(warm: WarmPlugin): Effect.Effect<void> {
  return Effect.forEach(
    [...bus.queues.values()],
    (queue) =>
      Effect.sync(() =>
        Queue.offerUnsafe(queue.events, {
          type: "drain",
          warmId: warm.id,
          sessionId: queue.id,
          at: Date.now(),
          id: `drain:${warm.id}:${queue.id}:${Date.now()}`,
        } as Event),
      ),
    { discard: true },
  )
}

/** 唯一的关闭入口：停命令/订阅/timer，等队列和在途工作自然排空，再注销。 */
function runDrain(warm: WarmPlugin): Effect.Effect<void> {
  return Effect.gen(function* () {
    warm.draining = true
    const dispose = warm.commandDispose
    warm.commandDispose = undefined
    if (dispose !== undefined) {
      yield* dispose.pipe(
        Effect.catchCause((cause) => logInfo("command_dispose_failed", { error: String(Cause.squash(cause)) })),
      )
    }
    if (warm.subscription !== undefined) yield* Fiber.interrupt(warm.subscription)
    for (const session of warm.sessions.values()) yield* clearTimer(session)

    yield* signalQueues(warm)
    while (bus.queues.size > 0) {
      yield* Effect.forEach(
        [...bus.queues.values()],
        (queue) => Fiber.await(queue.worker),
        { discard: true },
      )
      if (bus.queues.size > 0) yield* signalQueues(warm)
    }

    const sessionIds = [...warm.sessions.keys()]
    warm.sessions.clear()
    for (const sessionId of sessionIds) bus.closeQueue(sessionId)
    bus.unregister(warm.id)
    unregisterInstance(warm.id)
    warm.pending = undefined
    yield* logInfo("drain_done")
  })
}

function drain(warm: WarmPlugin): Effect.Effect<void> {
  return warm.drainEffect ?? Effect.void
}

function setTimer(warm: WarmPlugin, session: WarmSession, at: number): Effect.Effect<void> {
  if (warm.draining || !stillValid(warm, session)) return Effect.void
  const token = {}
  const fiber = Effect.sleep(Math.max(0, at - Date.now())).pipe(
    Effect.andThen(
      bus.emit({ warmId: warm.id, sessionId: session.id, at: Date.now(), type: "timer.fired", timer: token }),
    ),
  )
  return clearTimer(session).pipe(
    Effect.andThen(fiber.pipe(Effect.forkDetach)),
    Effect.tap((forked) =>
      Effect.sync(() => {
        session.timer = { fiber: forked, token }
      }),
    ),
    Effect.asVoid,
  )
}

function ping(warm: WarmPlugin, session: WarmSession): Effect.Effect<void> {
  return Effect.gen(function* () {
    const emit = bus.bind({ warmId: warm.id, sessionId: session.id, at: Date.now() })
    const ping = {}
    function* pingRequest() {
      const result = yield* warm.ctx.session.generate({ sessionID: sid(session.id), prompt: warm.config.prompt })
      yield* emit({ type: "ping.succeeded", ping, usage: result.tokens })
    }
    const fiber = yield* Effect.gen(pingRequest).pipe(
      Effect.catchCause((cause) => emit({ type: "ping.failed", ping, error: String(Cause.squash(cause)) })),
      Effect.withSpan("ping"),
      Effect.forkDetach,
    )
    const queue = bus.queueOf(session.id)
    if (queue !== undefined) queue.ping = fiber
    session.ping = ping
  })
}

// ------------------------------------------------------------------ 状态判断

function stop(session: WarmSession, reason: StopReason, at: number, fields?: Record<string, unknown>): Effect.Effect<void> {
  markStopped(session)
  return clearTimer(session).pipe(
    Effect.andThen(
      logInfo("stop", {
        reason,
        at,
        requestAnchorAt: session.state.requestAnchorAt,
        pingAnchorAt: session.state.pingAnchorAt,
        ...modelFields(session),
        ...fields,
      }),
    ),
  )
}

/** 从某个时间锚点续上下一发。 */
function armNext(warm: WarmPlugin, session: WarmSession, at: number): Effect.Effect<void> {
  if (!stillValid(warm, session)) return Effect.void
  const next = at + session.settings.intervalMs
  return setTimer(warm, session, next).pipe(Effect.andThen(logDebug("schedule", { at: next })))
}

/** 用现有锚点尝试继续保温；锚点可能已经过期。 */
function resume(warm: WarmPlugin, session: WarmSession, now: number, grace = 0): Effect.Effect<void> {
  const result = evaluateWarmth(session.state, now, session.settings, grace)
  return result.kind === "stop" ? stop(session, result.reason, now) : armNext(warm, session, result.at)
}

function deactivate(session: WarmSession, reason: "off" | "archived", at: number): Effect.Effect<void> {
  markDisabled(session)
  return clearTimer(session).pipe(Effect.andThen(logInfo("disable", { reason, at })))
}

// ------------------------------------------------------------------ handlers

type HandlerTable = { [K in EventType]: Handler<EventOf<K>> }

/** 需要等待结果的命令事件（不含 reply）。 */
type IntentPayload = { type: "intent.enable" } | { type: "intent.disable" }

/** 命令侧：把 reply 塞进事件，返回可等待的结果。 */
function emitIntent(
  emit: (payload: EventPayload) => Effect.Effect<void>,
  payload: IntentPayload,
): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const reply = yield* Deferred.make<void, unknown>()
    yield* emit({ ...payload, reply })
    return yield* Deferred.await(reply)
  })
}

function onIntentEnable(event: EventOf<"intent.enable">): Effect.Effect<void> {
  return Deferred.complete(event.reply, runIntentEnable(event).pipe(Effect.withSpan("enable"))).pipe(
    Effect.asVoid,
  )
}

function runIntentEnable(event: EventOf<"intent.enable">): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const warm = warmOf(event)
    if (warm === undefined) return yield* Effect.fail(new Error("实例已关闭"))

    const sessionID = event.sessionId
    const startedAt = event.at

    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) })

    if (info.parentID) return
    if (info.time.archived != null) {
      return yield* Effect.fail(new Error("会话已归档，请先取消归档再开启保温"))
    }
    const existing = warm.sessions.get(sessionID)
    if (existing !== undefined && existing.state.enabled) return
    const previous = yield* readStoredSafe(warm, sessionID)
    const requestAnchorAt = yield* readRequestAtSafe(warm, sessionID)
    const stored = snapshotForEnable(previous, requestAnchorAt)
    yield* writeStored(warm, sessionID, stored)
    const settings = yield* resolveWindow(warm, info.model)
    const existingSession = warm.sessions.get(sessionID)
    const session = existingSession ?? (yield* createSession(warm, sessionID, stored, settings))
    session.settings = settings
    session.model = info.model
    applyFacts(session, { enabled: true, pingAnchorAt: stored.pingAnchorAt, requestAnchorAt })
    yield* resume(warm, session, startedAt)
    yield* setTitle(warm, session, undefined)
  })
}

function onIntentDisable(event: EventOf<"intent.disable">): Effect.Effect<void> {
  return Deferred.complete(event.reply, runIntentDisable(event)).pipe(Effect.asVoid)
}

function runIntentDisable(event: EventOf<"intent.disable">): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const warm = warmOf(event)
    if (warm === undefined) return yield* Effect.fail(new Error("实例已关闭"))
    const sessionID = event.sessionId
    const stored = yield* readStored(warm, sessionID)
    // 用户意图同步写透：即使插件立刻卸载，也不会再被保温。写失败则命令失败，运行时保持原状。
    if (stored !== undefined) yield* settleDisabled(warm, sessionID, stored.pingAnchorAt)
    const session = warm.sessions.get(sessionID)
    if (session === undefined) return
    const before = markOf(session.state)
    yield* deactivate(session, "off", event.at)
    yield* setTitle(warm, session, before)
    yield* closeSession(warm, session)
  })
}

function onStepStarted(event: EventOf<"step.started">): Effect.Effect<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return Effect.void
  beginRequest(ctx.session, event.at)
  return clearTimer(ctx.session)
}

function onStepStreamed(event: EventOf<"step.streamed">): Effect.Effect<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return Effect.void
  const { warm, session } = ctx
  const { state } = session
  const before = markOf(state)
  const at = state.lastRequestAt
  endRequest(session)
  // 响应体结束即视为请求完成：锚点、排期和标题都在这里确定，不等 Ended。
  if (at === undefined) return setTitle(warm, session, before)
  state.requestAnchorAt = at
  state.stopped = false
  return armNext(warm, session, at).pipe(Effect.andThen(setTitle(warm, session, before)))
}

function onDrain(): Effect.Effect<void> {
  return Effect.void
}

function onStepEnded(): Effect.Effect<void> {
  // Streamed 已确定锚点和排期；Ended 只提供 usage，不参与保温状态。
  return Effect.void
}

function onStepFailed(event: EventOf<"step.failed">): Effect.Effect<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return Effect.void
  const { warm, session } = ctx
  const { state } = session
  // 见过 Streamed：请求已完成，失败发生在 tool 相位，不改变保温状态。
  if (!state.requestStreaming) return Effect.void

  const before = markOf(state)
  abandonRequest(session)
  return resume(warm, session, event.at).pipe(Effect.andThen(setTitle(warm, session, before)))
}

function onCompactionStarted(event: EventOf<"compaction.started">): Effect.Effect<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return Effect.void
  const { warm, session } = ctx
  const before = markOf(session.state)
  return stop(session, "compacted", event.at).pipe(
    Effect.andThen(Effect.sync(() => dropEvidence(session))),
    Effect.andThen(setTitle(warm, session, before)),
  )
}

function onTimerFired(event: EventOf<"timer.fired">): Effect.Effect<void, unknown> {
  return Effect.gen(function* () {
    const ctx = contextOf(event)
    if (ctx === undefined) return
    const { warm, session } = ctx
    const { state } = session

    if (session.timer?.token !== event.timer) {
      yield* logInfo("ping_skipped", { reason: "timer_stale", ...modelFields(session) })
      return
    }
    if (state.requestStreaming) {
      yield* logInfo("ping_skipped", { reason: "streaming", ...modelFields(session) })
      return
    }

    const queue = bus.queueOf(session.id)
    if (queue !== undefined && queue.ping.pollUnsafe() === undefined) {
      yield* logInfo("ping_skipped", { reason: "in_flight", ...modelFields(session) })
      return
    }

    const info = yield* warm.ctx.session.get({ sessionID: sid(session.id) })
    if (!sameLocation(warm, info)) {
      yield* logInfo("ping_skipped", {
        reason: "location_changed",
        session: info.location.directory,
        ...modelFields(session),
      })
      yield* closeSession(warm, session)
      return
    }
    session.settings = yield* resolveWindow(warm, info.model)
    session.model = info.model
    const before = markOf(state)
    const result = evaluateWarmth(state, event.at, session.settings, TIMER_GRACE_MS)
    if (result.kind === "stop") {
      yield* stop(session, result.reason, event.at)
      yield* setTitle(warm, session, before)
      return
    }

    yield* ping(warm, session)
    yield* logInfo("ping", {
      ...modelFields(session),
      intervalMs: session.settings.intervalMs,
      durationMs: session.settings.durationMs,
      intervalSource: session.settings.intervalSource,
      ...(session.settings.ttlMs === undefined ? {} : { ttlMs: session.settings.ttlMs }),
      requestAnchorAt: state.requestAnchorAt,
      pingAnchorAt: state.pingAnchorAt,
      lastRequestAt: state.lastRequestAt,
      sinceLastRequestMs: event.at - (state.lastRequestAt ?? state.requestAnchorAt ?? event.at),
    })
  })
}

/** ping 的锚点在真实请求 dispatch 之后才算有效；否则只补排一次。 */
function stalePing(warm: WarmPlugin, session: WarmSession, event: { at: number }): Effect.Effect<boolean> {
  const { state } = session
  if (state.lastRequestAt === undefined || event.at >= state.lastRequestAt) return Effect.succeed(false)
  session.ping = undefined
  return armNext(warm, session, Math.max(event.at, state.lastRequestAt)).pipe(Effect.as(true))
}

function onPingSucceeded(event: EventOf<"ping.succeeded">): Effect.Effect<void> {
  return Effect.gen(function* () {
    const ctx = contextOf(event)
    if (ctx === undefined) return
    const { warm, session } = ctx
    const { state } = session
    if (session.ping !== event.ping) return
    const fields = pingLogFields(event.usage, warm.config.minHitRate)
    if (yield* stalePing(warm, session, event)) {
      yield* logInfo("ping_stale", { ...modelFields(session), ...fields, durationMs: Date.now() - event.at })
      return
    }
    const before = markOf(state)
    const result = evaluatePing(event.usage, warm.config.minHitRate)
    yield* logInfo("ping_result", {
      ...modelFields(session),
      ...fields,
      verdict: result.kind === "stop" ? result.reason : "warm",
      durationMs: Date.now() - event.at,
      ...(result.kind === "stop"
        ? {}
        : { nextAt: Math.max(event.at, state.lastRequestAt ?? event.at) + session.settings.intervalMs }),
    })
    if (result.kind === "stop") {
      yield* stop(session, result.reason, event.at, result.log)
      yield* setTitle(warm, session, before)
      return
    }
    commitPing(session, event.at)
    yield* persist(warm, session)
    yield* armNext(warm, session, Math.max(event.at, state.lastRequestAt ?? event.at))
    yield* setTitle(warm, session, before)
  })
}

function onPingFailed(event: EventOf<"ping.failed">): Effect.Effect<void> {
  return Effect.gen(function* () {
    const ctx = contextOf(event)
    if (ctx === undefined) return
    const { warm, session } = ctx
    if (session.ping !== event.ping) return
    if (yield* stalePing(warm, session, event)) {
      yield* logInfo("ping_stale", { ...modelFields(session), durationMs: Date.now() - event.at, error: event.error })
      return
    }
    yield* logInfo("ping_failed", { ...modelFields(session), error: event.error, durationMs: Date.now() - event.at })
    const before = markOf(session.state)
    yield* stop(session, "ping_failed", event.at, { error: event.error })
    yield* setTitle(warm, session, before)
  })
}

const handlers: HandlerTable = {
  "intent.enable": onIntentEnable,
  "intent.disable": onIntentDisable,
  "session.archived": onArchived,
  "session.deleted": onDeleted,
  "session.moved": onMoved,
  "step.started": onStepStarted,
  "step.streamed": onStepStreamed,
  "drain": onDrain,
  "step.ended": onStepEnded,
  "step.failed": onStepFailed,
  "compaction.started": onCompactionStarted,
  "timer.fired": onTimerFired,
  "ping.succeeded": onPingSucceeded,
  "ping.failed": onPingFailed,
}

// ------------------------------------------------------------------ 适配器

/** 读 context，返回最近一条带有效 tokens 的 assistant 的 dispatch 时间。 */
function readRequestAt(
  warm: WarmPlugin,
  sessionID: string,
): Effect.Effect<number | undefined, unknown> {
  return Effect.gen(function* () {
    const messages = yield* warm.ctx.session.context({ sessionID: sid(sessionID) })
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.type !== "assistant" || message.tokens == null) continue

      const total = message.tokens.input + message.tokens.cache.read + message.tokens.cache.write
      if (total <= 0) continue

      return DateTime.toEpochMillis(message.time.created)
    }

    return undefined
  })
}

/** 读锚点失败只记日志；调用方按“没有锚点”处理。 */
function readRequestAtSafe(warm: WarmPlugin, sessionID: string): Effect.Effect<number | undefined> {
  return readRequestAt(warm, sessionID).pipe(
    Effect.catchCause((cause) =>
      logInfo("context_read_failed", { sessionID, error: String(Cause.squash(cause)) }).pipe(Effect.as(undefined)),
    ),
  )
}

const isSessionMissing = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false
  const record = error as Record<string, unknown>
  return record._tag === "Session.NotFoundError" || record.name === "SessionNotFoundError"
}

type PrepareResult = { kind: "ready"; requestAt?: number; model?: SessionInfo["model"] } | { kind: "skip" }

/** 读会话事实，决定跳过、写归档终态，还是可以恢复。 */
function prepareRestore(
  warm: WarmPlugin,
  sessionID: string,
  stored: StoredState,
): Effect.Effect<PrepareResult> {
  return Effect.gen(function* () {
    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) }).pipe(
      Effect.catchCause((cause) => Effect.gen(restoreGetFailureFlow.bind(null, warm, sessionID, cause))),
    )
    if (info === undefined) return { kind: "skip" } as const
    if (info.parentID) return { kind: "skip" } as const
    if (!sameLocation(warm, info)) {
      yield* logInfo("restore_skipped", { sessionID, reason: "location", session: info.location.directory })
      return { kind: "skip" } as const
    }
    if (info.time.archived != null) {
      yield* settleDisabled(warm, sessionID, stored.pingAnchorAt).pipe(
        Effect.catchCause((cause) =>
          logInfo("restore_archive_settle_failed", { sessionID, error: String(Cause.squash(cause)) }),
        ),
      )
      return { kind: "skip" } as const
    }

    const anchor = yield* readRequestAt(warm, sessionID).pipe(
      Effect.catchCause((cause) =>
        logInfo("restore_context_failed", { sessionID, error: String(Cause.squash(cause)) }).pipe(Effect.as(null)),
      ),
    )
    if (anchor === null) return { kind: "skip" } as const

    return { kind: "ready", requestAt: anchor, model: info.model } as const
  })
}

function* restoreGetFailureFlow(warm: WarmPlugin, sessionID: string, cause: Cause.Cause<unknown>) {
  const error = Cause.squash(cause)
  if (isSessionMissing(error)) {
    yield* warm.ctx.storage.remove(keyOf(sessionID)).pipe(Effect.catchCause(() => Effect.void))
  } else {
    yield* logInfo("restore_get_failed", { sessionID, error: String(error) })
  }
  return undefined
}

/** 读事实 → 创建会话 → 应用状态；失败就不创建。 */
function restoreSession(
  warm: WarmPlugin,
  sessionID: string,
  stored: StoredState,
): Effect.Effect<WarmSession | undefined> {
  const existing = warm.sessions.get(sessionID)
  if (existing !== undefined) return Effect.succeed(existing)
  return Effect.gen(function* () {
    const prepared = yield* prepareRestore(warm, sessionID, stored)
    if (prepared.kind === "skip" || warm.draining) return undefined
    const session = yield* createSession(warm, sessionID, stored, yield* resolveWindow(warm, prepared.model))
    session.model = prepared.model
    applyFacts(session, {
      enabled: stored.enabled,
      pingAnchorAt: stored.pingAnchorAt,
      requestAnchorAt: prepared.requestAt,
    })
    if (session.state.enabled) {
      yield* resume(warm, session, Date.now(), TIMER_GRACE_MS)
      yield* setTitle(warm, session, undefined)
    }
    return session
  })
}

/** off / 归档的统一落盘：锚点还有效就留 tombstone，否则直接删记录。失败向上抛，由调用方决定策略。 */
function settleDisabled(
  warm: WarmPlugin,
  sessionID: string,
  anchorAt: number | undefined,
): Effect.Effect<void, unknown> {
  if (!anchorUsable(anchorAt, warm.config)) {
    return warm.ctx.storage.remove(keyOf(sessionID))
  }

  return writeStored(warm, sessionID, { enabled: false, pingAnchorAt: anchorAt })
}

function restore(warm: WarmPlugin): Effect.Effect<void> {
  return Effect.gen(function* () {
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
          if (!anchorUsable(stored.pingAnchorAt, warm.config)) {
            yield* warm.ctx.storage.remove(entry.key).pipe(Effect.catchCause(() => Effect.void))
          }
          continue
        }
        yield* restoreSession(warm, sessionID, stored)
      }
      after = page.next
    } while (after !== undefined)
  })
}

/** 归档：落盘终态，关闭运行时。 */
function onArchived(event: EventOf<"session.archived">): Effect.Effect<void> {
  const warm = warmOf(event)
  if (warm === undefined) return Effect.void
  const sessionID = event.sessionId
  const session = warm.sessions.get(sessionID)
  const at = event.at
  return Effect.gen(function* () {
    const stored = session === undefined ? yield* readStoredSafe(warm, sessionID) : undefined
    const anchorAt = session?.state.pingAnchorAt ?? stored?.pingAnchorAt
    yield* settleDisabled(warm, sessionID, anchorAt).pipe(
      Effect.catchCause((cause) =>
        logInfo("archive_settle_failed", { sessionID, error: String(Cause.squash(cause)) }),
      ),
    )
    if (session === undefined) return
    const before = markOf(session.state)
    yield* deactivate(session, "archived", at)
    yield* setTitle(warm, session, before)
    yield* closeSession(warm, session)
  })
}

/** 删除：移除记录并关闭运行时。 */
function onDeleted(event: EventOf<"session.deleted">): Effect.Effect<void> {
  const warm = warmOf(event)
  if (warm === undefined) return Effect.void
  const session = warm.sessions.get(event.sessionId)
  return warm.ctx.storage.remove(keyOf(event.sessionId)).pipe(
    Effect.catchCause((cause) =>
      logInfo("delete_failed", { sessionID: event.sessionId, error: String(Cause.squash(cause)) }),
    ),
    Effect.andThen(session === undefined ? Effect.void : closeSession(warm, session)),
  )
}

/** move：先移出旧实例，再移入目标 location 的实例。 */
function onMoved(event: EventOf<"session.moved">): Effect.Effect<void> {
  return Effect.gen(function* () {
    const warm = warmOf(event)
    if (warm === undefined) return

    const info = yield* warm.ctx.session.get({ sessionID: sid(event.sessionId) }).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    if (info === undefined) {
      for (const owner of bus.warms.values()) {
        const session = owner.sessions.get(event.sessionId)
        if (session !== undefined) yield* closeSession(owner, session)
      }
      return
    }

    const target = [...bus.warms.values()].find((candidate) => sameLocation(candidate, info))

    for (const owner of bus.warms.values()) {
      if (owner === target) continue
      const session = owner.sessions.get(event.sessionId)
      if (session !== undefined) yield* closeSession(owner, session)
    }

    if (target === undefined) return

    const stored = yield* readStoredSafe(target, event.sessionId)
    if (stored?.enabled !== true) return

    yield* restoreSession(target, event.sessionId, stored)
  })
}

const WARM_SESSIONS = Schema.Struct({
  interval: Schema.optional(Schema.Union([Schema.Literal("auto"), Schema.String])),
  duration: Schema.optional(Schema.String),
})

const decodeWarmSessions = Schema.decodeUnknownOption(WARM_SESSIONS)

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

function lookupModel(warm: WarmPlugin, ref: SessionInfo["model"]): Effect.Effect<ModelInfo | undefined> {
  if (ref === undefined) return Effect.succeed(undefined)
  return warm.ctx.model.list().pipe(
    Effect.map(({ data }) => data.find((model) => model.providerID === ref.providerID && model.id === ref.id)),
    Effect.orElseSucceed(() => undefined),
  )
}

/** 全局配置 + model 的 settings.warmSessions 覆盖；"auto" 取 cache.ttl 的 90%，没有 TTL 时 4 分钟。 */
function resolveWindow(warm: WarmPlugin, ref: SessionInfo["model"]): Effect.Effect<WarmSettings> {
  return Effect.gen(function* () {
    const info = yield* lookupModel(warm, ref)
    const settings = info?.settings as { cache?: { ttl?: string }; warmSessions?: unknown } | undefined
    const local = Option.getOrUndefined(decodeWarmSessions(settings?.warmSessions))
    const ttlMs = parseDuration(settings?.cache?.ttl)
    const source: IntervalSource =
      local?.interval === undefined
        ? warm.config.interval === "auto"
          ? ttlMs === undefined
            ? "auto-fallback"
            : "auto-ttl"
          : "global"
        : local.interval === "auto"
          ? "model-auto"
          : "model"
    const rawInterval = local?.interval ?? warm.config.interval
    const interval = rawInterval === "auto" ? "auto" : parseDuration(rawInterval, 4 * 60_000)!
    const durationMs = local?.duration === undefined ? warm.config.durationMs : parseDuration(local.duration, warm.config.durationMs)!
    const intervalMs = interval === "auto" ? (ttlMs === undefined ? 4 * 60_000 : ttlMs * 0.9) : interval
    return { intervalMs, durationMs, intervalSource: source, ...(ttlMs === undefined ? {} : { ttlMs }) }
  })
}

function readConfig(options: Readonly<Record<string, unknown>> | undefined): WarmConfig {
  const decode = (schema: Schema.Constraint, value: unknown): unknown =>
    Option.getOrUndefined(Schema.decodeUnknownOption(schema as never)(value))

  const interval = (value: unknown): "auto" | number => {
    if (value === undefined) return DEFAULTS.interval
    if (value === "auto") return "auto"
    return parseDuration(value, 4 * 60_000)!
  }

  const rate = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 1 ? value : fallback

  const prompt = decode(Schema.String, options?.prompt)

  return {
    prompt: typeof prompt === "string" ? prompt : DEFAULTS.prompt,
    interval: interval(decode(Schema.Union([Schema.String, Schema.Number]), options?.interval)),
    durationMs: parseDuration(decode(Schema.Union([Schema.String, Schema.Number]), options?.duration), DEFAULTS.durationMs)!,
    minHitRate: rate(decode(Schema.Number, options?.minHitRate), DEFAULTS.minHitRate),
  }
}

// ------------------------------------------------------------------ 插件

const LIFECYCLE_EVENTS = new Set(["session.archived", "session.deleted", "session.moved"])

const SIMPLE_EVENTS: Record<string, EventPayload> = {
  "session.step.started": { type: "step.started" },
  "session.step.streamed": { type: "step.streamed" },
  "session.compaction.started": { type: "compaction.started" },
  "session.archived": { type: "session.archived" },
  "session.moved": { type: "session.moved" },
  "session.deleted": { type: "session.deleted" },
}

type BusEvent = {
  type: string
  created: number
  data: { sessionID: string; started?: number; tokens?: TokenUsageInfo }
}

/** 把 OpenCode 事件转换成内部事件；生命周期事件先确保队列存在。 */
function dispatchBusEvent(warm: WarmPlugin, event: BusEvent): Effect.Effect<void> {
  const at = event.type === "session.step.started" ? (event.data.started ?? event.created) : event.created
  const emit = bus.bind({ warmId: warm.id, sessionId: event.data.sessionID, at })
  const payload =
    event.type === "session.step.ended"
      ? { type: "step.ended" as const, usage: event.data.tokens as TokenUsageInfo }
      : event.type === "session.step.failed"
        ? { type: "step.failed" as const, ...(event.data.tokens === undefined ? {} : { usage: event.data.tokens }) }
        : SIMPLE_EVENTS[event.type]
  const ensure = LIFECYCLE_EVENTS.has(event.type) ? bus.ensureQueue(warm, event.data.sessionID) : Effect.void
  return ensure.pipe(Effect.andThen(payload === undefined ? Effect.void : emit(payload)))
}

const onBusEvent = (warm: WarmPlugin) => (event: BusEvent) => dispatchBusEvent(warm, event)

/** 校验实例后发 intent，并等 handler 结算。 */
function runIntent(warm: WarmPlugin, sessionID: string, payload: IntentPayload): Effect.Effect<void, unknown> {
  if (warm.draining || bus.get(warm.id) !== warm) {
    return Effect.fail(new Error("实例已关闭"))
  }
  const emit = bus.bind({ warmId: warm.id, sessionId: sessionID })
  return bus.ensureQueue(warm, sessionID).pipe(Effect.andThen(emitIntent(emit, payload)))
}

function runKeepWarm(warm: WarmPlugin, sessionID: string): Effect.Effect<void, unknown> {
  return runIntent(warm, sessionID, { type: "intent.enable" })
}

function runStopWarm(warm: WarmPlugin, sessionID: string): Effect.Effect<void, unknown> {
  return runIntent(warm, sessionID, { type: "intent.disable" })
}

function addCommands(warm: WarmPlugin, editor: CommandEditor): void {
  editor.add({
    name: "keep-warm",
    description: "为当前会话保温 prompt cache",
    execute: (input) => runKeepWarm(warm, input.sessionID),
  })
  editor.add({
    name: "stop-warm",
    description: "停止当前会话的保温",
    execute: (input) => runStopWarm(warm, input.sessionID),
  })
}

export const setup = (ctx: Plugin.Context): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const warm: WarmPlugin = {
      id: randomUUID(),
      directory: ctx.location.directory,
      seq: 0,
      ctx,
      config: readConfig(ctx.options),
      sessions: new Map(),
      pending: [],
      draining: false,
    }
    bus.register(warm)

    warm.drainEffect = yield* Effect.cached(runDrain(warm))
    warm.takeoverEffect = yield* Effect.cached(runTakeOver(warm))
    yield* Effect.addFinalizer(() => drain(warm))

    yield* Effect.gen(activateFlow.bind(null, warm)).pipe(
      Effect.catchCause((cause) =>
        drain(warm).pipe(Effect.andThen(Effect.die(Cause.squash(cause)))),
      ),
    )
  })

function* activateFlow(warm: WarmPlugin) {
  // 命令先注册：handoff 期间列表不断档；调用由 Plugin.awaitActivation 兜底。
  const command = yield* warm.ctx.command.transform((editor) => addCommands(warm, editor))
  warm.commandDispose = command.dispose

  // setup 期间事件进入 warm.pending；生命周期事件先确保有队列。
  const subscription = warm.ctx.event
    .subscribe({
      types: [
        "session.step.started", "session.step.streamed", "session.step.ended", "session.step.failed",
        "session.compaction.started", "session.archived", "session.deleted", "session.moved",
      ],
    })
    .pipe(
      Stream.runForEach((event) => onBusEvent(warm)(event as never)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : logInfo("event_stream_failed", { error: String(Cause.squash(cause)) }),
      ),
    )
  warm.subscription = yield* Effect.forkScoped(subscription)

  warm.seq = yield* registerInstance(warm)

  yield* takeOverInstances(olderInstances(warm.directory, warm.ctx.location.workspaceID, warm.seq))

  yield* restore(warm)

  yield* bus.flushPending(warm.id)
}

export default Plugin.define({
  id: "warm-sessions",
  effect: setup,
})
