import { Cause, Effect } from "effect"
import { logDebug, logInfo } from "./log.ts"
import { isSessionMissing, sid } from "./session/api.ts"
import { dropEvidence, type WarmSession } from "./session/state.ts"
import { closeSession, persist } from "./session/store.ts"
import { syncTitle } from "./session/title.ts"
import {
  MISS_TOLERANCE,
  evaluatePing,
  evaluateWarmth,
  modelFieldsOf,
  pingLogFields,
  sameModel,
  type ModelRef,
  type StopReason,
} from "./warmth.ts"
import { WarmCoreService, type WarmEffect } from "./core.ts"
import type { WarmSettings } from "./config.ts"
import type { EventOf } from "./events.ts"

/** timer 晚触发一点不算缓存已死；只有明显超过寿命才停。 */
export const TIMER_GRACE_MS = 5_000

export function ping(session: WarmSession, model: ModelRef | undefined): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const startedAt = Date.now()
    const pingId = warm.nextOpId()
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
export function stop(
  session: WarmSession,
  reason: StopReason,
  at: number,
  fields?: Record<string, unknown>,
): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const queue = warm.queues.get(session.id)
    if (queue !== undefined) queue.pingId = undefined
    session.state.stopped = true
    session.state.stopReason = reason
    session.state.requestStreaming = false
    yield* warm.clearTimer(queue)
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
export function armNext(session: WarmSession, at: number): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    if (!warm.ownsSession(session)) return
    const next = at + session.settings.intervalMs
    yield* warm.setTimer(session, next)
    yield* logDebug("schedule", { at: next })
  })
}
/** 用现有锚点尝试继续保温；锚点可能已经过期。 */
export function resume(
  session: WarmSession,
  now: number,
  grace = 0,
  settings: WarmSettings = session.settings,
): WarmEffect<void> {
  if (!settings.allow) return stop(session, "model_disallowed", now)
  const result = evaluateWarmth(session.state, now, settings, grace)
  return result.kind === "stop" ? stop(session, result.reason, now) : armNext(session, result.at)
}
export function deactivate(session: WarmSession, reason: "off" | "archived", at: number): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const queue = warm.queues.get(session.id)
    if (queue !== undefined) queue.pingId = undefined
    yield* warm.clearTimer(queue)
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

/** ping 的锚点在真实请求 dispatch 之后才算有效；否则只补排一次。 */
function stalePing(session: WarmSession, event: { at: number }): WarmEffect<boolean> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const { state } = session
    if (state.lastRequestAt === undefined || event.at >= state.lastRequestAt) return false
    const queue = warm.queues.get(session.id)
    if (queue !== undefined) queue.pingId = undefined
    yield* armNext(session, Math.max(event.at, state.lastRequestAt))
    return true
  })
}

export function onTimerFired(event: EventOf<"timer.fired">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const { state } = session

    const queue = warm.queues.get(session.id)
    if (queue?.timer?.id !== event.timerId) {
      yield* logInfo("ping_skipped", { reason: "timer_stale" })
      return
    }
    if (queue !== undefined) queue.timer = undefined
    if (state.requestStreaming) {
      yield* logInfo("ping_skipped", { reason: "streaming" })
      return
    }

    if (queue !== undefined && queue.pingId !== undefined && queue.ping.pollUnsafe() === undefined) {
      yield* logInfo("ping_skipped", { reason: "in_flight" })
      return
    }

    const infoResult = yield* warm.ctx.session.get({ sessionID: sid(session.id) }).pipe(
      Effect.map((info) => ({ kind: "ok" as const, info })),
      Effect.catchCause((cause) => Effect.succeed({ kind: "failed" as const, cause })),
    )
    if (infoResult.kind === "failed") {
      const error = Cause.squash(infoResult.cause)
      if (isSessionMissing(error)) {
        yield* closeSession(session)
      } else {
        yield* logInfo("timer_get_failed", { sessionID: session.id, error: String(error) })
        yield* stop(session, "ping_failed", event.at, { error: String(error), phase: "timer_get" })
        yield* syncTitle(session)
      }
      return
    }
    const info = infoResult.info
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
      yield* persistBestEffort(session)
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

function persistBestEffort(session: WarmSession): WarmEffect<void> {
  return persist(session).pipe(
    Effect.catchCause((cause) =>
      logInfo("persist_failed", { sessionID: session.id, error: String(Cause.squash(cause)) }),
    ),
  )
}

/** 孤立 ping 完成时不再推进证据；若会话仍在保温且没有 timer，按当前锚点补排。 */
function handleOrphanPing(session: WarmSession, event: { at: number }): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    if (!warm.ownsSession(session)) return
    const queue = warm.queues.get(session.id)
    if (queue === undefined || queue.pingId !== undefined || queue.timer !== undefined) return
    const { state } = session
    if (!state.enabled || state.stopped) return
    const anchor = state.lastRequestAt ?? state.requestAnchorAt
    if (anchor === undefined) return
    yield* armNext(session, Math.max(event.at, anchor))
  })
}

export function onPingSucceeded(event: EventOf<"ping.succeeded">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const queue = warm.queues.get(session.id)
    if (queue?.pingId !== event.pingId) {
      yield* handleOrphanPing(session, event)
      return
    }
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
    yield* persistBestEffort(session)
    yield* armNext(session, Math.max(event.at, state.lastRequestAt ?? event.at))
    yield* syncTitle(session)
  })
}
export function onPingFailed(event: EventOf<"ping.failed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const queue = warm.queues.get(session.id)
    if (queue?.pingId !== event.pingId) {
      yield* handleOrphanPing(session, event)
      return
    }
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
