import { promises as fs } from "node:fs"
import os from "node:os"
import path from "node:path"
import plugin from "../../opencode/plugins/warm-sessions/index.ts"

/**
 * 测试期捕获插件日志。
 * 多个 fake 并存时共用同一捕获，最后一个 cleanup 才恢复原 console.info。
 */
const originalInfo = console.info
let sinks: Set<(args: unknown[]) => void> | undefined

const acquireConsole = (sink: (args: unknown[]) => void): void => {
  if (sinks === undefined) {
    sinks = new Set()
    console.info = (...args: unknown[]) => {
      if (process.env.WARM_SESSIONS_LOGS === "1") originalInfo(...args)
      for (const current of sinks ?? []) current(args)
    }
  }
  sinks.add(sink)
}

const releaseConsole = (sink: (args: unknown[]) => void): void => {
  if (sinks === undefined) return
  sinks.delete(sink)
  if (sinks.size === 0) {
    console.info = originalInfo
    sinks = undefined
  }
}

export type Ctx = Parameters<typeof plugin.setup>[0]

export type Usage = {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

export type FakeOptions = {
  messages?: any[]
  usage?: Usage
  title?: string
  interval?: string
  duration?: string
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
  idle?: number
  initial?: Record<string, unknown>
  waitMs?: number
  getDelayMs?: number
  storage?: ReturnType<typeof memoryStorage>
}

export type QueuedEvent = {
  id: string
  type: string
  data: Record<string, any>
}

const memoryStorage = (initial: Record<string, unknown> = {}) => {
  const map = new Map<string, unknown>(Object.entries(initial))
  return {
    get: async (key: string) => map.get(key),
    set: async (key: string, value: unknown) => {
      map.set(key, value)
    },
    remove: async (key: string) => {
      map.delete(key)
    },
    scan: async ({
      prefix,
      limit = 100,
      after,
    }: {
      prefix: string
      limit?: number
      after?: string
    }) => {
      const rows = [...map.entries()]
        .filter(([key]) => key.startsWith(prefix) && (after === undefined || key > after))
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, limit)
        .map(([key, value]) => ({ key, value }))
      return { entries: rows, ...(rows.length === limit && rows.length > 0 ? { next: rows[rows.length - 1]!.key } : {}) }
    },
  }
}

const queue = () => {
  let items: QueuedEvent[] = []
  let waiters: (() => void)[] = []
  let closed = false

  const wake = () => waiters.splice(0).forEach((resolve) => resolve())

  return {
    push(event: QueuedEvent) {
      items.push(event)
      wake()
    },
    close() {
      closed = true
      wake()
    },
    async *iterate(signal?: AbortSignal) {
      while (!closed && !signal?.aborted) {
        if (items.length === 0) {
          await new Promise<void>((resolve) => waiters.push(resolve))
          continue
        }
        yield items.shift()!
      }
    },
  }
}

export const createStorage = (initial: Record<string, unknown> = {}) => memoryStorage(initial)

export const createFake = async (options: FakeOptions = {}) => {
  const storage = options.storage ?? memoryStorage(options.initial)
  const dataHome = await fs.mkdtemp(path.join(os.tmpdir(), "warm-sessions-test-"))
  const previousDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = dataHome
  const events = queue()
  const hooks = new Map<string, (event: any) => Promise<void> | void>()
  const commands = new Map<string, (input: any) => Promise<void>>()
  const updates: { sessionID: string; title?: string }[] = []
  let generated = 0
  let waited = 0
  let gets = 0
  let title = options.title

  let sessionLocation = options.sessionLocation ?? options.location ?? "/project"

  const info = {
    id: "ses_test",
    parentID: options.parentID,
    time: {
      created: 0,
      updated: 0,
      ...(options.busy === undefined ? {} : { busy: options.busy }),
      ...(options.idle === undefined ? {} : { idle: options.idle }),
      ...(options.archived === undefined ? {} : { archived: options.archived }),
    },
    location: { directory: sessionLocation },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }

  const session = {
    hook: async (name: string, callback: (event: any) => Promise<void> | void) => {
      hooks.set(name, callback)
      return { dispose: async () => undefined }
    },
    get: async () => {
      gets += 1
      if (options.getDelayMs) await Bun.sleep(options.getDelayMs)
      if (options.getThrows) throw new Error("Session not found")
      if (options.getError !== undefined) throw options.getError
      return { ...info, title }
    },
    context: async () => options.messages ?? [],
    generate: async () => {
      generated += 1
      if (options.generateThrows) throw new Error("provider error")
      return {
        text: "OK",
        tokens: options.usage ?? { input: 100, output: 1, reasoning: 0, cache: { read: 1000, write: 0 } },
        cost: 0,
      }
    },
    update: async (input: { sessionID: string; title?: string }) => {
      updates.push(input)
      if (input.title !== undefined) title = input.title
    },
    wait: async () => {
      waited += 1
      if (options.waitMs) await Bun.sleep(options.waitMs)
    },
  }

  const fake = {
    options: {
      ...(options.interval === undefined ? {} : { interval: options.interval }),
      ...(options.duration === undefined ? {} : { duration: options.duration }),
    },
    location: { directory: options.location ?? "/project" },
    storage,
    command: {
      transform: async (callback: (editor: { add: (definition: any) => void }) => void) => {
        callback({
          add: (definition: { name: string; execute: (input: any) => Promise<void> }) => {
            commands.set(definition.name, definition.execute)
          },
        })
        return { dispose: async () => undefined }
      },
    },
    session,
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal }) => events.iterate(signal),
    },
  }

  const logs: unknown[][] = []
  const sink = (args: unknown[]) => logs.push(args)
  acquireConsole(sink)

  let cleanup: Awaited<ReturnType<typeof plugin.setup>>
  try {
    cleanup = await plugin.setup(fake as unknown as Ctx)
  } catch (error) {
    releaseConsole(sink)
    throw error
  }
  let cleaned = false

  const run = async (event: { type: string; data: Record<string, any>; id: string }) => {
    events.push(event)
    await Bun.sleep(5)
  }

  const command = async (text = "") => {
    const execute = commands.get("keep-warm")
    if (!execute) throw new Error("keep-warm command not registered")
    await execute({ sessionID: "ses_test", prompt: { text }, delivery: "steer" })
  }

  const hook = async (name: string, event: any = { sessionID: "ses_test", messages: [] }) => {
    const callback = hooks.get(name)
    if (!callback) throw new Error(`${name} hook not registered`)
    await callback(event)
  }

  return {
    storage,
    updates,
    events,
    logs,
    command,
    hook,
    run,
    cleanup: async () => {
      if (cleaned) return
      cleaned = true
      events.close()
      try {
        await cleanup?.()
      } finally {
        releaseConsole(sink)
      }
      if (previousDataHome === undefined) delete process.env.XDG_DATA_HOME
      else process.env.XDG_DATA_HOME = previousDataHome
      await fs.rm(dataHome, { recursive: true, force: true })
    },
    get generated() {
      return generated
    },
    get waited() {
      return waited
    },
    setSessionLocation: (directory: string) => {
      sessionLocation = directory
      info.location.directory = directory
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
