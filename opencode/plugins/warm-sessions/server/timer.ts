import { Effect, Fiber } from "effect"
import { WarmCoreService, type SessionQueue, type WarmEffect } from "./core.ts"
import type { WarmSession } from "./session/state.ts"

let opSeq = 0
export const nextOpId = () => ++opSeq

export function setTimer(session: WarmSession, at: number): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    if (warm.draining || !warm.ownsSession(session)) return
    const queue = warm.queues.get(session.id)
    if (queue === undefined) return
    const id = nextOpId()
    const fiber = Effect.sleep(Math.max(0, at - Date.now())).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          warm.emit({ sessionId: session.id, at: Date.now(), type: "timer.fired", timerId: id }),
        ),
      ),
    )
    yield* clearTimer(queue)
    const forked = yield* fiber.pipe(Effect.forkDetach)
    queue.timer = { fiber: forked, id, at }
  })
}

export function clearTimer(queue: SessionQueue | undefined): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (queue?.timer !== undefined) yield* Fiber.interrupt(queue.timer.fiber)
    if (queue !== undefined) queue.timer = undefined
  })
}
