import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Cause, DateTime, Effect, Exit, Logger, Queue, References, Scope, Stream } from "effect"
import { setup } from "../../opencode/plugins/warm-sessions/server/index.ts"
import type { WarmPlugin } from "../../opencode/plugins/warm-sessions/server/plugin.ts"
import type { ButtonState, Snapshot } from "../../opencode/plugins/warm-sessions/server/rpc.ts"

export type Ctx = Parameters<typeof setup>[0]

export type Usage = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

export type FakeOptions = {
  messages?: any[]
  usage?: Usage
  title?: string | null
  allow?: boolean
  warmOnFirstOutput?: boolean
  interval?: string
  duration?: string
  minHitRate?: number
  getThrows?: boolean
  generateThrows?: boolean
  parentID?: string
  archived?: number
  /** 插件实例自己的 location。 */
  location?: string
  /** session.get 返回的 session 所在 location；默认与插件相同。 */
  sessionLocation?: string
  /** 让 session.get 抛出指定错误（用于区分 404 与其它故障）。 */
  getError?: unknown
  busy?: number
  fork?: unknown
  sessions?: any[]
  initial?: Record<string, unknown>
  getDelayMs?: number
  generateDelayMs?: number
  titleUpdateError?: unknown
  model?: { providerID: string; id: string; variant?: string }
  models?: Record<string, unknown>
  storage?: FakeStorage
}

export type QueuedEvent = {
  id: string
  type: string
  data: Record<string, any>
}

export type FakeStorage = {
  get: (key: string) => Effect.Effect<unknown, unknown>
  set: (key: string, value: unknown) => Effect.Effect<void, unknown>
  remove: (key: string) => Effect.Effect<void, unknown>
  scan: (options: {
    prefix: string
    limit?: number
    after?: string
  }) => Effect.Effect<{ entries: { key: string; value: unknown }[]; next?: string }, unknown>
}

/** 测试期捕获插件日志；setup 及其 fork 出来的 fiber 共用同一 logger。 */
const memoryStorage = (initial: Record<string, unknown> = {}): FakeStorage => {
  const map = new Map<string, unknown>(Object.entries(initial))
  return {
    get: (key: string) => Effect.sync(() => map.get(key)),
    set: (key: string, value: unknown) =>
      Effect.sync(() => {
        map.set(key, value)
      }),
    remove: (key: string) =>
      Effect.sync(() => {
        map.delete(key)
      }),
    scan: ({
      prefix,
      limit = 100,
      after,
    }: {
      prefix: string
      limit?: number
      after?: string
    }) =>
      Effect.sync(() => {
        const rows = [...map.entries()]
          .filter(([key]) => key.startsWith(prefix) && (after === undefined || key > after))
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(0, limit)
          .map(([key, value]) => ({ key, value }))
        return {
          entries: rows,
          ...(rows.length === limit && rows.length > 0 ? { next: rows[rows.length - 1]!.key } : {}),
        }
      }),
  }
}

export const createStorage = (initial: Record<string, unknown> = {}) => memoryStorage(initial)

export const createFake = async (options: FakeOptions = {}) => {
  const storage = options.storage ?? memoryStorage(options.initial)
  const dataHome = await fs.mkdtemp(path.join(os.tmpdir(), "warm-sessions-test-"))
  const previousDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = dataHome
  const events = Effect.runSync(Queue.unbounded<QueuedEvent, Cause.Done>())
  const commands = new Map<string, (input: any) => Effect.Effect<void, unknown>>()
  const rpcDefinitions = new Map<string, { definition: any; handlers: Record<string, Function> }>()
  const rpcEmits: { name: string; data: any }[] = []
  let rpcDisposed = false
  let markDisposed!: () => void
  /** drain 开始时会 dispose 命令；用它代替轮询等待。 */
  const disposeStarted = new Promise<void>((resolve) => {
    markDisposed = resolve
  })
  const updates: { sessionID: string; title?: string; archived?: boolean }[] = []
  let generated = 0
  let gets = 0
  let sessionGetError = options.getError
  let titleUpdateError: unknown = options.titleUpdateError
  let sessionUpdateError: unknown
  let title = options.title === undefined ? "Test" : (options.title ?? undefined)

  let sessionLocation = options.sessionLocation ?? options.location ?? "/project"
  let sessionModel = options.model ?? { id: "model", providerID: "provider" }

  const info = {
    id: "ses_test",
    parentID: options.parentID,
    time: {
      created: DateTime.makeUnsafe(0),
      updated: DateTime.makeUnsafe(0),
      ...(options.busy === undefined ? {} : { busy: options.busy }),
      archived: options.archived,
    },
    location: { directory: sessionLocation },
    model: sessionModel,
    ...(options.fork === undefined ? {} : { fork: options.fork }),
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }

  const session = {
    list: (_input?: unknown) =>
      Effect.sync(() => ({ data: options.sessions ?? [], cursor: {} })),
    get: (_input: { sessionID: string }) =>
      Effect.gen(function* () {
        gets += 1
        if (options.getDelayMs) yield* Effect.sleep(options.getDelayMs)
        if (options.getThrows) return yield* Effect.fail(new Error("Session not found"))
        if (sessionGetError !== undefined) return yield* Effect.fail(sessionGetError)
        return { ...info, title }
      }),
    context: (_input: { sessionID: string }) => Effect.sync(() => options.messages ?? []),
    generate: (_input: { sessionID: string; prompt: string }) =>
      Effect.gen(function* () {
        generated += 1
        if (options.generateDelayMs) yield* Effect.sleep(options.generateDelayMs)
        if (options.generateThrows) return yield* Effect.fail(new Error("provider error"))
        const usage = options.usage ?? { input: 100, output: 1, reasoning: 0, cache: { read: 1000, write: 0 } }
        return {
          text: "OK",
          tokens: { ...usage, cache: { ...usage.cache } },
          cost: 0,
        }
      }),
    update: (input: { sessionID: string; title?: string; archived?: boolean }) => {
      if (input.title !== undefined && titleUpdateError !== undefined) return Effect.fail(titleUpdateError)
      if (input.archived !== undefined && sessionUpdateError !== undefined) return Effect.fail(sessionUpdateError)
      return Effect.sync(() => {
        const wasArchived = info.time.archived != null
        updates.push(input)
        if (input.title !== undefined) title = input.title
        if (input.archived !== undefined) info.time.archived = input.archived ? Date.now() : undefined
        if (input.archived !== undefined && input.archived !== wasArchived) {
          Queue.offerUnsafe(events, {
            id: `${input.archived ? "session.archived" : "session.unarchived"}:${input.sessionID}:${Date.now()}`,
            type: input.archived ? "session.archived" : "session.unarchived",
            data: { sessionID: input.sessionID },
          })
        }
      })
    },
  }

  const fake = {
    options: {
      allow: options.allow ?? true,
      ...(options.warmOnFirstOutput === undefined ? {} : { warmOnFirstOutput: options.warmOnFirstOutput }),
      ...(options.interval === undefined ? {} : { interval: options.interval }),
      ...(options.duration === undefined ? {} : { duration: options.duration }),
      ...(options.minHitRate === undefined ? {} : { minHitRate: options.minHitRate }),
      ...(options.models === undefined ? {} : { models: options.models }),
    },
    location: { directory: options.location ?? "/project" },
    storage,
    command: {
      transform: (callback: (editor: { add: (definition: any) => void }) => void) =>
        Effect.sync(() => {
          callback({
            add: (definition: { name: string; execute: (input: any) => Effect.Effect<void, unknown> }) => {
              commands.set(definition.name, definition.execute)
            },
          })
          return { dispose: Effect.sync(() => markDisposed()) }
        }),
    },
    session,
    model: {
      list: () => Effect.succeed({ location: { directory: "/project" }, data: [] }),
    },
    event: {
      subscribe: (_input?: { types?: ReadonlyArray<string> }) => Stream.fromQueue(events),
    },
    rpc: Object.assign(
      (_definition: any) => {
        throw new Error("fake rpc client not implemented")
      },
      {
        register: (definition: any, handlers: Record<string, Function>) =>
          Effect.sync(() => {
            rpcDefinitions.set(definition.id, { definition, handlers })
            return {
              dispose: Effect.sync(() => {
                rpcDisposed = true
              }),
              events: {
                emit: (name: string, data: any) =>
                  Effect.sync(() => {
                    rpcEmits.push({ name, data })
                  }),
              },
            }
          }),
      },
    ),
  }

  const logs: { message: readonly unknown[]; annotations: Record<string, unknown> }[] = []
  const logger = Logger.make<unknown, void>(({ message, fiber }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations)
    logs.push({ message: Array.isArray(message) ? message : [message], annotations })
  })
  const loggers = [logger]
  if (process.env.WARM_SESSIONS_LOGS === "1") loggers.push(Logger.consoleLogFmt)
  const logLayer = Logger.layer(loggers, { mergeWithExisting: false })

  const scope = Effect.runSync(Scope.make())
  let warmPlugin: WarmPlugin | undefined
  const runnable = setup(fake as unknown as Ctx, (instance) => {
    warmPlugin = instance
  }).pipe(
    Effect.provideService(Scope.Scope, scope),
    Effect.provide(logLayer),
    Effect.provideService(References.MinimumLogLevel, "Debug"),
  )

  try {
    await Effect.runPromise(runnable)
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => undefined)
    throw error
  }

  let cleaned = false

  const run = async (event: { type: string; data: Record<string, any>; id: string }) => {
    if (event.type === "session.model.selected" && event.data.model !== undefined) {
      sessionModel = event.data.model
      info.model = sessionModel
    }
    Queue.offerUnsafe(events, event)
    await Bun.sleep(5)
  }

  const command = async (name = "keep-warm") => {
    const execute = commands.get(name)
    if (!execute) throw new Error(`${name} command not registered`)
    const exit = await Effect.runPromiseExit(
      execute({ sessionID: "ses_test", prompt: { text: "" }, delivery: "steer" }).pipe(
        Effect.provide(logLayer),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      ),
    )
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
  }

  function rpcCall(method: "snapshot", input?: Record<string, unknown>): Promise<Snapshot>
  function rpcCall(method: "status", input?: Record<string, unknown>): Promise<ButtonState>
  function rpcCall(method: "enable" | "disable", input?: Record<string, unknown>): Promise<Record<string, never>>

  async function rpcCall(method: string, input: Record<string, unknown> = { sessionID: "ses_test" }): Promise<unknown> {
    const entry = rpcDefinitions.get("warm-sessions")
    if (!entry) throw new Error("warm-sessions rpc not registered")
    const handler = entry.handlers[method]
    if (!handler) throw new Error(`rpc method not registered: ${method}`)
    const exit = await Effect.runPromiseExit(
      handler(input, {
        error: (type: string, message: string, data?: unknown) => ({ type, message, data }),
      }).pipe(
        Effect.provide(logLayer),
        Effect.provideService(References.MinimumLogLevel, "Debug"),
      ),
    )
    if (Exit.isFailure(exit)) throw Cause.squash(exit.cause)
    return exit.value
  }

  return {
    storage,
    updates,
    events,
    logs,
    command,
    rpcCall,
    rpcEmits,
    get rpcDisposed() {
      return rpcDisposed
    },
    run,
    disposeStarted,
    get warmPlugin() {
      if (warmPlugin === undefined) throw new Error("warm plugin not initialized")
      return warmPlugin
    },
    get warm() {
      if (warmPlugin === undefined) throw new Error("warm plugin not initialized")
      return warmPlugin.core
    },
    cleanup: async () => {
      if (cleaned) return
      cleaned = true
      Queue.endUnsafe(events)
      try {
        await Effect.runPromise(
          Scope.close(scope, Exit.void).pipe(
            Effect.provide(logLayer),
            Effect.provideService(References.MinimumLogLevel, "Debug"),
          ),
        )
      } finally {
        if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
        else process.env.XDG_DATA_HOME = previousDataHome
        await fs.rm(dataHome, { recursive: true, force: true })
      }
    },
    get generated() {
      return generated
    },
    setSessionLocation: (directory: string) => {
      sessionLocation = directory
      info.location.directory = directory
    },
    setModel: (model: { providerID: string; id: string; variant?: string }) => {
      sessionModel = model
      info.model = model
    },
    getModel: () => sessionModel,
    setTitle: (next: string | undefined) => {
      title = next
    },
    setGetError: (error: unknown) => {
      sessionGetError = error
    },
    setTitleUpdateError: (error: unknown) => {
      titleUpdateError = error
    },
    setSessionUpdateError: (error: unknown) => {
      sessionUpdateError = error
    },
    get title() {
      return title
    },
    get getCount() {
      return gets
    },
  }
}

export const waitFor = async (check: () => boolean | Promise<boolean>, timeout = 2000) => {
  const start = Date.now()
  while (Date.now() - start < timeout) {
    if (await check()) return
    await Bun.sleep(5)
  }
  throw new Error("waitFor timeout")
}
