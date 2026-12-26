import { DateTime, Effect } from "effect"
import { sid, type ContextMessage } from "./session/api.ts"
import { computeHitRate, usageTotal } from "./warmth.ts"
import { WarmCoreService, type WarmEffect } from "./core.ts"
import { readStoredSafe } from "./session/store.ts"
import type { ButtonState as WarmButtonState, Snapshot as WarmSnapshot } from "./rpc.ts"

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

/** RPC snapshot：运行时状态优先；Off 会话读 tombstone 的 ping 证据并按当前模型解析配置。 */
export function buildSnapshot(sessionID: string): WarmEffect<WarmSnapshot, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
      minHitRate: warm.config.minHitRate,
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
export function buttonStateOf(sessionID: string): WarmEffect<WarmButtonState, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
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
