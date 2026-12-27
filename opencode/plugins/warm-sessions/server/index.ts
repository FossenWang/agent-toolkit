import { Plugin } from "@opencode/plugin/effect"
import { Cause, Effect, Scope, Stream } from "effect"
import { logInfo } from "./log.ts"
import { WarmRpc } from "./rpc.ts"
import { SUBSCRIBED_EVENT_TYPES, type IntentPayload } from "./events.ts"
import { WarmCore, WarmCoreService, type WarmEffect } from "./core.ts"
import {
  WarmPlugin,
  drain,
  olderInstances,
  registerInstance,
  runDrain,
  runTakeOver,
  takeOverInstances,
} from "./plugin.ts"
import { archiveSession, restore, unarchiveSession } from "./session/lifecycle.ts"
import { buildSnapshot, buttonStateOf } from "./view.ts"
import { runDirect, runIntent } from "./intent.ts"
import { dispatchBusEvent, handleEvent } from "./handlers.ts"

export const setup = (
  ctx: Plugin.Context,
  onInstance?: (warmPlugin: WarmPlugin) => void,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.gen(function* () {
    const queueScope = yield* Scope.fork(yield* Effect.scope)
    const warm = new WarmCore(ctx, queueScope, handleEvent)
    const warmPlugin = new WarmPlugin(warm)
    onInstance?.(warmPlugin)

    yield* Effect.gen(function* () {
      warmPlugin.drainEffect = yield* Effect.cached(runDrain(warmPlugin))
      warmPlugin.takeoverEffect = yield* Effect.cached(runTakeOver(warmPlugin))
      yield* Effect.addFinalizer(() => drain(warmPlugin))
      yield* activateFlow(warmPlugin)
    }).pipe(
      Effect.catchCause((cause) =>
        drain(warmPlugin).pipe(Effect.andThen(Effect.die(Cause.squash(cause)))),
      ),
      Effect.provideService(WarmCoreService, warm),
    )
  })

function* activateFlow(warmPlugin: WarmPlugin) {
  const warm = warmPlugin.core

  const executeIntent = (sessionID: string, payload: IntentPayload) =>
    runIntent(sessionID, payload).pipe(Effect.provideService(WarmCoreService, warm))
  const executeDirect = (effect: WarmEffect<void, unknown>) =>
    runDirect(effect).pipe(Effect.provideService(WarmCoreService, warm))

  const rpc = yield* warm.ctx.rpc
    .register(WarmRpc, {
      status: ({ sessionID }, context) =>
        buttonStateOf(sessionID).pipe(
          Effect.provideService(WarmCoreService, warm),
          Effect.catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            return Effect.fail(context.error("failed", message, { message }))
          }),
        ),
      snapshot: ({ sessionID }, context) =>
        buildSnapshot(sessionID).pipe(
          Effect.provideService(WarmCoreService, warm),
          Effect.catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            return Effect.fail(context.error("failed", message, { message }))
          }),
        ),
      enable: ({ sessionID }, context) =>
        runIntent(sessionID, { type: "intent.enable" }).pipe(
          Effect.provideService(WarmCoreService, warm),
          Effect.as({}),
          Effect.catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            return Effect.fail(context.error("failed", message, { message }))
          }),
        ),
      disable: ({ sessionID }, context) =>
        runIntent(sessionID, { type: "intent.disable" }).pipe(
          Effect.provideService(WarmCoreService, warm),
          Effect.as({}),
          Effect.catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            return Effect.fail(context.error("failed", message, { message }))
          }),
        ),
    })
    .pipe(Effect.orDie)
  warm.rpc = rpc
  const command = yield* warm.ctx.command.transform((editor) => {
    editor.add({
      name: "keep-warm",
      description: "为当前会话保温 prompt cache",
      execute: (input) => executeIntent(input.sessionID, { type: "intent.enable" }),
    })
    editor.add({
      name: "stop-warm",
      description: "停止当前会话的保温",
      execute: (input) => executeIntent(input.sessionID, { type: "intent.disable" }),
    })
    editor.add({
      name: "archive-warm",
      description: "归档当前会话并停止保温",
      execute: (input) => executeDirect(archiveSession(input.sessionID)),
    })
    editor.add({
      name: "unarchive-warm",
      description: "取消归档当前会话（不恢复保温）",
      execute: (input) => executeDirect(unarchiveSession(input.sessionID)),
    })
  })
  warmPlugin.commandDispose = command.dispose

  // setup 期间事件进入 pending；生命周期事件先确保有队列。
  const subscription = warm.ctx.event
    .subscribe({
      types: [...SUBSCRIBED_EVENT_TYPES],
    })
    .pipe(
      Stream.runForEach((event) => dispatchBusEvent(event as never)),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : logInfo("event_stream_failed", { error: String(Cause.squash(cause)) }),
      ),
    )
  warmPlugin.subscription = yield* Effect.forkScoped(subscription)

  warmPlugin.seq = yield* registerInstance(warmPlugin)

  yield* takeOverInstances(olderInstances(warmPlugin.directory, warm.ctx.location.workspaceID, warmPlugin.seq))

  yield* restore()

  yield* warm.flushPending()
}

export default Plugin.define({
  id: "warm-sessions",
  effect: setup,
})
