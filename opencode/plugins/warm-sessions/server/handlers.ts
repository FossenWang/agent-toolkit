import { Cause, Effect } from "effect"
import { logInfo } from "./log.ts"
import { WarmCoreService, type WarmEffect } from "./core.ts"
import { onIntentDisable, onIntentEnable } from "./intent.ts"
import { onPingFailed, onPingSucceeded, onTimerFired } from "./ping.ts"
import {
  onCompactionStarted,
  onStepEnded,
  onStepFailed,
  onStepStarted,
  onStepStreamed,
} from "./request.ts"
import {
  handleUnarchived,
  onArchived,
  onDeleted,
  onModelChanged,
  onMoved,
  onSessionCreated,
} from "./session/lifecycle.ts"
import { onTitleChanged, stripTitleMark } from "./session/title.ts"
import { buttonStateOf } from "./view.ts"
import { planBusEvent, type BusEvent, type Event, type EventOf, type EventType } from "./events.ts"
import type { ButtonState as WarmButtonState } from "./rpc.ts"

/** 事件 handler 类型；WarmCoreService 由插件边界注入，不在函数间透传。 */
type Handler<E> = (event: E) => Effect.Effect<void, unknown, WarmCoreService>

type HandlerTable = { [K in EventType]: Handler<EventOf<K>> }

const NOTIFY_EVENTS: Record<EventType, boolean> = {
  "intent.enable": true,
  "intent.disable": true,
  "session.created": false,
  "session.archived": true,
  "session.deleted": true,
  "session.moved": true,
  "title.changed": false,
  "model.changed": true,
  "step.started": true,
  "step.streamed": true,
  "step.ended": true,
  "step.failed": true,
  "compaction.started": true,
  "drain": false,
  "timer.fired": true,
  "ping.succeeded": true,
  "ping.failed": true,
}

export function handleEvent(event: Event): WarmEffect<void> {
  const handler = handlers[event.type] as Handler<Event>
  const handled = Effect.suspend(() => handler(event)).pipe(
    Effect.catchCause((cause) =>
      logInfo("handler_failed", {
        id: event.id,
        type: event.type,
        error: String(Cause.squash(cause)),
      }),
    ),
    Effect.annotateLogs({ sessionID: event.sessionId }),
  )
  return NOTIFY_EVENTS[event.type]
    ? handled.pipe(Effect.andThen(notifyChanged(event.sessionId)))
    : handled
}

const handlers: HandlerTable = {
  "intent.enable": onIntentEnable,
  "intent.disable": onIntentDisable,
  "session.created": onSessionCreated,
  "session.archived": onArchived,
  "session.deleted": onDeleted,
  "session.moved": onMoved,
  "title.changed": onTitleChanged,
  "model.changed": onModelChanged,
  "step.started": onStepStarted,
  "step.streamed": onStepStreamed,
  "drain": () => Effect.void,
  "step.ended": onStepEnded,
  "step.failed": onStepFailed,
  "compaction.started": onCompactionStarted,
  "timer.fired": onTimerFired,
  "ping.succeeded": onPingSucceeded,
  "ping.failed": onPingFailed,
}

/** 推送保温按钮需要的轻量状态；完整 snapshot 只在面板打开时拉取。 */
function notifyChanged(sessionID: string): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const rpc = warm.rpc
    if (rpc === undefined) return
    const button = yield* buttonStateOf(sessionID).pipe(
      Effect.catchCause(() => Effect.succeed<WarmButtonState>({ sessionID, phase: "off" })),
    )
    yield* rpc.events.emit("changed", button).pipe(
      Effect.catchCause((cause) =>
        logInfo("rpc_emit_failed", { sessionID, error: String(Cause.squash(cause)) }),
      ),
    )
  })
}

/** 执行 bus 事件适配后的动作；事件类型不再由这里判断。 */
export function dispatchBusEvent(event: BusEvent): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const plan = planBusEvent(event)
    switch (plan.kind) {
      case "ignore":
        return
      case "forked":
        if (!warm.sessions.has(plan.sessionID)) yield* stripTitleMark(plan.sessionID)
        return
      case "unarchived":
        yield* handleUnarchived(plan.sessionID)
        yield* notifyChanged(plan.sessionID)
        return
      case "emit": {
        const scope = { sessionId: plan.sessionID, at: plan.at }
        if (plan.mode === "managed" && !warm.sessions.has(plan.sessionID)) return
        if (plan.mode === "event" && warm.pending === undefined && !warm.sessions.has(plan.sessionID)) return
        if (plan.mode === "lifecycle") {
          if (warm.draining) return
          const queue = yield* warm.ensureQueue(plan.sessionID).pipe(
            Effect.catchCause(() => Effect.succeed(undefined)),
          )
          if (queue === undefined) return
        }
        yield* warm.emit({ ...scope, ...plan.payload })
        return
      }
      default: {
        const exhaustive: never = plan
        void exhaustive
        return
      }
    }
  })
}
