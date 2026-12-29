import { Cause, Context, Effect, Fiber, Queue, Semaphore, type Scope } from "effect"
import { readConfig, type IntervalSource, type WarmConfig, type WarmSettings } from "./config.ts"
import type { Plugin } from "@opencode/plugin/effect"
import type { RpcRegistration } from "@opencode/plugin/effect/rpc"
import type { Event, EventDraft, EventPayload, EventScope } from "./events.ts"
import type { WarmRpc } from "./rpc.ts"
import type { SessionInfo } from "./session/api.ts"
import type { WarmSession } from "./session/state.ts"
import type { ModelRef } from "./warmth.ts"

export type SessionQueue = {
  id: string
  events: Queue.Queue<Event, Cause.Done>
  worker: Fiber.Fiber<void>
  timer?: { fiber: Fiber.Fiber<void>; id: number; at: number }
  /** 最近一次 ping；已结束的 fiber 也留着，pollUnsafe 判断是否在跑。 */
  ping: Fiber.Fiber<void>
  /** 当前有效 ping 结果的身份；失效后清空。 */
  pingId?: number
}

/** 底层共享运行态：会话表、每会话队列、事件入口、配置与上下文。 */
export class WarmCore {
  readonly ctx: Plugin.Context
  readonly config: WarmConfig
  sessions = new Map<string, WarmSession>()
  /** sessionID -> 队列；队列由本实例持有，生命周期独立于 WarmSession。 */
  queues = new Map<string, SessionQueue>()
  /** setup 期间的事件，restore 后统一入队；undefined 表示 setup 已完成。 */
  pending?: Event[] = []
  /** 新建且尚未消费的首次请求候选；仅内存热路径加速，不作为事实来源。 */
  firstOutputCandidates = new Set<string>()
  /** 已在 drain：停止接收新命令/事件，等在途工作。 */
  private drainingState = false
  private opSeq = 0
  private queueLock = Semaphore.makeUnsafe(1)
  /** 队列 worker 的宿主 scope；worker 在队列结束后自行退出。 */
  readonly queueScope: Scope.Scope
  /** 队列事件分发；由 setup 注入，core 不依赖 handler 聚合。 */
  dispatch: (event: Event) => WarmEffect<void>
  /** warm-sessions RPC 注册句柄；用于推送 changed 事件。 */
  rpc?: RpcRegistration<typeof WarmRpc>
  /** 已完成的占位 ping fiber；创建核心时生成，不依赖模块加载。 */
  readonly idlePing: Fiber.Fiber<void>

  constructor(ctx: Plugin.Context, queueScope: Scope.Scope, dispatch: (event: Event) => WarmEffect<void>) {
    this.ctx = ctx
    this.config = readConfig(ctx.options)
    this.queueScope = queueScope
    this.dispatch = dispatch
    this.idlePing = Effect.runSync(Effect.forkDetach(Effect.void, { startImmediately: true }))
  }

  get draining(): boolean {
    return this.drainingState
  }

  sameLocation(info: SessionInfo): boolean {
    return (
      info.location.directory === this.ctx.location.directory &&
      info.location.workspaceID === this.ctx.location.workspaceID
    )
  }

  ownsSession(session: WarmSession): boolean {
    return this.sessions.get(session.id) === session
  }

  /** 全局配置 + model 覆盖；只查插件 options，不依赖模型列表。 */
  resolveWindow(model: ModelRef | undefined): WarmSettings {
    const local = model === undefined ? undefined : this.config.models[`${model.providerID}/${model.id}`]
    const allow = local?.allow ?? this.config.allow
    const warmOnFirstOutput = local?.warmOnFirstOutput ?? this.config.warmOnFirstOutput
    const intervalMs = local?.intervalMs ?? this.config.intervalMs
    const durationMs = local?.durationMs ?? this.config.durationMs
    const intervalSource: IntervalSource = local?.intervalMs === undefined ? "global" : "model"
    return { allow, warmOnFirstOutput, intervalMs, durationMs, intervalSource }
  }

  /** 幂等创建会话队列；不看 `sessions`，没有 WarmSession 也能接收事件。drain 后拒绝新建。 */
  ensureQueue(sessionId: string): WarmEffect<SessionQueue, Error> {
    const warm = this
    return warm.queueLock.withPermits(1)(
      Effect.gen(function* () {
        const existing = warm.queues.get(sessionId)
        if (existing !== undefined) return existing
        if (warm.draining) return yield* Effect.fail(new Error("实例已关闭"))

        const events = yield* Queue.unbounded<Event, Cause.Done>()
        const queue: SessionQueue = { id: sessionId, events, worker: undefined as never, ping: warm.idlePing, pingId: undefined }
        queue.worker = yield* runQueueWorker(queue).pipe(Effect.forkIn(warm.queueScope))
        warm.queues.set(sessionId, queue)
        return queue
      }),
    )
  }

  /** 生产者唯一入口：补齐 at / id，按需入队。 */
  emit(draft: EventDraft): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      const at = draft.at ?? Date.now()
      const event = {
        ...draft,
        at,
        id: `${draft.type}:${draft.sessionId}:${at}`,
      } as Event

      if (warm.pending !== undefined) {
        warm.pending.push(event)
        return
      }

      yield* warm.enqueue(event)
    })
  }

  /** setup 结束：把 pending 一次性入队。 */
  flushPending(): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      const pending = warm.pending?.splice(0) ?? []
      warm.pending = undefined
      if (warm.draining) return

      yield* Effect.forEach(pending, (event) => warm.enqueue(event), { discard: true })
    })
  }

  /** 按需绑定路由字段，后续只传 payload；at 缺省时由 emit 补 Date.now()。 */
  bind(scope: EventScope): (payload: EventPayload) => WarmEffect<void> {
    return (payload) => this.emit({ ...scope, ...payload })
  }

  /** 进入关闭/接管状态：停止接收新命令与新队列。 */
  beginDrain(): void {
    this.drainingState = true
  }

  /** 队列已排空后的收尾：清空会话表与 setup 缓冲。 */
  finishDrain(): void {
    this.sessions.clear()
    this.firstOutputCandidates.clear()
    this.pending = undefined
  }

  /** 唤醒空队列并等待所有 worker 排空；用于 takeover 和 cleanup。 */
  drainQueues(): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      warm.beginDrain()
      yield* warm.signalQueues()

      while (warm.queues.size > 0) {
        yield* Effect.forEach(
          [...warm.queues.values()],
          (queue) => Fiber.await(queue.worker),
          { discard: true },
        )
        for (const queue of [...warm.queues.values()]) {
          if (queue.worker.pollUnsafe() !== undefined) warm.endQueue(queue)
        }
        if (warm.queues.size > 0) yield* warm.signalQueues()
      }
    })
  }

  /** 唤醒所有队列 worker：drain 时即使队列为空也要让 worker 走到退出判断。 */
  signalQueues(): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      yield* Effect.forEach(
        [...warm.queues.values()],
        (queue) =>
          Effect.sync(() => {
            const at = Date.now()
            Queue.offerUnsafe(queue.events, {
              type: "drain",
              sessionId: queue.id,
              at,
              id: `drain:${queue.id}:${at}`,
            } as Event)
          }),
        { discard: true },
      )
    })
  }

  enqueue(event: Event): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      const queue = warm.queues.get(event.sessionId)
      if (queue === undefined) return

      yield* Queue.offer(queue.events, event)
    })
  }

  /** 按原 dispatchBusEvent 的准入模式投递内部事件。 */
  deliver(
    sessionID: string,
    at: number,
    mode: "managed" | "event" | "lifecycle",
    payload: EventPayload,
  ): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      if (mode === "managed" && !warm.sessions.has(sessionID)) return
      if (mode === "event" && warm.pending === undefined && !warm.sessions.has(sessionID)) return
      if (mode === "lifecycle") {
        if (warm.draining) return
        const queue = yield* warm.ensureQueue(sessionID).pipe(
          Effect.catchCause(() => Effect.succeed(undefined)),
        )
        if (queue === undefined) return
      }
      yield* warm.emit({ sessionId: sessionID, at, ...payload })
    })
  }

  nextOpId(): number {
    return ++this.opSeq
  }

  /** 给会话队列挂一次性 timer；到点向队列 emit timer.fired。 */
  setTimer(session: WarmSession, at: number): WarmEffect<void> {
    const warm = this
    return Effect.gen(function* () {
      if (warm.draining || !warm.ownsSession(session)) return
      const queue = warm.queues.get(session.id)
      if (queue === undefined) return
      const id = warm.nextOpId()
      const fiber = Effect.sleep(Math.max(0, at - Date.now())).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            warm.emit({ sessionId: session.id, at: Date.now(), type: "timer.fired", timerId: id }),
          ),
        ),
      )
      yield* warm.clearTimer(queue)
      if (warm.draining || !warm.ownsSession(session)) return
      const forked = yield* fiber.pipe(Effect.forkIn(warm.queueScope))
      queue.timer = { fiber: forked, id, at }
    })
  }

  clearTimer(queue: SessionQueue | undefined): Effect.Effect<void> {
    return Effect.gen(function* () {
      if (queue?.timer !== undefined) yield* Fiber.interrupt(queue.timer.fiber)
      if (queue !== undefined) queue.timer = undefined
    })
  }

  endQueue(queue: SessionQueue): void {
    if (this.queues.get(queue.id) !== queue) return
    this.queues.delete(queue.id)
    Queue.endUnsafe(queue.events)
  }
}

/** 插件实例依赖：handler、timer、ping 和命令共享同一个核心。 */
export class WarmCoreService extends Context.Service<WarmCoreService, WarmCore>()(
  "agent-toolkit/warm-sessions/WarmCore",
) {}

export type WarmEffect<A, E = never> = Effect.Effect<A, E, WarmCoreService>

function runQueueWorker(queue: SessionQueue): WarmEffect<void> {
  const loop = Effect.gen(function* () {
    const warm = yield* WarmCoreService
    while (true) {
      // 只有队列正常 end 才返回；fiber 中断继续向上抛。
      const event = yield* Queue.take(queue.events).pipe(
        Effect.catchIf(Cause.isDone, () => Effect.succeed(undefined)),
      )
      if (event === undefined) return

      yield* warm.dispatch(event)

      const idle = Queue.sizeUnsafe(queue.events) === 0 && queue.ping.pollUnsafe() !== undefined
      if (idle && (warm.draining || !warm.sessions.has(event.sessionId))) {
        warm.endQueue(queue)
        return
      }
    }
  })

  return Effect.gen(function* () {
    const warm = yield* WarmCoreService
    yield* Effect.ensuring(
      loop,
      Effect.sync(() => warm.endQueue(queue)),
    )
  })
}
