import { Plugin } from "@opencode/plugin/effect"
import { Cause, Effect, Scope, Stream } from "effect"
import { logInfo } from "./log.ts"
import { WarmRpc } from "./rpc.ts"
import {
  SUBSCRIBED_EVENT_TYPES,
  type BusEvent,
} from "./events.ts"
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
import { archiveSession, handleUnarchived, restore, unarchiveSession } from "./session/lifecycle.ts"
import { sid, type SessionInfo } from "./session/api.ts"
import { stripTitleMark } from "./session/title.ts"
import { buildSnapshot, buttonStateOf } from "./view.ts"
import { runDirect, runIntent } from "./intent.ts"
import {
  forgetFirstOutputCandidate,
  markFirstOutputCandidate,
  maybeAutoEnableOnFirstOutput,
  restoreFirstOutputCandidates,
} from "./first-output.ts"
import { handleEvent, notifyChanged } from "./handlers.ts"

function locatedSession(sessionID: string): WarmEffect<SessionInfo | undefined> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    return yield* warm.ctx.session.get({ sessionID: sid(sessionID) }).pipe(
      Effect.map((info) => (warm.sameLocation(info) ? info : undefined)),
      Effect.catchCause(() => Effect.succeed(undefined)),
    )
  })
}

/** OpenCode 事件入口：直通动作直接处理，其余按需翻译为内部事件入队。 */
function handleBusEvent(event: BusEvent): WarmEffect<void, unknown> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    const sessionID = event.data.sessionID
    switch (event.type) {
      case "session.created":
        markFirstOutputCandidate(warm, sessionID, event.data.parentID)
        return
      case "session.forked": {
        if (warm.sessions.has(sessionID)) return
        const info = yield* locatedSession(sessionID)
        if (info === undefined) return
        yield* stripTitleMark(sessionID, info)
        return
      }
      case "session.unarchived": {
        const info = yield* locatedSession(sessionID)
        if (info === undefined) return
        yield* handleUnarchived(sessionID)
        yield* notifyChanged(sessionID)
        return
      }
      case "session.step.first-token":
        yield* maybeAutoEnableOnFirstOutput(sessionID, event.data.assistantMessageID, event.created)
        return
      case "session.renamed":
        yield* warm.deliver(sessionID, event.created, "managed", { type: "title.changed" })
        return
      case "session.model.selected":
        yield* warm.deliver(sessionID, event.created, "managed", {
          type: "model.changed",
          ...(event.data.model === undefined ? {} : { model: event.data.model }),
        })
        return
      case "session.step.started":
        yield* warm.deliver(sessionID, event.data.started ?? event.created, "event", {
          type: "step.started",
          ...(event.data.model === undefined ? {} : { model: event.data.model }),
        })
        return
      case "session.step.streamed":
        yield* warm.deliver(sessionID, event.created, "event", { type: "step.streamed" })
        return
      case "session.step.ended":
        yield* warm.deliver(sessionID, event.created, "event", { type: "step.ended", usage: event.data.tokens })
        return
      case "session.step.failed":
        yield* warm.deliver(sessionID, event.created, "event", {
          type: "step.failed",
          ...(event.data.tokens === undefined ? {} : { usage: event.data.tokens }),
        })
        return
      case "session.compaction.started":
        yield* warm.deliver(sessionID, event.created, "event", { type: "compaction.started" })
        return
      case "session.archived":
        forgetFirstOutputCandidate(warm, sessionID)
        yield* warm.deliver(sessionID, event.created, "lifecycle", { type: "session.archived" })
        return
      case "session.deleted":
        forgetFirstOutputCandidate(warm, sessionID)
        yield* warm.deliver(sessionID, event.created, "lifecycle", { type: "session.deleted" })
        return
      case "session.moved":
        forgetFirstOutputCandidate(warm, sessionID)
        yield* warm.deliver(sessionID, event.created, "lifecycle", { type: "session.moved" })
        return
      default: {
        const exhaustive: never = event
        void exhaustive
        return
      }
    }
  })
}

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

  const failRpc = <E>(
    context: { error: (type: "failed", message: string, data: { message: string }) => E },
    error: unknown,
  ) => {
    const message = error instanceof Error ? error.message : String(error)
    return Effect.fail(context.error("failed", message, { message }))
  }

  const executeIntent = (sessionID: string, enable: boolean) => {
    forgetFirstOutputCandidate(warm, sessionID)
    return runIntent(sessionID, enable).pipe(Effect.provideService(WarmCoreService, warm))
  }
  const executeDirect = (effect: WarmEffect<void, unknown>) =>
    runDirect(effect).pipe(Effect.provideService(WarmCoreService, warm))

  const rpc = yield* warm.ctx.rpc
    .register(WarmRpc, {
      status: ({ sessionID }, context) =>
        buttonStateOf(sessionID).pipe(
          Effect.provideService(WarmCoreService, warm),
          Effect.catch((error) => failRpc(context, error)),
        ),
      snapshot: ({ sessionID }, context) =>
        buildSnapshot(sessionID).pipe(
          Effect.provideService(WarmCoreService, warm),
          Effect.catch((error) => failRpc(context, error)),
        ),
      enable: ({ sessionID }, context) =>
        executeIntent(sessionID, true).pipe(
          Effect.as({}),
          Effect.catch((error) => failRpc(context, error)),
        ),
      disable: ({ sessionID }, context) =>
        executeIntent(sessionID, false).pipe(
          Effect.as({}),
          Effect.catch((error) => failRpc(context, error)),
        ),
    })
    .pipe(Effect.orDie)
  warm.rpc = rpc
  const command = yield* warm.ctx.command.transform((editor) => {
    editor.add({
      name: "keep-warm",
      description: "为当前会话保温 prompt cache",
      execute: (input) => executeIntent(input.sessionID, true),
    })
    editor.add({
      name: "stop-warm",
      description: "停止当前会话的保温",
      execute: (input) => executeIntent(input.sessionID, false),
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
      Stream.runForEach((event) =>
        handleBusEvent(event as never).pipe(
          Effect.catchCause((cause) =>
            logInfo("event_failed", {
              type: event.type,
              sessionID: event.data.sessionID,
              error: String(Cause.squash(cause)),
            }),
          ),
        ),
      ),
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
  yield* restoreFirstOutputCandidates()

  yield* warm.flushPending()
}

export default Plugin.define({
  id: "warm-sessions",
  effect: setup,
})
