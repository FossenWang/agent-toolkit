# warm-sessions 验证记录

> 主文档见 [warm-sessions.md](warm-sessions.md)。

## 验证方式：一次性探针

这个设计不靠空想推进。涉及 hook 顺序、事件可见性、usage 形态的假设，先用**一次性探针**在真实会话里验证；探针源码不保留，按下一次的问题重新实现。

### 做法

- 写一个临时探针插件，注册一个类似 `/warm-probe` 的命令；验证完从配置移除并删除。
- 只观察，不决策：注册 `context` / `compaction` / `generate` hook，订阅 `step.*` / `execution.*` / `compaction.*` / `archived` / `deleted` 等事件。
- 命令执行时记录 `session.get`、`session.context` 摘要，并在需要时调用一次 `session.generate` 记录 usage。
- 输出 JSONL trace；跑完把插件从配置移除、reload、删除探针会话。
- 用 trace 反推事件目录、锚点来源和适配器选择。

### 首轮 findings

场景：新建会话 → 一条短消息 → `/warm-probe` 发一次 ping。模型为 `opencode-go/glm-5.4`。

| 事实 | 观察 |
| --- | --- |
| `context` hook 与 dispatch | 旧实现用它获取请求即将开始；现已移除，改用 `Step.Started.started` |
| `session.step.started` | `started` 是精确 dispatch 时间，事件本身在首个输出/结算时发布；2.9s 是首 token 时延样本 |
| `session.context` | assistant 有 `time.created`（等于 dispatch）、`tokens`、`finish`；还有 `user` / `idle` 消息需要过滤 |
| ping usage | 只能从 `session.generate` 返回值拿；`session.usage.recorded` 对主请求不发布 |
| `generate` hook | ping 会触发；同一时刻没有 `context` hook |
| busy/idle | `session.get().time.busy/idle` 可用；空闲后 busy 仍保留 |
| 首请求样本 | 真实请求 total 7625，首次 ping read 7616；现在不再用这个比例当判据 |

### 对设计的含义

- 运行期请求开始用 `Step.Started.started`（dispatch 时间）；`Step.Streamed` 才是请求体结束，`Step.Ended/Failed` 才是 step 结束和 usage。
- 启动/重启锚点继续用 `session.context`，只要有非零 tokens 就可用；aborted 也可能带真实 tokens，不能靠“中断一定没有 tokens”排除。
- ping 结果直接消费 `session.generate` 返回值，用自身命中率判断，不订阅 usage 事件。
- compaction 只用 `session.compaction.started`；后台 precompute 不改变前缀，不停止保温。不要用一次 compaction 后的 ping 证明当前前缀存活。
- 归档/删除有公开事件；删除后要容忍 404。
- `step.*` 是请求生命周期的主来源；`usage.recorded` 不能作为主请求来源。timer 只拦 `requestStreaming`，不再使用 busy 判据。
- 2026-12-07 重测（v2.4.5）：改配置触发的插件重载是严格串行 `cleanup → setup`，没有重叠窗口，净耗时约 180ms；`opencode reload` 路径见「第三轮 findings」。

### 第二轮 findings

| 场景 | 观察 |
| --- | --- |
| compaction | `Compaction.Started` 先发布，`compaction` hook 后触发；hook 会在后台 precompute 时也触发，但 precompute 不改变当前前缀，所以插件只订阅 `session.compaction.started`；`compaction.ended` 对插件可见，带 summary/tokens；context 重置为 `compaction + idle`，旧 assistant 消失 |
| compaction 后 ping | 仍可能读到 7616 的旧 read；ping 数值不能证明“当前上下文前缀”存活，所以 compaction 必须直接停 |
| 归档 / 取消归档 | `session.archived/unarchived` 事件可见，payload 只有 sessionID；归档后 context 仍可读；取消归档不自动恢复保温 |
| 删除 | `session.deleted` 可见；删除后 `session.get/context` 返回 404 `SessionNotFoundError` |
| busy / wait | `session.get().time.busy/idle` 可靠；插件不再用 busy 或 `session.wait` 判断，只拦 `requestStreaming` |
| 中断 | 先 `step.failed`（error=aborted），再 `execution.interrupted`；assistant 是否带 tokens 取决于 finish 是否已到达：finish 已到（工具执行中 Esc）会带真实 tokens |
| reload | 两条路径结论不同，见「第三轮 findings」；12-07 测到的是插件 generation 路径 |

### 第三轮 findings（reload 两条路径）

2026-12-10，v2.4.5，隔离环境复测；用 `session.shell` 的 `sleep` 模拟正在执行的长请求。

| 触发方式 | 执行状态 | 结果 |
| --- | --- | --- |
| `opencode reload` | 空闲 | 旧 cleanup 后 201ms 新 setup，串行 |
| `opencode reload` | `sleep 10` 在跑 | 新 setup 先到；旧 cleanup 等 shell 结束，重叠 8.9s |
| 改写插件文件 | `sleep 10` 在跑 | 旧 cleanup 后 1ms 新 setup，串行 |
| `opencode reload` ×2 | `sleep 15` 在跑 | 最初实例在首次 reload 后又存活 14.1s；第二次 reload 不叠加实例 |

重叠期间的观察：

- 旧实例的 timer 仍然触发：模拟 ping 在新的 setup 之后又触发了 4~7 次。
- 同一 `eventID` 会同时投给新旧两个实例；本轮 13 个事件 13/13 双投。
- 旧实例同样会收到 `session.shell.ended`；第二轮 trace 中 `step.ended` 也出现过双投。
- `location.shutdown` 在 evict 时发布，旧实例在新 setup 之前就能收到（本轮早约 167ms）。
- 连续 reload 时，未被 borrower 持有的中间实例会立刻关闭，最多保留「一个被持有的旧实例 + 一个当前实例」。

重叠期的命令路由：

- 用户在重叠期执行的命令（如 `/keep-warm`）发给**新实例**；实测命令日志只出现在新实例上。
- `/api/command` 在重叠期也只返回一份同名命令，没有重复项。
- 原因：`Command.Service` 是 location 级服务，evict 后旧 location 的 key 已从缓存摘除；`session.command` 按 session 的 location 重新解析，拿到的是新 location 的命令表。旧实例的命令注册已不可达。
- 只有 reload 之前已经开始执行的命令会留在旧实例上继续跑完。
- 空闲 reload 时 evict 到新 setup 之间的空档里，命令会触发重建 location，仍然落到新实例。

源码对照：

- `LocationServiceMap.reload` 先 `evictAll` 再 `settle` 重建；eviction 不等待 borrower，正在跑的 step 会保留借用的服务图（`location-services.ts` 的 evict 注释）。
- `Plugin.activate` 先按逆序 `Scope.close` 旧 generation 并 await，再 load 新插件（`plugin.ts`）。

### 实现后真机验证

2026-12-04，`opencode-go/deepseek-v4.1-flash`，临时用 `interval: "20s"`、`duration: "2m"` 跑通：

```text
enable 后标题：☀️ warm-real-deepseek
22s 后 session tokens.cache.read：2432 -> 10240
off 后标题：warm-real-deepseek（标记移除）
删除会话：404
```

说明主路径的 enable / timer / ping / 续期 / off 已在真实会话跑通。测试会话已删除，配置已恢复。

### 2026-12-13 结构与依赖注入重构

- 队列状态改为插件实例独占，删除事件 `warmId` 和全局 `warms` 注册表。
- `WarmRuntime` 通过 `Context.Service` 注入，enable / restore 各自读取资格与锚点，共用 `activateSession`。
- 自动化验证：`bun test tests/warm-sessions`、`bun run typecheck`、`bun run typecheck:tsc`。
- 本轮未重跑真机；reload / move 的真实 provider 行为仍按下方未验证项跟踪。

### 2026-12-14 重新设计 close session

- 删除 `SessionQueue.closing` 与 `closeQueue`：关闭会话只清 timer、撤销 `sessions` 所有权，不再从队列侧丢弃内部事件。
- 适配器准入外部事实：外部事实只对已接管会话（或 setup 缓冲期）入队；生命周期事件仍先 `warm.ensureQueue`；队列函数不持有会话所有权判断。
- worker 等队列空、在途 ping 结束且没有 runtime 后回收队列；`drain` 不再可能因 closing 队列丢弃 ping 完成事件而挂起。
- 自动化验证：`bun test tests/warm-sessions`（含 1 个已知 P2 `test.failing`）、`bun run typecheck`、`bun run typecheck:tsc`。
- 锚点落盘不再按离线固定间隔清理；`/stop-warm` 保留 `pingAnchorAt`，enable 先按当前窗口判定再写 `enabled:true`。
- 本轮未重跑真机；reload / move 的真实 provider 行为仍按下方未验证项跟踪。

### 2026-12-17 隔离真机验证（6494cfa）

临时 `HOME` / `XDG` / `opencode.jsonc` 启动独立 `opencode serve --standalone`，安装 `6494cfa`（sha256 `b60b3e9f…a535d`），使用真实 `opencode-go` 模型；临时配置 `interval=8s`、`duration=30s`，`deepseek-v4.1-flash` / `hy4-flash` 为 `allow:true`，`glm-5.3` 为 `allow:false`。测试完成后已删除临时环境。

| 场景 | 结果 |
| --- | --- |
| `allow:false` 开启 | `glm-5.3` 上 `/keep-warm` 返回 `当前模型未允许保温`，无存储记录、无标题标记 |
| 正常开启与 ping | `deepseek-v4.1-flash` 开启后标题 ☀️；8 秒后 ping，`ping_result verdict=warm hitRate≈0.985`，存储写入 `pingAnchorAt` + 完整 `pingModel`（含 `variant:"default"`） |
| timer 触发时刻 | 连续 ping 的 `sinceLastRequestMs` 为 `8006 / 16013 / 24017ms`；`duration=30s` 在 `requestAnchorAt + 30020ms` 停止 `reason=idle`，没有晚一个 interval |
| A→B→A 无请求 | 切到 `hy4-flash` 再切回 `deepseek-v4.1-flash`，标题保持 ☀️，下一次 ping 仍为 A，`pingModel` 保持 A |
| A→B 后等 timer | 切到 B 不发请求，下一次 timer 停止 `reason=model_changed`，没有向 B 发 ping，存储变为 `{enabled:true}`，标题 💤 |
| B 发真实请求恢复 | 在 B 发真实请求后标题 ☀️，随后 ping B，存储 `pingModel` 变为 B |
| disabled tombstone | 刚 `/stop-warm` 的 tombstone 在 interval 内 reload 保留，超过 interval 后 reload 删除；手工写入缺 `pingModel` 的旧记录在 reload 时删除；带新鲜 `pingModel` 的孤儿记录保留到过期 |
| reload / drain | 多次 reload 出现 `drain_done`，无 `handler_failed` / `write_failed` / `restore_*_failed` |
| 归档状态下直接 `session.generate` | 临时子会话归档后直接调用 `generate` 仍正常返回 `OK` 与 tokens（`input=6213, cache.read=768`），无报错；归档不阻断上游 generate，插件仍靠 `session.archived` 事件自行停保温 |
| 多目录 / move | 独立 `opencode serve` 中创建目录 A 会话并 `/keep-warm`，标题 ☀️；15s 后 ping warm（`hitRate=0.973`）；调用 `session.move` 移到目录 B 后标题保持 ☀️，随后 30s / 45s 的 ping 仍命中（`0.948` / `0.998`），无重复 ping |
| 长请求：tool 相位 | interval=8s，让 agent 执行 `sleep 25` 工具；工具执行期间 8s / 16s / 24s 的 ping 均正常命中（`hitRate≈0.99`），标题保持 ☀️，工具结束后继续排期 |
| 长请求：流式响应 | interval=5s，一次响应 firstToken≈2.55s、streamed≈26.5s：pre-token 窗口的 ping 正常命中；流式中到期的 timer 记 `ping_skipped reason=streaming`；流式结束后的 timer 因锚点（dispatch）距今超过 interval+grace 判 `expired` 停止（💤），符合保守判据 |
| 真实 provider 错误 | 隔离库里临时把凭据改为无效 key，真实请求返回 assistant `finish=error`、`error.type=provider.auth`、session `outcome=failed`；插件未误停（标题保持 ☀️），恢复凭据后下一发 ping 命中（`hitRate=0.983`），说明 `Step.Failed` 回退旧确认锚点并重排有效 |
| 多次手动 compaction | 同一会话连续两次 `/compact`：每次都 `stop reason=compacted`、标题 💤；中间发真实请求恢复 ☀️。观察到 compaction 只清内存证据，存储里仍保留旧 `pingAnchorAt`/`pingModel`；新请求和重启路径以 request anchor 为准，未观察到误恢复 |
| 自动 compaction | 隔离配置 `compaction.buffer="99%"` 压低阈值（约 1% 窗口）；发送大 prompt 后自动触发 compaction，插件收到 `compaction.started` 停止（`reason=compacted`，标题 💤） |

本轮自动测试：`bun test tests/warm-sessions` 85 通过，`bun run typecheck`、`bun run typecheck:tsc` 通过。

### 2026-12-18 隔离真机验证（2.6.3 + 17f6a6b）

临时 `HOME` / `XDG` / `opencode.jsonc` + 独立服务端口，使用本仓最新插件源码（`17f6a6b`，标题标记只认 `🌞`）和真实 `opencode-go` 模型；临时配置 `interval=8s`、`duration=30s`，`deepseek-v4.1-flash` 为 `allow:true`，`glm-5.3` 为 `allow:false`。测试完成后已停止并删除临时环境。

| 场景 | 结果 |
| --- | --- |
| 开启与 ping | `/keep-warm` 后标题 `🌞 warm-real-2.6.3`；8 秒后 ping，`verdict=warm hitRate≈0.979 / 0.9998`，存储写入 `pingAnchorAt` 与完整 `pingModel`（含 `variant:"default"`） |
| 停止与清理 | `/stop-warm` 后标题恢复 `warm-real-2.6.3`，存储写入 `enabled:false` tombstone 并保留 ping 证据 |
| 重启恢复 | `opencode service restart` 后重新触发该 location，旧锚点过期先 `stop reason=idle`；随后真实请求恢复标题 `🌞`，8 秒后 ping `verdict=warm hitRate≈0.992` |
| model 切换 | 切到不允许的 `glm-5.3`，下一次 timer `stop reason=model_changed`，标题 `💤`；切回 `deepseek-v4.1-flash` 并发送真实请求后恢复 `🌞`，随后 ping 命中 |
| compaction | `session.compact` 后 `stop reason=compacted`，标题 `💤`；随后真实请求恢复 `🌞`，8 秒后 ping `verdict=warm hitRate≈0.992` |

日志未见 `handler_failed` / `write_failed`；本轮自动测试：`bun test tests/warm-sessions/warm.test.ts` 90 通过，`bun run typecheck` 通过。

### 2026-12-24 GUI 插件测试方法

- **mock host 单测**：`tests/warm-sessions/gui.test.ts`。只 mock `@opencode/plugin` / `@opencode/ui` / `ctx` 服务 / `view` / `task.spawn`，真实执行 `init.js`；覆盖入口环、面板结构、明细展开/锁定/解锁/收起、滑条 `SideWidth()`、RPC 动作与本地时间。`bun test tests/warm-sessions/gui.test.ts` 9 项通过、`bun run typecheck` 通过。
- **Web 无头冒烟**：`local/scripts/warm-web-smoke.py` 用 Playwright persistent context（profile `local/web-smoke/profile`，常驻 Sidebar 布局与插件信任），配对后从侧边栏打开真实会话，验证 Rune Web（wasm）下的真实渲染与交互。全部检查通过：新卡片式最近 ping / 计划 / 模型配置、小号明细按钮与说明、明细默认收起/点击锁定/悬停不切换/空白解锁/收起展开、深色模式、应用内选区复制可用；无插件错误。截图与 `results.json` 在 `local/web-smoke/shots/`（不提交）。注意首次连接需刷新一次并允许插件信任；`?theme=dark` 无效，深色需走 Settings，且会话打开时 `?settings` 要先回 Home。

### 仍未验证

- `native` compaction：当前 `opencode-go` 模型路由不支持 provider 级压缩（本地仅有 `xai-responses` 路线实现 compact），没有可用 provider 凭据，留给支持的环境验证
- 两个 server 共享 data dir 时的双 ping（明确不支持）
- `/archive-warm` / `/unarchive-warm` 尚未做真机验证：已从 OpenCode 源码确认 `session.update({ archived })` 发布 `session.archived` / `session.unarchived` 事件并触发现有 handler；命令、错误路径与清理已由单元测试覆盖
- 命中率 miss 的更多样本

探针源码不保留；下一次需要时按当时的问题重新实现。

## 待研究

- **命中率判据**：已改为 ping 自身 `cache.read / (input + read + write) < minHitRate`，默认 `0.8`；不再依赖上一发 anchor。已用现有日志 415 条 `ping_result`（413 条 deepseek + 2 条 hy4-flash-free）校准：超出阈值的命中最低 0.9145，miss 最高 0.0221，0.1–0.9 区间没有样本；保留 0.8，两侧余量充足，部分命中样本仍需后续观察。
- **失败/中断后的 timer 恢复**：已定；见过 `Step.Streamed` 的失败不改变保温状态；首 token 前的失败按现有锚点重新评估，锚点仍存活就重排，否则停止。
- **适配器接入顺序**：已定用 `session.step.started/streamed/ended/failed` 做请求生命周期；`Step.Started` 提供 dispatch 时间，`Step.Streamed` 标记请求结束，`Step.Ended/Failed` 提供 usage。`context` hook 已移除。
- **reload**：已实现「新旧实例交接」。`opencode reload` 的 location 重建路径在被执行中的 step / shell 拖住时，新旧实例会重叠；新实例通过进程内实例目录接管旧实例。改配置 / 插件文件走 `Plugin.activate`，严格串行。
- **删除/归档清理**：事件形态已验证；懒清理 vs 事件即时清理仍待定。
- 真正的 provider 错误（非中断）、多次/自动 compaction 已验证；`native` compaction 本地无支持 provider，未验证；归档状态下直接 generate 已验证可正常返回。
- 存储版本字段暂不引入；锚点清理已按 compaction 下界处理。
