import { DateTime, Effect } from "effect"
import { sid } from "./session/api.ts"
import { computeHitRate, sameModel, usageTotal, type ModelRef } from "./warmth.ts"
import { dropEvidence, type RequestAnchors } from "./session/state.ts"
import { WarmCoreService, type WarmEffect } from "./core.ts"
import { syncTitle } from "./session/title.ts"
import { armNext, resume, stop } from "./ping.ts"
import type { EventOf } from "./events.ts"

/** 读 context，返回当前模型最近有效请求锚点。
 * 先找最后一条有效真实请求；它不属于当前模型则当前模型没有有效请求锚点。
 * 如果最后一条还在流式，再向前找同模型最近确认锚点作为失败回退。 */
export function readRequestAnchors(sessionID: string, model: ModelRef | undefined): WarmEffect<RequestAnchors, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const messages = yield* warm.ctx.session.context({ sessionID: sid(sessionID) })
    const hit = computeHitRate(messages)
    const withHitRate = (anchors: RequestAnchors): RequestAnchors => ({
      ...anchors,
      ...(hit.cumHitRate === undefined ? {} : { cumHitRate: hit.cumHitRate }),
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
export function readRequestAnchorsSafe(sessionID: string, model: ModelRef | undefined): WarmEffect<RequestAnchors> {
  return readRequestAnchors(sessionID, model).pipe(
    Effect.catchCause(() =>
      Effect.succeed({ requestStreaming: false, hitRateReadSum: 0, hitRateTotalSum: 0 }),
    ),
  )
}
export function onStepStarted(event: EventOf<"step.started">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const model = event.model
    const queue = warm.queues.get(session.id)
    if (model === undefined) {
      // 模型未知时无法判断 allow：沿用已知设置，仍按真实请求推进并清掉 timer。
      if (!session.settings.allow) {
        session.state.requestStreaming = false
        session.state.lastRequestAt = undefined
        session.state.lastRequestModel = undefined
        session.state.missStreak = 0
        session.state.stopped = true
        session.state.stopReason = "model_disallowed"
        yield* warm.clearTimer(queue)
        yield* syncTitle(session)
        return
      }
      session.state.lastRequestAt = event.at
      session.state.lastRequestModel = undefined
      session.state.stopped = false
      session.state.stopReason = undefined
      session.state.requestStreaming = true
      session.state.missStreak = 0
      yield* warm.clearTimer(queue)
      yield* syncTitle(session)
      return
    }
    if (!warm.resolveWindow(model).allow) {
      session.state.requestStreaming = false
      session.state.lastRequestAt = undefined
      session.state.lastRequestModel = undefined
      session.state.missStreak = 0
      session.state.stopped = true
      session.state.stopReason = "model_disallowed"
      yield* warm.clearTimer(queue)
      yield* syncTitle(session)
      return
    }
    session.state.lastRequestAt = event.at
    session.state.lastRequestModel = model
    session.state.stopped = false
    session.state.stopReason = undefined
    session.state.requestStreaming = true
    session.state.missStreak = 0
    yield* warm.clearTimer(queue)
    yield* syncTitle(session)
  })
}
export function onStepStreamed(event: EventOf<"step.streamed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
export function onStepEnded(event: EventOf<"step.ended">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    const total = usageTotal(event.usage)
    if (total <= 0) return
    const state = session.state
    state.hitRateReadSum += event.usage.cache.read
    state.hitRateTotalSum += total
    state.cumHitRate = state.hitRateReadSum / state.hitRateTotalSum
  })
}
export function onStepFailed(event: EventOf<"step.failed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
export function onCompactionStarted(event: EventOf<"compaction.started">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    yield* stop(session, "compacted", event.at)
    dropEvidence(session)
    session.state.cumHitRate = undefined
    session.state.hitRateReadSum = 0
    session.state.hitRateTotalSum = 0
    yield* syncTitle(session)
  })
}
