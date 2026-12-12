import { randomUUID } from "node:crypto"
import { Plugin } from "@opencode/plugin"
import type { SessionInfo, SessionMessageInfo, TokenUsageInfo } from "@opencode/client"

// warm-sessions：按会话保温 prompt cache。
// 设计前提：同一 data dir 只有一个 server 进程。插件实例 = (进程, location)。
// 会话对象只在“归本实例管理且 enabled”时存在，队列是会话的一部分。
// 设计文档：docs/opencode/plugins/warm-sessions.md

const DEFAULTS = {
  prompt: "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK",
  intervalMs: 25 * 60_000,
  durationMs: 12 * 60 * 60_000,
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
/** cleanup 等待写链的硬上限。 */
const SHUTDOWN_GRACE_MS = 2_000

// ------------------------------------------------------------------ 类型

type WarmConfig = {
  prompt: string
  intervalMs: number
  durationMs: number
  minHitRate: number
}

type StoredState = {
  enabled: boolean
  /** 最后一次成功 ping 的时间锚点。 */
  pingAnchorAt?: number
}

type StopReason = "no_request" | "expired" | "idle" | "compacted" | "cache_miss" | "ping_failed"

type PingMissLog = {
  read: number
  total: number
  hit: number
  minHitRate: number
}

type PingResult =
  | { kind: "warm" }
  | { kind: "stop"; reason: "no_request" | "cache_miss"; log?: PingMissLog }

type WarmWindow = {
  durationMs: number
  intervalMs: number
}

type WarmthResult =
  | { kind: "warm"; at: number }
  | { kind: "stop"; reason: "no_request" | "idle" | "expired" }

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
  stopReason?: StopReason
  /** 状态版本：每次状态迁移递增，异步结果携带它判断是否过期。 */
  version: number
}

/** 事件 handler 类型。 */
type Handler<E> = (event: E) => Promise<void>

/** 命令结果通道：用当前事件跑 handler，并结算命令的 Promise。 */
type Settle = <E>(this: E, handler: Handler<E>) => Promise<void>

type EventPayload =
  | { type: "intent.enable"; settle: Settle }
  | { type: "intent.disable"; settle: Settle }
  | { type: "session.archived" }
  | { type: "session.deleted" }
  | { type: "session.moved" }
  | { type: "step.started" }
  | { type: "step.streamed" }
  | { type: "step.ended"; usage: TokenUsageInfo }
  | { type: "step.failed"; usage?: TokenUsageInfo }
  | { type: "compaction.started" }
  | { type: "timer.fired" }
  | { type: "ping.succeeded"; version: number; usage: TokenUsageInfo }
  | { type: "ping.failed"; version: number; error?: string }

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
  closed: boolean
  timer?: ReturnType<typeof setTimeout>
}

type SessionQueue = {
  id: string
  events: Event[]
  running: boolean
  /** 正在执行的事件，用于 takeover 按 warm 等待。 */
  current?: Event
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
  /** setup 期间的事件，restore 后统一入队。 */
  pending: Event[]
  /** setup 完成、pending 已入队。 */
  ready: boolean
  closed: boolean
  /** 已被新实例通知接管，正在排空队列。 */
  handingOff: boolean
  /** takeover 的幂等结果。 */
  takeoverPromise?: Promise<void>
  /** 事件订阅；交接时 abort。 */
  abort?: AbortController
}

// ------------------------------------------------------------------ bus

/** 模块级总线：实例注册表 + 会话专用队列。 */
export class WarmBus {
  readonly warms = new Map<string, WarmPlugin>()
  readonly queues = new Map<string, SessionQueue>()

  register(warm: WarmPlugin): void {
    this.warms.set(warm.id, warm)
  }

  unregister(warmId: string): void {
    this.warms.delete(warmId)
    for (const [id, queue] of this.queues) {
      if (queue.events.length === 0 && !queue.running && !this.hasRuntime(id)) {
        this.queues.delete(id)
        continue
      }
      this.schedule(queue)
    }
  }

  get(warmId: string): WarmPlugin | undefined {
    return this.warms.get(warmId)
  }

  /** 幂等创建会话队列；已关闭的队列由显式事件重新打开，不替换。 */
  ensureQueue(sessionId: string): SessionQueue {
    const existing = this.queues.get(sessionId)
    if (existing !== undefined) {
      existing.closing = false
      return existing
    }

    const created: SessionQueue = {
      id: sessionId,
      events: [],
      running: false,
      closing: false,
    }
    this.queues.set(sessionId, created)
    return created
  }

  /** 会话关闭：没有其他 warm 管理时才停收，只 drain 剩余事件。 */
  closeQueue(sessionId: string): void {
    const queue = this.queues.get(sessionId)
    if (queue === undefined) return
    if (this.hasRuntime(sessionId)) return
    queue.closing = true
  }

  /** 生产者唯一入口：同步、不抛错、不做 I/O。 */
  emit(draft: EventDraft): void {
    const at = draft.at ?? Date.now()
    const event = {
      ...draft,
      at,
      id: `${draft.type}:${draft.warmId}:${draft.sessionId}:${at}`,
    } as Event

    const warm = this.warms.get(event.warmId)
    if (warm === undefined || warm.closed) return

    if (!warm.ready) {
      warm.pending.push(event)
      return
    }

    this.enqueue(event)
  }

  /** setup 结束：先放行，再把 pending 一次性入队。 */
  flushPending(warmId: string): void {
    const warm = this.warms.get(warmId)
    if (warm === undefined) return

    warm.ready = true
    const pending = warm.pending.splice(0)
    if (warm.closed) return

    for (const event of pending) this.enqueue(event)
  }

  /** 按需绑定路由字段，后续只传 payload；at 缺省时由 emit 补 Date.now()。 */
  bind(scope: EventScope): (payload: EventPayload) => void {
    return (payload) => this.emit({ ...scope, ...payload })
  }

  /** 等该实例自己的事件全部消费完；交接 ack 用。 */
  async idle(warm: WarmPlugin): Promise<void> {
    while (this.pendingFor(warm.id)) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1))
    }
  }

  private pendingFor(warmId: string): boolean {
    for (const queue of this.queues.values()) {
      if (queue.current?.warmId === warmId) return true
      if (queue.events.some((event) => event.warmId === warmId)) return true
    }
    return false
  }

  private enqueue(event: Event): void {
    const queue = this.queues.get(event.sessionId)
    if (queue === undefined || queue.closing) return

    queue.events.push(event)
    this.schedule(queue)
  }

  private schedule(queue: SessionQueue): void {
    if (queue.running || queue.events.length === 0) return

    queue.running = true
    queueMicrotask(() => {
      void this.consume(queue).catch((error) =>
        log("consume_failed", { sessionId: queue.id, error: String(error) }),
      )
    })
  }

  /** 每会话串行消费。 */
  async consume(queue: SessionQueue): Promise<void> {
    try {
      while (queue.events.length > 0) {
        const event = queue.events.shift()!
        queue.current = event
        try {
          await (handlers[event.type] as Handler<Event>)(event)
        } catch (error) {
          log("handler_failed", { id: event.id, type: event.type, error: String(error) })
        } finally {
          queue.current = undefined
        }
      }
    } finally {
      queue.current = undefined
      queue.running = false
      if (
        queue.events.length === 0 &&
        this.queues.get(queue.id) === queue &&
        !this.hasRuntime(queue.id)
      ) {
        this.queues.delete(queue.id)
      }
    }
  }

  private hasRuntime(sessionId: string): boolean {
    for (const warm of this.warms.values()) {
      const session = warm.sessions.get(sessionId)
      if (!warm.closed && session !== undefined && !session.closed) return true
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
  seq: number
  takeover: () => Promise<void>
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

/** 登记实例，返回登记顺序。 */
function registerInstance(warm: WarmPlugin, takeover: () => Promise<void>): number {
  const registry = registryOf()
  registry.nextSeq += 1
  const seq = registry.nextSeq
  registry.records.set(warm.id, {
    protocol: 1,
    id: warm.id,
    directory: warm.directory,
    seq,
    takeover,
  })
  return seq
}

function unregisterInstance(id: string): void {
  registryOf().records.delete(id)
}

/** 同目录、比我更旧的实例。 */
function olderInstances(directory: string, seq: number): InstanceRecord[] {
  return [...registryOf().records.values()].filter(
    (record) =>
      record.protocol === 1 &&
      record.directory === directory &&
      record.seq < seq &&
      typeof record.takeover === "function",
  )
}

/** 逐个请求旧实例交接；总上限 TAKEOVER_TIMEOUT_MS。 */
async function takeOverInstances(records: InstanceRecord[]): Promise<void> {
  if (records.length === 0) return

  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, TAKEOVER_TIMEOUT_MS)
    void Promise.allSettled(records.map((record) => Promise.resolve().then(record.takeover))).then(() => {
      clearTimeout(timer)
      resolve()
    })
  })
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
const cleanStored = (stored: StoredState, requestAnchorAt: number | undefined): StoredState => ({
  enabled: stored.enabled,
  ...(requestAnchorAt === undefined || stored.pingAnchorAt === undefined
    ? {}
    : { pingAnchorAt: stored.pingAnchorAt }),
})

const snapshotOf = (state: SessionState): StoredState => ({
  enabled: state.enabled,
  ...(state.pingAnchorAt === undefined ? {} : { pingAnchorAt: state.pingAnchorAt }),
})

/** 离线记录只值这个锚点：超过假定缓存寿命就没有保留价值。 */
const anchorUsable = (anchorAt: number | undefined, config: WarmConfig, now = Date.now()): boolean =>
  anchorAt !== undefined && now < anchorAt + config.intervalMs

const usageTotal = (usage: TokenUsageInfo): number =>
  usage.input + usage.cache.read + usage.cache.write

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

const log = (event: string, fields?: Record<string, unknown>) => {
  console.info("[warm-sessions]", event, fields ?? {})
}

// ------------------------------------------------------------------ 存储

const readStored = async (warm: WarmPlugin, sessionID: string): Promise<StoredState | undefined> => {
  const value = await warm.ctx.storage.get(keyOf(sessionID))
  return isStoredState(value) ? value : undefined
}

const readStoredSafe = async (warm: WarmPlugin, sessionID: string): Promise<StoredState | undefined> => {
  try {
    return await readStored(warm, sessionID)
  } catch (error) {
    log("storage_read_failed", { sessionID, error: String(error) })
    return undefined
  }
}

const writeStored = (warm: WarmPlugin, sessionID: string, stored: StoredState): Promise<void> =>
  warm.ctx.storage.set(keyOf(sessionID), stored)

/** 能力边界：只有 session 所在 location 的实例才管理它。 */
const eligible = (warm: WarmPlugin, info: SessionInfo): boolean =>
  info.location.directory === warm.ctx.location.directory

// ------------------------------------------------------------------ 上下文解析

const warmOf = (event: { warmId: string }): WarmPlugin | undefined => {
  const warm = bus.get(event.warmId)
  if (warm === undefined || warm.closed) return undefined
  return warm
}

const contextOf = (
  event: { warmId: string; sessionId: string },
): { warm: WarmPlugin; session: WarmSession } | undefined => {
  const warm = warmOf(event)
  if (warm === undefined) return undefined
  const session = warm.sessions.get(event.sessionId)
  if (session === undefined || session.closed) return undefined
  return { warm, session }
}

const stillValid = (warm: WarmPlugin, session: WarmSession): boolean =>
  !warm.closed && bus.get(warm.id) === warm && warm.sessions.get(session.id) === session

// ------------------------------------------------------------------ 会话对象

/** 唯一的会话创建入口：会话出现时保证队列已存在。 */
function createSession(warm: WarmPlugin, sessionID: string, stored: StoredState): WarmSession {
  bus.ensureQueue(sessionID)
  const session: WarmSession = {
    id: sessionID,
    state: {
      enabled: stored.enabled,
      requestStreaming: false,
      version: 0,
    },
    closed: false,
  }
  warm.sessions.set(sessionID, session)
  return session
}

/** 唯一的会话销毁入口。 */
async function closeSession(warm: WarmPlugin, session: WarmSession): Promise<void> {
  clearTimer(session)
  session.closed = true
  bus.closeQueue(session.id)

  if (warm.sessions.get(session.id) === session) warm.sessions.delete(session.id)
}

// ------------------------------------------------------------------ 状态迁移

type StateFacts = {
  enabled: boolean
  pingAnchorAt?: number
  requestAnchorAt?: number
}

function setRequestStreaming(state: SessionState, active: boolean): void {
  state.requestStreaming = active
  state.version += 1
}

function applyFacts(state: SessionState, facts: StateFacts): void {
  state.enabled = facts.enabled
  state.pingAnchorAt = facts.pingAnchorAt
  state.requestAnchorAt = facts.requestAnchorAt
  state.lastRequestAt = facts.requestAnchorAt
  state.stopReason = undefined
  setRequestStreaming(state, false)
}

function beginRequest(state: SessionState, at: number): void {
  state.lastRequestAt = at
  setRequestStreaming(state, true)
}

/** 请求体结束：tool 相位不单独建模，只是 requestStreaming = false。 */
function endRequest(state: SessionState): void {
  setRequestStreaming(state, false)
}

function abandonRequest(state: SessionState): void {
  state.stopReason = undefined
  setRequestStreaming(state, false)
}

function commitPing(state: SessionState, at: number): void {
  state.pingAnchorAt = at
  state.stopReason = undefined
  state.version += 1
}

function markStopped(state: SessionState, reason: StopReason): void {
  state.stopReason = reason
  setRequestStreaming(state, false)
}

function dropEvidence(state: SessionState): void {
  state.requestAnchorAt = undefined
  state.pingAnchorAt = undefined
  state.lastRequestAt = undefined
  setRequestStreaming(state, false)
}

function markDisabled(state: SessionState): void {
  state.enabled = false
  state.lastRequestAt = undefined
  state.stopReason = undefined
  setRequestStreaming(state, false)
}

// ------------------------------------------------------------------ I/O

/** 标题标记只由现有状态推导，不保存额外状态。 */
const markOf = (state: SessionState): typeof WARM_MARK | typeof STOP_MARK | undefined =>
  !state.enabled ? undefined : state.stopReason ? STOP_MARK : WARM_MARK

/** 派生写失败只记日志，不影响后续状态迁移。 */
async function persist(warm: WarmPlugin, session: WarmSession): Promise<void> {
  if (warm.closed || session.closed) return

  try {
    await warm.ctx.storage.set(keyOf(session.id), snapshotOf(session.state))
  } catch (error) {
    log("write_failed", { sessionID: session.id, error: String(error) })
  }
}

/** 标题只在状态迁移时更新；失败只记日志。 */
async function setTitle(
  warm: WarmPlugin,
  session: WarmSession,
  mark?: typeof WARM_MARK | typeof STOP_MARK,
): Promise<void> {
  if (warm.closed || warm.handingOff || session.closed) return

  try {
    const info = await warm.ctx.session.get({ sessionID: session.id })
    if (!info) return

    const current = info.title ?? ""
    const base = current.replace(MARKS, "").trim()
    const next = mark ? `${mark}${base ? ` ${base}` : ""}` : base
    if (next === current) return

    await warm.ctx.session.update({ sessionID: session.id, title: next })
  } catch (error) {
    log("title_failed", { sessionID: session.id, error: String(error) })
  }
}

/** 只在明确会改 enabled / stopReason 的位置调用；mark 没变就不碰标题。 */
async function syncTitle(
  warm: WarmPlugin,
  session: WarmSession,
  before: ReturnType<typeof markOf>,
): Promise<void> {
  const after = markOf(session.state)
  if (after === before) return
  await setTitle(warm, session, after)
}

function clearTimer(session: WarmSession): void {
  if (session.timer !== undefined) clearTimeout(session.timer)
  session.timer = undefined
}

/** 新实例请求交接：停 timer、停订阅、排空队列、flush，然后 resolve。 */
function takeOverWarm(warm: WarmPlugin): Promise<void> {
  if (warm.closed) return Promise.resolve()
  if (warm.takeoverPromise) return warm.takeoverPromise

  warm.handingOff = true
  for (const session of warm.sessions.values()) clearTimer(session)
  warm.abort?.abort()
  log("takeover", { sessions: warm.sessions.size })

  warm.takeoverPromise = (async () => {
    await bus.idle(warm)
    warm.closed = true
    log("takeover_done")
  })()
  return warm.takeoverPromise
}

function setTimer(warm: WarmPlugin, session: WarmSession, at: number): void {
  if (warm.closed || warm.handingOff || session.closed) return
  clearTimer(session)
  const version = session.state.version
  const delay = Math.max(0, at - Date.now())
  session.timer = setTimeout(() => {
    void fireTimer(warm, session, version)
  }, delay)
}

async function fireTimer(warm: WarmPlugin, session: WarmSession, version: number): Promise<void> {
  if (warm.closed || warm.handingOff || session.closed) return

  let info: SessionInfo
  try {
    info = await warm.ctx.session.get({ sessionID: session.id })
  } catch (error) {
    log("timer_get_failed", { sessionID: session.id, error: String(error) })
    return
  }

  if (warm.closed || warm.handingOff || session.closed || session.state.version !== version) return

  // 模型请求在途：到期直接丢弃，Step.Streamed / Step.Ended / Step.Failed 会重新排。
  if (session.state.requestStreaming) return

  if (!stillValid(warm, session)) return

  if (!eligible(warm, info)) {
    log("timer_location_changed", { sessionID: session.id })
    await closeSession(warm, session)
    return
  }

  bus.emit({ warmId: warm.id, sessionId: session.id, at: Date.now(), type: "timer.fired" })
}

function ping(warm: WarmPlugin, session: WarmSession, version: number): void {
  const emit = bus.bind({ warmId: warm.id, sessionId: session.id, at: Date.now() })
  void (async () => {
    try {
      const result = await warm.ctx.session.generate({ sessionID: session.id, prompt: warm.config.prompt })
      emit({ type: "ping.succeeded", version, usage: result.tokens })
    } catch (error) {
      emit({ type: "ping.failed", version, error: String(error) })
    }
  })()
}

// ------------------------------------------------------------------ 状态判断

function stop(
  session: WarmSession,
  reason: StopReason,
  at: number,
  fields?: Record<string, unknown>,
): void {
  markStopped(session.state, reason)

  clearTimer(session)
  log("stop", { reason, at, ...fields })
}

/** 从某个时间锚点续上下一发。 */
function armNext(warm: WarmPlugin, session: WarmSession, at: number): void {
  if (warm.closed || warm.handingOff || session.closed) return

  const next = at + warm.config.intervalMs
  setTimer(warm, session, next)
  log("schedule", { at: next })
}

/** 用现有锚点尝试继续保温；锚点可能已经过期。 */
function resume(warm: WarmPlugin, session: WarmSession, now: number, grace = 0): void {
  const result = evaluateWarmth(session.state, now, warm.config, grace)
  if (result.kind === "stop") return stop(session, result.reason, now)

  armNext(warm, session, result.at)
}

function deactivate(session: WarmSession, reason: "off" | "archived", at: number): void {
  const { state } = session
  markDisabled(state)

  clearTimer(session)
  log("disable", { reason, at })
}

// ------------------------------------------------------------------ handlers

type HandlerTable = {
  [K in EventType]: Handler<EventOf<K>>
}

/** 需要等待结果的命令事件（不含 settle）。 */
type IntentPayload = { type: "intent.enable" } | { type: "intent.disable" }

/** 命令侧：把 settle 塞进事件，返回可 await 的结果。 */
function emitIntent(
  emit: (payload: EventPayload) => void,
  payload: IntentPayload,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // this 就是调用 settle 的事件，handler 不必再重复传一次。
    const settle: Settle = function <E>(this: E, handler: Handler<E>): Promise<void> {
      return handler(this).then(resolve, reject)
    }
    emit({ ...payload, settle })
  })
}

function onIntentEnable(event: EventOf<"intent.enable">): Promise<void> {
  return event.settle(runIntentEnable)
}

async function runIntentEnable(event: EventOf<"intent.enable">): Promise<void> {
  const warm = warmOf(event)
  if (warm === undefined) throw new Error("实例已关闭")

  const sessionID = event.sessionId
  const startedAt = event.at

  let info: SessionInfo
  try {
    info = await warm.ctx.session.get({ sessionID })
  } catch (error) {
    if (isSessionMissing(error)) throw new Error("会话不存在")
    throw error
  }

  if (info.parentID) return
  if (info.time.archived != null) throw new Error("会话已归档，请先取消归档再开启保温")
  if (!eligible(warm, info)) throw new Error("会话不属于当前目录，无法开启保温")

  const existing = warm.sessions.get(sessionID)
  if (existing !== undefined && existing.state.enabled) return

  const previous = await readStoredSafe(warm, sessionID)

  let requestAnchorAt: number | undefined
  try {
    requestAnchorAt = getRequestAt(await warm.ctx.session.context({ sessionID }))
  } catch (error) {
    log("enable_context_failed", { sessionID, error: String(error) })
  }

  const stored = cleanStored(
    {
      enabled: true,
      ...(previous?.pingAnchorAt === undefined ? {} : { pingAnchorAt: previous.pingAnchorAt }),
    },
    requestAnchorAt,
  )

  if (warm.closed) throw new Error("实例已关闭")
  try {
    await writeStored(warm, sessionID, stored)
  } catch (error) {
    log("enable_write_failed", { sessionID, error: String(error) })
    throw new Error(`写入保温状态失败：${String(error)}`)
  }
  // 写盘已完成，意图已经落盘；cleanup 发生在写盘期间时按成功结算。
  if (warm.closed) return

  const session = warm.sessions.get(sessionID) ?? createSession(warm, sessionID, stored)

  applyFacts(session.state, {
    enabled: true,
    pingAnchorAt: stored.pingAnchorAt,
    requestAnchorAt,
  })
  resume(warm, session, startedAt)
  await setTitle(warm, session, markOf(session.state))
}

function onIntentDisable(event: EventOf<"intent.disable">): Promise<void> {
  return event.settle(runIntentDisable)
}

async function runIntentDisable(event: EventOf<"intent.disable">): Promise<void> {
  const warm = warmOf(event)
  if (warm === undefined) throw new Error("实例已关闭")

  const sessionID = event.sessionId
  let stored: StoredState | undefined
  try {
    stored = await readStored(warm, sessionID)
  } catch (error) {
    log("disable_read_failed", { sessionID, error: String(error) })
    throw new Error(`读取保温状态失败：${String(error)}`)
  }

  if (stored === undefined) {
    const session = warm.sessions.get(sessionID)
    if (session !== undefined) {
      const before = markOf(session.state)
      deactivate(session, "off", event.at)
      await syncTitle(warm, session, before)
      await closeSession(warm, session)
    }
    return
  }

  // 用户意图同步写透：即使插件立刻卸载，也不会再被保温。写失败则命令失败，运行时保持原状。
  try {
    await settleDisabled(warm, sessionID, stored.pingAnchorAt)
  } catch (error) {
    log("disable_write_failed", { sessionID, error: String(error) })
    throw new Error(`更新保温状态失败：${String(error)}`)
  }

  const session = warm.sessions.get(sessionID)
  if (session === undefined) return

  const before = markOf(session.state)
  deactivate(session, "off", event.at)
  await syncTitle(warm, session, before)
  await closeSession(warm, session)
}

async function onStepStarted(event: EventOf<"step.started">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { session } = ctx

  if (!session.state.enabled) return

  beginRequest(session.state, event.at)
  clearTimer(session)
}

async function onStepStreamed(event: EventOf<"step.streamed">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx
  const { state } = session

  if (!state.enabled) return

  const before = markOf(state)
  const at = state.lastRequestAt
  endRequest(state)

  // 响应体结束即视为请求完成：锚点、排期和标题都在这里确定，不等 Ended。
  if (at !== undefined) {
    state.requestAnchorAt = at
    state.stopReason = undefined
    armNext(warm, session, at)
  }
  await syncTitle(warm, session, before)
}

async function onStepEnded(): Promise<void> {
  // Streamed 已确定锚点和排期；Ended 只提供 usage，不参与保温状态。
}

async function onStepFailed(event: EventOf<"step.failed">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx
  const { state } = session

  if (!state.enabled) return

  // 见过 Streamed：请求已完成，失败发生在 tool 相位，不改变保温状态。
  if (!state.requestStreaming) return

  const before = markOf(state)
  abandonRequest(state)
  resume(warm, session, event.at)
  await syncTitle(warm, session, before)
}

async function onCompactionStarted(event: EventOf<"compaction.started">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx

  if (!session.state.enabled) return

  const before = markOf(session.state)
  stop(session, "compacted", event.at)
  dropEvidence(session.state)
  await syncTitle(warm, session, before)
}

async function onTimerFired(event: EventOf<"timer.fired">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx
  const { state } = session

  if (!state.enabled || warm.handingOff) return
  if (state.requestStreaming) return

  const before = markOf(state)
  const result = evaluateWarmth(state, event.at, warm.config, TIMER_GRACE_MS)
  if (result.kind === "stop") {
    stop(session, result.reason, event.at)
    await syncTitle(warm, session, before)
    return
  }

  ping(warm, session, state.version)
  log("ping", { version: state.version })
}

async function onPingSucceeded(event: EventOf<"ping.succeeded">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx
  const { state } = session

  if (warm.handingOff || !state.enabled || event.version !== state.version) return

  const before = markOf(state)
  const { usage } = event
  const result = evaluatePing(usage, warm.config.minHitRate)

  if (result.kind === "stop") {
    stop(session, result.reason, event.at, result.log)
    await syncTitle(warm, session, before)
    return
  }

  commitPing(state, event.at)

  await persist(warm, session)
  armNext(warm, session, event.at)
  await syncTitle(warm, session, before)
}

async function onPingFailed(event: EventOf<"ping.failed">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx

  if (warm.handingOff || !session.state.enabled || event.version !== session.state.version) return

  const before = markOf(session.state)
  stop(session, "ping_failed", event.at, { error: event.error })
  await syncTitle(warm, session, before)
}

const handlers: HandlerTable = {
  "intent.enable": onIntentEnable,
  "intent.disable": onIntentDisable,
  "session.archived": onArchived,
  "session.deleted": onDeleted,
  "session.moved": onMoved,
  "step.started": onStepStarted,
  "step.streamed": onStepStreamed,
  "step.ended": onStepEnded,
  "step.failed": onStepFailed,
  "compaction.started": onCompactionStarted,
  "timer.fired": onTimerFired,
  "ping.succeeded": onPingSucceeded,
  "ping.failed": onPingFailed,
}

// ------------------------------------------------------------------ 适配器

function getRequestAt(messages: ReadonlyArray<SessionMessageInfo>): number | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.type !== "assistant" || message.tokens == null) continue

    const total = message.tokens.input + message.tokens.cache.read + message.tokens.cache.write
    if (total <= 0) continue

    return message.time.created
  }

  return undefined
}

const isSessionMissing = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false
  const record = error as Record<string, unknown>
  return record._tag === "Session.NotFoundError" || record.name === "SessionNotFoundError"
}

type PrepareResult =
  | { kind: "ready"; requestAt?: number }
  | { kind: "skip" }

/** 读会话事实，决定跳过、写归档终态，还是可以恢复。 */
async function prepareRestore(
  warm: WarmPlugin,
  sessionID: string,
  stored: StoredState,
): Promise<PrepareResult> {
  let info: SessionInfo
  try {
    info = await warm.ctx.session.get({ sessionID })
  } catch (error) {
    if (isSessionMissing(error)) {
      await warm.ctx.storage.remove(keyOf(sessionID)).catch(() => undefined)
    } else {
      log("restore_get_failed", { sessionID, error: String(error) })
    }
    return { kind: "skip" }
  }

  if (info.parentID) return { kind: "skip" }
  if (!eligible(warm, info)) {
    log("restore_skipped", { sessionID, reason: "location", session: info.location.directory })
    return { kind: "skip" }
  }
  if (info.time.archived != null) {
    await settleDisabled(warm, sessionID, stored.pingAnchorAt).catch((error) =>
      log("restore_archive_settle_failed", { sessionID, error: String(error) }),
    )
    return { kind: "skip" }
  }

  let messages: ReadonlyArray<SessionMessageInfo>
  try {
    messages = await warm.ctx.session.context({ sessionID })
  } catch (error) {
    log("restore_context_failed", { sessionID, error: String(error) })
    return { kind: "skip" }
  }

  return { kind: "ready", requestAt: getRequestAt(messages) }
}

/** 读事实 → 创建会话 → 应用状态；失败就不创建。 */
async function restoreSession(
  warm: WarmPlugin,
  sessionID: string,
  stored: StoredState,
): Promise<WarmSession | undefined> {
  const existing = warm.sessions.get(sessionID)
  if (existing !== undefined) return existing

  const prepared = await prepareRestore(warm, sessionID, stored)
  if (prepared.kind === "skip") return undefined
  if (warm.closed || warm.handingOff) return undefined

  const session = createSession(warm, sessionID, stored)
  applyFacts(session.state, {
    enabled: stored.enabled,
    pingAnchorAt: stored.pingAnchorAt,
    requestAnchorAt: prepared.requestAt,
  })
  if (session.state.enabled) {
    resume(warm, session, Date.now(), TIMER_GRACE_MS)
    await setTitle(warm, session, markOf(session.state))
  }
  return session
}

/** off / 归档的统一落盘：锚点还有效就留 tombstone，否则直接删记录。失败向上抛，由调用方决定策略。 */
async function settleDisabled(
  warm: WarmPlugin,
  sessionID: string,
  anchorAt: number | undefined,
): Promise<void> {
  if (!anchorUsable(anchorAt, warm.config)) {
    await warm.ctx.storage.remove(keyOf(sessionID))
    return
  }

  await writeStored(warm, sessionID, { enabled: false, pingAnchorAt: anchorAt })
}

async function restore(warm: WarmPlugin): Promise<void> {
  let after: string | undefined
  do {
    const page = await warm.ctx.storage.scan({
      prefix: SESSION_PREFIX,
      limit: SCAN_LIMIT,
      ...(after === undefined ? {} : { after }),
    })

    for (const entry of page.entries) {
      const sessionID = entry.key.slice(SESSION_PREFIX.length)
      if (!sessionID) continue

      const stored = isStoredState(entry.value) ? entry.value : undefined
      if (stored === undefined) {
        await warm.ctx.storage.remove(entry.key).catch(() => undefined)
        continue
      }
      if (!stored.enabled) {
        if (!anchorUsable(stored.pingAnchorAt, warm.config)) {
          await warm.ctx.storage.remove(entry.key).catch(() => undefined)
        }
        continue
      }

      await restoreSession(warm, sessionID, stored)
    }

    after = page.next
  } while (after !== undefined)
}

/** 归档：落盘终态，关闭运行时。 */
async function onArchived(event: EventOf<"session.archived">): Promise<void> {
  const warm = warmOf(event)
  if (warm === undefined) return

  const sessionID = event.sessionId
  const session = warm.sessions.get(sessionID)
  const anchorAt = session?.state.pingAnchorAt ?? (await readStoredSafe(warm, sessionID))?.pingAnchorAt

  await settleDisabled(warm, sessionID, anchorAt).catch((error) =>
    log("archive_settle_failed", { sessionID, error: String(error) }),
  )
  if (warm.closed || bus.get(warm.id) !== warm) return

  const current = warm.sessions.get(sessionID)
  if (current !== undefined) {
    const before = markOf(current.state)
    deactivate(current, "archived", event.at)
    await syncTitle(warm, current, before)
    await closeSession(warm, current)
  }
}

/** 删除：移除记录并关闭运行时。 */
async function onDeleted(event: EventOf<"session.deleted">): Promise<void> {
  const warm = warmOf(event)
  if (warm === undefined) return

  await warm.ctx.storage
    .remove(keyOf(event.sessionId))
    .catch((error) => log("delete_failed", { sessionID: event.sessionId, error: String(error) }))

  const session = warm.sessions.get(event.sessionId)
  if (session !== undefined) await closeSession(warm, session)
}

/** move：先移出旧实例，再移入目标 location 的实例。 */
async function onMoved(event: EventOf<"session.moved">): Promise<void> {
  const warm = warmOf(event)
  if (warm === undefined) return

  let info: SessionInfo
  try {
    info = await warm.ctx.session.get({ sessionID: event.sessionId })
  } catch {
    for (const owner of bus.warms.values()) {
      const session = owner.sessions.get(event.sessionId)
      if (session !== undefined) await closeSession(owner, session)
    }
    return
  }

  let target: WarmPlugin | undefined
  for (const candidate of bus.warms.values()) {
    if (candidate.closed || candidate.handingOff) continue
    if (candidate.ctx.location.directory === info.location.directory) {
      target = candidate
      break
    }
  }

  for (const owner of bus.warms.values()) {
    if (owner === target) continue
    const session = owner.sessions.get(event.sessionId)
    if (session !== undefined) await closeSession(owner, session)
  }

  if (target === undefined) return

  const stored = await readStoredSafe(target, event.sessionId)
  if (stored?.enabled !== true) return
  if (target.closed || target.handingOff) return

  await restoreSession(target, event.sessionId, stored)
}

function readConfig(options: Readonly<Record<string, unknown>> | undefined): WarmConfig {
  const duration = (value: unknown, fallback: number): number => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
    if (typeof value !== "string") return fallback
    if (value === "auto") return fallback
    const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value.trim())
    if (!match) return fallback
    const amount = Number(match[1])
    const unit = match[2]
    const ms =
      unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000
    return amount * ms
  }

  const rate = (value: unknown, fallback: number): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1) return fallback
    return value
  }

  return {
    prompt: typeof options?.prompt === "string" ? options.prompt : DEFAULTS.prompt,
    intervalMs: duration(options?.interval, DEFAULTS.intervalMs),
    durationMs: duration(options?.duration, DEFAULTS.durationMs),
    minHitRate: rate(options?.minHitRate, DEFAULTS.minHitRate),
  }
}

// ------------------------------------------------------------------ 插件

export default Plugin.define({
  id: "warm-sessions",
  async setup(ctx) {
    const warm: WarmPlugin = {
      id: randomUUID(),
      directory: ctx.location.directory,
      seq: 0,
      ctx,
      config: readConfig(ctx.options),
      sessions: new Map(),
      pending: [],
      ready: false,
      closed: false,
      handingOff: false,
    }
    bus.register(warm)

    const abort = new AbortController()
    warm.abort = abort

    try {
      // 命令先注册：handoff 期间列表不断档；调用由 Plugin.awaitActivation 兜底。
      await ctx.command.transform((editor) => {
        editor.add({
          name: "keep-warm",
          description: "为当前会话保温 prompt cache",
          async execute(input) {
            const argument = input.prompt.text.trim()
            if (argument !== "" && argument !== "off") throw new Error("用法：/keep-warm [off]")
            if (warm.closed || bus.get(warm.id) !== warm) throw new Error("实例已关闭")

            bus.ensureQueue(input.sessionID)
            const emit = bus.bind({ warmId: warm.id, sessionId: input.sessionID })
            await emitIntent(emit, argument === "off" ? { type: "intent.disable" } : { type: "intent.enable" })
          },
        })
      })

      // setup 期间事件进入 warm.pending；生命周期事件先确保有队列。
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({
            types: [
              "session.step.started",
              "session.step.streamed",
              "session.step.ended",
              "session.step.failed",
              "session.compaction.started",
              "session.archived",
              "session.deleted",
              "session.moved",
            ],
            signal: abort.signal,
          })) {
            const at = event.type === "session.step.started" ? event.data.started : event.created
            if (
              event.type === "session.archived" ||
              event.type === "session.deleted" ||
              event.type === "session.moved"
            ) {
              bus.ensureQueue(event.data.sessionID)
            }

            const emit = bus.bind({ warmId: warm.id, sessionId: event.data.sessionID, at })
            if (event.type === "session.step.started") {
              emit({ type: "step.started" })
            } else if (event.type === "session.step.streamed") {
              emit({ type: "step.streamed" })
            } else if (event.type === "session.step.ended") {
              emit({ type: "step.ended", usage: event.data.tokens })
            } else if (event.type === "session.step.failed") {
              emit({ type: "step.failed", usage: event.data.tokens })
            } else if (event.type === "session.compaction.started") {
              emit({ type: "compaction.started" })
            } else if (event.type === "session.archived") {
              emit({ type: "session.archived" })
            } else if (event.type === "session.moved") {
              emit({ type: "session.moved" })
            } else if (event.type === "session.deleted") {
              emit({ type: "session.deleted" })
            }
          }
        } catch (error) {
          if (!abort.signal.aborted) log("event_stream_failed", { error: String(error) })
        }
      })()

      warm.seq = registerInstance(warm, () => takeOverWarm(warm))

      await takeOverInstances(olderInstances(warm.directory, warm.seq))

      await restore(warm)

      bus.flushPending(warm.id)
    } catch (error) {
      abort.abort()
      warm.closed = true
      warm.pending.length = 0
      for (const session of warm.sessions.values()) clearTimer(session)
      warm.sessions.clear()
      unregisterInstance(warm.id)
      bus.unregister(warm.id)
      throw error
    }

    return async () => {
      warm.closed = true
      abort.abort()

      const sessions = [...warm.sessions.values()]
      for (const session of sessions) clearTimer(session)

      await Promise.race([
        bus.idle(warm),
        new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS)),
      ])

      bus.unregister(warm.id)
      unregisterInstance(warm.id)

      for (const session of sessions) session.closed = true
      warm.sessions.clear()
      warm.pending.length = 0
    }
  },
})
