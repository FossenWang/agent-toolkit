import { describe, expect, test } from "bun:test"
import { createFake } from "./helpers.ts"

const sessionID = "ses_test"

const setup = createFake

describe("title-local", () => {
  test("无标题时用首行生成标题", async () => {
    const { run } = await setup({
      messages: [{ type: "user", text: "# verify title-local 20261125" }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe("verify title-local 20261125")
  })

  test("已有标题时不接管", async () => {
    const { run } = await setup({
      title: "existing",
      messages: [{ type: "user", text: "new title" }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBeUndefined()
    expect("result" in event).toBe(false)
  })

  test("session.get 抛错时按没有标题继续", async () => {
    const { run } = await setup({
      getThrows: true,
      messages: [{ type: "user", text: "fallback title" }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe("fallback title")
  })

  test("首条消息没有 text（纯附件）时不写标题", async () => {
    const { run } = await setup({
      messages: [{ type: "user" }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBeUndefined()
    expect("result" in event).toBe(false)
  })

  test("多行文本只取第一个非空行", async () => {
    const { run } = await setup({
      messages: [
        {
          type: "user",
          text: "\n \nSecond line ignored\nfirst real line\nthird line",
        },
      ],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe("Second line ignored")
  })

  test("去掉行首标记并压缩连续空白", async () => {
    const { run } = await setup({
      messages: [{ type: "user", text: "  ## > * -   hello    world  " }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe("hello world")
  })

  test("超过 40 字符时截断并以省略号结尾", async () => {
    const text = "a".repeat(50)
    const { run } = await setup({
      messages: [{ type: "user", text }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBeDefined()
    expect([...event.result!].length).toBe(40)
    expect(event.result!.endsWith("…")).toBe(true)
    expect(event.result!.startsWith("a".repeat(39))).toBe(true)
  })

  test("40 字符边界附近含 emoji 时不切坏代理对", async () => {
    // 38 个 a + emoji + 5 个 a：按字符数组算 44 个字符，超过上限
    const text = `${"a".repeat(38)}😀aaaaa`
    const { run } = await setup({
      messages: [{ type: "user", text }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    const result = event.result!
    expect(result).toBeDefined()
    expect([...result].length).toBe(40)
    expect(result.endsWith("…")).toBe(true)
    expect(result.startsWith("a".repeat(38))).toBe(true)
    expect(result).toContain("😀")
    // 没有孤立代理项（半个 emoji）
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(result)).toBe(false)
    expect(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(result)).toBe(false)
  })

  test("文本全是空白时不写标题", async () => {
    const { run } = await setup({
      messages: [{ type: "user", text: "\n  \n\t\n   " }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBeUndefined()
    expect("result" in event).toBe(false)
  })

  test("session.context 抛错时不写标题，也不抛异常", async () => {
    const { run } = await setup({ contextThrows: true })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBeUndefined()
    expect("result" in event).toBe(false)
  })

  test("hook 在任何路径下都不抛异常", async () => {
    const cases = [
      { messages: [{ type: "user", text: "ok" }] },
      { getThrows: true, messages: [{ type: "user", text: "ok" }] },
      { contextThrows: true },
      { messages: [{ type: "user" }] },
      {
        options: { passFreeModels: true },
        modelListThrows: true,
        messages: [{ type: "user", text: "ok" }],
      },
    ]
    for (const options of cases) {
      const { run } = await setup(options)
      const event: { sessionID: string; result?: string } = { sessionID }
      let error: unknown
      try {
        await run(event)
      } catch (caught) {
        error = caught
      }
      expect(error).toBeUndefined()
    }
  })

  test("存量时间戳 fallback 标题按未命名处理", async () => {
    const { run } = await setup({
      title: "New session - 2026-07-30T18:45:03.662Z",
      messages: [{ type: "user", text: "legacy fallback title" }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe("legacy fallback title")
  })

  test("格式不对的 New session 标题仍视为已有标题", async () => {
    const { run } = await setup({
      title: "New session - custom",
      messages: [{ type: "user", text: "new title" }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBeUndefined()
    expect("result" in event).toBe(false)
  })

  test("CRLF 换行的首行也能正确提取", async () => {
    const { run } = await setup({
      messages: [{ type: "user", text: "# heading\r\nsecond line" }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe("heading")
  })

  test("正好 40 个字符时不加省略号", async () => {
    const text = "a".repeat(40)
    const { run } = await setup({
      messages: [{ type: "user", text }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe(text)
  })

  test("正好 40 个码点且含 emoji 时不截断", async () => {
    const text = `${"a".repeat(38)}😀b`
    const { run } = await setup({
      messages: [{ type: "user", text }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe(text)
  })

  test("拉丁文超长时在空格处断词", async () => {
    const text = Array(10).fill("word").join(" ")
    const { run } = await setup({
      messages: [{ type: "user", text }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe(`${Array(7).fill("word").join(" ")}…`)
  })

  test("硬截后去掉尾部标点", async () => {
    const text = `${"a".repeat(38)}. ${"b".repeat(10)}`
    const { run } = await setup({
      messages: [{ type: "user", text }],
    })
    const event: { sessionID: string; result?: string } = { sessionID }

    await run(event)

    expect(event.result).toBe(`${"a".repeat(38)}…`)
  })

  describe("passFreeModels 开关", () => {
    const freeModel = {
      providerID: "opencode",
      id: "free-model",
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    }
    const paidModel = {
      providerID: "opencode",
      id: "paid-model",
      cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }],
    }
    const model = (item: { providerID: string; id: string }) => ({ providerID: item.providerID, id: item.id })
    const runWith = async (options: Parameters<typeof setup>[0], text = "local title") => {
      const { run } = await setup({ ...options, messages: [{ type: "user", text }] })
      const event: { sessionID: string; result?: string; model?: ReturnType<typeof model> } = {
        sessionID,
        model: model(freeModel),
      }
      await run(event)
      return event
    }

    test("默认开启时免费模型放行", async () => {
      const event = await runWith({ models: [freeModel] })
      expect(event.result).toBeUndefined()
      expect("result" in event).toBe(false)
    })

    test("passFreeModels 显式关闭时免费模型仍走本地标题", async () => {
      const event = await runWith({ options: { passFreeModels: false }, models: [freeModel] })
      expect(event.result).toBe("local title")
    })

    test("开启时付费模型走本地标题", async () => {
      const { run } = await setup({
        options: { passFreeModels: true },
        models: [paidModel],
        messages: [{ type: "user", text: "local title" }],
      })
      const event: { sessionID: string; result?: string; model?: ReturnType<typeof model> } = {
        sessionID,
        model: model(paidModel),
      }
      await run(event)
      expect(event.result).toBe("local title")
    })

    test("开启时模型不在列表里走本地标题", async () => {
      const { run } = await setup({
        options: { passFreeModels: true },
        models: [paidModel],
        messages: [{ type: "user", text: "local title" }],
      })
      const event: { sessionID: string; result?: string; model?: ReturnType<typeof model> } = {
        sessionID,
        model: model(freeModel),
      }
      await run(event)
      expect(event.result).toBe("local title")
    })

    test("开启时 cost 为空走本地标题", async () => {
      const { run } = await setup({
        options: { passFreeModels: true },
        models: [{ ...freeModel, cost: [] }],
        messages: [{ type: "user", text: "local title" }],
      })
      const event: { sessionID: string; result?: string; model?: ReturnType<typeof model> } = {
        sessionID,
        model: model(freeModel),
      }
      await run(event)
      expect(event.result).toBe("local title")
    })

    test("开启时多档 cost 有一档收费走本地标题", async () => {
      const { run } = await setup({
        options: { passFreeModels: true },
        models: [
          {
            ...freeModel,
            cost: [
              { input: 0, output: 0, cache: { read: 0, write: 0 } },
              { input: 1, output: 0, cache: { read: 0, write: 0 } },
            ],
          },
        ],
        messages: [{ type: "user", text: "local title" }],
      })
      const event: { sessionID: string; result?: string; model?: ReturnType<typeof model> } = {
        sessionID,
        model: model(freeModel),
      }
      await run(event)
      expect(event.result).toBe("local title")
    })

    test("开启时 model.list 抛错走本地标题且不抛异常", async () => {
      const { run } = await setup({
        options: { passFreeModels: true },
        modelListThrows: true,
        messages: [{ type: "user", text: "local title" }],
      })
      const event: { sessionID: string; result?: string; model?: ReturnType<typeof model> } = {
        sessionID,
        model: model(freeModel),
      }
      let error: unknown
      try {
        await run(event)
      } catch (caught) {
        error = caught
      }
      expect(error).toBeUndefined()
      expect(event.result).toBe("local title")
    })

    test("enabled 为 false 时不注册 hook", async () => {
      const { hookCount } = await setup({ options: { enabled: false } })
      expect(hookCount).toBe(0)
    })

    test("enabled 为 false 时即使 passFreeModels 为 true 也不注册 hook", async () => {
      const { hookCount } = await setup({ options: { enabled: false, passFreeModels: true }, models: [freeModel] })
      expect(hookCount).toBe(0)
    })

    test("开启时已有标题一律让行", async () => {
      const event = await runWith({
        title: "existing",
        options: { passFreeModels: true },
        models: [freeModel],
        messages: [{ type: "user", text: "ignored" }],
      })
      expect(event.result).toBeUndefined()
      expect("result" in event).toBe(false)
    })

    test("开启时免费模型且没有用户文本时不写标题也不抛异常", async () => {
      const { run } = await setup({
        options: { passFreeModels: true },
        models: [freeModel],
        messages: [{ type: "user" }],
      })
      const event: { sessionID: string; result?: string; model?: ReturnType<typeof model> } = {
        sessionID,
        model: model(freeModel),
      }
      let error: unknown
      try {
        await run(event)
      } catch (caught) {
        error = caught
      }
      expect(error).toBeUndefined()
      expect(event.result).toBeUndefined()
      expect("result" in event).toBe(false)
    })
  })
})
