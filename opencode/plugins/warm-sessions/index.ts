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

type CacheAnchor = {
  at: number
  input: number
  read: number
  write: number
}

type StoredState = {
  enabled: boolean
  /** 最后一次成功 ping 的缓存锚点。 */
  anchor?: CacheAnchor
}

type StopReason = "no_request" | "expired" | "idle" | "compacted" | "cache_miss" | "ping_failed"

type PingMissLog = {
  read: number
  expected: number
  coverage: number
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
  | { kind: "warm"; anchor: CacheAnchor }
  | { kind: "stop"; reason: "no_request" | "idle" | "expired" }

type SessionState = {
  enabled: boolean
  /** 最后一次成功 ping 的缓存锚点；持久化。 */
  pingAnchor?: CacheAnchor
  /** 最近一次真实请求的缓存锚点；从 context / 事件重建，不持久化。 */
  requestAnchor?: CacheAnchor
  /** 已开始、尚未成功结束的真实请求；不持久化。 */
  pendingAt?: number
  stopReason?: StopReason
  /** 状态版本：每次状态迁移递增，异步结果携带它判断是否过期。 */
  version: number
}

type EventPayload =
  | { type: "intent.enable"; stored?: StoredState; requestAnchor?: CacheAnchor }
  | { type: "intent.disable"; reason: "off" | "archived" }
  | { type: "request.started" }
  | { type: "request.succeeded"; usage: TokenUsageInfo }
  | { type: "request.failed" }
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

/** emit 的入参：还没生成 id/at 的事件草稿。 */
type EventDraft = {
  warmId: string
  sessionId: string
  /** 事实发生时刻；缺省由 emit 补 Date.now() */
  at?: number
} & EventPayload

type WarmSession = {
  id: string
  state: SessionState
  events: Event[]
  running: boolean
  closed: boolean
  timer?: ReturnType<typeof setTimeout>
  writes: Promise<void>
}

type WarmPlugin = {
  id: string
  ctx: Plugin.Context
  config: WarmConfig
  sessions: Map<string, WarmSession>
  closed: boolean
}

// ------------------------------------------------------------------ bus

/** 模块级总线：实例注册表 + 入口队列。 */
export class WarmBus {
  readonly warms = new Map<string, WarmPlugin>()
  readonly incoming: Event[] = []
  private routing = false

  register(warm: WarmPlugin): void {
    this.warms.set(warm.id, warm)
  }

  unregister(warmId: string): void {
    this.warms.delete(warmId)
  }

  get(warmId: string): WarmPlugin | undefined {
    return this.warms.get(warmId)
  }

  /** 生产者唯一入口：同步、不抛错、不做 I/O。 */
  emit(draft: EventDraft): void {
    const at = draft.at ?? Date.now()
    const event = {
      ...draft,
      at,
      id: `${draft.type}:${draft.warmId}:${draft.sessionId}:${at}`,
    } as Event

    this.incoming.push(event)
    if (this.routing) return
    this.routing = true
    queueMicrotask(() => this.route())
  }

  /** 第一层：只投给已存在的会话。 */
  route(): void {
    try {
      while (this.incoming.length > 0) {
        const event = this.incoming.shift()!
        const warm = this.warms.get(event.warmId)
        if (warm === undefined || warm.closed) continue

        const session = warm.sessions.get(event.sessionId)
        if (session === undefined) continue

        session.events.push(event)
        if (!session.running) {
          session.running = true
          queueMicrotask(() => {
            void this.consume(warm, session).catch((error) =>
              log("consume_failed", { sessionId: session.id, error: String(error) }),
            )
          })
        }
      }
    } finally {
      this.routing = false
    }
  }

  /** 第二层：每会话串行消费。 */
  async consume(warm: WarmPlugin, session: WarmSession): Promise<void> {
    try {
      while (session.events.length > 0) {
        if (this.warms.get(warm.id) !== warm || warm.closed) return
        if (warm.sessions.get(session.id) !== session) return

        const event = session.events.shift()!
        try {
          await handle(event)
        } catch (error) {
          log("handler_failed", { id: event.id, type: event.type, error: String(error) })
        }
      }
    } finally {
      session.running = false
    }
  }
}

const bus = new WarmBus()

// ------------------------------------------------------------------ 纯辅助

const keyOf = (sessionID: string) => `${SESSION_PREFIX}${sessionID}`

const isCacheAnchor = (value: unknown): value is CacheAnchor => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.at === "number" &&
    Number.isFinite(record.at) &&
    typeof record.input === "number" &&
    Number.isFinite(record.input) &&
    typeof record.read === "number" &&
    Number.isFinite(record.read) &&
    typeof record.write === "number" &&
    Number.isFinite(record.write)
  )
}

const isStoredState = (value: unknown): value is StoredState => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.enabled === "boolean" && (record.anchor === undefined || isCacheAnchor(record.anchor))
  )
}

/** 没有请求锚点时，持久化的 ping 锚点可能属于旧前缀，必须丢弃。 */
const cleanStored = (
  stored: StoredState | undefined,
  requestAnchor: CacheAnchor | undefined,
): StoredState | undefined => {
  if (stored === undefined) return undefined
  return {
    enabled: stored.enabled,
    ...(requestAnchor === undefined || stored.anchor === undefined ? {} : { anchor: stored.anchor }),
  }
}

const snapshotOf = (state: SessionState): StoredState => ({
  enabled: state.enabled,
  ...(state.pingAnchor === undefined ? {} : { anchor: state.pingAnchor }),
})

/** 离线记录只值这个锚点：超过假定缓存寿命就没有保留价值。 */
const anchorUsable = (
  anchor: CacheAnchor | undefined,
  config: WarmConfig,
  now = Date.now(),
): anchor is CacheAnchor => anchor !== undefined && now < anchor.at + config.intervalMs

const effectiveCacheAnchor = (state: SessionState): CacheAnchor | undefined => {
  const anchors = [state.requestAnchor, state.pingAnchor].filter(
    (anchor): anchor is CacheAnchor => anchor !== undefined,
  )
  return anchors.length === 0 ? undefined : anchors.reduce((a, b) => (a.at >= b.at ? a : b))
}

const isBusy = (info: SessionInfo): boolean =>
  info.time.busy !== undefined && (info.time.idle === undefined || info.time.busy > info.time.idle)

const evaluatePing = (
  anchor: CacheAnchor | undefined,
  usage: TokenUsageInfo,
  minHitRate: number,
): PingResult => {
  const expected = anchor === undefined ? 0 : anchor.input + anchor.read + anchor.write
  if (expected <= 0) return { kind: "stop", reason: "no_request" }

  const coverage = usage.cache.read / expected
  if (coverage < minHitRate) {
    return {
      kind: "stop",
      reason: "cache_miss",
      log: { read: usage.cache.read, expected, coverage, minHitRate },
    }
  }

  return { kind: "warm" }
}

const evaluateWarmth = (
  requestAnchor: CacheAnchor | undefined,
  anchor: CacheAnchor | undefined,
  now: number,
  window: WarmWindow,
  grace: number,
): WarmthResult => {
  if (requestAnchor === undefined) return { kind: "stop", reason: "no_request" }
  if (now >= requestAnchor.at + window.durationMs) return { kind: "stop", reason: "idle" }
  if (anchor === undefined || now >= anchor.at + window.intervalMs + grace) {
    return { kind: "stop", reason: "expired" }
  }
  return { kind: "warm", anchor }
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

const warmOf = (event: Event): WarmPlugin | undefined => {
  const warm = bus.get(event.warmId)
  if (warm === undefined || warm.closed) return undefined
  return warm
}

const contextOf = (
  event: Event,
): { warm: WarmPlugin; session: WarmSession } | undefined => {
  const warm = warmOf(event)
  if (warm === undefined) return undefined
  const session = warm.sessions.get(event.sessionId)
  if (session === undefined) return undefined
  return { warm, session }
}

const stillValid = (warm: WarmPlugin, session: WarmSession): boolean =>
  !warm.closed && bus.get(warm.id) === warm && warm.sessions.get(session.id) === session

// ------------------------------------------------------------------ 会话对象

/** 唯一的会话创建入口：队列随会话一起出现。 */
function createSession(warm: WarmPlugin, sessionID: string, stored: StoredState): WarmSession {
  const session: WarmSession = {
    id: sessionID,
    state: { enabled: stored.enabled, version: 0 },
    events: [],
    running: false,
    closed: false,
    writes: Promise.resolve(),
  }
  warm.sessions.set(sessionID, session)
  return session
}

/** 唯一的会话销毁入口：队列随会话一起消失。 */
function closeSession(warm: WarmPlugin, session: WarmSession): void {
  session.events.length = 0
  clearTimer(session)
  if (warm.sessions.get(session.id) === session) warm.sessions.delete(session.id)
  // 写链里可能还有 setTitle；等它跑完再标记 closed。
  void session.writes.finally(() => {
    session.closed = true
  })
}

// ------------------------------------------------------------------ 状态迁移

type StateFacts = {
  enabled: boolean
  pingAnchor?: CacheAnchor
  requestAnchor?: CacheAnchor
}

function applyFacts(state: SessionState, facts: StateFacts): void {
  state.enabled = facts.enabled
  state.pingAnchor = facts.pingAnchor
  state.requestAnchor = facts.requestAnchor
  state.pendingAt = undefined
  state.stopReason = undefined
  state.version += 1
}

function beginRequest(state: SessionState, at: number): void {
  state.pendingAt = at
  state.version += 1
}

function commitRequest(state: SessionState, anchor: CacheAnchor): void {
  state.requestAnchor = anchor
  state.pendingAt = undefined
  state.stopReason = undefined
  state.version += 1
}

function abandonRequest(state: SessionState): void {
  state.pendingAt = undefined
  state.stopReason = undefined
  state.version += 1
}

function commitPing(state: SessionState, anchor: CacheAnchor): void {
  state.pingAnchor = anchor
  state.stopReason = undefined
  state.version += 1
}

function markStopped(state: SessionState, reason: StopReason): void {
  state.stopReason = reason
  state.pendingAt = undefined
  state.version += 1
}

function dropEvidence(state: SessionState): void {
  state.requestAnchor = undefined
  state.pingAnchor = undefined
  state.version += 1
}

function markDisabled(state: SessionState): void {
  state.enabled = false
  state.pendingAt = undefined
  state.stopReason = undefined
  state.version += 1
}

// ------------------------------------------------------------------ I/O

function queueWrite(warm: WarmPlugin, session: WarmSession, task: () => Promise<void>, force = false): void {
  session.writes = session.writes
    .then(() => (warm.closed || (!force && session.closed) ? undefined : task()))
    .catch((error) => {
      log("write_failed", { sessionID: session.id, error: String(error) })
    })
}

function persist(warm: WarmPlugin, session: WarmSession): void {
  queueWrite(warm, session, async () => {
    await warm.ctx.storage.set(keyOf(session.id), snapshotOf(session.state))
  })
}

function setTitle(warm: WarmPlugin, session: WarmSession, mark?: typeof WARM_MARK | typeof STOP_MARK): void {
  queueWrite(warm, session, async () => {
    const info = await warm.ctx.session.get({ sessionID: session.id }).catch(() => undefined)
    if (!info) return

    const current = info.title ?? ""
    const base = current.replace(MARKS, "").trim()
    const next = mark ? `${mark}${base ? ` ${base}` : ""}` : base
    if (next === current) return

    await warm.ctx.session.update({ sessionID: session.id, title: next })
  })
}

function clearTimer(session: WarmSession): void {
  if (session.timer !== undefined) clearTimeout(session.timer)
  session.timer = undefined
}

function setTimer(warm: WarmPlugin, session: WarmSession, at: number): void {
  clearTimer(session)
  const version = session.state.version
  const delay = Math.max(0, at - Date.now())
  session.timer = setTimeout(() => {
    void fireTimer(warm, session, version)
  }, delay)
}

async function fireTimer(warm: WarmPlugin, session: WarmSession, version: number): Promise<void> {
  if (warm.closed || session.closed) return

  let info: SessionInfo
  try {
    info = await warm.ctx.session.get({ sessionID: session.id })
  } catch (error) {
    log("timer_get_failed", { sessionID: session.id, error: String(error) })
    return
  }

  if (isBusy(info)) {
    try {
      await warm.ctx.session.wait({ sessionID: session.id })
    } catch (error) {
      log("timer_wait_failed", { sessionID: session.id, error: String(error) })
      return
    }
  }

  if (warm.closed || session.closed || session.state.version !== version) return
  if (!stillValid(warm, session)) return

  if (!eligible(warm, info)) {
    log("timer_location_changed", { sessionID: session.id })
    closeSession(warm, session)
    return
  }

  bus.emit({ warmId: warm.id, sessionId: session.id, type: "timer.fired" })
}

function ping(warm: WarmPlugin, session: WarmSession, version: number): void {
  const at = Date.now()
  void (async () => {
    try {
      const result = await warm.ctx.session.generate({ sessionID: session.id, prompt: warm.config.prompt })
      bus.emit({
        warmId: warm.id,
        sessionId: session.id,
        type: "ping.succeeded",
        at,
        version,
        usage: result.tokens,
      })
    } catch (error) {
      bus.emit({
        warmId: warm.id,
        sessionId: session.id,
        type: "ping.failed",
        at,
        version,
        error: String(error),
      })
    }
  })()
}

// ------------------------------------------------------------------ 状态判断

function stop(
  warm: WarmPlugin,
  session: WarmSession,
  reason: StopReason,
  at: number,
  fields?: Record<string, unknown>,
): void {
  markStopped(session.state, reason)

  clearTimer(session)
  setTitle(warm, session, STOP_MARK)
  log("stop", { reason, at, ...fields })
}

/** 从锚点续上下一发；调用方保证锚点新鲜。 */
function armNext(warm: WarmPlugin, session: WarmSession, anchor: CacheAnchor): void {
  const at = anchor.at + warm.config.intervalMs
  setTimer(warm, session, at)
  setTitle(warm, session, WARM_MARK)
  log("schedule", { at })
}

/** 用现有锚点尝试继续保温；锚点可能已经过期。 */
function resume(warm: WarmPlugin, session: WarmSession, now: number): void {
  const { state } = session
  const result = evaluateWarmth(state.requestAnchor, effectiveCacheAnchor(state), now, warm.config, 0)
  if (result.kind === "stop") return stop(warm, session, result.reason, now)

  armNext(warm, session, result.anchor)
}

function deactivate(warm: WarmPlugin, session: WarmSession, reason: "off" | "archived", at: number): void {
  const { state } = session
  markDisabled(state)

  clearTimer(session)
  setTitle(warm, session, undefined)
  log("disable", { reason, at })
}

// ------------------------------------------------------------------ handlers

type HandlerTable = {
  [K in EventType]: (event: EventOf<K>) => Promise<void>
}

async function onIntentEnable(event: EventOf<"intent.enable">): Promise<void> {
  const warm = warmOf(event)
  if (warm === undefined) return

  const session = warm.sessions.get(event.sessionId)
  if (session === undefined) return

  applyFacts(session.state, {
    enabled: true,
    pingAnchor: event.stored?.anchor,
    requestAnchor: event.requestAnchor,
  })

  persist(warm, session)
  resume(warm, session, event.at)
}

async function onIntentDisable(event: EventOf<"intent.disable">): Promise<void> {
  const warm = warmOf(event)
  if (warm === undefined) return

  const session = warm.sessions.get(event.sessionId)
  if (session === undefined) return

  deactivate(warm, session, event.reason, event.at)
  closeSession(warm, session)
}

async function onRequestStarted(event: EventOf<"request.started">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { session } = ctx

  if (!session.state.enabled) return

  beginRequest(session.state, event.at)
  clearTimer(session)
}

async function onRequestSucceeded(event: EventOf<"request.succeeded">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx
  const { state } = session

  if (!state.enabled) return
  if (state.pendingAt === undefined) return

  const anchor = {
    at: state.pendingAt,
    input: event.usage.input,
    read: event.usage.cache.read,
    write: event.usage.cache.write,
  }
  commitRequest(state, anchor)
  armNext(warm, session, anchor)
}

async function onRequestFailed(event: EventOf<"request.failed">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx

  if (!session.state.enabled) return

  // 失败不产生锚点：失败的 step 可能被 retry 替换，且旧锚点仍是未来前缀的一部分。
  abandonRequest(session.state)
  resume(warm, session, event.at)
}

async function onCompactionStarted(event: EventOf<"compaction.started">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx

  if (!session.state.enabled) return

  stop(warm, session, "compacted", event.at)
  dropEvidence(session.state)
}

async function onTimerFired(event: EventOf<"timer.fired">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx
  const { state } = session

  if (!state.enabled) return
  if (state.pendingAt !== undefined) return

  const result = evaluateWarmth(
    state.requestAnchor,
    effectiveCacheAnchor(state),
    event.at,
    warm.config,
    TIMER_GRACE_MS,
  )
  if (result.kind === "stop") return stop(warm, session, result.reason, event.at)

  ping(warm, session, state.version)
  log("ping", { version: state.version })
}

async function onPingSucceeded(event: EventOf<"ping.succeeded">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx
  const { state } = session

  if (!state.enabled || event.version !== state.version) return

  const { usage } = event
  const anchor = effectiveCacheAnchor(state)
  const result = evaluatePing(anchor, usage, warm.config.minHitRate)

  if (result.kind === "stop") {
    return stop(warm, session, result.reason, event.at, result.log)
  }

  const pingAnchor = {
    at: event.at,
    input: usage.input,
    read: usage.cache.read,
    write: usage.cache.write,
  }
  commitPing(state, pingAnchor)

  persist(warm, session)
  armNext(warm, session, pingAnchor)
}

async function onPingFailed(event: EventOf<"ping.failed">): Promise<void> {
  const ctx = contextOf(event)
  if (ctx === undefined) return
  const { warm, session } = ctx

  if (!session.state.enabled || event.version !== session.state.version) return

  stop(warm, session, "ping_failed", event.at, { error: event.error })
}

const handlers: HandlerTable = {
  "intent.enable": onIntentEnable,
  "intent.disable": onIntentDisable,
  "request.started": onRequestStarted,
  "request.succeeded": onRequestSucceeded,
  "request.failed": onRequestFailed,
  "compaction.started": onCompactionStarted,
  "timer.fired": onTimerFired,
  "ping.succeeded": onPingSucceeded,
  "ping.failed": onPingFailed,
}

async function handle(event: Event): Promise<void> {
  const handler = handlers[event.type] as (event: Event) => Promise<void>
  await handler(event)
}

// ------------------------------------------------------------------ 适配器

function getRequestAnchor(messages: ReadonlyArray<SessionMessageInfo>): CacheAnchor | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.type !== "assistant" || message.tokens == null) continue

    return {
      at: message.time.created,
      input: message.tokens.input,
      read: message.tokens.cache.read,
      write: message.tokens.cache.write,
    }
  }

  return undefined
}

const isSessionMissing = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false
  const record = error as Record<string, unknown>
  return record._tag === "Session.NotFoundError" || record.name === "SessionNotFoundError"
}

type PrepareResult =
  | { kind: "ready"; requestAnchor?: CacheAnchor }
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
    await settleDisabled(warm, sessionID, stored.anchor)
    return { kind: "skip" }
  }

  let messages: ReadonlyArray<SessionMessageInfo>
  try {
    messages = await warm.ctx.session.context({ sessionID })
  } catch (error) {
    log("restore_context_failed", { sessionID, error: String(error) })
    return { kind: "skip" }
  }

  return { kind: "ready", requestAnchor: getRequestAnchor(messages) }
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

  const session = createSession(warm, sessionID, stored)
  applyFacts(session.state, {
    enabled: stored.enabled,
    pingAnchor: stored.anchor,
    requestAnchor: prepared.requestAnchor,
  })
  if (session.state.enabled) resume(warm, session, Date.now())
  return session
}

/** off / 归档的统一落盘：锚点还有效就留 tombstone，否则直接删记录。 */
async function settleDisabled(
  warm: WarmPlugin,
  sessionID: string,
  anchor: CacheAnchor | undefined,
): Promise<void> {
  if (!anchorUsable(anchor, warm.config)) {
    await warm.ctx.storage
      .remove(keyOf(sessionID))
      .catch((error) => log("disable_remove_failed", { sessionID, error: String(error) }))
    return
  }

  await writeStored(warm, sessionID, { enabled: false, anchor }).catch((error) =>
    log("disable_write_failed", { sessionID, error: String(error) }),
  )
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

      if (!isStoredState(entry.value)) {
        await warm.ctx.storage.remove(entry.key).catch(() => undefined)
        continue
      }
      if (!entry.value.enabled) {
        if (!anchorUsable(entry.value.anchor, warm.config)) {
          await warm.ctx.storage.remove(entry.key).catch(() => undefined)
        }
        continue
      }

      await restoreSession(warm, sessionID, entry.value)
    }

    after = page.next
  } while (after !== undefined)
}

async function disable(warm: WarmPlugin, sessionID: string): Promise<void> {
  const stored = await readStoredSafe(warm, sessionID)
  if (stored === undefined) {
    const session = warm.sessions.get(sessionID)
    if (session !== undefined) closeSession(warm, session)
    return
  }

  // 用户意图同步写透：即使插件立刻卸载，也不会再被保温。
  await settleDisabled(warm, sessionID, stored.anchor)

  const session = warm.sessions.get(sessionID)
  if (session === undefined) return

  bus.emit({ warmId: warm.id, sessionId: sessionID, type: "intent.disable", reason: "off" })
}

async function enable(warm: WarmPlugin, sessionID: string): Promise<void> {
  const startedAt = Date.now()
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
  const next: StoredState = {
    enabled: true,
    ...(previous?.anchor === undefined ? {} : { anchor: previous.anchor }),
  }

  let requestAnchor: CacheAnchor | undefined
  try {
    requestAnchor = getRequestAnchor(await warm.ctx.session.context({ sessionID }))
  } catch (error) {
    log("enable_context_failed", { sessionID, error: String(error) })
  }

  // 用户意图同步写透，再创建会话。
  await writeStored(warm, sessionID, next)
  if (warm.sessions.get(sessionID) === undefined) createSession(warm, sessionID, next)

  bus.emit({
    warmId: warm.id,
    sessionId: sessionID,
    type: "intent.enable",
    at: startedAt,
    stored: cleanStored(next, requestAnchor),
    requestAnchor,
  })
}

/** 归档：落盘终态，关闭运行时。 */
async function onArchived(warm: WarmPlugin, sessionID: string, at: number): Promise<void> {
  const session = warm.sessions.get(sessionID)
  const anchor =
    session?.state.pingAnchor ?? (await readStoredSafe(warm, sessionID))?.anchor

  await settleDisabled(warm, sessionID, anchor)
  if (warm.closed || bus.get(warm.id) !== warm) return

  if (session !== undefined) {
    deactivate(warm, session, "archived", at)
    closeSession(warm, session)
  }
}

/** 删除：存储已经由适配器移除，这里只关闭运行时。 */
function onDeleted(warm: WarmPlugin, sessionID: string): void {
  const session = warm.sessions.get(sessionID)
  if (session !== undefined) closeSession(warm, session)
}

/** move：源关闭，目标读事实后创建。 */
async function onMoved(warm: WarmPlugin, sessionID: string): Promise<void> {
  const session = warm.sessions.get(sessionID)
  if (session !== undefined) closeSession(warm, session)

  let info: SessionInfo
  try {
    info = await warm.ctx.session.get({ sessionID })
  } catch {
    return
  }

  if (warm.closed || bus.get(warm.id) !== warm) return
  if (info.location.directory !== warm.ctx.location.directory) return

  const stored = await readStoredSafe(warm, sessionID)
  if (stored?.enabled !== true) return

  await restoreSession(warm, sessionID, stored)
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
      ctx,
      config: readConfig(ctx.options),
      sessions: new Map(),
      closed: false,
    }
    bus.register(warm)

    await restore(warm).catch((error) => log("restore_failed", { error: String(error) }))

    await ctx.command.transform((editor) => {
      editor.add({
        name: "keep-warm",
        description: "为当前会话保温 prompt cache",
        async execute(input) {
          const argument = input.prompt.text.trim()
          if (argument === "off") {
            await disable(warm, input.sessionID)
            return
          }
          if (argument !== "") throw new Error("用法：/keep-warm [off]")
          await enable(warm, input.sessionID)
        },
      })
    })

    await ctx.session.hook("context", (event) => {
      bus.emit({ warmId: warm.id, sessionId: event.sessionID, type: "request.started" })
    })

    await ctx.session.hook("compaction", (event) => {
      bus.emit({ warmId: warm.id, sessionId: event.sessionID, type: "compaction.started" })
    })

    const abort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.step.ended", "session.step.failed", "session.archived", "session.deleted", "session.moved"],
          signal: abort.signal,
        })) {
          if (event.type === "session.step.ended") {
            bus.emit({
              warmId: warm.id,
              sessionId: event.data.sessionID,
              type: "request.succeeded",
              at: event.created,
              usage: event.data.tokens,
            })
          } else if (event.type === "session.step.failed") {
            bus.emit({
              warmId: warm.id,
              sessionId: event.data.sessionID,
              type: "request.failed",
              at: event.created,
            })
          } else if (event.type === "session.archived") {
            await onArchived(warm, event.data.sessionID, event.created)
          } else if (event.type === "session.moved") {
            await onMoved(warm, event.data.sessionID)
          } else if (event.type === "session.deleted") {
            await ctx.storage
              .remove(keyOf(event.data.sessionID))
              .catch((error) => log("delete_failed", { sessionID: event.data.sessionID, error: String(error) }))
            onDeleted(warm, event.data.sessionID)
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) log("event_stream_failed", { error: String(error) })
      }
    })()

    return async () => {
      abort.abort()

      const sessions = [...warm.sessions.values()]
      for (const session of sessions) clearTimer(session)

      await Promise.race([
        Promise.allSettled(sessions.map((session) => session.writes)),
        new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS)),
      ])

      warm.closed = true
      bus.unregister(warm.id)

      for (const session of sessions) session.closed = true
      warm.sessions.clear()
    }
  },
})
