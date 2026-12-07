import { randomUUID } from "node:crypto"
import { Plugin } from "@opencode/plugin"
import type { SessionInfo, SessionMessageInfo, TokenUsageInfo } from "@opencode/client"

// warm-sessions：按会话保温 prompt cache。
// 设计前提：同一 data dir 只有一个 server 进程。插件实例 = (进程, location)；
// 同一 location 同时只有一个实例，因此不需要跨进程的 ownership 协商。
// 多进程共享 data dir 由 OpenCode 自己负责；本插件不为此付出复杂度。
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
const SEEN_LIMIT = 1000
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
  | { type: "intent.enable"; at: number; stored?: StoredState; requestAnchor?: CacheAnchor }
  | { type: "intent.disable"; at: number; reason: "off" | "archived" }
  | { type: "state.restored"; at: number; stored?: StoredState; requestAnchor?: CacheAnchor }
  | { type: "request.started"; at: number }
  | { type: "request.succeeded"; at: number; usage: TokenUsageInfo }
  | { type: "request.failed"; at: number }
  | { type: "compaction.started"; at: number }
  | { type: "timer.fired"; now: number }
  | { type: "ping.succeeded"; at: number; version: number; usage: TokenUsageInfo }
  | { type: "ping.failed"; at: number; version: number; error?: string }
  | { type: "session.archived"; at: number }
  | { type: "session.deleted"; at: number }
  | { type: "session.moved"; at: number }

type Event = EventPayload & { id: string }
type EventType = EventPayload["type"]
type EventOf<K extends EventType> = Extract<EventPayload, { type: K }>

type WarmSession = {
  id: string
  state: SessionState

  events: Event[]
  processing: boolean
  seen: Set<string>
  closed: boolean
  /** cleanup 开始后停止接收新事件，但允许已入队的写跑完。 */
  draining: boolean

  timer?: ReturnType<typeof setTimeout>

  writes: Promise<void>
}

type WarmPlugin = {
  ctx: Plugin.Context
  config: WarmConfig
  instance: string
  sessions: Map<string, WarmSession>
  closed: boolean
}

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

// ------------------------------------------------------------------ 会话对象

const sessionOf = (warm: WarmPlugin, sessionID: string): WarmSession => {
  const existing = warm.sessions.get(sessionID)
  if (existing) return existing

  const created: WarmSession = {
    id: sessionID,
    state: { enabled: false, version: 0 },
    events: [],
    processing: false,
    seen: new Set(),
    closed: false,
    draining: false,
    writes: Promise.resolve(),
  }
  warm.sessions.set(sessionID, created)
  return created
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

function removeStored(warm: WarmPlugin, session: WarmSession): void {
  queueWrite(warm, session, () => warm.ctx.storage.remove(keyOf(session.id)), true)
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

  // 会话可能已经 move 到别的 location；旧实例不能继续 ping。
  if (!eligible(warm, info)) {
    log("timer_location_changed", { sessionID: session.id })
    closeSession(warm, session)
    return
  }

  addEvent(warm, session, {
    id: `${warm.instance}:timer:${session.id}:${version}`,
    type: "timer.fired",
    now: Date.now(),
  })
}

function ping(warm: WarmPlugin, session: WarmSession, version: number): void {
  const at = Date.now()
  void (async () => {
    try {
      const result = await warm.ctx.session.generate({ sessionID: session.id, prompt: warm.config.prompt })
      addEvent(warm, session, {
        id: `${warm.instance}:ping:${session.id}:${version}:ok`,
        type: "ping.succeeded",
        at,
        version,
        usage: result.tokens,
      })
    } catch (error) {
      addEvent(warm, session, {
        id: `${warm.instance}:ping:${session.id}:${version}:fail`,
        type: "ping.failed",
        at,
        version,
        error: String(error),
      })
    }
  })()
}

function closeSession(warm: WarmPlugin, session: WarmSession): void {
  session.closed = true
  session.events.length = 0
  clearTimer(session)
  if (warm.sessions.get(session.id) === session) warm.sessions.delete(session.id)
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
  persist(warm, session)
  setTitle(warm, session, undefined)
  log("disable", { reason, at })
}

// ------------------------------------------------------------------ handlers

function onIntentEnable(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"intent.enable">,
): void {
  const { state } = session
  applyFacts(state, {
    enabled: true,
    pingAnchor: event.stored?.anchor,
    requestAnchor: event.requestAnchor,
  })

  persist(warm, session)
  resume(warm, session, event.at)
}

function onIntentDisable(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"intent.disable">,
): void {
  deactivate(warm, session, event.reason, event.at)
}

function onStateRestored(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"state.restored">,
): void {
  const { state } = session
  applyFacts(state, {
    enabled: event.stored?.enabled ?? false,
    pingAnchor: event.stored?.anchor,
    requestAnchor: event.requestAnchor,
  })

  if (state.enabled) resume(warm, session, event.at)
}


function onRequestStarted(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"request.started">,
): void {
  const { state } = session
  if (!state.enabled) return

  beginRequest(state, event.at)
  clearTimer(session)
}

function onRequestSucceeded(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"request.succeeded">,
): void {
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

function onRequestFailed(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"request.failed">,
): void {
  const { state } = session
  if (!state.enabled) return

  // 失败不产生锚点：失败的 step 可能被 retry 替换，且旧锚点仍是未来前缀的一部分。
  abandonRequest(state)
  resume(warm, session, event.at)
}

function onCompactionStarted(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"compaction.started">,
): void {
  if (!session.state.enabled) return

  stop(warm, session, "compacted", event.at)
  dropEvidence(session.state)
}

function onTimerFired(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"timer.fired">,
): void {
  const { state } = session
  if (!state.enabled) return
  if (state.pendingAt !== undefined) return

  const result = evaluateWarmth(
    state.requestAnchor,
    effectiveCacheAnchor(state),
    event.now,
    warm.config,
    TIMER_GRACE_MS,
  )
  if (result.kind === "stop") return stop(warm, session, result.reason, event.now)

  ping(warm, session, state.version)
  log("ping", { version: state.version })
}

function onPingSucceeded(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"ping.succeeded">,
): void {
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

function onPingFailed(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"ping.failed">,
): void {
  const { state } = session
  if (!state.enabled || event.version !== state.version) return

  stop(warm, session, "ping_failed", event.at, { error: event.error })
}

function onSessionArchived(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"session.archived">,
): void {
  if (session.state.enabled) deactivate(warm, session, "archived", event.at)
}

function onSessionMoved(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"session.moved">,
): void {
  closeSession(warm, session)
  log("moved", { at: event.at })
}

function onSessionDeleted(
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<"session.deleted">,
): void {
  markDisabled(session.state)

  removeStored(warm, session)
  log("deleted", { at: event.at })
  closeSession(warm, session)
}

type EventHandler<K extends EventType> = (
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<K>,
) => void

const handlers = {
  "intent.enable": onIntentEnable,
  "intent.disable": onIntentDisable,
  "state.restored": onStateRestored,
  "request.started": onRequestStarted,
  "request.succeeded": onRequestSucceeded,
  "request.failed": onRequestFailed,
  "compaction.started": onCompactionStarted,
  "timer.fired": onTimerFired,
  "ping.succeeded": onPingSucceeded,
  "ping.failed": onPingFailed,
  "session.archived": onSessionArchived,
  "session.deleted": onSessionDeleted,
  "session.moved": onSessionMoved,
} satisfies { [K in EventType]: EventHandler<K> }

function handle(warm: WarmPlugin, session: WarmSession, event: Event): void {
  const handler = handlers[event.type] as EventHandler<typeof event.type>
  handler(warm, session, event)
}

// ------------------------------------------------------------------ 队列

function addEvent(warm: WarmPlugin, session: WarmSession, event: Event): void {
  if (warm.closed || session.closed || session.draining) return

  if (session.seen.has(event.id)) return
  session.seen.add(event.id)
  if (session.seen.size > SEEN_LIMIT) {
    const oldest = session.seen.values().next().value
    if (oldest !== undefined) session.seen.delete(oldest)
  }

  session.events.push(event)
  processEvents(warm, session)
}

function processEvents(warm: WarmPlugin, session: WarmSession): void {
  if (session.processing) return
  session.processing = true
  try {
    while (!session.closed && session.events.length > 0) {
      if (warm.closed) return
      const event = session.events.shift()
      if (event === undefined) continue
      try {
        handle(warm, session, event)
      } catch (error) {
        log("handler_failed", { sessionID: session.id, type: event.type, error: String(error) })
      }
    }
  } finally {
    session.processing = false
  }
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

type RestoreFact = { kind: "ready"; requestAnchor?: CacheAnchor } | { kind: "skip" }

/** 读取会话事实，决定跳过、写归档终态，还是可以恢复。 */
const prepareRestore = async (
  warm: WarmPlugin,
  sessionID: string,
  stored: StoredState,
): Promise<RestoreFact> => {
  let info: SessionInfo
  try {
    info = await warm.ctx.session.get({ sessionID })
  } catch (error) {
    if (isSessionMissing(error)) {
      await warm.ctx.storage.remove(keyOf(sessionID)).catch(() => undefined)
    } else {
      // 读失败不等于会话不存在：保留记录，等下次恢复再试。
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
    await writeStored(warm, sessionID, {
      enabled: false,
      ...(stored.anchor === undefined ? {} : { anchor: stored.anchor }),
    }).catch((error) => log("archive_write_failed", { sessionID, error: String(error) }))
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

/** 单会话恢复：启动扫描、move 目标、真实请求共用。 */
async function restoreSession(
  warm: WarmPlugin,
  sessionID: string,
  stored?: StoredState,
): Promise<WarmSession | undefined> {
  const existing = warm.sessions.get(sessionID)
  if (existing !== undefined) return existing

  const record = stored ?? (await readStoredSafe(warm, sessionID))
  if (record === undefined || !record.enabled) return undefined

  const prepared = await prepareRestore(warm, sessionID, record)
  if (prepared.kind === "skip") return undefined

  const session = sessionOf(warm, sessionID)
  const now = Date.now()
  addEvent(warm, session, {
    id: `${warm.instance}:restored:${sessionID}:${now}`,
    type: "state.restored",
    at: now,
    stored: cleanStored(record, prepared.requestAnchor),
    requestAnchor: prepared.requestAnchor,
  })
  return session
}

async function ensureManagedSession(warm: WarmPlugin, sessionID: string): Promise<WarmSession | undefined> {
  return warm.sessions.get(sessionID) ?? restoreSession(warm, sessionID)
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
      if (!entry.value.enabled) continue

      await restoreSession(warm, sessionID, entry.value)
    }

    after = page.next
  } while (after !== undefined)
}

function disable(warm: WarmPlugin, sessionID: string): void {
  const session = warm.sessions.get(sessionID)
  if (session !== undefined) {
    const now = Date.now()
    addEvent(warm, session, {
      id: `${warm.instance}:disable:${sessionID}:${now}`,
      type: "intent.disable",
      at: now,
      reason: "off",
    })
    return
  }

  void (async () => {
    const stored = await readStoredSafe(warm, sessionID)
    if (stored === undefined) return
    await writeStored(warm, sessionID, {
      enabled: false,
      ...(stored.anchor === undefined ? {} : { anchor: stored.anchor }),
    }).catch((error) => log("disable_write_failed", { sessionID, error: String(error) }))
  })()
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
  await writeStored(warm, sessionID, next)

  let requestAnchor: CacheAnchor | undefined
  try {
    requestAnchor = getRequestAnchor(await warm.ctx.session.context({ sessionID }))
  } catch (error) {
    // 读不到历史不算失败：按空会话处理，落 Stopped(no_request)。
    log("enable_context_failed", { sessionID, error: String(error) })
  }

  const session = sessionOf(warm, sessionID)
  addEvent(warm, session, {
    id: `${warm.instance}:enable:${sessionID}:${startedAt}`,
    type: "intent.enable",
    at: startedAt,
    stored: cleanStored(next, requestAnchor),
    requestAnchor,
  })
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
      ctx,
      config: readConfig(ctx.options),
      instance: randomUUID(),
      sessions: new Map(),
      closed: false,
    }

    await restore(warm).catch((error) => log("restore_failed", { error: String(error) }))

    await ctx.command.transform((editor) => {
      editor.add({
        name: "keep-warm",
        description: "为当前会话保温 prompt cache",
        async execute(input) {
          const argument = input.prompt.text.trim()
          if (argument === "off") {
            disable(warm, input.sessionID)
            return
          }
          if (argument !== "") throw new Error("用法：/keep-warm [off]")
          await enable(warm, input.sessionID)
        },
      })
    })

    await ctx.session.hook("context", async (event) => {
      const session = await ensureManagedSession(warm, event.sessionID)
      if (session === undefined) return

      const last = (event.messages.at(-1) as { id?: string } | undefined)?.id
      const now = Date.now()
      addEvent(warm, session, {
        id: `${warm.instance}:request.started:${event.sessionID}:${last ?? now}`,
        type: "request.started",
        at: now,
      })
    })

    await ctx.session.hook("compaction", async (event) => {
      const session = warm.sessions.get(event.sessionID)
      if (session === undefined) return

      const last = (event.messages.at(-1) as { id?: string } | undefined)?.id
      const now = Date.now()
      addEvent(warm, session, {
        id: `${warm.instance}:compaction:${event.sessionID}:${last ?? now}`,
        type: "compaction.started",
        at: now,
      })
    })

    const abort = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: [
            "session.step.ended",
            "session.step.failed",
            "session.archived",
            "session.deleted",
            "session.moved",
          ],
          signal: abort.signal,
        })) {
          if (event.type === "session.step.ended") {
            const session = warm.sessions.get(event.data.sessionID)
            if (session === undefined) continue
            addEvent(warm, session, {
              id: event.id,
              type: "request.succeeded",
              at: Date.now(),
              usage: event.data.tokens,
            })
          } else if (event.type === "session.step.failed") {
            const session = warm.sessions.get(event.data.sessionID)
            if (session === undefined) continue
            addEvent(warm, session, {
              id: event.id,
              type: "request.failed",
              at: Date.now(),
            })
          } else if (event.type === "session.archived") {
            const session = warm.sessions.get(event.data.sessionID)
            if (session === undefined) continue
            addEvent(warm, session, {
              id: event.id,
              type: "session.archived",
              at: Date.now(),
            })
          } else if (event.type === "session.moved") {
            const session = warm.sessions.get(event.data.sessionID)
            if (session !== undefined) {
              addEvent(warm, session, {
                id: event.id,
                type: "session.moved",
                at: Date.now(),
              })
              continue
            }
            // 目标 location 的实例：session.get 已经指向新目录，restore 会自己校验资格。
            await ensureManagedSession(warm, event.data.sessionID)
          } else if (event.type === "session.deleted") {
            const session = warm.sessions.get(event.data.sessionID)
            if (session === undefined || warm.closed) {
              await warm.ctx.storage
                .remove(keyOf(event.data.sessionID))
                .catch((error) =>
                  log("delete_failed", { sessionID: event.data.sessionID, error: String(error) }),
                )
              if (session !== undefined) closeSession(warm, session)
              continue
            }
            addEvent(warm, session, {
              id: event.id,
              type: "session.deleted",
              at: Date.now(),
            })
          }
        }
      } catch (error) {
        if (!abort.signal.aborted) log("event_stream_failed", { error: String(error) })
      }
    })()

    return async () => {
      abort.abort()
      const sessions = [...warm.sessions.values()]
      for (const session of sessions) {
        // draining 只挡新事件，已入队的写仍然要跑完。
        session.draining = true
        clearTimer(session)
      }

      await Promise.race([
        Promise.allSettled(sessions.map((session) => session.writes)),
        new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS)),
      ])

      warm.closed = true
      for (const session of sessions) session.closed = true
      warm.sessions.clear()
    }
  },
})
