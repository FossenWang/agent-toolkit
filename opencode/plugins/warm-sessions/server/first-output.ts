import { Cause, Effect } from "effect"
import type { WarmCore } from "./core.ts"
import { WarmCoreService, type WarmEffect } from "./core.ts"
import { runIntent } from "./intent.ts"
import { logInfo } from "./log.ts"
import { sid, type ContextMessage, type SessionInfo } from "./session/api.ts"
import { readStored } from "./session/store.ts"
import { modelFieldsOf } from "./warmth.ts"

/** session.created 时登记首次输出候选；子会话不登记。 */
export function markFirstOutputCandidate(
  warm: WarmCore,
  sessionID: string,
  parentID: string | null | undefined,
): void {
  if (parentID == null) warm.firstOutputCandidates.add(sessionID)
}

/** 统一移除首次输出候选：归档、删除、移出 location、手动开停。 */
export function forgetFirstOutputCandidate(warm: WarmCore, sessionID: string): void {
  warm.firstOutputCandidates.delete(sessionID)
}

function isFirstOutputCandidate(warm: WarmCore, info: SessionInfo): boolean {
  return (
    !warm.sessions.has(info.id) &&
    info.parentID == null &&
    info.fork == null &&
    info.time.archived == null &&
    info.time.idle == null &&
    info.outcome == null &&
    warm.sameLocation(info)
  )
}

/** 启动时用 session.list 恢复候选：只按既有会话状态轻量预筛，历史在首次输出时确认。 */
export function restoreFirstOutputCandidates(): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    type ListCursor = NonNullable<Effect.Success<ReturnType<typeof warm.ctx.session.list>>["cursor"]["next"]>
    let cursor: ListCursor | undefined
    do {
      const page = yield* warm.ctx.session.list({
        directory: warm.ctx.location.directory,
        parentID: null,
        archived: false,
        limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      })
      for (const info of page.data) {
        if (isFirstOutputCandidate(warm, info)) warm.firstOutputCandidates.add(info.id)
      }
      cursor = page.cursor.next
    } while (cursor !== undefined)
  }).pipe(
    Effect.catchCause((cause) =>
      logInfo("restore_first_output_candidates_failed", { error: String(Cause.squash(cause)) }),
    ),
  )
}

function hasPriorHistory(messages: readonly ContextMessage[], assistantMessageID: string): boolean {
  return messages.some(
    (message) =>
      (message.type === "assistant" && message.id !== assistantMessageID) ||
      message.type === "compaction" ||
      message.type === "idle",
  )
}

/** 首次模型输出时自动开启保温：等同于此刻替用户执行一次 `/keep-warm`。 */
export function maybeAutoEnableOnFirstOutput(
  sessionID: string,
  assistantMessageID: string,
  at: number,
): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    if (!warm.firstOutputCandidates.delete(sessionID)) return
    if (warm.draining || warm.sessions.has(sessionID)) return
    const skipAutoEnable = yield* readStored(sessionID).pipe(
      Effect.map((stored) => stored !== undefined),
      Effect.catchCause((cause) =>
        logInfo("auto_enable_record_read_failed", {
          sessionID,
          error: String(Cause.squash(cause)),
        }).pipe(Effect.as(true)),
      ),
    )
    if (skipAutoEnable) return

    const info = yield* warm.ctx.session.get({ sessionID: sid(sessionID) })
    if (info.parentID || info.fork || !warm.sameLocation(info) || info.time.archived != null) return

    const settings = warm.resolveWindow(info.model)
    if (!settings.allow || !settings.warmOnFirstOutput) return

    const messages = yield* warm.ctx.session.context({ sessionID: sid(sessionID) })
    if (hasPriorHistory(messages, assistantMessageID)) return

    yield* runIntent(sessionID, true)
    yield* logInfo("auto_enable", { ...modelFieldsOf(info.model), at })
  }).pipe(
    Effect.catchCause((cause) =>
      logInfo("auto_enable_failed", {
        sessionID,
        error: String(Cause.squash(cause)),
      }),
    ),
  )
}
