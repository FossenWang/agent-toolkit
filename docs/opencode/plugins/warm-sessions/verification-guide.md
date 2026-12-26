# warm-sessions 验证方法

> 功能设计见 [design.md](design.md)；实现方案见 [implementation.md](implementation.md)。仓库级测试约定见 [docs/tests.md](../../../tests.md)。

## 自动化测试

```sh
bun test tests/warm-sessions     # 服务端 + GUI mock host 单测
bun run typecheck                # 本地类型快检
bun run typecheck:tsc            # CI 使用的 tsc 检查
```

改动完成后跑相关套件与类型检查；全量测试交给 CI。

- 服务端测试在 `tests/warm-sessions/warm.test.ts`：用 `helpers.ts` 的 fake ctx / session / storage 直接走真实事件与 handler 路径，覆盖 timer、ping、证据校验、持久化清理、生命周期与实例交接。
- GUI 测试在 `tests/warm-sessions/gui.test.ts`：mock host 边界，真实执行 GUI 入口与按需加载的模块。
- 测试原则：只覆盖真实生命周期路径；不通过直接调用已注销的闭包、保留已销毁状态来构造运行时不会发生的 bug；不为不存在的竞态增加防御或测试。

## GUI mock host 单测

`gui.test.ts` 不模拟真实布局和绘制，只验证逻辑与渲染结构：

- mock 宿主边界：`@opencode/plugin` 只捕获注册回调；`@opencode/ui` 返回可检查的普通节点 `{ type, props, children }`；`ctx` 提供的信号、RPC、会话、布局宽度、Toast、复制与时间服务都使用 fake；`view.Memo` 直接执行 build，`Handler` 返回原函数，`task.spawn` 用可控队列 flush。
- 适合断言：注册信息、入口环几何与颜色、面板节点结构（如 row 内最多一个 markdown）、明细展开/锁定/解锁/收起状态机、滑条拖动与宽度、RPC 调用、本地时间、选中与悬浮配色。
- 不适合断言：真实排版、字体、hover 命中、tooltip。这些用 Web 冒烟或真机检查。

## Web 无头冒烟方法

Web/PWA 与 Desktop 共用 Rune UI 渲染引擎（wasm32），可以连真实 server 做接近真机的冒烟。可用本地 Playwright 脚本自动化（脚本、profile、截图与 `results.json` 均不入库），步骤：

1. 用 Playwright persistent context 和固定 profile 目录，保存 Settings › Layout = Sidebar、插件信任状态和主题，后续测试沿用。
2. 首次或登录过期时用 `opencode pair` 获取一次性配对链接；链接只放内存，不写入仓库或日志。
3. 打开 Web UI，在 Settings 里确保 Layout = Sidebar，再从侧边栏会话列表打开一个有 warm-sessions 状态的实际会话。
4. 首次连接后刷新一次，等插件信任弹窗并允许 `Warm Sessions`。
5. 检查 header 保温面板入口、面板内容、趋势柱与滑条、明细展开/锁定/解锁、复制交互；验证深色主题后切回 Light，保证 profile 恢复浅色。
6. 收集 console / page / HTTP 错误与检查结果，截图输出到本地不入库目录，供人工复核。

注意事项：

- Rune Web 是 canvas 渲染，文本选择/复制走应用内部选区，不是 DOM selection。
- `?theme=dark` 不会切换主题，深色要走 Settings → Appearance。
- 当前会话打开时 `?settings` 需先回 Home 再进入。
- Web 冒烟不能替代真机视觉检查，但能提前抓渲染结构、交互状态机和插件错误。

## 一次性探针方法

涉及 hook 顺序、事件可见性、usage 形态的上游假设时，先用临时探针在真实会话里验证，不靠空想推进：

1. 写一个临时探针插件，注册一个诊断命令；验证完从配置移除并删除，探针源码不保留。
2. 探针只观察、不决策：订阅相关事件和 hook，记录会话信息、上下文摘要，必要时调用一次生成请求并记录 usage。
3. 输出 JSONL trace；跑完移除插件、reload、删除探针会话。
4. 用 trace 反推事件目录、锚点来源与适配选择；结论固化到 design / implementation。
