import { Cause, Effect } from "effect"
import { logInfo } from "../log.ts"
import { sid, type SessionInfo } from "./api.ts"
import {
  modelFieldsOf,
  pingEvidenceOf,
  sameOptionalModel,
  validPingEvidence,
  type PingEvidence,
} from "../warmth.ts"
import { isStoredState, stateOf, type RequestAnchors, type StoredState, type WarmSession } from "./state.ts"
import { WarmCoreService, type WarmEffect } from "../core.ts"
import { SCAN_LIMIT, SESSION_PREFIX, closeSession, createSession, keyOf, readStored, readStoredSafe, writeStored } from "./store.ts"
import { stripTitleMark, syncTitle } from "./title.ts"
import { TIMER_GRACE_MS, deactivate, resume } from "../ping.ts"
import { readRequestAnchors } from "../request.ts"
import type { EventOf } from "../events.ts"

/** 启动时清理 disabled tombstone：只按 ping 证据判断缓存是否过期。 */
function cleanupTombstone(sessionID: string, stored: StoredState): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const ping = pingEvidenceOf(stored)
    if (ping === undefined) return yield* warm.ctx.storage.remove(keyOf(sessionID))
    if (Date.now() >= ping.at + warm.resolveWindow(ping.model).intervalMs) {
      return yield* warm.ctx.storage.remove(keyOf(sessionID))
    }
  })
}

const isSessionMissing = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false
  const record = error as Record<string, unknown>
  return record._tag === "Session.NotFoundError" || record.name === "SessionNotFoundError"
}

function* restoreGetFailureFlow(sessionID: string, cause: Cause.Cause<unknown>) {
  const warm = yield* WarmCoreService
  const error = Cause.squash(cause)
  if (isSessionMissing(error)) {
    yield* warm.ctx.storage.remove(keyOf(sessionID)).pipe(Effect.catchCause(() => Effect.void))
  } else {
    yield* logInfo("restore_get_failed", { sessionID, error: String(error) })
  }
  return undefined
}

/** 创建或复用会话，应用存储事实与 context 锚点并恢复排期。 */
export function activateSession(
  sessionID: string,
  stored: StoredState,
  info: SessionInfo,
  anchors: RequestAnchors,
  now: number,
  grace: number,
): WarmEffect<WarmSession, Error> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
export function restoreSession(sessionID: string, stored: StoredState): WarmEffect<WarmSession | undefined, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
export function settleDisabled(sessionID: string, ping: PingEvidence | undefined): WarmEffect<void, unknown> {
  return writeStored(sessionID, {
    enabled: false,
    ...(ping === undefined ? {} : { pingAnchorAt: ping.at, pingModel: ping.model }),
  })
}
export function restore(): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
export function onSessionCreated(event: EventOf<"session.created">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
/** 归档：落盘终态，关闭运行时。 */
export function onArchived(event: EventOf<"session.archived">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
export function onDeleted(event: EventOf<"session.deleted">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const session = warm.sessions.get(event.sessionId)
    yield* warm.ctx.storage.remove(keyOf(event.sessionId)).pipe(Effect.catchCause(() => Effect.void))
    if (session !== undefined) yield* closeSession(session)
  })
}
/** move：本实例不再拥有该 location 时关闭；目标实例各自恢复。 */
export function onMoved(event: EventOf<"session.moved">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
export function onModelChanged(event: EventOf<"model.changed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
/** 取消归档：保持 Off，修正可能残留的 enabled:true 并剥离标题标记。 */
export function handleUnarchived(sessionID: string): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    if (warm.sessions.has(sessionID)) return
    const stored = yield* readStored(sessionID)
    if (stored?.enabled === true) yield* settleDisabled(sessionID, pingEvidenceOf(stored))
    yield* stripTitleMark(sessionID)
  })
}
export function archiveSession(sessionID: string): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) })
    if (info.time.archived != null) return yield* Effect.fail(new Error("会话已归档"))
    // 不碰保温运行时，只负责归档；停保温、去标记等清理由 session.archived 事件复用现有 onArchived。
    yield* warm.ctx.session.update({ sessionID: sid(sessionID), archived: true })
  })
}
export function unarchiveSession(sessionID: string): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) })
    if (info.time.archived == null) return yield* Effect.fail(new Error("会话未归档"))
    // 不碰保温运行时，只负责取消归档；保持 Off 和清理残留由 session.unarchived 适配器复用现有 handleUnarchived。
    yield* warm.ctx.session.update({ sessionID: sid(sessionID), archived: false })
  })
}
