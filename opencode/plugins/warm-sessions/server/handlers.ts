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
  onArchived,
  onDeleted,
  onModelChanged,
  onMoved,
} from "./session/lifecycle.ts"
import { onTitleChanged } from "./session/title.ts"
import { buttonStateOf } from "./view.ts"
import type { Event, EventOf, EventType } from "./events.ts"
import type { ButtonState as WarmButtonState } from "./rpc.ts"

/** 事件 handler 类型；WarmCoreService 由插件边界注入，不在函数间透传。 */
type Handler<E> = (event: E) => Effect.Effect<void, unknown, WarmCoreService>

type HandlerTable = { [K in EventType]: Handler<EventOf<K>> }

const NOTIFY_EVENTS: Record<EventType, boolean> = {
  "intent.enable": true,
  "intent.disable": true,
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
    Effect.andThen(NOTIFY_EVENTS[event.type] ? notifyChanged(event.sessionId) : Effect.void),
  )
  return handled.pipe(
    Effect.catchCause((cause) =>
      logInfo("handler_failed", {
        id: event.id,
        type: event.type,
        error: String(Cause.squash(cause)),
      }),
    ),
    Effect.annotateLogs({ sessionID: event.sessionId }),
  )
}

const handlers: HandlerTable = {
  "intent.enable": onIntentEnable,
  "intent.disable": onIntentDisable,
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
export function notifyChanged(sessionID: string): WarmEffect<void> {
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
