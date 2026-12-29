import { Cause, DateTime, Effect } from "effect"
import { sid, type SessionInfo } from "./api.ts"
import { WarmCoreService, type WarmEffect } from "../core.ts"
import { logInfo } from "../log.ts"
import type { EventOf } from "../events.ts"
import type { SessionState, TitleMark, WarmSession } from "./state.ts"

const WARM_MARK: TitleMark = "🌞"
const STOP_MARK: TitleMark = "💤"
const MARKS = /^(?:🌞|💤)\s*/

/** 标题标记只由现有状态推导，不保存额外状态。 */
const markOf = (state: SessionState): TitleMark | undefined =>
  !state.enabled ? undefined : state.stopped ? STOP_MARK : WARM_MARK

const markIn = (title: string): TitleMark | undefined => {
  const found = title.match(MARKS)?.[0].trim()
  return found === WARM_MARK || found === STOP_MARK ? found : undefined
}

/** 与上游 session-title-fallback 同规则：未命名或精确的 timestamp fallback 阶段不主动写标题。 */
function isUntitled(info: { title?: string; parentID?: string; time: { created: unknown } }): boolean {
  if (info.title === undefined) return true
  const created = DateTime.toEpochMillis(info.time.created as never)
  const fallback = `${info.parentID ? "Child" : "New"} session - ${new Date(created).toISOString()}`
  return info.title === fallback
}

/** 标题同步：期望值 vs 实际值，标记未变且非 force 时零 I/O；失败只记日志。 */
export function syncTitle(session: WarmSession, force = false): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    if (!warm.ownsSession(session)) return

    const mark = markOf(session.state)
    if (!force && mark === session.appliedMark) return

    const current = yield* warm.ctx.session.get({ sessionID: sid(session.id) }).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
    if (current === undefined) return
    if (isUntitled(current)) return

    const title = current.title ?? ""
    if (markIn(title) === mark) {
      session.appliedMark = mark
      return
    }

    const base = title.replace(MARKS, "").trim()
    const desired = mark ? `${mark}${base ? ` ${base}` : ""}` : base
    yield* warm.ctx.session.update({ sessionID: sid(session.id), title: desired }).pipe(
      Effect.tap(() => Effect.sync(() => (session.appliedMark = mark))),
      Effect.catchCause(() => Effect.void),
    )
  })
}

/** 剥离未管理会话标题上的插件标记；失败只记日志。 */
export function stripTitleMark(sessionID: string, current?: SessionInfo): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const info = current ?? (yield* warm.ctx.session.get({ sessionID: sid(sessionID) }))
    if (isUntitled(info)) return

    const title = info.title ?? ""
    if (markIn(title) === undefined) return
    const desired = title.replace(MARKS, "").trim()
    yield* warm.ctx.session.update({ sessionID: sid(sessionID), title: desired })
  }).pipe(
    Effect.catchCause((cause) =>
      logInfo("strip_title_failed", { sessionID, error: String(Cause.squash(cause)) }),
    ),
  )
}

export function onTitleChanged(event: EventOf<"title.changed">): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const session = warm.sessions.get(event.sessionId)
    if (session === undefined) return
    yield* syncTitle(session, true)
  })
}
