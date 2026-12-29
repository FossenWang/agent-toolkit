# OpenCode 插件测试

OpenCode 没有官方的插件测试方案：没有 testing 文档，没有 `@opencode/plugin/testing`，也没有 `opencode plugin test`。社区通行做法是把插件的默认导出当普通对象，写一个 fake ctx 再调 `setup`，断言副作用。

- 测试放仓库根的 `tests/<plugin>/`，不放插件目录；测试随仓库分发，不随插件拆走。
- 依赖装在仓库根（`package.json`），不在插件目录新建 `package.json`；跑法见 [docs/tests.md](../../tests.md)：
  - `bun run test:plugins`（全部插件测试，自动排除 `tests/smoke/**`）；单套件用 `bun test tests/<suite>/`
  - `bun run test`（bats + 插件测试）
- **不改插件源码**：测试直接从插件入口 import：多数插件用 `index.ts` 的默认导出，`warm-sessions` 用 `server/index.ts` 的命名导出 `setup`。
- ctx 类型从插件反推，不要手抄：`type Ctx = Parameters<typeof plugin.setup>[0]`。插件升级 API 时测试会编译报错，而不是悄悄失真。
- fake ctx 只实现用到的字段：
  - `title-local`：`session.hook` 记录回调后手动触发，`session.get` / `session.context` / `model.list` 返回构造数据，并传入 `options`；`enabled: false` 时 `setup` 不注册 hook；
  - `clean-tmp`：`event.subscribe` 用异步生成器，`storage` 用内存 Map，文件操作用 `mkdtemp` 的真目录，并传入 `options`；
  - `warm-sessions`：用 Effect 运行时驱动 `server/index.ts` 的 `setup`，fake ctx 提供事件流、storage、命令与 RPC；GUI 由 `gui.test.ts` 单独 mock。
- 插件内部函数测不到，这是有意的取舍：`titleOf` 这类逻辑通过 hook 回调间接验证，不为测试加导出。
- 框架用 `bun:test`：插件运行时是 bun；社区里 `bun:test` 与 `vitest` 各占一半。
- 发布前测**装好的包**，不只测工作区里的副本（官方唯一的明确要求）：临时 `opencode.jsonc` 指向插件目录，用 `opencode api get /api/plugin` 确认 `state.status` 为 `active`（`opencode plugin list` 只列 ID / 版本 / 源码路径，不显示状态），再跑一次真实会话。
- 真机验证步骤（发消息看标题、造旧文件看是否删除）写在各自的插件文档里，与自动化测试分开。
