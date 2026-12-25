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
  | { type: "session.created" }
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

/** 插件在 setup 中订阅的 OpenCode bus 事件类型。 */
export const SUBSCRIBED_EVENT_TYPES = [
  "session.step.started",
  "session.step.streamed",
  "session.step.ended",
  "session.step.failed",
  "session.compaction.started",
  "session.created",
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

/** OpenCode bus 事件的原始形状（按 type 区分 data 字段）。 */
export type BusEvent =
  | { type: "session.step.started"; created: number; data: BusEventData & { started?: number; model?: ModelRef } }
  | { type: "session.step.ended"; created: number; data: BusEventData & { tokens: TokenUsageInfo } }
  | { type: "session.step.failed"; created: number; data: BusEventData & { tokens?: TokenUsageInfo } }
  | { type: "session.model.selected"; created: number; data: BusEventData & { model?: ModelRef } }
  | {
      type: Exclude<BusEventType, "session.step.started" | "session.step.ended" | "session.step.failed" | "session.model.selected">
      created: number
      data: BusEventData
    }

/** bus 事件适配后的动作；所有事件分支与 payload 组装都集中在这里。 */
export type BusEventPlan =
  | { kind: "ignore" }
  | { kind: "forked"; sessionID: string }
  | { kind: "unarchived"; sessionID: string }
  | {
      kind: "emit"
      sessionID: string
      at: number
      mode: "managed" | "event" | "lifecycle"
      payload: EventPayload
    }

/** 把 OpenCode bus 事件映射为内部动作；穷尽 switch 保证订阅列表与适配同步。 */
export function planBusEvent(event: BusEvent): BusEventPlan {
  const sessionID = event.data.sessionID
  switch (event.type) {
    case "session.forked":
      return { kind: "forked", sessionID }
    case "session.unarchived":
      return { kind: "unarchived", sessionID }
    case "session.renamed":
      return { kind: "emit", sessionID, at: event.created, mode: "managed", payload: { type: "title.changed" } }
    case "session.model.selected":
      return {
        kind: "emit",
        sessionID,
        at: event.created,
        mode: "managed",
        payload: {
          type: "model.changed",
          ...(event.data.model === undefined ? {} : { model: event.data.model }),
        },
      }
    case "session.step.started":
      return {
        kind: "emit",
        sessionID,
        at: event.data.started ?? event.created,
        mode: "event",
        payload: {
          type: "step.started",
          ...(event.data.model === undefined ? {} : { model: event.data.model }),
        },
      }
    case "session.step.ended":
      return {
        kind: "emit",
        sessionID,
        at: event.created,
        mode: "event",
        payload: { type: "step.ended", usage: event.data.tokens },
      }
    case "session.step.failed":
      return {
        kind: "emit",
        sessionID,
        at: event.created,
        mode: "event",
        payload: {
          type: "step.failed",
          ...(event.data.tokens === undefined ? {} : { usage: event.data.tokens }),
        },
      }
    case "session.step.streamed":
      return { kind: "emit", sessionID, at: event.created, mode: "event", payload: { type: "step.streamed" } }
    case "session.compaction.started":
      return { kind: "emit", sessionID, at: event.created, mode: "event", payload: { type: "compaction.started" } }
    case "session.created":
      return { kind: "emit", sessionID, at: event.created, mode: "lifecycle", payload: { type: "session.created" } }
    case "session.archived":
      return { kind: "emit", sessionID, at: event.created, mode: "lifecycle", payload: { type: "session.archived" } }
    case "session.deleted":
      return { kind: "emit", sessionID, at: event.created, mode: "lifecycle", payload: { type: "session.deleted" } }
    case "session.moved":
      return { kind: "emit", sessionID, at: event.created, mode: "lifecycle", payload: { type: "session.moved" } }
    default: {
      const exhaustive: never = event
      void exhaustive
      return { kind: "ignore" }
    }
  }
}
