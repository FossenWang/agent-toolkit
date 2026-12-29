import type { Plugin } from "@opencode/plugin/effect"
import type { Effect } from "effect"

export type SessionInfo = Effect.Success<ReturnType<Plugin.Context["session"]["get"]>>
export type ContextMessage = Effect.Success<ReturnType<Plugin.Context["session"]["context"]>>[number]
export type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]
export type TokenUsageInfo = Effect.Success<ReturnType<Plugin.Context["session"]["generate"]>>["tokens"]

/** session API 用品牌 ID；内部事件里是普通 string。 */
export const sid = (sessionID: string): SessionID => sessionID as SessionID

export function isSessionMissing(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false
  const record = error as Record<string, unknown>
  return record._tag === "Session.NotFoundError" || record.name === "SessionNotFoundError"
}
