# 测试

仓库级测试入口。测试按套件放子目录，不随 skill 或插件一起分发。

## 目录

| 路径 | 用途 |
| --- | --- |
| `run.sh` | bats 入口：处理环境变量与并行度 |
| `rebase-merge/` | `skills/repo/rebase-merge` 的 bats 套件 |
| `title-local/` | `opencode/plugins/title-local` 的 bun 测试 |
| `clean-tmp/` | `opencode/plugins/clean-tmp` 的 bun 测试 |
| `warm-sessions/` | `opencode/plugins/warm-sessions` 的 bun 测试 |
| `smoke/` | 用真实 OpenCode 验证插件能被加载 |

## 环境准备（bun）

bats 和插件测试都走仓库根的 `package.json`，所以先装 bun。版本记在 `.bun-version`，CI 通过 `setup-bun` 的 `bun-version-file` 读它，本地照这个版本装即可：

- 官方脚本装到 `~/.bun`（`BUN_INSTALL`）：二进制约 100 MB，另带包缓存
- **不往 PATH 里加 `~/.bun/bin`**。把 `bun`、`bunx` 软链到已经在 PATH 上的 `~/.local/bin`：

  ```sh
  ln -s ~/.bun/bin/bun  ~/.local/bin/bun
  ln -s ~/.bun/bin/bunx ~/.local/bin/bunx
  ```

  `bun upgrade` 替换的是 `~/.bun/bin/bun` 本体，软链不受影响

- 依赖：`bun install`，生成 `bun.lock`（入库）；`node_modules/` 已忽略
- 维护：`bun upgrade` 升级；`bun pm cache rm` 清缓存

## 依赖

- bats 1.13.0 是仓库根的 devDependency，`bun install` 之后由 `node_modules/.bin/bats` 提供
- 插件测试依赖 `@opencode/plugin`，同样在仓库根
- 类型检查依赖 `@types/bun`、`@tsconfig/bun`、`typescript`，配置见根目录 `tsconfig.json`

## 运行

```sh
bun run test              # bats 套件 + 插件测试
bun run test:bats         # 只跑 bats
bun run test:plugins      # 只跑插件测试
bun run test:smoke        # 用真实 OpenCode 验证插件加载
```

本地默认只跑与改动相关的套件，例如 `bun test tests/warm-sessions`；全量交给 CI，只有改动涉及 `tests/run.sh`、`package.json`、`tsconfig.json`、CI 配置，或用户明确要求时才在本地跑 `bun run test`。

## 类型检查

`tsconfig.json` 继承 `@tsconfig/bun`，只检查 `opencode/plugins/` 与 `tests/` 下的 TypeScript。沿用 OpenCode 官方的分工：本地用 Bun 自带检查器快检，CI 用 `tsc` 当准绳。

```sh
bun run typecheck         # 本地快检（bun check）
bun run typecheck:tsc     # tsc --noEmit，CI 跑这条
```

单独跑 bats 时可以直接给参数：

```sh
bash tests/run.sh --filter 'diverged'
```

## 加载冒烟

`tests/smoke/` 不跑 fake ctx，而是用隔离的 `HOME`/XDG 目录和私有端口起一个 OpenCode 服务，确认三个插件真的被加载。它需要 `opencode` 可执行文件，缺失时整条测试跳过，所以不在 `test` 的默认链里。

```sh
bun run test:smoke
```

断言三件事：`opencode plugin list` 里三个插件 ID 各出现一次、SOURCE 指向本仓库的源码目录、没有以 `-` 开头的失败行。测试结束会停掉自己起的服务，不碰用户配置。

bats 的查找顺序：`BATS_BIN` → `node_modules/.bin/bats` → `npx bats@1.13.0`。前两个都没有时才走 npx，所以装好依赖就能离线跑。

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `JOBS` | `3` | bats 并行度；找不到 GNU parallel 或 rush 时自动降为 1 |
| `BATS_BIN` | 空 | 指定已安装的 bats，优先于本地依赖 |
| `TMPDIR` | `mktemp -d` | bats 夹具的临时目录；显式设置则按给定路径使用并要求可写 |

没设置 `TMPDIR` 时，每次运行会在系统临时目录下建一个独占目录，成功时删除；失败时保留并打印路径，方便看现场。显式设置 `TMPDIR` 就按给定路径使用，不可写直接报错退出（退出码 2），不做静默回退。

## GUI 插件测试（warm-sessions）

Desktop GUI 插件（`init.js`）有两层自动化验证，不能替代真机视觉检查，但能提前抓逻辑和渲染结构问题：

### mock host 单测

`tests/warm-sessions/gui.test.ts` 只 mock 宿主边界，真实执行 `init.js`：

- `@opencode/plugin`：只提供 `defineWindow(cb)` 捕获回调；
- `@opencode/ui`：`ui.*` 返回可检查的普通节点对象 `{ type, props, children }`，不模拟布局和绘制；
- `ctx` / 服务：`CreateSignal`、`Server.RpcAsync` / 事件、`Sessions`、`Layout.SideWidth()`、`Toast`、`I18n`、`System.UtcOffset` / `CopyText` 用 fake 实现；
- `view`：`Memo` 直接执行 build，`Handler` 返回原函数；`task.spawn` 用可控队列 flush。

适合断言：注册信息、入口环几何/颜色、面板节点结构（如 row 内最多一个 markdown）、明细卡片展开/锁定/解锁/收起状态机、滑条 `fx`、RPC 调用与本地时间。不适合断言真实排版、字体、hover 命中和 tooltip。

```sh
bun test tests/warm-sessions/gui.test.ts
```

### Web 无头冒烟

Web/PWA 与 Desktop 共用 Rune UI 渲染引擎（wasm32 版本），可以连真实 server 做接近真机的冒烟：

1. 脚本 `local/scripts/warm-web-smoke.py` 使用 Playwright persistent context，profile 固定在 `local/web-smoke/profile`，常驻保存 Settings › Layout = Sidebar、插件信任状态和主题；
2. 首次或登录过期时用 `opencode pair` 取一次性配对链接（临时凭据，只在脚本内存中使用，不写入仓库或日志）；
3. 脚本打开 Web UI，在 Settings 里确保 Layout = Sidebar，再从侧边栏会话列表打开有 warm-sessions 状态的实际会话；
4. 首次连接后刷新一次，等插件信任弹窗并允许 `Warm Sessions`；
5. 检查 header 保温面板入口、面板内容、趋势柱、明细卡片交互与复制；
6. 截图和 `results.json` 放 `local/web-smoke/shots/`（`local/` 不入库）。

注意：Rune Web 是 canvas 渲染，文本选择/复制走应用内部选区而不是 DOM selection；`?theme=dark` 不会切换主题，深色要走 Settings → Appearance。当前会话打开时 `?settings` 需先回 Home 再进入。

## 新增套件

1. 放 `tests/<suite>/`：bats 用例写成 `*.bats`，公共函数放 `helpers.bash`
2. bats 套件在 `run.sh` 的 `suites` 数组里登记；bun 测试放 `tests/<suite>/`，并把目录加进 `package.json` 的 `test:plugins`
3. 插件测试通过 `bun:test` 编写，直接 import 插件默认导出并捕获 `setup` 注册的回调，不修改插件源码

测试留在仓库根，skill 目录只放运行资产，安装时不会带走测试。
