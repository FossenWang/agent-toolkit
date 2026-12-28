import { Deferred, Effect } from "effect"
import { sid } from "./session/api.ts"
import { closeSession, readStored, readStoredSafe, writeStored } from "./session/store.ts"
import { syncTitle } from "./session/title.ts"
import { pingEvidenceOf, validPingEvidence } from "./warmth.ts"
import { WarmCoreService, type WarmEffect } from "./core.ts"
import { deactivate } from "./ping.ts"
import { readRequestAnchorsSafe } from "./request.ts"
import { activateSession, settleDisabled } from "./session/lifecycle.ts"
import type { StoredState } from "./session/state.ts"
import type { EventOf, EventPayload, IntentPayload } from "./events.ts"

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
export function onIntentEnable(event: EventOf<"intent.enable">): WarmEffect<void> {
  return Deferred.complete(event.reply, runIntentEnable(event).pipe(Effect.withSpan("enable"))).pipe(
    Effect.asVoid,
  )
}
function runIntentEnable(event: EventOf<"intent.enable">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService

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
export function onIntentDisable(event: EventOf<"intent.disable">): WarmEffect<void> {
  return Deferred.complete(event.reply, runIntentDisable(event)).pipe(Effect.asVoid)
}
function runIntentDisable(event: EventOf<"intent.disable">): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
/** 校验实例后发 intent，并等 handler 结算。 */
export function runIntent(sessionID: string, enable: boolean): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    if (warm.draining) return yield* Effect.fail(new Error("实例已关闭"))
    const emit = warm.bind({ sessionId: sessionID })
    yield* warm.ensureQueue(sessionID)
    yield* emitIntent(emit, enable ? { type: "intent.enable" } : { type: "intent.disable" })
  })
}
/** 不经过会话队列的命令：只做会话事实校验和 session.update，清理由对应事件 handler 负责。 */
export function runDirect(effect: WarmEffect<void, unknown>): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    if (warm.draining) return yield* Effect.fail(new Error("实例已关闭"))
    yield* effect
  })
}
