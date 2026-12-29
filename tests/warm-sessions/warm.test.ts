import { describe, expect, test } from "bun:test"
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Option, Queue, Scope } from "effect"
import { handleEvent } from "../../opencode/plugins/warm-sessions/server/handlers.ts"
import { WarmCore, WarmCoreService } from "../../opencode/plugins/warm-sessions/server/core.ts"
import { readConfig } from "../../opencode/plugins/warm-sessions/server/config.ts"
import { takeOverInstances } from "../../opencode/plugins/warm-sessions/server/plugin.ts"
import { createFake, createStorage, waitFor, type FakeOptions } from "./helpers.ts"

const sessionID = "ses_test"
const key = `session:${sessionID}`
const defaultModel = { id: "model", providerID: "provider" }
const usage = { input: 100, output: 1, reasoning: 0, cache: { read: 1000, write: 0 } }

const assistant = (
  created: number,
  tokens: typeof usage | null = usage,
  model: { id: string; providerID: string; variant?: string } = { id: "model", providerID: "provider" },
) => ({
  id: `msg_${created}`,
  type: "assistant",
  time: { created: DateTime.makeUnsafe(created) },
  tokens,
  finish: "stop",
  content: [],
  agent: "build",
  model,
})

type Anchor = number

const openAssistant = (
  created: number,
  options: {
    streamed?: number
    completed?: number
    tokens?: typeof usage | null
    finish?: string
    error?: unknown
  } = {},
) => ({
  id: `msg_${created}`,
  type: "assistant",
  time: {
    created: DateTime.makeUnsafe(created),
    ...(options.streamed === undefined ? {} : { streamed: DateTime.makeUnsafe(options.streamed) }),
    ...(options.completed === undefined ? {} : { completed: DateTime.makeUnsafe(options.completed) }),
  },
  tokens: options.tokens ?? null,
  ...(options.finish === undefined ? {} : { finish: options.finish }),
  ...(options.error === undefined ? {} : { error: options.error }),
  content: [],
  agent: "build",
  model: defaultModel,
})

const anchorOf = (at: number): Anchor => at

const stored = async (fake: Awaited<ReturnType<typeof createFake>>) => {
  return (await Effect.runPromise(fake.storage.get(key))) as
    | { enabled?: boolean; pingAnchorAt?: Anchor; pingModel?: typeof defaultModel }
    | undefined
}

const withFake = async (options: FakeOptions, body: (fake: Awaited<ReturnType<typeof createFake>>) => Promise<void>) => {
  const fake = await createFake(options)
  try {
    await body(fake)
  } finally {
    await fake.cleanup()
  }
}

type Fake = Awaited<ReturnType<typeof createFake>>

const createQueueWarm = (overrides: Record<string, unknown> = {}) => {
  const ctx = { options: {}, location: { directory: "/project" }, storage: { remove: () => Effect.void } }
  const warm = new WarmCore(ctx as never, Effect.runSync(Scope.make()), handleEvent)
  Object.assign(warm, overrides)
  const run = <A, E>(effect: Effect.Effect<A, E, WarmCoreService>) =>
    Effect.runPromise(effect.pipe(Effect.provideService(WarmCoreService, warm as never)))
  return { warm, run }
}

let eventSeq = 0
const eventID = () => `evt_test_${++eventSeq}`

const stepStarted = (
  fake: Fake,
  started = Date.now(),
  model?: { providerID: string; id: string; variant?: string },
) =>
  fake.run({
    id: eventID(),
    type: "session.step.started",
    data: { sessionID, assistantMessageID: "msg_assistant", started, model: model ?? fake.getModel() },
  })

const firstToken = (fake: Fake) =>
  fake.run({
    id: eventID(),
    type: "session.step.first-token",
    data: { sessionID, assistantMessageID: "msg_assistant" },
  })

const stepStreamed = (fake: Fake) =>
  fake.run({
    id: eventID(),
    type: "session.step.streamed",
    data: { sessionID, assistantMessageID: "msg_assistant" },
  })

const stepEnded = (fake: Fake, tokens: typeof usage) =>
  fake.run({
    id: eventID(),
    type: "session.step.ended",
    data: { sessionID, assistantMessageID: "msg_assistant", tokens },
  })

const stepFailed = (fake: Fake, tokens?: typeof usage) =>
  fake.run({
    id: eventID(),
    type: "session.step.failed",
    data: {
      sessionID,
      assistantMessageID: "msg_assistant",
      error: { type: "aborted" },
      ...(tokens === undefined ? {} : { tokens }),
    },
  })

const sessionCreated = (fake: Fake, data: Record<string, any> = {}) =>
  fake.run({
    id: eventID(),
    type: "session.created",
    data: { sessionID, ...data },
  })

const streamingAssistant = (started = Date.now()) => ({ ...openAssistant(started), id: "msg_assistant" })

const sessionInfo = (id: string, overrides: Record<string, any> = {}) => ({
  id,
  location: { directory: "/project" },
  time: { created: 1, updated: 1 },
  ...overrides,
})

const rename = async (fake: Fake, title: string) => {
  fake.setTitle(title)
  await fake.run({
    id: eventID(),
    type: "session.renamed",
    data: { sessionID, title },
  })
}

const compactionStarted = (fake: Fake) =>
  fake.run({
    id: eventID(),
    type: "session.compaction.started",
    data: { sessionID },
  })

describe("warm-sessions", () => {
  test("空会话开启进入 Stopped，不发 ping，下一条真实请求恢复", async () => {
    await withFake({ messages: [] }, async (fake) => {
      await fake.command()
      await waitFor(async () => (await stored(fake))?.enabled === true)
      await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
      expect(fake.generated).toBe(0)

      await stepStarted(fake)
      await stepStreamed(fake)
      await waitFor(() => fake.updates.some((update) => update.title === "🌞 Test"))
      expect(fake.generated).toBe(0)
    })
  })

  test("测试期捕获插件日志", async () => {
    await withFake({ messages: [assistant(Date.now())], interval: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.logs.length > 0)
      expect(fake.logs.every(({ annotations }) => annotations.plugin === "warm-sessions")).toBe(true)
      expect(fake.logs.some(({ message }) => typeof message[0] === "string")).toBe(true)
    })
  })

  test("有近期真实请求时按锚点排期并 ping", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "30ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.generated >= 1)
      await waitFor(async () => typeof (await stored(fake))?.pingAnchorAt === "number")
      expect((await stored(fake))?.pingModel).toEqual(defaultModel)
      await waitFor(() => fake.updates.some((update) => update.title === "🌞 Test"))
    })
  })

  test("options.models 覆盖全局 interval", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created, usage, { providerID: "p", id: "m" })],
        interval: "1h",
        duration: "12h",
        model: { providerID: "p", id: "m" },
        models: { "p/m": { interval: "20ms", duration: "1h" } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
      },
    )
  })

  test("非法插件配置加载失败", async () => {
    await expect(
      createFake({ messages: [assistant(Date.now())], interval: "auto" }),
    ).rejects.toThrow(/interval/)
  })

  test("配置缺省 allow 为 false", () => {
    const { warm } = createQueueWarm()
    expect(warm.config.allow).toBe(false)
  })

  test("开启时已经过期则直接进入 Stopped，不 ping", async () => {
    const created = Date.now() - 10_000
    await withFake({ messages: [assistant(created)], interval: "30ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(async () => (await stored(fake))?.enabled === true)
      await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
      await Bun.sleep(100)
      expect(fake.generated).toBe(0)
    })
  })

  test("ping total=0 停止，不再 ping", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "30ms",
        duration: "1h",
        usage: { input: 0, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(100)
        expect(fake.generated).toBe(1)
      },
    )
  })

  test("连续两次 ping read=0 后停止", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "30ms",
        duration: "1h",
        usage: { input: 100, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(100)
        expect(fake.generated).toBe(2)
      },
    )
  })

  test("连续两次 ping write>read 后停止", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "30ms",
        duration: "1h",
        usage: { input: 0, output: 1, reasoning: 0, cache: { read: 100, write: 200 } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(100)
        expect(fake.generated).toBe(2)
      },
    )
  })

  test("真实请求 Streamed 后按锚点排期并 ping", async () => {
    await withFake(
      {
        messages: [],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(Date.now()), pingModel: defaultModel } },
        interval: "30ms",
        duration: "1h",
      },
      async (fake) => {
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))

        await stepStarted(fake)
        await stepStreamed(fake)
        // 标题在 Streamed 就应翻 🌞，不等 Ended。
        await waitFor(() => fake.updates.some((update) => update.title === "🌞 Test"))
        await stepEnded(fake, usage)

        await waitFor(() => fake.generated >= 1)
      },
    )
  })

  test("正常请求不重复写标题", async () => {
    await withFake(
      { messages: [assistant(Date.now())], interval: "1h", duration: "1h" },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.updates.some((update) => update.title === "🌞 Test"))

        const updates = fake.updates.length
        const gets = fake.getCount

        await stepStarted(fake)
        await stepStreamed(fake)
        await stepEnded(fake, usage)
        await Bun.sleep(50)

        expect(fake.updates.length).toBe(updates)
        expect(fake.getCount).toBe(gets)
      },
    )
  })

  test("暖会话重命名后恢复标题标记，再次重命名仍保留", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")

      await rename(fake, "Renamed")
      await waitFor(() => fake.title === "🌞 Renamed")

      await rename(fake, "Again")
      await waitFor(() => fake.title === "🌞 Again")
    })
  })

  test("stopped 会话重命名后恢复 💤 标记", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")

      await compactionStarted(fake)
      await waitFor(() => fake.title === "💤 Test")

      await rename(fake, "Cold")
      await waitFor(() => fake.title === "💤 Cold")
    })
  })

  test("disabled 会话重命名不读写标题", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: { [key]: { enabled: false, pingAnchorAt: anchorOf(created), pingModel: defaultModel } },
      },
      async (fake) => {
        await rename(fake, "Renamed")
        await Bun.sleep(50)
        expect(fake.title).toBe("Renamed")
        expect(fake.updates.length).toBe(0)
      },
    )
  })

  test("fork 子会话剥离继承的标题标记并保留后缀", async () => {
    await withFake({ messages: [], title: "🌞 Parent (fork #1)" }, async (fake) => {
      await fake.run({
        id: eventID(),
        type: "session.forked",
        data: { sessionID, parentID: "ses_parent" },
      })
      await waitFor(() => fake.title === "Parent (fork #1)")
      expect(fake.updates.length).toBe(1)
    })
  })

  test("取消归档保持 Off，剥离标记且不自动恢复保温", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        title: "💤 Parent",
        initial: { [key]: { enabled: false, pingAnchorAt: created, pingModel: defaultModel } },
        interval: "1h",
      },
      async (fake) => {
        await fake.run({ id: eventID(), type: "session.unarchived", data: { sessionID } })
        await waitFor(() => fake.title === "Parent")
        await Bun.sleep(50)
        expect(fake.generated).toBe(0)
        const record = (await stored(fake)) as { enabled?: boolean; pingAnchorAt?: number }
        expect(record?.enabled).toBe(false)
        expect(record?.pingAnchorAt).toBe(created)
      },
    )
  })

  test("取消归档修正残留的 enabled:true", async () => {
    const created = Date.now()
    const shared = createStorage()
    await withFake(
      { messages: [assistant(created)], title: "🌞 Test", storage: shared, interval: "1h" },
      async (fake) => {
        await Effect.runPromise(
          shared.set(key, { enabled: true, pingAnchorAt: created, pingModel: defaultModel }),
        )
        await fake.run({ id: eventID(), type: "session.unarchived", data: { sessionID } })
        await waitFor(() => fake.title === "Test")
        await waitFor(async () => (await stored(fake))?.enabled === false)
        expect((await stored(fake))?.pingAnchorAt).toBe(created)
        expect((await stored(fake))?.pingModel).toEqual(defaultModel)
      },
    )
  })

  test("fork / unarchive 不处理已管理会话和无标记标题", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], title: "🌞 Test", interval: "1h", duration: "2h" },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")
        const count = fake.updates.length
        await fake.run({
          id: eventID(),
          type: "session.forked",
          data: { sessionID, parentID: "ses_parent" },
        })
        await fake.run({ id: eventID(), type: "session.unarchived", data: { sessionID } })
        await Bun.sleep(50)
        expect(fake.title).toBe("🌞 Test")
        expect(fake.updates.length).toBe(count)
      },
    )
    await withFake({ messages: [], title: "Plain" }, async (fake) => {
      await fake.run({ id: eventID(), type: "session.unarchived", data: { sessionID } })
      await Bun.sleep(30)
      expect(fake.updates.length).toBe(0)
      expect(fake.title).toBe("Plain")
    })
    await withFake({ messages: [], title: null }, async (fake) => {
      await fake.run({ id: eventID(), type: "session.forked", data: { sessionID, parentID: "ses_parent" } })
      await Bun.sleep(30)
      expect(fake.updates.length).toBe(0)
      expect(fake.title).toBeUndefined()
    })
  })

  test("未命名会话不主动写标记，自动命名后补上", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], title: null, interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await Bun.sleep(50)
      expect(fake.title).toBeUndefined()
      expect(fake.updates.length).toBe(0)

      await rename(fake, "Auto title")
      await waitFor(() => fake.title === "🌞 Auto title")
    })
  })

  test("自回声 rename 不产生第二次标题更新", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")
      const count = fake.updates.length

      await rename(fake, "🌞 Test")
      await Bun.sleep(50)
      expect(fake.updates.length).toBe(count)
    })
  })

  test("已 enabled 时 keep-warm 只强制刷新标题", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")
      const snapshot = await stored(fake)

      fake.setTitle("Manual")
      await fake.command()
      await waitFor(() => fake.title === "🌞 Manual")
      expect(fake.generated).toBe(0)
      expect(await stored(fake)).toEqual(snapshot)
    })
  })

  test("只剥离自己的标记，保留用户文字和 emoji", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], title: "🎯 My title", interval: "1h", duration: "2h" },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 🎯 My title")

        await fake.command("stop-warm")
        await waitFor(() => fake.title === "🎯 My title")
      },
    )
  })

  test("标题写失败不改状态，下一次 rename 重试成功", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")

      fake.setTitleUpdateError(new Error("write failed"))
      await rename(fake, "Renamed")
      await Bun.sleep(30)
      expect(fake.title).toBe("Renamed")

      fake.setTitleUpdateError(undefined)
      await rename(fake, "Again")
      await waitFor(() => fake.title === "🌞 Again")
    })
  })

  test("标题读失败不写，下一次 rename 重试成功", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")
      const count = fake.updates.length

      fake.setGetError(new Error("read failed"))
      await rename(fake, "Renamed")
      await Bun.sleep(30)
      expect(fake.title).toBe("Renamed")
      expect(fake.updates.length).toBe(count)

      fake.setGetError(undefined)
      await rename(fake, "Again")
      await waitFor(() => fake.title === "🌞 Again")
    })
  })

  test("首 token 前的失败会清除 Step.Started 的乐观锚点", async () => {
    await withFake(
      {
        messages: [],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(Date.now()), pingModel: defaultModel } },
        interval: "30ms",
        duration: "1h",
      },
      async (fake) => {
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))

        await stepStarted(fake)
        await waitFor(() => fake.title === "🌞 Test")

        await stepFailed(fake)
        await waitFor(() => fake.title === "💤 Test")

        await Bun.sleep(100)
        expect(fake.generated).toBe(0)
      },
    )
  })

  test("请求进行中可开启保温，Step.Streamed 后继续排期并 ping", async () => {
    const created = Date.now()
    await withFake(
      { messages: [openAssistant(created)], interval: "30ms", duration: "1h" },
      async (fake) => {
        await fake.command()
        await waitFor(async () => (await stored(fake))?.enabled === true)
        await waitFor(() => fake.title === "🌞 Test")

        await stepStreamed(fake)
        await waitFor(() => fake.generated >= 1)
      },
    )
  })

  test("请求进行中开启后 pre-token 失败会清除锚点并停止", async () => {
    const created = Date.now()
    await withFake(
      { messages: [openAssistant(created)], interval: "1h", duration: "2h" },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")

        await stepFailed(fake)
        await waitFor(() => fake.title === "💤 Test")
        await Bun.sleep(80)
        expect(fake.generated).toBe(0)
      },
    )
  })

  test("已 Streamed 的进行中请求视为确认锚点，tool 失败不停止", async () => {
    const created = Date.now()
    await withFake(
      { messages: [openAssistant(created, { streamed: created + 10 })], interval: "30ms", duration: "1h" },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")

        await stepFailed(fake)
        await waitFor(() => fake.generated >= 1)
        expect(fake.title).toBe("🌞 Test")
      },
    )
  })

  test("context 中已完成但无 tokens 的失败请求跳过，继续找更早锚点", async () => {
    const created = Date.now()
    const old = created - 1000
    await withFake(
      {
        messages: [
          assistant(old),
          openAssistant(created, { completed: created + 10, finish: "error", error: { type: "provider" } }),
        ],
        interval: "1h",
        duration: "2h",
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")
      },
    )
  })

  test("进行中请求失败后回退到更早的确认锚点", async () => {
    const now = Date.now()
    const old = now - 50
    await withFake(
      {
        messages: [assistant(old), openAssistant(now)],
        interval: "200ms",
        duration: "2h",
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")

        await stepFailed(fake)
        await waitFor(() => fake.generated >= 1)
        expect(fake.title).toBe("🌞 Test")
      },
    )
  })

  test("context 中已完成成功的请求即使无 tokens 也是有效锚点", async () => {
    const created = Date.now()
    await withFake(
      { messages: [openAssistant(created, { completed: created + 10, finish: "stop" })], interval: "1h", duration: "2h" },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")
      },
    )
  })

  test("context 中失败的请求如果有 usage 仍作为有效锚点", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [
          openAssistant(created, {
            completed: created + 10,
            finish: "error",
            error: { type: "provider" },
            tokens: usage,
          }),
        ],
        interval: "1h",
        duration: "2h",
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")
      },
    )
  })

  test("会话切换模型后停在 Stopped，保留 enabled 和会话运行时", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], interval: "30ms", duration: "1h" },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")
        await waitFor(() => fake.generated >= 1)

        await fake.run({
          id: eventID(),
          type: "session.model.selected",
          data: { sessionID, model: { providerID: "provider", id: "m2" } },
        })
        await waitFor(() => fake.title === "💤 Test")
        expect(await stored(fake)).toEqual({ enabled: true })
        const count = fake.generated
        await Bun.sleep(100)
        expect(fake.generated).toBe(count)
        expect(fake.title).toBe("💤 Test")

        await stepStarted(fake)
        await stepStreamed(fake)
        await stepEnded(fake, usage)
        await waitFor(() => fake.title === "🌞 Test")
        await waitFor(() => fake.generated > count)
      },
    )
  })

  test("切换模型后使用新模型的窗口配置", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "1h",
        duration: "2h",
        models: { "provider/m2": { interval: "20ms", duration: "1h" } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")

        await fake.run({
          id: eventID(),
          type: "session.model.selected",
          data: { sessionID, model: { providerID: "provider", id: "m2" } },
        })
        await stepStarted(fake)
        await stepStreamed(fake)
        await waitFor(() => fake.generated >= 1)
        await waitFor(async () => (await stored(fake))?.pingModel?.id === "m2")
      },
    )
  })

  test("切换模型再切回且无真实请求时保留锚点并继续保温", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "60ms",
        duration: "1h",
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")

        await fake.run({
          id: eventID(),
          type: "session.model.selected",
          data: { sessionID, model: { providerID: "provider", id: "m2" } },
        })
        await fake.run({
          id: eventID(),
          type: "session.model.selected",
          data: { sessionID, model: defaultModel },
        })
        await Bun.sleep(10)
        expect(fake.title).toBe("🌞 Test")
        await waitFor(() => fake.generated >= 1)
        await waitFor(async () => (await stored(fake))?.pingModel?.id === defaultModel.id)
        expect(fake.title).toBe("🌞 Test")
      },
    )
  })

  test("Step.Started 按实际请求模型判断 allow，而不是当前选择模型", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "1h",
        duration: "2h",
        models: { "provider/m2": { allow: false } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")
        await stepStarted(fake, Date.now(), { providerID: "provider", id: "m2" })
        await waitFor(() => fake.title === "💤 Test")
        expect(await stored(fake)).toEqual({ enabled: true })
      },
    )
  })

  test("切换模型后停下一次定时 ping，保留 enabled", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "60ms",
        duration: "1h",
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")
        await fake.run({
          id: eventID(),
          type: "session.model.selected",
          data: { sessionID, model: { providerID: "provider", id: "m2" } },
        })
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(80)
        expect(fake.generated).toBe(0)
        expect(await stored(fake)).toEqual({ enabled: true })
      },
    )
  })

  test("timer 的 session.get 发现模型变化时丢弃旧锚点并停止", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], interval: "60ms", duration: "1h" },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")
        fake.setModel({ providerID: "provider", id: "m2" })
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(80)
        expect(fake.generated).toBe(0)
        expect(await stored(fake)).toEqual({ enabled: true })
      },
    )
  })

  test("重启时切过模型又切回且无新请求，仍可用当前模型锚点", async () => {
    const now = Date.now()
    const shared = createStorage({ [key]: { enabled: true, pingAnchorAt: now, pingModel: defaultModel } })
    await withFake(
      {
        storage: shared,
        model: defaultModel,
        messages: [
          assistant(now - 1000),
          {
            id: "msg_switch_1",
            type: "model-switched",
            time: { created: DateTime.makeUnsafe(now - 700) },
            model: { providerID: "provider", id: "m2" },
          },
          {
            id: "msg_switch_2",
            type: "model-switched",
            time: { created: DateTime.makeUnsafe(now - 500) },
            model: defaultModel,
          },
        ],
        interval: "30ms",
        duration: "1h",
      },
      async (fake) => {
        await waitFor(() => fake.generated >= 1)
        expect((await stored(fake))?.pingModel).toEqual(defaultModel)
      },
    )
  })

  test("重启时忽略切模型前的请求锚点和 ping 锚点", async () => {
    const now = Date.now()
    const old = now - 1000
    const shared = createStorage({ [key]: { enabled: true, pingAnchorAt: old, pingModel: defaultModel } })
    await withFake(
      {
        storage: shared,
        model: { providerID: "provider", id: "m2" },
        messages: [
          assistant(old),
          {
            id: "msg_switch",
            type: "model-switched",
            time: { created: DateTime.makeUnsafe(now - 500) },
            model: { providerID: "provider", id: "m2" },
          },
        ],
        interval: "20ms",
        duration: "1h",
      },
      async (fake) => {
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await waitFor(async () => (await stored(fake))?.pingAnchorAt === undefined)
        await Bun.sleep(100)
        expect(fake.generated).toBe(0)
        expect(await stored(fake)).toEqual({ enabled: true })
      },
    )
  })

  test("默认配置不允许保温，/keep-warm 被拒绝", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], allow: false, interval: "20ms", duration: "1h" },
      async (fake) => {
        await expect(fake.command()).rejects.toThrow("当前模型未允许保温")
        await Bun.sleep(50)
        expect(fake.generated).toBe(0)
        expect(await stored(fake)).toBeUndefined()
      },
    )
  })

  test("非候选会话的 first-token 不读会话和存储", async () => {
    await withFake({ messages: [], warmOnFirstOutput: true }, async (fake) => {
      await firstToken(fake)
      await Bun.sleep(50)
      expect(fake.getCount).toBe(0)
      expect(await stored(fake)).toBeUndefined()
    })
  })

  test("默认 warmOnFirstOutput 关闭，候选 first-token 不自动开启", async () => {
    const messages: any[] = [streamingAssistant()]
    await withFake({ messages }, async (fake) => {
      await sessionCreated(fake)
      await firstToken(fake)
      await Bun.sleep(50)
      expect(await stored(fake)).toBeUndefined()
      expect(fake.warm.sessions.has(sessionID)).toBe(false)
      expect(fake.warm.firstOutputCandidates.has(sessionID)).toBe(false)
    })
  })

  test("session.created 只登记候选，first-token 自动替用户开启保温", async () => {
    const messages: any[] = []
    await withFake(
      { messages, warmOnFirstOutput: true, interval: "30ms", duration: "1h" },
      async (fake) => {
        await sessionCreated(fake)
        await Bun.sleep(50)
        expect(fake.warm.firstOutputCandidates.has(sessionID)).toBe(true)
        expect(await stored(fake)).toBeUndefined()
        expect(fake.warm.sessions.has(sessionID)).toBe(false)

        messages.push(streamingAssistant())
        await firstToken(fake)
        await waitFor(async () => (await stored(fake))?.enabled === true)
        expect(fake.warm.sessions.has(sessionID)).toBe(true)
        await waitFor(() => fake.updates.some((update) => update.title === "🌞 Test"))

        await stepStreamed(fake)
        await waitFor(() => fake.generated >= 1)
      },
    )
  })

  test("session.created 带 parentID 不登记候选", async () => {
    await withFake({ messages: [], warmOnFirstOutput: true }, async (fake) => {
      await sessionCreated(fake, { parentID: "ses_parent" })
      expect(fake.warm.firstOutputCandidates.has(sessionID)).toBe(false)
    })
  })

  test("warmOnFirstOutput 跳过子会话、不同 location、fork 和不允许的模型", async () => {
    await withFake({ messages: [], warmOnFirstOutput: true, parentID: "ses_parent" }, async (fake) => {
      await sessionCreated(fake)
      await firstToken(fake)
      await Bun.sleep(50)
      expect(await stored(fake)).toBeUndefined()
    })
    await withFake({ messages: [], warmOnFirstOutput: true, sessionLocation: "/other" }, async (fake) => {
      await sessionCreated(fake)
      await firstToken(fake)
      await Bun.sleep(50)
      expect(await stored(fake)).toBeUndefined()
    })
    await withFake({ messages: [], warmOnFirstOutput: true, fork: { sessionID: "ses_parent" } }, async (fake) => {
      await sessionCreated(fake)
      await firstToken(fake)
      await Bun.sleep(50)
      expect(await stored(fake)).toBeUndefined()
    })
    await withFake({ messages: [], warmOnFirstOutput: true, allow: false }, async (fake) => {
      await sessionCreated(fake)
      await firstToken(fake)
      await Bun.sleep(50)
      expect(await stored(fake)).toBeUndefined()
    })
  })

  test("已有历史消息的候选 first-token 不自动开启", async () => {
    const messages: any[] = [
      { ...openAssistant(Date.now() - 1000), id: "msg_prev" },
      streamingAssistant(),
    ]
    await withFake({ messages, warmOnFirstOutput: true }, async (fake) => {
      await sessionCreated(fake)
      await firstToken(fake)
      await Bun.sleep(50)
      expect(await stored(fake)).toBeUndefined()
      expect(fake.warm.firstOutputCandidates.has(sessionID)).toBe(false)
    })
  })

  test("存在 compaction/idle 历史的候选 first-token 不自动开启", async () => {
    const compaction = [{ id: "msg_compaction", type: "compaction", time: { created: 1 } }, streamingAssistant()]
    await withFake({ messages: compaction, warmOnFirstOutput: true }, async (fake) => {
      await sessionCreated(fake)
      await firstToken(fake)
      await Bun.sleep(50)
      expect(await stored(fake)).toBeUndefined()
    })

    const idle = [{ id: "msg_idle", type: "idle", time: { created: 1 }, outcome: "succeeded" }, streamingAssistant()]
    await withFake({ messages: idle, warmOnFirstOutput: true }, async (fake) => {
      await sessionCreated(fake)
      await firstToken(fake)
      await Bun.sleep(50)
      expect(await stored(fake)).toBeUndefined()
    })
  })

  test("模型级 warmOnFirstOutput 覆盖全局配置", async () => {
    await withFake(
      { messages: [streamingAssistant()], warmOnFirstOutput: false, models: { "provider/model": { warmOnFirstOutput: true } } },
      async (fake) => {
        await sessionCreated(fake)
        await firstToken(fake)
        await waitFor(async () => (await stored(fake))?.enabled === true)
      },
    )
    await withFake(
      { messages: [], warmOnFirstOutput: true, models: { "provider/model": { warmOnFirstOutput: false } } },
      async (fake) => {
        await sessionCreated(fake)
        await firstToken(fake)
        await Bun.sleep(50)
        expect(await stored(fake)).toBeUndefined()
      },
    )
  })

  test("warmOnFirstOutput 自动开启后可 /stop-warm，tombstone 阻止再次自动开启", async () => {
    const messages: any[] = [streamingAssistant()]
    await withFake(
      { messages, warmOnFirstOutput: true, interval: "1h", duration: "2h" },
      async (fake) => {
        await sessionCreated(fake)
        await firstToken(fake)
        await waitFor(async () => (await stored(fake))?.enabled === true)
        await fake.command("stop-warm")
        expect(await stored(fake)).toEqual({ enabled: false })
        expect(fake.warm.sessions.has(sessionID)).toBe(false)

        await firstToken(fake)
        await Bun.sleep(60)
        expect(await stored(fake)).toEqual({ enabled: false })
        expect(fake.generated).toBe(0)
        expect(fake.warm.sessions.has(sessionID)).toBe(false)
      },
    )
  })

  test("warmOnFirstOutput 写入的 enabled 记录重启后保留，首个请求恢复排期", async () => {
    const shared = createStorage()
    const first = await createFake({
      storage: shared,
      messages: [],
      warmOnFirstOutput: true,
      interval: "30ms",
      duration: "1h",
    })
    try {
      await sessionCreated(first)
      await firstToken(first)
      await waitFor(async () => {
        const record = (await Effect.runPromise(shared.get(key))) as { enabled?: boolean } | undefined
        return record?.enabled === true
      })
    } finally {
      await first.cleanup()
    }

    await withFake(
      { storage: shared, messages: [], interval: "30ms", duration: "1h" },
      async (fake) => {
        await waitFor(() => fake.warm.sessions.has(sessionID))
        await Bun.sleep(80)
        expect(fake.generated).toBe(0)
        await stepStarted(fake)
        await stepStreamed(fake)
        await waitFor(() => fake.generated >= 1)
      },
    )
  })

  test("restore 从 session.list 恢复候选时按条件预筛", async () => {
    const sessions = [
      sessionInfo("ses_new"),
      sessionInfo("ses_parent", { parentID: "ses_parent" }),
      sessionInfo("ses_fork", { fork: { sessionID: "ses_parent" } }),
      sessionInfo("ses_idle", { time: { created: 1, updated: 1, idle: 2 } }),
      sessionInfo("ses_outcome", { outcome: "succeeded" }),
      sessionInfo("ses_other", { location: { directory: "/other" } }),
    ]
    await withFake({ messages: [], sessions }, async (fake) => {
      await waitFor(() => fake.warm.firstOutputCandidates.has("ses_new"))
      expect([...fake.warm.firstOutputCandidates]).toEqual(["ses_new"])
    })
  })

  test("模型级 allow 覆盖全局 allow，非法 allow 导致加载失败", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created, usage, { providerID: "p", id: "m" })],
        allow: false,
        model: { providerID: "p", id: "m" },
        models: { "p/m": { allow: true, interval: "20ms", duration: "1h" } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
      },
    )
    await expect(
      createFake({ messages: [assistant(Date.now())], allow: "yes" as never }),
    ).rejects.toThrow(/allow/)
  })

  test("切到不允许的模型后保持 Stopped，切回允许模型再发请求会恢复", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        allow: false,
        interval: "20ms",
        duration: "1h",
        models: { "provider/model": { allow: true } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.title === "🌞 Test")

        await fake.run({
          id: eventID(),
          type: "session.model.selected",
          data: { sessionID, model: { providerID: "provider", id: "disabled" } },
        })
        await stepStarted(fake)
        await stepStreamed(fake)
        await waitFor(() => fake.title === "💤 Test")
        expect(await stored(fake)).toEqual({ enabled: true })
        await Bun.sleep(80)
        expect(fake.title).toBe("💤 Test")
        expect(fake.generated).toBe(0)

        await fake.run({
          id: eventID(),
          type: "session.model.selected",
          data: { sessionID, model: { providerID: "provider", id: "model" } },
        })
        await stepStarted(fake)
        await stepStreamed(fake)
        await waitFor(() => fake.title === "🌞 Test")
        await waitFor(() => fake.generated >= 1)
      },
    )
  })

  test("重启恢复不允许的模型时保持 dormant，可接收切回模型事件", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created, usage, { providerID: "provider", id: "short" })],
        model: { providerID: "provider", id: "short" },
        allow: false,
        initial: {
          [key]: {
            enabled: true,
            pingAnchorAt: created,
            pingModel: { providerID: "provider", id: "short" },
          },
        },
        interval: "20ms",
        duration: "1h",
        models: { "provider/model": { allow: true } },
      },
      async (fake) => {
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(80)
        expect(fake.generated).toBe(0)

        await fake.run({
          id: eventID(),
          type: "session.model.selected",
          data: { sessionID, model: { providerID: "provider", id: "model" } },
        })
        await stepStarted(fake)
        await stepStreamed(fake)
        await waitFor(() => fake.title === "🌞 Test")
        await waitFor(() => fake.generated >= 1)
      },
    )
  })

  test("duration 边界按 timer 触发时刻判断，到点后不再 ping", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], interval: "40ms", duration: "70ms" },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(100)
        expect(fake.generated).toBe(1)
      },
    )
  })

  test("compaction 立即停止并取消 timer", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "500ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.updates.some((update) => update.title === "🌞 Test"))

      await compactionStarted(fake)
      await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))

      await Bun.sleep(100)
      expect(fake.generated).toBe(0)
    })
  })

  test("off 时锚点仍有效则保留 tombstone，并去掉标题标记", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created), pingModel: defaultModel } },
        interval: "1h",
        duration: "1h",
      },
      async (fake) => {
        await waitFor(() => fake.updates.some((update) => update.title === "🌞 Test"))

        await fake.command("stop-warm")
        await waitFor(async () => (await stored(fake))?.enabled === false)
        await waitFor(() => fake.updates.some((update) => update.title === "Test"))
      },
    )
  })

  test("off 后窗口内重新开启沿用 ping 锚点", async () => {
    const now = Date.now()
    const shared = createStorage({
      [key]: { enabled: true, pingAnchorAt: anchorOf(now - 5 * 60_000), pingModel: defaultModel },
    })
    await withFake(
      {
        messages: [assistant(now - 40 * 60_000)],
        storage: shared,
        model: { providerID: "provider", id: "model" },
        models: { "provider/model": { interval: "25m", duration: "2h" } },
      },
      async (fake) => {
        await waitFor(() => fake.updates.some((update) => update.title === "🌞 Test"))

        await fake.command("stop-warm")
        await waitFor(async () => (await stored(fake))?.enabled === false)
        expect((await stored(fake))?.pingAnchorAt).toBe(now - 5 * 60_000)

        await fake.command("keep-warm")
        await waitFor(async () => (await stored(fake))?.enabled === true)
        await waitFor(() => fake.updates.some((update) => update.title === "🌞 Test"))
      },
    )
  })

  test("off 后超窗重新开启进入 Stopped 并保留 ping 锚点", async () => {
    const now = Date.now()
    const shared = createStorage({
      [key]: { enabled: false, pingAnchorAt: anchorOf(now - 5 * 60_000), pingModel: defaultModel },
    })
    await withFake(
      {
        messages: [assistant(now - 3 * 60 * 60_000)],
        storage: shared,
        model: { providerID: "provider", id: "model" },
        models: { "provider/model": { interval: "25m", duration: "2h" } },
      },
      async (fake) => {
        await fake.command("keep-warm")
        await waitFor(async () => (await stored(fake))?.enabled === true)
        expect((await stored(fake))?.pingAnchorAt).toBe(now - 5 * 60_000)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        expect(fake.generated).toBe(0)
      },
    )
  })

  test("启动时清理过期 disabled tombstone，保留未过期记录", async () => {
    const fresh = await createFake({
      messages: [],
      initial: { [key]: { enabled: false, pingAnchorAt: anchorOf(Date.now()), pingModel: defaultModel } },
      interval: "5m",
    })
    try {
      expect((await stored(fresh))?.enabled).toBe(false)
    } finally {
      await fresh.cleanup()
    }

    const stale = await createFake({
      messages: [],
      initial: {
        [key]: { enabled: false, pingAnchorAt: anchorOf(Date.now() - 10 * 60_000), pingModel: defaultModel },
      },
      interval: "5m",
    })
    try {
      expect(await stored(stale)).toBeUndefined()
    } finally {
      await stale.cleanup()
    }
  })

  test("启动清理 disabled tombstone：无锚点或缺模型删除，未过期时不看当前模型", async () => {
    const created = Date.now()
    const noAnchor = await createFake({
      messages: [],
      initial: { [key]: { enabled: false } },
      interval: "5m",
    })
    try {
      expect(await stored(noAnchor)).toBeUndefined()
    } finally {
      await noAnchor.cleanup()
    }

    const noModel = await createFake({
      messages: [],
      initial: { [key]: { enabled: false, pingAnchorAt: created } },
      interval: "5m",
    })
    try {
      expect(await stored(noModel)).toBeUndefined()
    } finally {
      await noModel.cleanup()
    }

    const pinned = {
      enabled: false,
      pingAnchorAt: created,
      pingModel: { providerID: "other", id: "model" },
    }
    const mismatch = await createFake({
      messages: [],
      initial: { [key]: pinned },
      interval: "5m",
    })
    try {
      expect(await stored(mismatch)).toEqual(pinned)
    } finally {
      await mismatch.cleanup()
    }

    const variantMismatch = await createFake({
      messages: [],
      model: { providerID: "provider", id: "model", variant: "fast" },
      initial: {
        [key]: { enabled: false, pingAnchorAt: created, pingModel: defaultModel },
      },
      interval: "5m",
    })
    try {
      expect((await stored(variantMismatch))?.enabled).toBe(false)
    } finally {
      await variantMismatch.cleanup()
    }

    const switched = await createFake({
      messages: [
        assistant(created - 1000),
        {
          id: "msg_switch",
          type: "model-switched",
          time: { created: DateTime.makeUnsafe(created + 10) },
          model: defaultModel,
        },
      ],
      initial: {
        [key]: { enabled: false, pingAnchorAt: created, pingModel: defaultModel },
      },
      interval: "5m",
    })
    try {
      expect((await stored(switched))?.enabled).toBe(false)
    } finally {
      await switched.cleanup()
    }
  })

  test("disabled tombstone 过期按 pingModel 自己的窗口判断", async () => {
    const now = Date.now()
    const fake = await createFake({
      messages: [],
      model: defaultModel,
      models: { "provider/model": { interval: "1m" } },
      initial: {
        [key]: { enabled: false, pingAnchorAt: now - 2 * 60_000, pingModel: defaultModel },
      },
      interval: "5m",
    })
    try {
      expect(await stored(fake)).toBeUndefined()
    } finally {
      await fake.cleanup()
    }
  })

  test("启动清理 disabled tombstone：会话 NotFound 时新鲜记录先保留", async () => {
    const created = Date.now()
    const fake = await createFake({
      messages: [],
      initial: {
        [key]: { enabled: false, pingAnchorAt: created, pingModel: defaultModel },
      },
      interval: "5m",
      getError: { _tag: "Session.NotFoundError", sessionID },
    })
    try {
      expect((await stored(fake))?.enabled).toBe(false)
    } finally {
      await fake.cleanup()
    }
  })

  test("启动恢复丢弃没有 pingModel 的旧 ping 锚点", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created) } },
        interval: "1h",
        duration: "2h",
      },
      async (fake) => {
        await waitFor(async () => (await stored(fake))?.pingAnchorAt === undefined)
        expect(await stored(fake)).toEqual({ enabled: true })
      },
    )
  })

  test("重启恢复：tombstone 不恢复，enabled 会话重新排期", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created), pingModel: defaultModel } },
        interval: "30ms",
        duration: "1h",
      },
      async (fake) => {
        await waitFor(() => fake.generated >= 1)
      },
    )
  })

  test("重启恢复：disabled tombstone 不恢复", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: { [key]: { enabled: false, pingAnchorAt: anchorOf(created), pingModel: defaultModel } },
        interval: "20ms",
        duration: "1h",
      },
      async (fake) => {
        await Bun.sleep(100)
        expect(fake.generated).toBe(0)
      },
    )
  })

  test("重启恢复后按 ping 自命中率判定 miss", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: {
          [key]: {
            enabled: true,
            pingAnchorAt: created + 10,
            pingModel: defaultModel,
          },
        },
        interval: "40ms",
        duration: "1h",
        usage: { input: 300, output: 1, reasoning: 0, cache: { read: 700, write: 0 } },
      },
      async (fake) => {
        await waitFor(() => fake.generated >= 1)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
      },
    )
  })

  test("timer 的 session.get 期间 compaction 排在后面，ping 后停止", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], interval: "20ms", duration: "1h", getDelayMs: 700 },
      async (fake) => {
        const baseline = fake.getCount
        await fake.command()
        // enable 自己会 get 一次；等到 timer 也进入 session.get（慢 get 还没返回）再取消。
        await waitFor(() => fake.getCount >= baseline + 2, 5000)
        await compactionStarted(fake)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"), 3000)
        await Bun.sleep(900)
        // session.get 在队列内，compaction 只能排在其后；timer 先 ping 一次，然后 compaction 停止。
        expect(fake.generated).toBe(1)
      },
    )
  })

  test("session.deleted 清理已知会话的 timer 和 storage", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(async () => (await stored(fake))?.enabled === true)

      await fake.run({ id: "evt_deleted", type: "session.deleted", data: { sessionID } })
      await waitFor(async () => (await stored(fake)) === undefined)
      expect(fake.generated).toBe(0)
    })
  })

  test("首次 cache_miss 容忍并继续排期，连续第二次 miss 停止", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "150ms",
        duration: "1h",
        usage: { input: 300, output: 1, reasoning: 0, cache: { read: 700, write: 0 } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
        await waitFor(async () => typeof (await stored(fake))?.pingAnchorAt === "number")
        expect(fake.updates.some((update) => update.title === "💤 Test")).toBe(false)
        expect(fake.title).toBe("🌞 Test")

        await waitFor(() => fake.generated >= 2)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(200)
        expect(fake.generated).toBe(2)
      },
    )
  })

  test("中间命中清零连续 miss 计数", async () => {
    const liveUsage = { input: 300, output: 1, reasoning: 0, cache: { read: 700, write: 0 } }
    await withFake(
      {
        messages: [assistant(Date.now())],
        interval: "120ms",
        duration: "1h",
        usage: liveUsage,
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)

        liveUsage.input = 100
        liveUsage.cache.read = 1000
        await waitFor(() => fake.generated >= 2)

        liveUsage.input = 300
        liveUsage.cache.read = 700
        await waitFor(() => fake.generated >= 3)
        await waitFor(() => fake.logs.filter(({ message }) => message[0] === "ping_result").length >= 3)
        expect(fake.updates.some((update) => update.title === "💤 Test")).toBe(false)

        await waitFor(() => fake.generated >= 4)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(200)
        expect(fake.generated).toBe(4)
      },
    )
  })

  test("ping 失败直接停止，不再排期", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], interval: "30ms", duration: "1h", generateThrows: true },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))

        await Bun.sleep(120)
        expect(fake.generated).toBe(1)
      },
    )
  })

  test("busy 不阻止 ping，只拦 requestStreaming", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "20ms",
        duration: "1h",
        busy: created,
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
      },
    )
  })

  test("Streamed 后失败仍继续保温，不依赖 usage", async () => {
    await withFake(
      {
        messages: [],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(Date.now()), pingModel: defaultModel } },
        interval: "30ms",
        duration: "1h",
      },
      async (fake) => {
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))

        await stepStarted(fake)
        await stepStreamed(fake)
        await stepFailed(fake)

        await waitFor(() => fake.generated >= 1)
        expect(fake.updates.some((update) => update.title === "🌞 Test")).toBe(true)
      },
    )
  })

  test("只管理 session 所在 location 的会话", async () => {
    const shared = createStorage()
    const created = Date.now()
    const first = await createFake({
      messages: [assistant(created)],
      interval: "30ms",
      duration: "1h",
      storage: shared,
      location: "/a",
      sessionLocation: "/a",
    })
    let other: Awaited<ReturnType<typeof createFake>> | undefined
    try {
      await first.command()
      await waitFor(() => first.generated >= 1)

      other = await createFake({
        messages: [assistant(created)],
        interval: "30ms",
        duration: "1h",
        storage: shared,
        location: "/b",
        sessionLocation: "/a",
      })
      await Bun.sleep(200)

      expect(other.generated).toBe(0)
      expect((await stored(other))?.enabled).toBe(true)
    } finally {
      await first.cleanup()
      await other?.cleanup()
    }
  })

  test("已归档会话上开启被拒绝，并保持归档", async () => {
    await withFake({ messages: [], archived: Date.now() }, async (fake) => {
      await expect(fake.command()).rejects.toThrow("已归档")
      expect(await stored(fake)).toBeUndefined()
    })
  })

  test("cleanup 期间已在处理的 enable 命令完成", async () => {
    const fake = await createFake({ messages: [assistant(Date.now())], interval: "1h", getDelayMs: 100 })
    const pending = fake.command().catch((error: unknown) => error as Error)
    await fake.cleanup()
    const result = await pending
    expect(result).toBeUndefined()
  })

  test("cleanup 未返回时命令立即失败", async () => {
    const shared = createStorage()
    const originalSet = shared.set
    let blocked = false
    let release: (() => void) | undefined
    shared.set = (k, v) =>
      Effect.gen(function* () {
        if (blocked) {
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                release = () => {
                  blocked = false
                  resolve()
                }
              }),
          )
        }
        yield* originalSet(k, v)
      })

    const fake = await createFake({
      storage: shared,
      messages: [assistant(Date.now())],
      interval: "20ms",
      duration: "1h",
    })
    let cleaning: Promise<void> | undefined
    try {
      await fake.command()
      blocked = true
      await waitFor(() => fake.generated >= 1)
      await waitFor(() => release !== undefined)

      cleaning = fake.cleanup()
      // drain 开始会 dispose 命令；等到这个信号再确认命令入口已拒绝。写入仍被阻塞，cleanup 不会返回。
      await fake.disposeStarted
      const result = await fake.command().catch((error: unknown) => error as Error)
      expect(result instanceof Error ? result.message : "").toContain("实例已关闭")

      release?.()
      await cleaning
    } finally {
      release?.()
      await cleaning?.catch(() => undefined)
      await fake.cleanup().catch(() => undefined)
    }
  })

  test("enable 写盘期间 cleanup，命令按成功结算", async () => {
    const shared = createStorage()
    const originalSet = shared.set
    let blocked = false
    let release: (() => void) | undefined
    shared.set = (k, v) =>
      Effect.gen(function* () {
        if (blocked) {
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                release = resolve
              }),
          )
        }
        yield* originalSet(k, v)
      })

    const fake = await createFake({ storage: shared, messages: [assistant(Date.now())] })
    let cleaning: Promise<void> | undefined
    try {
      blocked = true
      const pending = fake.command()
      await waitFor(() => release !== undefined)

      cleaning = fake.cleanup()
      blocked = false
      release?.()
      await pending
      await cleaning

      expect((await stored(fake))?.enabled).toBe(true)
    } finally {
      release?.()
      await cleaning?.catch(() => undefined)
      await fake.cleanup().catch(() => undefined)
    }
  })

  test("启动时发现归档会话会写 tombstone 并剥离标题标记", async () => {
    const created = Date.now()
    let fake: Awaited<ReturnType<typeof createFake>> | undefined
    try {
      fake = await createFake({
        messages: [assistant(created)],
        title: "🌞 Test",
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created), pingModel: defaultModel } },
        archived: Date.now(),
      })
      await waitFor(async () => (await stored(fake!))?.enabled === false)
      expect((await stored(fake))?.pingAnchorAt).toBeDefined()
      await waitFor(() => fake!.title === "Test")
    } finally {
      await fake?.cleanup()
    }
  })

  test("archive-warm 先归档再停止保温并剥离标题标记", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")

      await fake.command("archive-warm")
      expect(fake.updates.some((update) => update.archived === true)).toBe(true)
      await waitFor(() => fake.title === "Test")
      await waitFor(async () => (await stored(fake))?.enabled === false)
      await waitFor(() => !fake.warm.sessions.has(sessionID))
    })
  })

  test("archive-warm 归档失败时不停止保温", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")
      fake.setSessionUpdateError(new Error("archive failed"))

      await expect(fake.command("archive-warm")).rejects.toThrow("archive failed")
      expect((await stored(fake))?.enabled).toBe(true)
      expect(fake.warm.sessions.has(sessionID)).toBe(true)
      expect(fake.title).toBe("🌞 Test")
    })
  })

  test("archive-warm 拒绝已归档会话", async () => {
    await withFake({ messages: [], archived: Date.now() }, async (fake) => {
      await expect(fake.command("archive-warm")).rejects.toThrow("会话已归档")
      expect(fake.updates.some((update) => update.archived !== undefined)).toBe(false)
    })
  })

  test("unarchive-warm 取消归档并保持 Off、剥离标记", async () => {
    const created = Date.now()
    const shared = createStorage()
    await withFake(
      { messages: [assistant(created)], title: "💤 Parent", archived: created, storage: shared, interval: "1h" },
      async (fake) => {
        await Effect.runPromise(
          shared.set(key, { enabled: true, pingAnchorAt: created, pingModel: defaultModel }),
        )

        await fake.command("unarchive-warm")
        expect(fake.updates.some((update) => update.archived === false)).toBe(true)
        await waitFor(() => fake.title === "Parent")
        await waitFor(async () => (await stored(fake))?.enabled === false)
        const record = (await stored(fake)) as { enabled?: boolean; pingAnchorAt?: number }
        expect(record?.enabled).toBe(false)
        expect(record?.pingAnchorAt).toBe(created)
        expect(fake.generated).toBe(0)
      },
    )
  })

  test("unarchive-warm 归档更新失败时保持原状", async () => {
    const created = Date.now()
    await withFake({ messages: [], title: "💤 Parent", archived: created }, async (fake) => {
      fake.setSessionUpdateError(new Error("unarchive failed"))

      await expect(fake.command("unarchive-warm")).rejects.toThrow("unarchive failed")
      expect(fake.title).toBe("💤 Parent")
      expect(fake.updates.some((update) => update.archived !== undefined)).toBe(false)
    })
  })

  test("unarchive-warm 拒绝未归档会话", async () => {
    await withFake({ messages: [], title: "Test" }, async (fake) => {
      await expect(fake.command("unarchive-warm")).rejects.toThrow("会话未归档")
      expect(fake.updates.some((update) => update.archived !== undefined)).toBe(false)
    })
  })

  test("session.get 抛非 404 错误时保留存储记录", async () => {
    const created = Date.now()
    let fake: Awaited<ReturnType<typeof createFake>> | undefined
    try {
      fake = await createFake({
        messages: [assistant(created)],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created), pingModel: defaultModel } },
        getError: new Error("database is busy"),
      })
      expect(await stored(fake)).toBeDefined()
    } finally {
      await fake?.cleanup()
    }
  })

  test("session.get 抛 Session.NotFoundError 时删除存储记录", async () => {
    const created = Date.now()
    let fake: Awaited<ReturnType<typeof createFake>> | undefined
    try {
      fake = await createFake({
        messages: [assistant(created)],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created), pingModel: defaultModel } },
        getError: { _tag: "Session.NotFoundError", sessionID },
      })
      expect(await stored(fake)).toBeUndefined()
    } finally {
      await fake?.cleanup()
    }
  })

  test("off 没有 ping 锚点时仍写 disabled 记录", async () => {
    const shared = createStorage()
    const fake = await createFake({ messages: [assistant(Date.now())], interval: "1h", duration: "1h", storage: shared })
    await fake.command()
    await waitFor(async () => (await stored(fake))?.enabled === true)

    await fake.command("stop-warm")
    const value = (await Effect.runPromise(shared.get(key))) as { enabled?: boolean; pingAnchorAt?: number } | undefined
    expect(value?.enabled).toBe(false)
    expect(value?.pingAnchorAt).toBeUndefined()
    await fake.cleanup()
  })

  test("off 时存储读取失败，命令失败且保持保温", async () => {
    const shared = createStorage()
    const originalGet = shared.get
    const fake = await createFake({ messages: [assistant(Date.now())], interval: "1h", storage: shared })
    try {
      await fake.command()
      await waitFor(async () => (await stored(fake))?.enabled === true)

      shared.get = () => Effect.fail(new Error("storage down"))
      await expect(fake.command("stop-warm")).rejects.toThrow("storage down")

      shared.get = originalGet
      expect((await stored(fake))?.enabled).toBe(true)
    } finally {
      shared.get = originalGet
      await fake.cleanup()
    }
  })

  test("off 写 tombstone 失败时命令失败，记录保持 enabled", async () => {
    const created = Date.now()
    const shared = createStorage({ [key]: { enabled: true, pingAnchorAt: anchorOf(created), pingModel: defaultModel } })
    const originalSet = shared.set
    let failWrites = false
    const fake = await createFake({
      messages: [assistant(created)],
      interval: "1h",
      storage: shared,
    })
    try {
      await waitFor(async () => (await stored(fake))?.enabled === true)

      failWrites = true
      shared.set = (k, v) => (failWrites ? Effect.fail(new Error("disk full")) : originalSet(k, v))
      await expect(fake.command("stop-warm")).rejects.toThrow("disk full")

      failWrites = false
      shared.set = originalSet
      expect((await stored(fake))?.enabled).toBe(true)
    } finally {
      failWrites = false
      shared.set = originalSet
      await fake.cleanup()
    }
  })

  test("off 会等前一个 ping 的持久化，最终记录为 disabled", async () => {
    const shared = createStorage()
    const originalSet = shared.set
    let delayPersist = false
    let persistStarted = false
    shared.set = (k, v) =>
      Effect.gen(function* () {
        const stored = v as { enabled?: boolean; pingAnchorAt?: number } | undefined
        if (delayPersist && stored?.enabled === true && stored.pingAnchorAt !== undefined) {
          persistStarted = true
          yield* Effect.sleep(20)
        }
        yield* originalSet(k, v)
      })

    const fake = await createFake({
      messages: [assistant(Date.now())],
      interval: "100ms",
      duration: "1h",
      storage: shared,
    })
    try {
      await fake.command()
      delayPersist = true
      await waitFor(() => fake.generated >= 1)
      await waitFor(() => persistStarted)

      await fake.command("stop-warm")

      delayPersist = false
      expect((await stored(fake))?.enabled).toBe(false)
    } finally {
      delayPersist = false
      shared.set = originalSet
      await fake.cleanup()
    }
  })

  test("move 后源实例停止，目标 location 接管", async () => {
    const shared = createStorage()
    const created = Date.now()
    const source = await createFake({
      messages: [assistant(created)],
      interval: "30ms",
      duration: "1h",
      storage: shared,
      location: "/a",
      sessionLocation: "/a",
    })
    let target: Awaited<ReturnType<typeof createFake>> | undefined
    const targetMessages = [assistant(Date.now())]
    try {
      await source.command()
      await waitFor(() => source.generated >= 1)
      expect(source.warm.sessions.has(sessionID)).toBe(true)

      target = await createFake({
        messages: targetMessages,
        interval: "30ms",
        duration: "1h",
        storage: shared,
        location: "/b",
        sessionLocation: "/a",
      })
      await Bun.sleep(80)
      expect(target!.generated).toBe(0)

      targetMessages[0]!.time.created = DateTime.makeUnsafe(Date.now())
      source.setSessionLocation("/b")
      target!.setSessionLocation("/b")
      await source.run({ id: "evt_moved", type: "session.moved", data: { sessionID } })
      await target!.run({ id: "evt_moved", type: "session.moved", data: { sessionID } })

      await waitFor(() => target!.generated >= 1)
      await waitFor(() => source.warm.sessions.size === 0 && source.warm.queues.size === 0)
      expect(target!.warm.sessions.has(sessionID)).toBe(true)
      // 源实例可能有一次已经在飞的 ping，等它落地再确认不再新增。
      await Bun.sleep(120)
      const stoppedAt = source.generated
      await Bun.sleep(150)
      expect(source.generated).toBe(stoppedAt)
      expect(source.warm.sessions.size).toBe(0)
      expect(source.warm.queues.size).toBe(0)
    } finally {
      await source.cleanup()
      await target?.cleanup()
    }
  })

  test("setup 期间进入 pending，flush 后入队", async () => {
    const { warm, run } = createQueueWarm({
      sessions: new Map<string, unknown>([["s1", { id: "s1" }]]),
    })

    await run(
      Effect.gen(function* () {
        yield* warm.ensureQueue("s1")
        yield* warm.emit({ type: "session.deleted", sessionId: "s1" })
      }),
    )
    await Bun.sleep(20)
    expect(warm.pending?.length ?? 0).toBe(1)
    expect(Queue.sizeUnsafe(warm.queues.get("s1")!.events)).toBe(0)

    await run(warm.flushPending())
    await waitFor(() => warm.queues.get("s1") === undefined)
    expect(warm.pending).toBeUndefined()
    await run(warm.drainQueues())
  })

  test("无 runtime 的生命周期事件处理后回收队列", async () => {
    const { warm, run } = createQueueWarm()
    await run(warm.ensureQueue("s1"))
    warm.pending = undefined

    await run(warm.emit({ type: "session.deleted", sessionId: "s1" }))
    await waitFor(() => warm.queues.get("s1") === undefined)
    await run(warm.drainQueues())
  })

  test("ensureQueue 幂等", async () => {
    const { warm, run } = createQueueWarm()
    const first = await run(warm.ensureQueue("s1"))
    const second = await run(warm.ensureQueue("s1"))
    expect(second).toBe(first)
    await run(warm.drainQueues())
  })

  test("cleanup 关闭队列子 scope，不泄漏", async () => {
    await withFake({ messages: [] }, async (fake) => {
      const queueScope = fake.warm.queueScope
      await fake.cleanup()
      expect(queueScope.state._tag).toBe("Closed")
    })
  })

  test("drain 唤醒空队列并回收", async () => {
    const { warm, run } = createQueueWarm()
    const queue = await run(warm.ensureQueue("s1"))

    expect(warm.queues.get("s1")).toBe(queue)
    await run(warm.drainQueues())
    expect(warm.queues.get("s1")).toBeUndefined()
  })

  test("会话关闭后在途 ping 仍会入队并让 drain 结束", async () => {
    const { warm, run } = createQueueWarm()
    await run(warm.ensureQueue("s1"))
    warm.pending = undefined
    const queue = warm.queues.get("s1")!

    // 会话已关闭（sessions 为空），但 ping 完成事件仍应入队并处理，让 worker 自然退出。
    queue.ping = await run(
      Effect.sleep(30).pipe(
        Effect.andThen(warm.emit({ type: "ping.failed", sessionId: "s1", pingId: 0, error: "late", durationMs: 0 })),
        Effect.forkDetach,
      ),
    )

    const result = await run(warm.drainQueues().pipe(Effect.timeoutOption(500)))
    expect(Option.isSome(result)).toBe(true)
    expect(warm.queues.get("s1")).toBeUndefined()
  })

  test("stop-warm 后在途 ping 仍会落地并让 cleanup 完成", async () => {
    const fake = await createFake({
      messages: [assistant(Date.now())],
      interval: "10ms",
      duration: "1h",
      generateDelayMs: 120,
    })
    await fake.command("keep-warm")
    await waitFor(() => fake.generated >= 1)
    await fake.command("stop-warm")

    const cleaned = await Promise.race([
      fake.cleanup().then(() => true),
      Bun.sleep(500).then(() => false),
    ])
    expect(cleaned).toBe(true)
  })

  test("drain 之后 ensureQueue 拒绝新建队列，intent 不复活运行时", async () => {
    const sessions = new Map<string, unknown>()
    const writes: unknown[] = []
    const created = DateTime.makeUnsafe(Date.now())
    const { warm, run } = createQueueWarm({
      sessions,
      ctx: {
        storage: {
          get: () => Effect.succeed(undefined),
          set: (_key: string, value: unknown) =>
            Effect.sync(() => {
              writes.push(value)
            }),
          remove: () => Effect.void,
        },
        session: {
          get: () =>
            Effect.succeed({
              id: sessionID,
              parentID: undefined,
              time: { created: DateTime.makeUnsafe(0), archived: undefined },
              location: { directory: "/project" },
              model: undefined,
              title: "",
            }),
          context: () =>
            Effect.succeed([
              {
                type: "assistant",
                tokens: { input: 1, cache: { read: 1, write: 0 } },
                time: { created },
              },
            ]),
          update: () => Effect.void,
        },
        model: { list: () => Effect.succeed({ data: [] }) },
      },
    })

    warm.pending = undefined
    await run(warm.drainQueues())

    // drain 后 intent 要么失败，要么被丢弃；两种结果都不能再写盘或创建运行时。
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* warm.ensureQueue("s1")
        const reply = yield* Deferred.make<void, unknown>()
        yield* warm.emit({ type: "intent.enable", sessionId: "s1", reply })
        yield* Deferred.await(reply)
      }).pipe(Effect.provideService(WarmCoreService, warm as never)),
    )

    expect(Exit.isFailure(exit) || (writes.length === 0 && sessions.size === 0)).toBe(true)
  })

  test("restore 在间隔边界后 5s 内补发一次 ping", async () => {
    const created = Date.now() - 31_000
    const shared = createStorage({ [key]: { enabled: true, pingAnchorAt: created, pingModel: defaultModel } })
    await withFake(
      { storage: shared, messages: [assistant(created)], interval: "30s", duration: "1h" },
      async (fake) => {
        await waitFor(() => fake.generated >= 1)
        expect(fake.generated).toBe(1)
      },
    )
  })

  test("restore 超过 grace 仍停止", async () => {
    const created = Date.now() - 40_000
    const shared = createStorage({ [key]: { enabled: true, pingAnchorAt: created, pingModel: defaultModel } })
    await withFake(
      { storage: shared, messages: [assistant(created)], interval: "30s", duration: "1h" },
      async (fake) => {
        await waitFor(() => fake.updates.some((update) => update.title === "💤 Test"))
        await Bun.sleep(80)
        expect(fake.generated).toBe(0)
      },
    )
  })

  test("takeover 等待在途 ping 落盘", async () => {
    const oldFake = await createFake({
      messages: [assistant(Date.now())],
      interval: "20ms",
      duration: "1h",
      generateDelayMs: 120,
    })
    let newFake: Fake | undefined
    try {
      await oldFake.command()
      await waitFor(() => oldFake.generated >= 1)

      newFake = await createFake({ messages: [assistant(Date.now())], interval: "1h", duration: "1h" })
      await Bun.sleep(200)

      // drain 会等在途 ping，锚点必须保留。
      expect((await stored(oldFake))?.pingAnchorAt).toBeDefined()
    } finally {
      await oldFake.cleanup()
      await newFake?.cleanup()
    }
  })

  test("takeover 等待 in-flight handler 完成", async () => {
    const shared = createStorage()
    const originalSet = shared.set
    let delayed = false
    shared.set = (k, v) =>
      Effect.gen(function* () {
        if (delayed) yield* Effect.sleep(80)
        yield* originalSet(k, v)
      })

    const messages = [assistant(Date.now())]
    const oldFake = await createFake({ storage: shared, messages, interval: "30ms", duration: "1h" })
    let newFake: Fake | undefined
    try {
      await oldFake.command()
      delayed = true
      await waitFor(() => oldFake.generated >= 1)

      newFake = await createFake({ storage: shared, messages, interval: "30ms", duration: "1h" })
      await waitFor(() => newFake!.generated >= 1)

      expect((await stored(newFake))?.pingAnchorAt).toBeDefined()
    } finally {
      await oldFake.cleanup()
      await newFake?.cleanup()
    }
  })

  test("新实例 takeover 后旧实例停止 ping", async () => {
    const shared = createStorage()
    const messages = [assistant(Date.now())]
    const oldFake = await createFake({ storage: shared, messages, interval: "30ms", duration: "1h" })
    let newFake: Fake | undefined
    try {
      await oldFake.command()
      await waitFor(() => oldFake.generated >= 1)

      newFake = await createFake({ storage: shared, messages, interval: "30ms", duration: "1h" })
      await waitFor(() => newFake!.generated >= 1)

      const stoppedAt = oldFake.generated
      await Bun.sleep(120)
      expect(oldFake.generated).toBe(stoppedAt)
    } finally {
      await oldFake.cleanup()
      await newFake?.cleanup()
    }
  })

  test("RPC snapshot 返回 off 配置和 tombstone 证据", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: { [key]: { enabled: false, pingAnchorAt: anchorOf(created), pingModel: defaultModel } },
        interval: "30m",
        duration: "12h",
      },
      async (fake) => {
        const snap = await fake.rpcCall("snapshot")
        expect(snap).toMatchObject({
          sessionID,
          enabled: false,
          phase: "off",
          intervalMs: 30 * 60_000,
          durationMs: 12 * 3_600_000,
          intervalSource: "global",
          minHitRate: 0.8,
          pingAnchorAt: created,
          missStreak: 0,
        })
        expect(snap.cumHitRate).toBeCloseTo(1000 / 1101)
        expect(snap.nextPingAt).toBeUndefined()
        expect(snap.lastPing).toBeUndefined()
      },
    )
  })

  test("RPC snapshot 返回配置的 minHitRate", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: { [key]: { enabled: false } },
        minHitRate: 0.95,
      },
      async (fake) => {
        const snap = await fake.rpcCall("snapshot")
        expect(snap.minHitRate).toBe(0.95)
      },
    )
  })

  test("RPC snapshot 返回逐条请求摘要（messages 下标、id、tokens、命中率）", async () => {
    const created = Date.now()
    const later = created + 1000
    const messages = [
      { id: "msg_user", type: "user", time: { created: DateTime.makeUnsafe(created - 500) }, content: [] },
      assistant(created),
      assistant(later, { input: 100, output: 2, reasoning: 0, cache: { read: 2000, write: 0 } }),
    ]
    await withFake({ messages }, async (fake) => {
      const snap = await fake.rpcCall("snapshot")
      expect(snap.requests).toHaveLength(2)
      expect(snap.requests[0]).toMatchObject({
        index: 1,
        id: `msg_${created}`,
        at: created,
        input: 100,
        cacheRead: 1000,
        output: 1,
        total: 1100,
      })
      expect(snap.requests[0]!.hitRate).toBeCloseTo(1000 / 1100)
      expect(snap.requests[1]).toMatchObject({
        index: 2,
        id: `msg_${later}`,
        cacheRead: 2000,
        total: 2100,
      })
      expect(snap.requests[1]!.hitRate).toBeCloseTo(2000 / 2100)
    })
  })

  test("RPC snapshot 反映 scheduled、nextPingAt 和最近 ping，并推送 changed", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "30ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(async () => (await fake.rpcCall("snapshot")).lastPing?.result === "warm")

      const snap = await fake.rpcCall("snapshot")
      expect(snap.enabled).toBe(true)
      expect(snap.phase).toBe("scheduled")
      expect(snap.stopReason).toBeUndefined()
      expect(typeof snap.nextPingAt).toBe("number")
      expect(snap.expiresAt).toBe(created + 3_600_000)
      expect(snap.lastPing?.hitRate).toBeCloseTo(1000 / 1101)
      expect(snap.lastPing?.missStreak).toBe(0)
      const change = fake.rpcEmits.find((e) => e.name === "changed" && e.data.sessionID === sessionID)
      expect(change?.data.phase).toBe("scheduled")
      expect(change?.data.cumHitRate).toBeCloseTo(1000 / 1101)
      const status = await fake.rpcCall("status")
      expect(status.phase).toBe("scheduled")
      expect(status.cumHitRate).toBeCloseTo(1000 / 1101)
    })
  })

  test("RPC snapshot 提供 stopReason，compaction 后进入 stopped", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")

      await compactionStarted(fake)
      await waitFor(async () => (await fake.rpcCall("snapshot")).phase === "stopped")

      const snap = await fake.rpcCall("snapshot")
      expect(snap.enabled).toBe(true)
      expect(snap.stopReason).toBe("compacted")
      expect(snap.nextPingAt).toBeUndefined()
    })
  })

  test("RPC enable/disable 复用命令语义并推送 changed", async () => {
    await withFake({ messages: [], allow: true }, async (fake) => {
      await fake.rpcCall("enable")
      await waitFor(async () => (await fake.rpcCall("snapshot")).enabled === true)
      let snap = await fake.rpcCall("snapshot")
      expect(snap.phase).toBe("stopped")
      expect(snap.stopReason).toBe("no_request")

      await fake.rpcCall("disable")
      await waitFor(async () => (await fake.rpcCall("snapshot")).phase === "off")
      snap = await fake.rpcCall("snapshot")
      expect(snap.enabled).toBe(false)
      expect(snap.stopReason).toBeUndefined()
      expect(fake.rpcEmits.filter((e) => e.name === "changed").length).toBeGreaterThanOrEqual(2)
    })
  })

  test("时长单位别名按精确映射解析", () => {
    expect(readConfig({ interval: "5 milliseconds" }).intervalMs).toBe(5)
    expect(readConfig({ interval: "5 millisecond" }).intervalMs).toBe(5)
    expect(readConfig({ interval: "2 seconds" }).intervalMs).toBe(2000)
    expect(readConfig({ interval: "3 minutes" }).intervalMs).toBe(180_000)
    expect(readConfig({ interval: "4 hours" }).intervalMs).toBe(4 * 3_600_000)
    expect(readConfig({ interval: "2 days" }).intervalMs).toBe(2 * 86_400_000)
    expect(readConfig({ duration: "6ms" }).durationMs).toBe(6)
    expect(readConfig({ models: { "p/m": { interval: "7 minutes" } } }).models["p/m"]?.intervalMs).toBe(420_000)
  })

  test("非法字符串时长配置加载失败", () => {
    const huge = `${"9".repeat(400)}d`
    for (const bad of ["0ms", "0s", "0 minutes", huge]) {
      expect(() => readConfig({ interval: bad })).toThrow()
      expect(() => readConfig({ models: { "p/m": { duration: bad } } })).toThrow()
    }
  })

  test("归档 restore 标题清理失败不阻断 setup", async () => {
    const created = Date.now()
    let fake: Fake | undefined
    try {
      fake = await createFake({
        messages: [assistant(created)],
        title: "🌞 Test",
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created), pingModel: defaultModel } },
        archived: Date.now(),
        titleUpdateError: new Error("title write failed"),
      })
      expect((await stored(fake))?.enabled).toBe(false)
      expect(fake.logs.some(({ message }) => message[0] === "strip_title_failed")).toBe(true)
    } finally {
      await fake?.cleanup()
    }
  })

  test("fork / unarchive 清理失败不终止事件订阅", async () => {
    const created = Date.now()
    const shared = createStorage()
    await withFake(
      { messages: [assistant(created)], title: "🌞 Test", interval: "1h", duration: "2h", storage: shared },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.warm.sessions.has(sessionID))

        fake.setTitleUpdateError(new Error("title write failed"))
        await fake.run({
          id: eventID(),
          type: "session.forked",
          data: { sessionID: "ses_forked", parentID: sessionID },
        })

        const originalGet = shared.get
        shared.get = () => Effect.fail(new Error("storage down"))
        await fake.run({ id: eventID(), type: "session.unarchived", data: { sessionID: "ses_unarchived" } })
        shared.get = originalGet

        await fake.run({ id: eventID(), type: "session.archived", data: { sessionID } })
        await waitFor(() => !fake.warm.sessions.has(sessionID))
        expect(fake.logs.some(({ message }) => message[0] === "unarchive_cleanup_failed")).toBe(true)
      },
    )
  })

  test("首次输出自动开启遇到存储读取失败时保守跳过", async () => {
    const shared = createStorage()
    const fake = await createFake({ messages: [], warmOnFirstOutput: true, storage: shared })
    try {
      await sessionCreated(fake)
      shared.get = () => Effect.fail(new Error("storage down"))
      await firstToken(fake)
      await Bun.sleep(50)
      expect(fake.warm.sessions.has(sessionID)).toBe(false)
      expect(fake.logs.some(({ message }) => message[0] === "auto_enable_record_read_failed")).toBe(true)
    } finally {
      await fake.cleanup()
    }
  })

  test("keep-warm 读取旧记录失败时命令失败且不创建会话", async () => {
    const shared = createStorage()
    const fake = await createFake({ messages: [assistant(Date.now())], interval: "1h", storage: shared })
    try {
      shared.get = () => Effect.fail(new Error("storage down"))
      await expect(fake.command()).rejects.toThrow("storage down")
      expect(fake.warm.sessions.has(sessionID)).toBe(false)
    } finally {
      await fake.cleanup()
    }
  })

  test("ping 成功但 persist 失败仍继续排期与同步标题", async () => {
    const shared = createStorage()
    const fake = await createFake({
      messages: [assistant(Date.now())],
      interval: "30ms",
      duration: "1h",
      storage: shared,
    })
    try {
      await fake.command()
      await waitFor(() => fake.warm.sessions.has(sessionID))
      shared.set = () => Effect.fail(new Error("storage down"))
      fake.setTitle("Renamed")
      fake.warm.sessions.get(sessionID)!.appliedMark = undefined
      await waitFor(() => fake.generated >= 2)
      await waitFor(() => fake.title === "🌞 Renamed")
      expect(fake.logs.some(({ message }) => message[0] === "persist_failed")).toBe(true)
    } finally {
      await fake.cleanup()
    }
  })

  test("model_changed 分支 persist 失败仍同步标题", async () => {
    const created = Date.now()
    const shared = createStorage()
    const fake = await createFake({
      messages: [assistant(created)],
      interval: "60ms",
      duration: "1h",
      storage: shared,
    })
    try {
      await fake.command()
      await waitFor(() => fake.title === "🌞 Test")
      shared.set = () => Effect.fail(new Error("storage down"))
      fake.setTitle("Renamed")
      fake.setModel({ providerID: "provider", id: "m2" })
      await waitFor(() => fake.title === "💤 Renamed")
      expect(fake.logs.some(({ message }) => message[0] === "persist_failed")).toBe(true)
    } finally {
      await fake.cleanup()
    }
  })

  test("timer 读取会话失败时记日志并保守停止", async () => {
    const fake = await createFake({ messages: [assistant(Date.now())], interval: "40ms", duration: "1h" })
    try {
      await fake.command()
      await waitFor(() => fake.warm.sessions.has(sessionID))
      fake.setGetError(new Error("database busy"))
      await waitFor(() => fake.warm.sessions.get(sessionID)?.state.stopped === true)
      expect(fake.warm.sessions.get(sessionID)?.state.stopReason).toBe("ping_failed")
      expect(fake.generated).toBe(0)
      expect(fake.logs.some(({ message }) => message[0] === "timer_get_failed")).toBe(true)
    } finally {
      await fake.cleanup()
    }
  })

  test("timer 读取会话 NotFound 时关闭会话", async () => {
    const fake = await createFake({ messages: [assistant(Date.now())], interval: "40ms", duration: "1h" })
    try {
      await fake.command()
      await waitFor(() => fake.warm.sessions.has(sessionID))
      fake.setGetError({ _tag: "Session.NotFoundError", sessionID })
      await waitFor(() => !fake.warm.sessions.has(sessionID))
      expect(fake.generated).toBe(0)
    } finally {
      await fake.cleanup()
    }
  })

  test("孤立在途 ping 不阻塞后续 timer", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], interval: "20ms", duration: "1h", generateDelayMs: 150 },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
        const session = fake.warm.sessions.get(sessionID)!
        const queue = fake.warm.queues.get(sessionID)!
        queue.pingId = undefined
        await Effect.runPromise(
          fake.warm.setTimer(session, Date.now()).pipe(Effect.provideService(WarmCoreService, fake.warm)),
        )
        await waitFor(() => fake.generated >= 2, 1000)
        expect(fake.generated).toBeGreaterThanOrEqual(2)
      },
    )
  })

  test("孤立 ping 完成时按当前锚点补排 timer", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.warm.sessions.has(sessionID))
      const queue = fake.warm.queues.get(sessionID)!
      await Effect.runPromise(
        fake.warm.clearTimer(queue).pipe(Effect.provideService(WarmCoreService, fake.warm)),
      )
      queue.pingId = undefined
      expect(queue.timer).toBeUndefined()
      const event = {
        id: "evt_orphan_ping",
        sessionId: sessionID,
        at: Date.now(),
        type: "ping.succeeded",
        pingId: 999,
        model: defaultModel,
        usage,
        durationMs: 1,
      }
      await Effect.runPromise(
        handleEvent(event as never).pipe(Effect.provideService(WarmCoreService, fake.warm)),
      )
      expect(queue.timer).toBeDefined()
    })
  })

  test("step.started 缺 model 时仍进入 requestStreaming 并清 timer", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "30ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.warm.sessions.has(sessionID))
      const session = fake.warm.sessions.get(sessionID)!
      const queue = fake.warm.queues.get(sessionID)!
      expect(queue.timer).toBeDefined()

      await fake.run({
        id: eventID(),
        type: "session.step.started",
        data: { sessionID, assistantMessageID: "msg_assistant", started: Date.now() },
      })
      expect(session.state.requestStreaming).toBe(true)
      expect(session.state.lastRequestAt).toBeDefined()
      expect(queue.timer).toBeUndefined()
      await Bun.sleep(80)
      expect(fake.generated).toBe(0)
    })
  })

  test("model_disallowed 路径清 pingId 并写 stop 日志", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        interval: "20ms",
        duration: "1h",
        generateDelayMs: 100,
        models: { "provider/m2": { allow: false } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.generated >= 1)
        const queue = fake.warm.queues.get(sessionID)!
        expect(queue.pingId).toBeDefined()

        await stepStarted(fake, Date.now(), { providerID: "provider", id: "m2" })
        expect(queue.pingId).toBeUndefined()
        expect(fake.logs.some(({ message }) => message[0] === "stop")).toBe(true)
        await waitFor(() => fake.title === "💤 Test")
        await Bun.sleep(160)
        expect(fake.title).toBe("💤 Test")
        expect(fake.warm.sessions.get(sessionID)?.state.stopReason).toBe("model_disallowed")
      },
    )
  })

  test("ensureQueue 并发调用只创建一个队列", async () => {
    const { warm, run } = createQueueWarm()
    const queues = await run(
      Effect.all(
        Array.from({ length: 8 }, () => warm.ensureQueue("s1")),
        { concurrency: "unbounded" },
      ),
    )
    expect(new Set(queues).size).toBe(1)
    expect(warm.queues.size).toBe(1)
    await run(warm.drainQueues())
    expect(warm.queues.size).toBe(0)
  })

  test("worker dispatch 异常后仍清理队列，drain 不阻塞", async () => {
    const { warm, run } = createQueueWarm()
    let calls = 0
    warm.dispatch = () => {
      calls += 1
      return calls === 1 ? Effect.die(new Error("boom")) : Effect.void
    }
    await run(warm.ensureQueue("s1"))
    warm.pending = undefined
    await run(warm.emit({ type: "session.deleted", sessionId: "s1" }))
    const result = await run(warm.drainQueues().pipe(Effect.timeoutOption(500)))
    expect(Option.isSome(result)).toBe(true)
    expect(warm.queues.size).toBe(0)
    expect(calls).toBeGreaterThanOrEqual(1)
    expect(warm.queues.get("s1")).toBeUndefined()
  })

  test("setTimer 在 clearTimer 后遇到 drain 不再新建 timer", async () => {
    const fake = await createFake({ messages: [assistant(Date.now())], interval: "1h", duration: "2h" })
    try {
      await fake.command()
      await waitFor(() => fake.warm.sessions.has(sessionID))
      const session = fake.warm.sessions.get(sessionID)!
      const queue = fake.warm.queues.get(sessionID)!
      const original = fake.warm.clearTimer.bind(fake.warm)
      let triggered = false
      fake.warm.clearTimer = (q) =>
        Effect.gen(function* () {
          yield* original(q)
          if (!triggered) {
            triggered = true
            fake.warm.beginDrain()
          }
        })
      await Effect.runPromise(
        fake.warm.setTimer(session, Date.now() + 1_000).pipe(Effect.provideService(WarmCoreService, fake.warm)),
      )
      expect(triggered).toBe(true)
      expect(queue.timer).toBeUndefined()
    } finally {
      await fake.cleanup()
    }
  })

  test("takeover 先通知所有旧实例 stop", async () => {
    const stop1 = await Effect.runPromise(Deferred.make<void>())
    const done1 = await Effect.runPromise(Deferred.make<void>())
    const stop2 = await Effect.runPromise(Deferred.make<void>())
    const done2 = await Effect.runPromise(Deferred.make<void>())
    const records = [
      { protocol: 1, id: "a", directory: "/project", seq: 1, stop: stop1, done: done1 },
      { protocol: 1, id: "b", directory: "/project", seq: 2, stop: stop2, done: done2 },
    ]
    const fiber = Effect.runFork(takeOverInstances(records as never))
    await waitFor(() => Effect.runSync(Deferred.isDone(stop2)))
    expect(Effect.runSync(Deferred.isDone(stop1))).toBe(true)
    await Effect.runPromise(Fiber.interrupt(fiber))
  })

  test("drain 释放 RPC 注册", async () => {
    const fake = await createFake({ messages: [], allow: true })
    expect(fake.rpcDisposed).toBe(false)
    await fake.cleanup()
    expect(fake.rpcDisposed).toBe(true)
  })

  test("onMoved 读取会话失败不清会话，NotFound 时关闭", async () => {
    await withFake({ messages: [assistant(Date.now())], interval: "1h", duration: "2h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.warm.sessions.has(sessionID))
      fake.setGetError(new Error("database busy"))
      await fake.run({ id: eventID(), type: "session.moved", data: { sessionID } })
      expect(fake.warm.sessions.has(sessionID)).toBe(true)

      fake.setGetError({ _tag: "Session.NotFoundError", sessionID })
      await fake.run({ id: eventID(), type: "session.moved", data: { sessionID } })
      await waitFor(() => !fake.warm.sessions.has(sessionID))
    })
  })

  test("归档写 tombstone 失败记日志且关闭运行时", async () => {
    const shared = createStorage()
    const fake = await createFake({
      messages: [assistant(Date.now())],
      interval: "1h",
      duration: "2h",
      storage: shared,
    })
    try {
      await fake.command()
      await waitFor(() => fake.warm.sessions.has(sessionID))
      shared.set = () => Effect.fail(new Error("storage down"))
      await fake.run({ id: eventID(), type: "session.archived", data: { sessionID } })
      await waitFor(() => !fake.warm.sessions.has(sessionID))
    } finally {
      await fake.cleanup()
    }
  })

  test("fork / unarchive 其他 location 的会话不改标题和存储", async () => {
    const created = Date.now()
    const shared = createStorage({
      [key]: { enabled: true, pingAnchorAt: anchorOf(created), pingModel: defaultModel },
    })
    await withFake(
      {
        messages: [assistant(created)],
        title: "🌞 Test",
        sessionLocation: "/other",
        storage: shared,
        interval: "1h",
      },
      async (fake) => {
        await fake.run({ id: eventID(), type: "session.forked", data: { sessionID, parentID: "ses_parent" } })
        await fake.run({ id: eventID(), type: "session.unarchived", data: { sessionID } })
        await Bun.sleep(30)
        expect(fake.title).toBe("🌞 Test")
        expect((await stored(fake))?.enabled).toBe(true)
      },
    )
  })
})
