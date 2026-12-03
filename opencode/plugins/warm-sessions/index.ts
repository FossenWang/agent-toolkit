import { Plugin } from "@opencode/plugin"

// warm-sessions 代码骨架：只表达当前设计的分工与状态，不包含实现。
// 设计文档：docs/opencode/plugins/warm-sessions.md

const DEFAULT_PROMPT =
  "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK"

const DEFAULTS = {
  prompt: DEFAULT_PROMPT,
  /** ping 间隔；无 TTL 路径下同时作为假定缓存寿命。 */
  intervalMs: 25 * 60_000,
  /** 保温窗口，从最近一次真实请求锚点算。 */
  durationMs: 12 * 60 * 60_000,
} as const

/** 存储布局 A：每个会话一个 key，value 显式存 enabled。 */
const SESSION_PREFIX = "session:"

const WARM_MARK = "☀️"
const STOP_MARK = "💤"

type SessionID = string

type Config = {
  prompt: string
  intervalMs: number
  durationMs: number
}

/**
 * 持久化值。enabled 是显式字段，不靠 key 是否存在来推断。
 * anchor 只存最后一次成功 ping；真实请求锚点从 session.context 重建。
 */
type StoredState = {
  enabled: boolean
  anchor?: number
}

type StopReason = "no_request" | "expired" | "idle" | "compacted" | "cache_miss"

/** 运行期每个会话只有一个 timer；generation 用来丢弃重排后的旧 tick。 */
type Runtime = {
  timer?: ReturnType<typeof setTimeout>
  generation: number
  anchor?: number
}

type Warm = {
  readonly ctx: Ctx
  readonly config: Config
  readonly sessions: Map<SessionID, Runtime>
}

type Ctx = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

/** session.context 里的消息；一个 assistant step 一条。 */
type Message = Awaited<ReturnType<Ctx["session"]["context"]>>[number]

const keyOf = (sessionID: SessionID) => `${SESSION_PREFIX}${sessionID}`

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isStoredState = (value: unknown): value is StoredState =>
  isRecord(value) &&
  typeof value.enabled === "boolean" &&
  (value.anchor === undefined || (typeof value.anchor === "number" && Number.isFinite(value.anchor)))

/** 成功结束，或失败/中断但上报了 tokens，都算缓存证据。 */
const hasCacheEvidence = (message: Message) =>
  message.type === "assistant" && message.tokens !== undefined

/** TODO(设计 §3.1)：以最新 completed compaction 为下界，向前找最近一条有缓存证据的 assistant step。 */
const deriveRealAnchor = (messages: ReadonlyArray<Message>): number | undefined => {
  void messages
  return undefined
}

const readConfig = (options: Readonly<Record<string, unknown>> | undefined): Config => {
  // TODO(设计 §6)：照官方解析 interval / duration；MVP 只走无 TTL 路径。
  return {
    prompt: typeof options?.prompt === "string" ? options.prompt : DEFAULTS.prompt,
    intervalMs: DEFAULTS.intervalMs,
    durationMs: DEFAULTS.durationMs,
  }
}

const readStored = async (warm: Warm, sessionID: SessionID): Promise<StoredState | undefined> => {
  const value = await warm.ctx.storage.get(keyOf(sessionID))
  return isStoredState(value) ? value : undefined
}

const writeStored = async (warm: Warm, sessionID: SessionID, state: StoredState): Promise<void> => {
  // TODO(设计 §5)：写入前保留 tombstone 的 anchor；脏值/失败时的日志策略待实现。
  void state
  void sessionID
  void warm
}

const runtimeOf = (warm: Warm, sessionID: SessionID): Runtime => {
  const existing = warm.sessions.get(sessionID)
  if (existing) return existing
  const created: Runtime = { generation: 0 }
  warm.sessions.set(sessionID, created)
  return created
}

const cancel = (warm: Warm, sessionID: SessionID): void => {
  const runtime = warm.sessions.get(sessionID)
  if (!runtime) return
  if (runtime.timer !== undefined) clearTimeout(runtime.timer)
  runtime.timer = undefined
  runtime.generation += 1
}

const schedule = (warm: Warm, sessionID: SessionID, anchor: number): void => {
  cancel(warm, sessionID)
  const runtime = runtimeOf(warm, sessionID)
  const generation = runtime.generation
  const delay = Math.max(0, anchor + warm.config.intervalMs - Date.now())
  runtime.timer = setTimeout(() => {
    void tick(warm, sessionID, generation)
  }, delay)
}

/** TODO(设计 §5)：分页 scan 前缀 session:；跳过 enabled:false；只恢复当前实例能观察到的会话。 */
const restore = async (warm: Warm): Promise<void> => {
  void warm
}

/** TODO(设计 §3.1 / §5)：拒绝 subagent；空会话落 Stopped(no_request)；读事实算有效锚点后排期或停止。 */
const enable = async (warm: Warm, sessionID: SessionID): Promise<void> => {
  void warm
  void sessionID
}

/** TODO(设计 §5)：取消 timer，写 enabled:false 的 tombstone，保留 anchor；去掉标题标记。 */
const disable = async (warm: Warm, sessionID: SessionID, reason: "off" | "archived"): Promise<void> => {
  void warm
  void sessionID
  void reason
}

/** TODO(设计 §3.2)：校验 generation；窗口 → busy → 缓存过期 → ping。 */
const tick = async (warm: Warm, sessionID: SessionID, generation: number): Promise<void> => {
  void warm
  void sessionID
  void generation
}

/** TODO(设计 §3.3)：发 ping；按 total/read/write 判失效；成功则更新 anchor 并排下一次 tick。 */
const ping = async (warm: Warm, sessionID: SessionID): Promise<void> => {
  void warm
  void sessionID
}

/** TODO(设计 §4)：取消 timer、记录日志、标题 💤；保留 enabled/anchor，等下一条真实请求。 */
const stop = async (warm: Warm, sessionID: SessionID, reason: StopReason): Promise<void> => {
  cancel(warm, sessionID)
  void reason
}

/** TODO(设计 §1)：在现有标题上增删 ☀️ / 💤，不覆盖用户手动改名。 */
const setTitleMark = async (warm: Warm, sessionID: SessionID, mark?: typeof WARM_MARK | typeof STOP_MARK): Promise<void> => {
  void warm
  void sessionID
  void mark
}

export default Plugin.define({
  id: "warm-sessions",
  async setup(ctx) {
    const warm: Warm = {
      ctx,
      config: readConfig(ctx.options),
      sessions: new Map(),
    }

    await restore(warm)

    await ctx.command.transform((editor) => {
      editor.add({
        name: "keep-warm",
        description: "为当前会话保温 prompt cache",
        async execute(input) {
          const argument = input.prompt.text.trim()
          if (argument === "off") {
            await disable(warm, input.sessionID, "off")
            return
          }
          if (argument !== "") {
            // TODO(设计 §1)：无效参数需要用户可见的错误；先不处理。
            return
          }
          await enable(warm, input.sessionID)
        },
      })
    })

    await ctx.session.hook("context", async (event) => {
      // TODO(设计 §3.4)：真实请求刷新缓存锚点和 12h 窗口，并重排 timer；只处理 enabled 的顶层会话。
      void event
    })

    await ctx.session.hook("compaction", async (event) => {
      // TODO(设计 §3.5)：stop(event.sessionID, "compacted")。
      void event
    })

    await ctx.session.hook("generate", async () => {
      // 自己的 ping 也会触发 generate hook；这里不处理。
    })

    // TODO(设计 §5)：订阅 session.deleted / session.archived，删除存储或写 tombstone。

    return () => {
      for (const sessionID of warm.sessions.keys()) cancel(warm, sessionID)
      warm.sessions.clear()
    }
  },
})
