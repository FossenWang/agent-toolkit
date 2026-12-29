import { randomUUID } from "node:crypto"
import { Deferred, Effect, Fiber, type Scope } from "effect"
import { logInfo } from "./log.ts"
import type { WarmCore, WarmCoreService, WarmEffect } from "./core.ts"

/** 对外注册与生命周期：实例标识、命令/订阅句柄、交接与关闭。 */
export class WarmPlugin {
  readonly core: WarmCore
  id: string
  directory: string
  /** 实例目录里的登记顺序；只接管更旧的实例。 */
  seq = 0
  drainEffect?: Effect.Effect<void, never, WarmCoreService>
  takeoverEffect?: Effect.Effect<void, never, WarmCoreService>
  /** 命令 transform 的 dispose，drain 开始时先执行。 */
  commandDispose?: Effect.Effect<void>
  subscription?: Fiber.Fiber<void>

  constructor(core: WarmCore) {
    this.core = core
    this.id = randomUUID()
    this.directory = core.ctx.location.directory
  }
}

type InstanceRecord = {
  protocol: 1
  id: string
  directory: string
  workspaceID?: string
  seq: number
  stop: Deferred.Deferred<void>
  done: Deferred.Deferred<void>
}

type InstanceRegistry = {
  protocol: 1
  nextSeq: number
  records: Map<string, InstanceRecord>
}

const REGISTRY_KEY = Symbol.for("warm-sessions.instances")
const TAKEOVER_TIMEOUT_MS = 1_000

const isRegistry = (value: unknown): value is InstanceRegistry => {
  if (typeof value !== "object" || value === null) return false
  const record = value as Record<string, unknown>
  return record.protocol === 1 && typeof record.nextSeq === "number" && record.records instanceof Map
}

const registryOf = (): InstanceRegistry => {
  const global = globalThis as typeof globalThis & { [key: symbol]: unknown }
  const existing = global[REGISTRY_KEY]
  if (isRegistry(existing)) return existing
  const created: InstanceRegistry = { protocol: 1, nextSeq: 0, records: new Map() }
  global[REGISTRY_KEY] = created
  return created
}

/** 登记实例，返回登记顺序；旧实例收到 stop 后 drain，再通知 done。 */
export function registerInstance(warmPlugin: WarmPlugin): Effect.Effect<number, never, WarmCoreService | Scope.Scope> {
  return Effect.gen(function* () {
    const stop = yield* Deferred.make<void>()
    const done = yield* Deferred.make<void>()

    const registry = registryOf()
    const seq = ++registry.nextSeq
    const warm = warmPlugin.core
    registry.records.set(warmPlugin.id, {
      protocol: 1,
      id: warmPlugin.id,
      directory: warmPlugin.directory,
      workspaceID: warm.ctx.location.workspaceID,
      seq,
      stop,
      done,
    })

    yield* Deferred.await(stop).pipe(
      Effect.andThen(warmPlugin.takeoverEffect ?? Effect.void),
      Effect.andThen(Deferred.succeed(done, undefined)),
      Effect.forkScoped,
    )

    return seq
  })
}

function unregisterInstance(id: string): void {
  registryOf().records.delete(id)
}

/** 同 location、比我更旧的实例。 */
export function olderInstances(directory: string, workspaceID: string | undefined, seq: number): InstanceRecord[] {
  return [...registryOf().records.values()].filter(
    (record) =>
      record.protocol === 1 &&
      record.directory === directory &&
      record.workspaceID === workspaceID &&
      record.seq < seq,
  )
}

/** 先通知所有旧实例 stop，再统一等待 done；总上限 TAKEOVER_TIMEOUT_MS。 */
export function takeOverInstances(records: InstanceRecord[]): Effect.Effect<void> {
  if (records.length === 0) return Effect.void

  return Effect.forEach(
    records,
    (record) => Deferred.succeed(record.stop, undefined),
    { discard: true },
  ).pipe(
    Effect.andThen(
      Effect.forEach(records, (record) => Deferred.await(record.done), { discard: true }),
    ),
    Effect.timeoutOption(TAKEOVER_TIMEOUT_MS),
    Effect.asVoid,
  )
}

export function runTakeOver(warmPlugin: WarmPlugin): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = warmPlugin.core
    warm.beginDrain()
    yield* Effect.forEach([...warm.queues.values()], (queue) => warm.clearTimer(queue), { discard: true })
    yield* logInfo("takeover", { sessions: warm.sessions.size })
    yield* drain(warmPlugin)
  })
}

/** 唯一的关闭入口：停命令/订阅/timer，等队列和在途工作自然排空，再注销。 */
export function runDrain(warmPlugin: WarmPlugin): WarmEffect<void> {
  return Effect.gen(function* () {
    const warm = warmPlugin.core
    warm.beginDrain()
    const dispose = warmPlugin.commandDispose
    warmPlugin.commandDispose = undefined
    if (dispose !== undefined) yield* dispose.pipe(Effect.catchCause(() => Effect.void))
    const rpc = warm.rpc
    warm.rpc = undefined
    if (rpc !== undefined) yield* rpc.dispose.pipe(Effect.catchCause(() => Effect.void))
    if (warmPlugin.subscription !== undefined) yield* Fiber.interrupt(warmPlugin.subscription)
    for (const queue of warm.queues.values()) yield* warm.clearTimer(queue)

    yield* warm.drainQueues()

    warm.finishDrain()
    unregisterInstance(warmPlugin.id)
    yield* logInfo("drain_done")
  })
}

export function drain(warmPlugin: WarmPlugin): WarmEffect<void> {
  return Effect.gen(function* () {
    return yield* (warmPlugin.drainEffect ?? Effect.void)
  })
}
