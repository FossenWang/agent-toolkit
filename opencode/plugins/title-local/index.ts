import { Plugin } from "@opencode/plugin"

const MAX = 40
// 拉丁文优先在空白处断词，但保留太短的前缀不如直接硬截
const MIN_WORD_LENGTH = 10
const TRAILING_PUNCTUATION = /[,.;:!?，。；：！？、]+$/
// 与 OpenCode core 的 isFallbackTitle 同构：时间戳占位标题等于没有标题
const FALLBACK_TITLE = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const hasTitle = (session: { title?: string }) =>
  session.title !== undefined && !FALLBACK_TITLE.test(session.title)

const truncate = (text: string) => {
  const chars = [...text]
  if (chars.length <= MAX) return text
  const window = chars.slice(0, MAX - 1)
  const lastSpace = window.lastIndexOf(" ")
  const head = (lastSpace >= MIN_WORD_LENGTH ? window.slice(0, lastSpace) : window).join("").trimEnd()
  const withoutPunctuation = head.replace(TRAILING_PUNCTUATION, "")
  return `${withoutPunctuation || head}…`
}

// 首条消息 → 标题。纯文本处理，不认识 OpenCode 的提示词模板。
const titleOf = (text: string) => {
  const line = text
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find(Boolean)
  if (!line) return undefined
  const cleaned = line.replace(/^[#>*\-\s]+/, "").replace(/\s+/g, " ").trim()
  if (!cleaned) return undefined
  return truncate(cleaned)
}

// 只认“有文本”的 user 消息；纯附件消息不带 text
const firstUserText = (messages: ReadonlyArray<{ type: string; text?: string }>) =>
  messages.find((message) => message.type === "user" && typeof message.text === "string")?.text

type ModelRef = { providerID: string; id: string }
type ModelInfo = {
  providerID: string
  id: string
  cost: ReadonlyArray<{
    input: number
    output: number
    cache: { read: number; write: number }
  }>
}

// 只认标价全零的模型；查不到、定价缺失或结构异常都按非免费处理
const isFreeModel = (model: ModelRef | undefined, models: ReadonlyArray<ModelInfo>) => {
  if (!model) return false
  const found = models.find((item) => item.providerID === model.providerID && item.id === model.id)
  if (!found || found.cost.length === 0) return false
  return found.cost.every(
    (cost) => cost.input === 0 && cost.output === 0 && cost.cache.read === 0 && cost.cache.write === 0,
  )
}

export default Plugin.define({
  id: "title-local",
  async setup(ctx) {
    if (ctx.options.enabled === false) return
    const passFreeModels = ctx.options.passFreeModels !== false

    const freeTitleModel = async (model: ModelRef | undefined) => {
      try {
        const { data } = await ctx.model.list()
        return isFreeModel(model, data)
      } catch {
        return false
      }
    }

    await ctx.session.hook("title", async (event) => {
      // 插件不能把标题链路弄得更糟：任何异常都安静让行，交给原本的链路。
      try {
        // 已经有标题就不接管，交给原本的链路。
        // 查不到会话时按“还没有标题”处理：本地标题总比空标题好。
        const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
        if (session && hasTitle(session)) return

        // 开关开启时免费模型放行给 OpenCode 的标题模型；付费或判定不了一律走本地标题
        if (passFreeModels && (await freeTitleModel(event.model))) return

        // 标题取自会话本身，不从请求里的提示词反推
        const messages = await ctx.session.context({ sessionID: event.sessionID }).catch(() => undefined)
        if (!messages) return
        const text = firstUserText(messages)
        if (!text) return

        const title = titleOf(text)
        if (title) event.result = title
      } catch {
        return
      }
    })
  },
})
