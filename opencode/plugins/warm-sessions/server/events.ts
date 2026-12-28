import type { Deferred } from "effect"
import type { TokenUsageInfo } from "./session/api.ts"
import type { ModelRef } from "./warmth.ts"

/** 需要等待结果的命令事件（不含 reply）。 */
export type IntentPayload = { type: "intent.enable" } | { type: "intent.disable" }

/** 命令结果通道：handler 结束（成功或失败）时结算命令的 Deferred。 */
type EventReply = Deferred.Deferred<void, unknown>

export type EventPayload =
  | { type: "intent.enable"; reply: EventReply }
  | { type: "intent.disable"; reply: EventReply }
  | { type: "session.archived" }
  | { type: "session.deleted" }
  | { type: "title.changed" }
  | { type: "model.changed"; model?: ModelRef }
  | { type: "session.moved" }
  | { type: "step.started"; model?: ModelRef }
  | { type: "step.streamed" }
  | { type: "step.ended"; usage: TokenUsageInfo }
  | { type: "step.failed"; usage?: TokenUsageInfo }
  | { type: "compaction.started" }
  | { type: "drain" }
  | { type: "timer.fired"; timerId: number }
  | { type: "ping.succeeded"; pingId: number; model?: ModelRef; usage: TokenUsageInfo; durationMs: number }
  | { type: "ping.failed"; pingId: number; model?: ModelRef; error?: string; durationMs: number }

export type EventType = EventPayload["type"]
export type EventOf<K extends EventType> = Extract<EventPayload, { type: K }> & EventMeta

type EventMeta = {
  id: string
  sessionId: string
  at: number
}

export type Event = EventMeta & EventPayload

/** 事件的路由字段：bind 时可整体绑定。 */
export type EventScope = {
  sessionId: string
  /** 事实发生时刻；缺省由 emit 补 Date.now() */
  at?: number
}

/** emit 的入参：还没生成 id 的事件草稿。 */
export type EventDraft = EventScope & EventPayload

/** 插件在 setup 中订阅的 OpenCode 事件类型。 */
export const SUBSCRIBED_EVENT_TYPES = [
  "session.created",
  "session.step.started",
  "session.step.first-token",
  "session.step.streamed",
  "session.step.ended",
  "session.step.failed",
  "session.compaction.started",
  "session.archived",
  "session.deleted",
  "session.moved",
  "session.renamed",
  "session.model.selected",
  "session.forked",
  "session.unarchived",
] as const

export type BusEventType = (typeof SUBSCRIBED_EVENT_TYPES)[number]

type BusEventData = { sessionID: string }

/** OpenCode 原始事件的形状（按 type 区分 data 字段）；不进入内部事件队列。 */
export type BusEvent =
  | { type: "session.created"; created: number; data: BusEventData & { parentID?: string | null } }
  | { type: "session.step.started"; created: number; data: BusEventData & { started?: number; model?: ModelRef } }
  | { type: "session.step.first-token"; created: number; data: BusEventData & { assistantMessageID: string } }
  | { type: "session.step.ended"; created: number; data: BusEventData & { tokens: TokenUsageInfo } }
  | { type: "session.step.failed"; created: number; data: BusEventData & { tokens?: TokenUsageInfo } }
  | { type: "session.model.selected"; created: number; data: BusEventData & { model?: ModelRef } }
  | {
      type: Exclude<
        BusEventType,
        | "session.created"
        | "session.step.started"
        | "session.step.first-token"
        | "session.step.ended"
        | "session.step.failed"
        | "session.model.selected"
      >
      created: number
      data: BusEventData
    }
