import { describe, expect, test } from "bun:test"
import { createFake, createStorage, waitFor, type FakeOptions } from "./helpers.ts"

const sessionID = "ses_test"
const key = `session:${sessionID}`
const usage = { input: 100, output: 1, reasoning: 0, cache: { read: 1000, write: 0 } }

const assistant = (created: number, tokens: typeof usage | null = usage) => ({
  id: `msg_${created}`,
  type: "assistant",
  time: { created },
  tokens,
  finish: "stop",
  content: [],
  agent: "build",
  model: { id: "model", providerID: "provider" },
})

type Anchor = number

const anchorOf = (at: number): Anchor => at

const stored = async (fake: Awaited<ReturnType<typeof createFake>>) => {
  return (await fake.storage.get(key)) as
    | { enabled?: boolean; pingAnchorAt?: Anchor }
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

let eventSeq = 0
const eventID = () => `evt_test_${++eventSeq}`

const stepStarted = (fake: Fake, started = Date.now()) =>
  fake.run({
    id: eventID(),
    type: "session.step.started",
    data: { sessionID, assistantMessageID: "msg_assistant", started },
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

const compactionStarted = (fake: Fake) =>
  fake.run({
    id: eventID(),
    type: "session.compaction.started",
    data: { sessionID },
  })

describe("warm-sessions", () => {
  test("空会话开启后落 Stopped(no_request)，不发 ping", async () => {
    await withFake({ messages: [] }, async (fake) => {
      await fake.command()
      await waitFor(async () => (await stored(fake))?.enabled === true)
      await waitFor(() => fake.updates.some((update) => update.title === "💤"))
      expect(fake.generated).toBe(0)
    })
  })

  test("测试期捕获插件日志", async () => {
    await withFake({ messages: [] }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.logs.length > 0)
      expect(fake.logs.some(([tag]) => tag === "[warm-sessions]")).toBe(true)
    })
  })

  test("有近期真实请求时按锚点排期并 ping", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "30ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.generated >= 1)
      await waitFor(async () => typeof (await stored(fake))?.pingAnchorAt === "number")
      await waitFor(() => fake.updates.some((update) => update.title === "☀️"))
    })
  })

  test("开启时已经过期则不 ping", async () => {
    const created = Date.now() - 10_000
    await withFake({ messages: [assistant(created)], interval: "30ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.updates.some((update) => update.title === "💤"))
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
        await waitFor(() => fake.updates.some((update) => update.title === "💤"))
        await Bun.sleep(100)
        expect(fake.generated).toBe(1)
      },
    )
  })

  test("ping read=0 停止", async () => {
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
        await waitFor(() => fake.updates.some((update) => update.title === "💤"))
        expect(fake.generated).toBe(1)
      },
    )
  })

  test("ping write>read 停止", async () => {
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
        await waitFor(() => fake.updates.some((update) => update.title === "💤"))
        expect(fake.generated).toBe(1)
      },
    )
  })

  test("真实请求成功且有 tokens 才刷新锚点并排期", async () => {
    await withFake({ messages: [], interval: "30ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.updates.some((update) => update.title === "💤"))

      await stepStarted(fake)
      await stepStreamed(fake)
      await stepEnded(fake, usage)

      await waitFor(() => fake.generated >= 1)
      await waitFor(() => fake.updates.some((update) => update.title === "☀️"))
    })
  })

  test("中断/失败请求没有 tokens，不刷新锚点", async () => {
    await withFake({ messages: [], interval: "30ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.updates.some((update) => update.title === "💤"))

      await stepStarted(fake)
      await stepStreamed(fake)
      await stepFailed(fake)

      await Bun.sleep(100)
      expect(fake.generated).toBe(0)
      expect(fake.updates.some((update) => update.title === "☀️")).toBe(false)
    })
  })

  test("compaction 立即停止并取消 timer", async () => {
    const created = Date.now()
    await withFake({ messages: [assistant(created)], interval: "500ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.updates.some((update) => update.title === "☀️"))

      await compactionStarted(fake)
      await waitFor(() => fake.updates.some((update) => update.title === "💤"))

      await Bun.sleep(100)
      expect(fake.generated).toBe(0)
    })
  })

  test("off 时锚点仍有效则保留 tombstone，并去掉标题标记", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created) } },
        interval: "1h",
        duration: "1h",
      },
      async (fake) => {
        await waitFor(() => fake.updates.some((update) => update.title === "☀️"))

        await fake.command("off")
        await waitFor(async () => (await stored(fake))?.enabled === false)
        await waitFor(() => fake.updates.some((update) => update.title === ""))
      },
    )
  })

  test("启动时按锚点寿命清理 tombstone", async () => {
    const fresh = await createFake({
      messages: [],
      initial: { [key]: { enabled: false, pingAnchorAt: anchorOf(Date.now()) } },
      interval: "5m",
    })
    try {
      expect((await stored(fresh))?.enabled).toBe(false)
    } finally {
      await fresh.cleanup()
    }

    const stale = await createFake({
      messages: [],
      initial: { [key]: { enabled: false, pingAnchorAt: anchorOf(Date.now() - 10 * 60_000) } },
      interval: "5m",
    })
    try {
      expect(await stored(stale)).toBeUndefined()
    } finally {
      await stale.cleanup()
    }
  })

  test("重启恢复：tombstone 不恢复，enabled 会话重新排期", async () => {
    const created = Date.now()
    await withFake(
      {
        messages: [assistant(created)],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created) } },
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
        initial: { [key]: { enabled: false, pingAnchorAt: anchorOf(created) } },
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
          },
        },
        interval: "40ms",
        duration: "1h",
        usage: { input: 300, output: 1, reasoning: 0, cache: { read: 700, write: 0 } },
      },
      async (fake) => {
        await waitFor(() => fake.generated >= 1)
        await waitFor(() => fake.updates.some((update) => update.title === "💤"))
      },
    )
  })

  test("timer 在 session.get 期间被 compaction 取消，不 ping", async () => {
    const created = Date.now()
    await withFake(
      { messages: [assistant(created)], interval: "20ms", duration: "1h", getDelayMs: 700 },
      async (fake) => {
        const baseline = fake.getCount
        await fake.command()
        // enable 自己会 get 一次；等到 timer 也进入 session.get（慢 get 还没返回）再取消。
        await waitFor(() => fake.getCount >= baseline + 2, 5000)
        await compactionStarted(fake)
        await waitFor(() => fake.updates.some((update) => update.title === "💤"), 3000)
        await Bun.sleep(900)
        expect(fake.generated).toBe(0)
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

  test("部分 miss 低于 minHitRate 停止", async () => {
    await withFake(
      {
        messages: [],
        interval: "40ms",
        duration: "1h",
        usage: { input: 300, output: 1, reasoning: 0, cache: { read: 700, write: 0 } },
      },
      async (fake) => {
        await fake.command()
        await waitFor(() => fake.updates.some((update) => update.title === "💤"))

        await stepStarted(fake)
        await stepStreamed(fake)
        await stepEnded(fake, { input: 100, output: 1, reasoning: 0, cache: { read: 1000, write: 0 } })

        await waitFor(() => fake.generated >= 1)
        await waitFor(() => fake.updates.some((update) => update.title === "💤"))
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
        await waitFor(() => fake.updates.some((update) => update.title === "💤"))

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

  test("失败但带 tokens 的 step 也刷新锚点并继续保温", async () => {
    await withFake({ messages: [], interval: "30ms", duration: "1h" }, async (fake) => {
      await fake.command()
      await waitFor(() => fake.updates.some((update) => update.title === "💤"))

      await stepStarted(fake)
      await stepStreamed(fake)
      await stepFailed(fake, usage)

      await waitFor(() => fake.generated >= 1)
      await waitFor(() => fake.updates.some((update) => update.title === "☀️"))
    })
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

  test("实例关闭时，排队中的 enable 命令失败", async () => {
    const fake = await createFake({ messages: [], getDelayMs: 100 })
    const pending = fake.command()
    await fake.cleanup()
    await expect(pending).rejects.toThrow("实例已关闭")
  })

  test("启动时发现归档会话会写 tombstone", async () => {
    const created = Date.now()
    let fake: Awaited<ReturnType<typeof createFake>> | undefined
    try {
      fake = await createFake({
        messages: [assistant(created)],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created) } },
        archived: Date.now(),
      })
      await waitFor(async () => (await stored(fake!))?.enabled === false)
      expect((await stored(fake))?.pingAnchorAt).toBeDefined()
    } finally {
      await fake?.cleanup()
    }
  })

  test("session.get 抛非 404 错误时保留存储记录", async () => {
    const created = Date.now()
    let fake: Awaited<ReturnType<typeof createFake>> | undefined
    try {
      fake = await createFake({
        messages: [assistant(created)],
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created) } },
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
        initial: { [key]: { enabled: true, pingAnchorAt: anchorOf(created) } },
        getError: { _tag: "Session.NotFoundError", sessionID },
      })
      expect(await stored(fake)).toBeUndefined()
    } finally {
      await fake?.cleanup()
    }
  })

  test("off 没有可复用锚点时直接删除记录", async () => {
    const shared = createStorage()
    const fake = await createFake({ messages: [], interval: "1h", duration: "1h", storage: shared })
    await fake.command()
    await waitFor(async () => (await stored(fake))?.enabled === true)

    await fake.command("off")
    expect(await shared.get(key)).toBeUndefined()
    await fake.cleanup()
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

      targetMessages[0]!.time.created = Date.now()
      source.setSessionLocation("/b")
      target!.setSessionLocation("/b")
      await source.run({ id: "evt_moved", type: "session.moved", data: { sessionID } })
      await target!.run({ id: "evt_moved", type: "session.moved", data: { sessionID } })

      await waitFor(() => target!.generated >= 1)
      // 源实例可能有一次已经在飞的 ping，等它落地再确认不再新增。
      await Bun.sleep(120)
      const stoppedAt = source.generated
      await Bun.sleep(150)
      expect(source.generated).toBe(stoppedAt)
    } finally {
      await source.cleanup()
      await target?.cleanup()
    }
  })
})
