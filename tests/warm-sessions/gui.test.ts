import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, test } from "bun:test"

type UINode = {
  type: string
  props: Record<string, any>
  children: UINode[]
}

type UIFactory = (props?: Record<string, any>, children?: UINode[]) => UINode

const node = (type: string, props?: Record<string, any>, children?: UINode[]): UINode => ({
  type,
  props: props ?? {},
  children: Array.isArray(children) ? children.filter(Boolean) : [],
})

const container =
  (type: string): UIFactory =>
  (props, children) =>
    node(type, props, children)

const makeUi = () => {
  return {
    box: container("box"),
    row: container("row"),
    col: container("col"),
    rich: container("rich"),
    markdown: (props?: Record<string, any>) => node("markdown", props),
    button: container("button"),
    switch: container("switch"),
    slider: container("slider"),
    tooltip: container("tooltip"),
    canvas: (props?: Record<string, any>) => node("canvas", props),
    spacer: (props?: Record<string, any>) => node("spacer", props),
    divider: (props?: Record<string, any>) => node("divider", props),
    text: (content: string, props?: Record<string, any>) =>
      node("text", { ...(props ?? {}), content }),
  }
}

// 只加载一次 init.js，拿到 defineWindow 注册的回调；之后每个用例用独立 fake ctx 调用。
const here = path.dirname(fileURLToPath(import.meta.url))
const initPath = path.resolve(here, "../../opencode/plugins/warm-sessions/init.js")
const initSource = readFileSync(initPath, "utf8")
const ui = makeUi()

let setupCallback: ((ctx: any) => void) | undefined
const plugin = {
  defineWindow(cb: (ctx: any) => void) {
    setupCallback = cb
    return { cb }
  },
}

const moduleRecord: { exports: any } = { exports: {} }
const load = new Function("require", "module", "exports", initSource)
load(
  (id: string) => {
    if (id === "@opencode/plugin") return plugin
    if (id === "@opencode/ui") return ui
    throw new Error(`unexpected require in init.js: ${id}`)
  },
  moduleRecord,
  moduleRecord.exports,
)

if (!setupCallback) throw new Error("init.js did not call defineWindow")
const setupGui = setupCallback

// ---- 节点查询工具 ----

const walk = (root: UINode | null | undefined, visit: (n: UINode) => void) => {
  if (!root) return
  visit(root)
  for (const child of root.children) walk(child, visit)
}

const findAll = (root: UINode | null | undefined, pred: (n: UINode) => boolean): UINode[] => {
  const out: UINode[] = []
  walk(root, (n) => {
    if (pred(n)) out.push(n)
  })
  return out
}

const byKey = (root: UINode | null | undefined, key: string): UINode | undefined =>
  findAll(root, (n) => n.props.key === key)[0]

const mustByKey = (root: UINode | null | undefined, key: string): UINode => {
  const found = byKey(root, key)
  if (!found) throw new Error(`node not found: ${key}`)
  return found
}

const markdownSources = (root: UINode | null | undefined): string[] =>
  findAll(root, (n) => n.type === "markdown").map((n) => String(n.props.source ?? ""))

const barCells = (root: UINode | null | undefined): UINode[] =>
  findAll(root, (n) => typeof n.props.key === "string" && /^bar-cell-\d+$/.test(n.props.key))

const bars = (root: UINode | null | undefined): UINode[] =>
  findAll(root, (n) => typeof n.props.key === "string" && /^bar-\d+$/.test(n.props.key))

// ---- RPC 夹具 ----

const SESSION = { id: "ses_gui", directory: "/repo" }

const makeRequests = (count: number, baseAt = Date.UTC(2026, 0, 2, 3, 4, 5)) => {
  const rates = [0.5, 0.82, 0.91, 0.97]
  return Array.from({ length: count }, (_, i) => ({
    index: i + 1,
    at: baseAt + i * 60_000,
    hitRate: rates[i % rates.length]!,
    total: 1000 * (i + 1),
    cacheRead: 700 * (i + 1),
    input: 200 * (i + 1),
    output: 100 * (i + 1),
  }))
}

const makeStatus = (sessionID: string, overrides: Record<string, any> = {}) => ({
  sessionID,
  phase: "scheduled",
  hitRate: { cumulative: 0.5 },
  ...overrides,
})

const makeSnapshot = (sessionID: string, overrides: Record<string, any> = {}) => ({
  sessionID,
  phase: "scheduled",
  hitRate: { cumulative: 0.5 },
  requests: makeRequests(4),
  lastPing: { result: "warm", hitRate: 0.9, durationMs: 1234 },
  stopReason: undefined,
  model: { providerID: "anthropic", id: "claude" },
  intervalMs: 300_000,
  durationMs: 3_600_000,
  nextPingAt: Date.UTC(2026, 0, 2, 3, 4, 5),
  expiresAt: Date.UTC(2026, 0, 2, 4, 5, 6),
  ...overrides,
})

const ok = (data: unknown) => ({ ok: true, json: { output: data } })
const fail = (message: string) => ({ ok: false, json: { message } })

// ---- fake 宿主 ----

type HarnessOptions = {
  session?: { id: string; directory: string } | null
  panelState?: string
  sideWidth?: number
  status?: Record<string, any>
  snapshot?: Record<string, any>
  action?: any
  utcOffset?: number
}

type Harness = ReturnType<typeof createHarness>

const createHarness = (options: HarnessOptions = {}) => {
  const previousTask = (globalThis as any).task
  const queue: (() => unknown)[] = []

  ;(globalThis as any).task = {
    spawn(fn: () => unknown) {
      queue.push(fn)
    },
  }

  const session = options.session === undefined ? SESSION : options.session
  let panelState = options.panelState ?? "visible"
  let sideWidth = options.sideWidth ?? 340
  let utcOffset = options.utcOffset ?? 0

  let statusResponse = ok(options.status ?? makeStatus(session?.id ?? SESSION.id))
  let snapshotResponse = ok(options.snapshot ?? makeSnapshot(session?.id ?? SESSION.id))
  let actionResponse = options.action ?? ok({})

  const rpcCalls: { id: string; method: string; params: any; opts: any }[] = []
  const toasts = { success: [] as any[][], error: [] as any[][] }
  const layoutCalls: { op: string; args: any[] }[] = []
  const copied: string[] = []
  const eventHandlers = new Map<string, (event: any) => void>()
  const connectedHandlers: ((connected: boolean) => void)[] = []
  const routedHandlers: ((session: any) => void)[] = []
  const slots: any[] = []
  const panels: any[] = []
  const commands: any[] = []
  let signalVersion = 0

  const services: Record<string, any> = {
    Server: {
      RpcAsync: async (id: string, method: string, params: any, opts: any) => {
        rpcCalls.push({ id, method, params, opts })
        if (method === "status") return statusResponse
        if (method === "snapshot") return snapshotResponse
        if (method === "enable" || method === "disable") return actionResponse
        return fail(`unexpected method: ${method}`)
      },
      OnEvent: (name: string) => ({
        Connect: (cb: (event: any) => void) => {
          eventHandlers.set(name, cb)
        },
      }),
      Connected: {
        Connect: (cb: (connected: boolean) => void) => {
          connectedHandlers.push(cb)
        },
      },
    },
    Sessions: {
      Routed: () => session,
      RoutedChanged: {
        Connect: (cb: (session: any) => void) => {
          routedHandlers.push(cb)
        },
      },
    },
    Layout: {
      PanelState: (_channel: string, _sessionId: string) => panelState,
      TogglePanel: (channel: string, props: any) => {
        layoutCalls.push({ op: "TogglePanel", args: [channel, props] })
        panelState = panelState === "visible" || panelState === "selected" ? "hidden" : "visible"
      },
      OpenPanel: (channel: string, props: any) => {
        layoutCalls.push({ op: "OpenPanel", args: [channel, props] })
        panelState = "visible"
      },
      SideWidth: () => sideWidth,
    },
    Toast: {
      Success: (...args: any[]) => {
        toasts.success.push(args)
      },
      Error: (...args: any[]) => {
        toasts.error.push(args)
      },
    },
    I18n: {
      Date: () => "+00:00",
    },
    System: {
      UtcOffset: (_ms: number) => utcOffset,
      CopyText: (text: string) => {
        copied.push(text)
      },
    },
  }

  const ctx = {
    CreateSignal: () => ({
      Fire: () => {
        signalVersion += 1
      },
      Version: () => signalVersion,
    }),
    GetService: (name: string) => {
      const service = services[name]
      if (!service) throw new Error(`unknown service: ${name}`)
      return service
    },
    AddSlot: (spec: any) => {
      slots.push(spec)
    },
    AddPanel: (spec: any) => {
      panels.push(spec)
    },
    AddCommand: (spec: any) => {
      commands.push(spec)
    },
  }

  setupGui(ctx)

  const flush = async () => {
    let guard = 0
    while (queue.length > 0) {
      guard += 1
      if (guard > 1000) throw new Error("task queue did not drain")
      const fn = queue.shift()!
      await fn()
    }
  }

  const view = (dark = false) => ({
    dark,
    reducedMotion: false,
    Memo: (_key: string, _version: string, build: () => UINode) => build(),
    Handler: <T>(fn: T) => fn,
  })

  const slot = slots[0]
  const panel = panels[0]
  const command = commands[0]

  const renderHeader = (dark = false, sessionId: string | null = session?.id ?? null): UINode | null => {
    if (!slot) throw new Error("header slot not registered")
    return slot.render(view(dark), { sessionId })
  }

  const renderPanel = (dark = false): UINode => {
    if (!panel) throw new Error("panel not registered")
    const result = panel.render(view(dark), {
      sessionId: session?.id ?? SESSION.id,
      directory: session?.directory ?? SESSION.directory,
    })
    return result as UINode
  }

  const dispose = () => {
    if (previousTask === undefined) delete (globalThis as any).task
    else (globalThis as any).task = previousTask
  }

  return {
    ctx,
    services,
    slots,
    panels,
    commands,
    slot,
    panel,
    command,
    rpcCalls,
    toasts,
    layoutCalls,
    copied,
    flush,
    renderHeader,
    renderPanel,
    dispose,
    emitServerEvent: (name: string, event: any) => {
      const handler = eventHandlers.get(name)
      if (!handler) throw new Error(`no event handler for ${name}`)
      handler(event)
    },
    emitConnected: (connected: boolean) => {
      for (const handler of connectedHandlers) handler(connected)
    },
    emitRouted: (nextSession: any) => {
      for (const handler of routedHandlers) handler(nextSession)
    },
    setSideWidth: (next: number) => {
      sideWidth = next
    },
    setPanelState: (next: string) => {
      panelState = next
    },
    setStatusData: (data: Record<string, any>) => {
      statusResponse = ok(data)
    },
    setSnapshotData: (data: Record<string, any>) => {
      snapshotResponse = ok(data)
    },
    setActionResponse: (response: any) => {
      actionResponse = response
    },
    setUtcOffset: (next: number) => {
      utcOffset = next
    },
  }
}

const withHarness = async (options: HarnessOptions, body: (h: Harness) => Promise<void> | void) => {
  const h = createHarness(options)
  try {
    await body(h)
  } finally {
    h.dispose()
  }
}

// ---- 断言辅助 ----

const detailInfo = (root: UINode) => {
  const detail = byKey(root, "warm-trend-detail")
  if (!detail) return null
  const sources = markdownSources(detail)
  const heading = sources.find((source) => source.includes("messages[")) ?? ""
  return { detail, sources, heading }
}

const toggleText = (root: UINode) =>
  String(mustByKey(root, "warm-detail-toggle").props.label ?? mustByKey(root, "warm-detail-toggle").props.text ?? "")

describe("warm-sessions GUI (init.js)", () => {
  test("注册 slot、panel 与 command", async () => {
    await withHarness({}, async (h) => {
      await h.flush()

      expect(h.slot.id).toBe("header-icon")
      expect(h.slot.at).toBe("session.header")
      expect(h.slot.order).toBe(5)
      expect(typeof h.slot.render).toBe("function")

      expect(h.panel.id).toBe("warm")
      expect(h.panel.title).toBe("保温")
      expect(h.panel.order).toBe(40)
      expect(typeof h.panel.render).toBe("function")

      expect(h.command.id).toBe("open")
      expect(h.command.slash).toEqual({ name: "warm" })
      expect(h.command.requiresSession).toBe(true)
      expect(typeof h.command.run).toBe("function")
    })
  })

  test("入口在浅/深色与 scheduled/stopped/off 下的画布、圆环与中心图形", async () => {
    const cases = [
      {
        phase: "scheduled",
        dark: false,
        ring: "#ea6a12",
        track: "#dbdbdb",
        glyph: "#ea6a12",
      },
      {
        phase: "scheduled",
        dark: true,
        ring: "#ea6a12",
        track: "#5c5c5c",
        glyph: "#ea6a12",
      },
      {
        phase: "stopped",
        dark: false,
        ring: "#3b6ea5",
        track: "#dbdbdb",
        glyph: "#3b6ea5",
      },
      {
        phase: "stopped",
        dark: true,
        ring: "#6a9bd2",
        track: "#5c5c5c",
        glyph: "#6a9bd2",
      },
      {
        phase: "off",
        dark: false,
        ring: "#3a3a3a",
        track: "#dbdbdb",
        glyph: "#8a8a8a",
      },
      {
        phase: "off",
        dark: true,
        ring: "#dbdbdb",
        track: "#5c5c5c",
        glyph: "#b4b4b4",
      },
    ] as const

    for (const c of cases) {
      const status = makeStatus(SESSION.id, {
        phase: c.phase,
        hitRate: { cumulative: 0.5 },
      })
      // 只看 status 带来的入口状态，避免可见面板的 snapshot 回写 button
      await withHarness({ status, panelState: "hidden" }, async (h) => {
        await h.flush()
        const header = h.renderHeader(c.dark)
        expect(header).not.toBeNull()
        const canvas = mustByKey(header, "warm-icon")
        expect(canvas.type).toBe("canvas")
        expect(canvas.props.w).toBe(18)
        expect(canvas.props.h).toBe(18)
        expect(canvas.props.viewBox).toEqual([20, 20])

        const shapes: any[] = canvas.props.shapes
        const ring = shapes.find((s) => s.kind === "circle" && s.radius > 9)
        expect(ring).toBeDefined()
        expect(ring.radius).toBeCloseTo(9.175, 5)
        expect(ring.stroke).toBe(c.track)
        expect(ring.strokeWidth).toBe(1.65)

        const arc = shapes.find((s) => s.kind === "arc")
        expect(arc).toBeDefined()
        expect(arc.stroke).toBe(c.ring)
        expect(arc.startAngle).toBeCloseTo(-Math.PI / 2, 10)
        expect(arc.endAngle).toBeCloseTo(-Math.PI / 2 + Math.PI, 10)

        const glyphCircle = shapes.find((s) => s.kind === "circle" && s.radius === 3.6)
        const polygons = shapes.filter((s) => s.kind === "polygon")
        const paths = shapes.filter((s) => s.kind === "path")

        if (c.phase === "stopped") {
          expect(glyphCircle).toBeUndefined()
          expect(polygons).toHaveLength(0)
          expect(paths).toHaveLength(2)
          expect(paths[0].fill).toBe(c.glyph)
          expect(paths[1].stroke).toBe(c.glyph)
        } else {
          expect(paths).toHaveLength(0)
          expect(glyphCircle).toBeDefined()
          expect(polygons).toHaveLength(8)
          expect(polygons.every((p) => p.fill === c.glyph)).toBe(true)
          if (c.phase === "off") {
            // 空心太阳：灰色描边、无填充
            expect(glyphCircle.stroke).toBe(c.glyph)
            expect(glyphCircle.strokeWidth).toBe(1.0)
            expect(glyphCircle.fill).toBeUndefined()
          } else {
            expect(glyphCircle.fill).toBe(c.glyph)
            expect(glyphCircle.stroke).toBeUndefined()
          }
        }
      })
    }
  })

  test("面板默认：明细收起、展开按钮、趋势柱宽与圆角、row/markdown 结构不变量", async () => {
    await withHarness({}, async (h) => {
      await h.flush()
      const root = h.renderPanel(false)

      expect(byKey(root, "warm-trend-detail")).toBeUndefined()
      expect(toggleText(root)).toBe("展开明细")

      const cells = barCells(root)
      expect(cells.length).toBe(4)
      const firstBar = mustByKey(root, "bar-0")
      expect(firstBar.type).toBe("box")
      expect(firstBar.props.w).toBe(5)
      expect(firstBar.props.corners).toEqual([2, 2, 0, 0])
      // 最后一根用 latest 色
      const latest = mustByKey(root, "bar-3")
      expect(latest.props.fill).toBe("#3f8f62")

      // 深色下柱色切到深色色板
      const darkRoot = h.renderPanel(true)
      expect(mustByKey(darkRoot, "bar-3").props.fill).toBe("#93cfa8")

      // 不变量：row 直接子节点里最多一个 markdown
      const rows = findAll(root, (n) => n.type === "row")
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) {
        const mdChildren = row.children.filter((c) => c.type === "markdown")
        expect(mdChildren.length).toBeLessThanOrEqual(1)
      }

      // 文本节点：除顶部「保温」和紧凑按钮标签外，其余都是 markdown
      const textNodes = findAll(root, (n) => n.type === "text")
      expect(textNodes.map((n) => n.props.content)).toEqual(["保温", "展开明细"])
      expect(markdownSources(root).length).toBeGreaterThan(0)
    })
  })

  test("面板显示 stopReason 文案并保留上下文色环", async () => {
    const snapshot = makeSnapshot(SESSION.id, {
      phase: "stopped",
      stopReason: "expired",
      hitRate: { cumulative: 0.25 },
    })
    await withHarness({ snapshot }, async (h) => {
      await h.flush()
      const root = h.renderPanel(false)
      const sources = markdownSources(root)
      expect(sources.some((s) => s.includes("已暂停") && s.includes("缓存已过期"))).toBe(true)
      expect(sources.some((s) => s.includes("25.00%"))).toBe(true)
      // stopped 仍处于开启态：开关用暂停色
      const sw = mustByKey(root, "warm-switch")
      expect(sw.props.fill).toBe("#3b6ea5")
      const thumb = mustByKey(root, "warm-switch-thumb")
      expect(thumb.props.fill).toBe("#ffffff")
      expect(thumb.props.pin).toEqual({ top: 2, left: 16 })
    })
  })

  test("明细交互：点击柱锁定、hover 不改、解锁、改选、空白点击与收起/展开", async () => {
    await withHarness({}, async (h) => {
      await h.flush()

      // 点击 bar-1：展开并锁定
      let root = h.renderPanel(false)
      mustByKey(root, "bar-cell-1").props.onPress()
      root = h.renderPanel(false)
      let info = detailInfo(root)
      expect(info).not.toBeNull()
      expect(info!.heading).toContain("messages[2]")
      expect(info!.heading).toContain("已锁定")
      expect(toggleText(root)).toBe("收起明细")

      // 锁定后 hover 其他柱不切换
      mustByKey(root, "bar-cell-2").props.onHover({ entered: true })
      root = h.renderPanel(false)
      info = detailInfo(root)
      expect(info!.heading).toContain("messages[2]")
      expect(info!.heading).toContain("已锁定")

      // 点击已锁定柱：解锁，但卡片保持展开且仍显示该请求
      mustByKey(root, "bar-cell-1").props.onPress()
      root = h.renderPanel(false)
      info = detailInfo(root)
      expect(info).not.toBeNull()
      expect(info!.heading).toContain("messages[2]")
      expect(info!.heading).not.toContain("已锁定")

      // 解锁后 hover 其他柱切换预览
      mustByKey(root, "bar-cell-2").props.onHover({ entered: true })
      root = h.renderPanel(false)
      info = detailInfo(root)
      expect(info!.heading).toContain("messages[3]")
      expect(info!.heading).not.toContain("已锁定")

      // 点击其他柱改选并锁定
      mustByKey(root, "bar-cell-3").props.onPress()
      root = h.renderPanel(false)
      info = detailInfo(root)
      expect(info!.heading).toContain("messages[4]")
      expect(info!.heading).toContain("已锁定")

      // 点击趋势图空白：解除锁定但不收起
      mustByKey(root, "warm-trend-plot").props.onPress({ key: "warm-trend-plot" })
      root = h.renderPanel(false)
      info = detailInfo(root)
      expect(info).not.toBeNull()
      expect(info!.heading).toContain("messages[4]")
      expect(info!.heading).not.toContain("已锁定")

      // 收起 / 展开按钮切换
      mustByKey(root, "warm-detail-toggle").props.onPress()
      root = h.renderPanel(false)
      expect(byKey(root, "warm-trend-detail")).toBeUndefined()
      expect(toggleText(root)).toBe("展开明细")
      mustByKey(root, "warm-detail-toggle").props.onPress()
      root = h.renderPanel(false)
      expect(detailInfo(root)).not.toBeNull()
      expect(toggleText(root)).toBe("收起明细")

      // 收起再展开保留锁定状态
      mustByKey(root, "bar-cell-2").props.onPress()
      root = h.renderPanel(false)
      expect(detailInfo(root)!.heading).toContain("已锁定")
      mustByKey(root, "warm-detail-toggle").props.onPress()
      root = h.renderPanel(false)
      expect(byKey(root, "warm-trend-detail")).toBeUndefined()
      mustByKey(root, "warm-detail-toggle").props.onPress()
      root = h.renderPanel(false)
      info = detailInfo(root)
      expect(info!.heading).toContain("messages[3]")
      expect(info!.heading).toContain("已锁定")
    })
  })

  test("滑条 onDrag 更新窗口起点/pinned，SideWidth 变化后可见柱数重算", async () => {
    const snapshot = makeSnapshot(SESSION.id, { requests: makeRequests(10) })
    await withHarness({ snapshot, sideWidth: 62 }, async (h) => {
      await h.flush()

      // sideWidth 62: inner=40, fit=6, total=10 => 默认未锁定窗口展示最新 6 根（bar-4..9）
      let root = h.renderPanel(false)
      expect(barCells(root).length).toBe(6)
      expect(markdownSources(root).some((s) => s.includes("请求 5–10 / 共 10"))).toBe(true)
      expect(byKey(root, "bar-4")).toBeDefined()
      expect(byKey(root, "bar-9")).toBeDefined()
      expect(byKey(root, "bar-3")).toBeUndefined()
      // 滚动条样式：无填充进度，滑块宽度按可见占比
      expect(byKey(root, "slider-fill")).toBeUndefined()
      expect(mustByKey(root, "slider-thumb").props.w).toBe(24)
      expect(mustByKey(root, "slider-thumb").props.fill).toBe("#c4c4c4")
      expect(mustByKey(root, "slider-thumb").props.pin).toEqual({ top: 5, left: 16 })

      // 拖到 fx=0：起点 0 且 pinned
      mustByKey(root, "warm-trend-slider").props.onDrag({ fx: 0 })
      root = h.renderPanel(false)
      expect(mustByKey(root, "slider-thumb").props.pin).toEqual({ top: 5, left: 0 })
      expect(barCells(root).length).toBe(6)
      expect(markdownSources(root).some((s) => s.includes("请求 1–6 / 共 10"))).toBe(true)
      expect(byKey(root, "bar-0")).toBeDefined()
      expect(byKey(root, "bar-5")).toBeDefined()

      // 增大 SideWidth 到 83：inner=55, fit=8，pinned 起点仍为 0（若未 pinned 会贴到 maxStart=2）
      h.setSideWidth(83)
      root = h.renderPanel(false)
      expect(barCells(root).length).toBe(8)
      expect(markdownSources(root).some((s) => s.includes("请求 1–8 / 共 10"))).toBe(true)
      expect(byKey(root, "bar-0")).toBeDefined()
      expect(byKey(root, "bar-7")).toBeDefined()

      // fx=0.5：maxStart=2 => start=1 pinned
      mustByKey(root, "warm-trend-slider").props.onDrag({ fx: 0.5 })
      root = h.renderPanel(false)
      expect(markdownSources(root).some((s) => s.includes("请求 2–9 / 共 10"))).toBe(true)

      // fx=1：start=maxStart=2，解除 pinned 显示最新
      mustByKey(root, "warm-trend-slider").props.onDrag({ fx: 1 })
      root = h.renderPanel(false)
      expect(markdownSources(root).some((s) => s.includes("请求 3–10 / 共 10"))).toBe(true)
      expect(byKey(root, "bar-2")).toBeDefined()
      expect(byKey(root, "bar-9")).toBeDefined()
    })
  })

  test("开关动作：enable/disable RPC，成功静默，失败 Toast.Error", async () => {
    // off 状态下点击开关 => enable 成功
    {
      const snapshot = makeSnapshot(SESSION.id, { phase: "off" })
      const status = makeStatus(SESSION.id, { phase: "off" })
      await withHarness({ snapshot, status }, async (h) => {
        await h.flush()
        let root = h.renderPanel(false)
        mustByKey(root, "warm-switch").props.onPress()
        await h.flush()
        const action = h.rpcCalls.find((c) => c.method === "enable")
        expect(action).toBeDefined()
        expect(action!.id).toBe("warm-sessions")
        expect(action!.params).toEqual({ sessionID: SESSION.id })
        expect(action!.opts).toEqual({ directory: SESSION.directory })
        expect(h.toasts.success).toHaveLength(0)
        expect(h.toasts.error).toHaveLength(0)
      })
    }

    // scheduled 状态下点击开关 => disable 失败 => Toast.Error
    {
      const snapshot = makeSnapshot(SESSION.id, { phase: "scheduled" })
      const status = makeStatus(SESSION.id, { phase: "scheduled" })
      await withHarness({ snapshot, status, action: fail("boom") }, async (h) => {
        await h.flush()
        const root = h.renderPanel(false)
        mustByKey(root, "warm-switch").props.onPress()
        await h.flush()
        const action = h.rpcCalls.find((c) => c.method === "disable")
        expect(action).toBeDefined()
        expect(h.toasts.success).toHaveLength(0)
        expect(h.toasts.error).toEqual([["关闭保温失败", "boom"]])
      })
    }

    // enable 失败文案
    {
      const snapshot = makeSnapshot(SESSION.id, { phase: "off" })
      const status = makeStatus(SESSION.id, { phase: "off" })
      await withHarness({ snapshot, status, action: fail("nope") }, async (h) => {
        await h.flush()
        const root = h.renderPanel(false)
        mustByKey(root, "warm-switch").props.onPress()
        await h.flush()
        expect(h.toasts.error).toEqual([["开启保温失败", "nope"]])
      })
    }
  })

  test("changed 事件更新入口命中率与状态标签", async () => {
    // hidden 面板，避免事件后立即重载 snapshot 覆盖 event 带来的 button
    const status = makeStatus(SESSION.id, { phase: "off", hitRate: { cumulative: 0.1 } })
    await withHarness({ status, panelState: "hidden" }, async (h) => {
      await h.flush()
      let header = h.renderHeader(false)
      expect(mustByKey(header, "warm-header").props.label).toContain("10.00%")
      expect(mustByKey(header, "warm-header").props.label).toContain("未开启")

      h.emitServerEvent("rpc.warm-sessions.changed", {
        data: {
          sessionID: SESSION.id,
          phase: "scheduled",
          hitRate: { cumulative: 0.75 },
        },
      })
      header = h.renderHeader(false)
      const label = mustByKey(header, "warm-header").props.label
      expect(label).toContain("75.00%")
      expect(label).toContain("保温中")
      const arc = (mustByKey(header, "warm-icon").props.shapes as any[]).find((s) => s.kind === "arc")
      expect(arc).toBeDefined()
      expect(arc.endAngle).toBeCloseTo(-Math.PI / 2 + Math.PI * 2 * 0.75, 10)
    })
  })

  test("本地时间：按 System.UtcOffset 格式化下次 ping、窗口到期与明细时间", async () => {
    const baseAt = Date.UTC(2026, 0, 2, 3, 4, 5) // UTC 03:04:05
    const nextPingAt = baseAt // +05:30 => 01-02 08:34:05
    const expiresAt = Date.UTC(2026, 0, 2, 4, 5, 6) // +05:30 => 01-02 09:35:06
    const requests = makeRequests(4, baseAt)
    const snapshot = makeSnapshot(SESSION.id, { requests, nextPingAt, expiresAt })
    await withHarness({ snapshot, utcOffset: 19_800 }, async (h) => {
      await h.flush()
      let root = h.renderPanel(false)
      const nextCard = markdownSources(mustByKey(root, "stat-下次 ping"))
      const expireCard = markdownSources(mustByKey(root, "stat-窗口到期"))
      expect(nextCard).toEqual(["下次 ping", "**01-02 08:34:05**"])
      expect(expireCard).toEqual(["窗口到期", "**01-02 09:35:06**"])

      // 展开第 1 个请求明细，时间同样使用本地时区
      mustByKey(root, "bar-cell-0").props.onPress()
      root = h.renderPanel(false)
      const info = detailInfo(root)!
      expect(info.heading).toContain("messages[1]")
      expect(info.heading).toContain("08:34:05")
    })
  })
})
