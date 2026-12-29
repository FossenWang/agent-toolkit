import { Effect, Schema } from "effect"
import {
  isStoredState,
  snapshotOf,
  type SessionState,
  type StoredState,
  type WarmSession,
} from "./state.ts"
import { WarmCoreService, type WarmEffect } from "../core.ts"
import type { WarmSettings } from "../config.ts"

export const SESSION_PREFIX = "session:"
export const SCAN_LIMIT = 100

export const keyOf = (sessionID: string) => `${SESSION_PREFIX}${sessionID}`

export const readStored = (sessionID: string): WarmEffect<StoredState | undefined> =>
  Effect.gen(function* () {
    const warm = yield* WarmCoreService
    return yield* warm.ctx.storage.get(keyOf(sessionID)).pipe(
      Effect.map((value) => (isStoredState(value) ? value : undefined)),
    )
  })

/** 仅用于展示容错；调用方需要区分缺失与失败时直接用 readStored 处理错误。 */
export const readStoredSafe = (sessionID: string): WarmEffect<StoredState | undefined> =>
  readStored(sessionID).pipe(Effect.catchCause(() => Effect.succeed(undefined)))

export const writeStored = (sessionID: string, stored: StoredState): WarmEffect<void, unknown> =>
  Effect.gen(function* () {
    const warm = yield* WarmCoreService
    return yield* warm.ctx.storage.set(keyOf(sessionID), stored as Schema.Json)
  })

/** 唯一的会话创建入口：会话出现时保证队列已存在。 */
export function createSession(
  sessionID: string,
  state: SessionState,
  settings: WarmSettings,
): WarmEffect<WarmSession, Error> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const session: WarmSession = {
      id: sessionID,
      state,
      settings,
    }
    yield* warm.ensureQueue(sessionID)
    warm.sessions.set(sessionID, session)
    return session
  })
}

/** 唯一的会话销毁入口：撤销所有权；队列里的内部事件仍由 worker 处理完。 */
export function closeSession(session: WarmSession): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const queue = warm.queues.get(session.id)
    if (queue !== undefined) queue.pingId = undefined
    yield* warm.clearTimer(queue)
    if (warm.sessions.get(session.id) === session) warm.sessions.delete(session.id)
  })
}

export function persist(session: WarmSession): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    return yield* warm.ctx.storage.set(keyOf(session.id), snapshotOf(session.state) as Schema.Json)
  })
}
