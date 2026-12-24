# warm-sessions — 按会话保温 prompt cache

> 状态：MVP 主路径已实现（enable / timer / ping / 证据锚点 / compaction / off / 命中率 miss / 新旧实例交接）。实现为 Effect 原生的实例级队列 + per-session 队列 + `WarmRuntime` 依赖注入 + 命名 handler；请求开始/结束锚定 `session.step.started` / `session.step.streamed`，ping 命中率使用 ping 自身 usage。剩余事项见 [warm-sessions-verification.md](warm-sessions-verification.md)。

## 目标

按会话手动开启保温：在缓存即将失效前发一次最小真实请求（ping），让当前会话的前缀缓存继续存活。默认关闭，只有显式执行 `/keep-warm` 的顶层会话参与；开启 `warmOnCreate` 后，新建的顶层会话在 `session.created` 时自动开启。

## 与官方 warming 的关系

官方 warming 是全局配置、自动生效，核心是一个每会话循环。warm-sessions 的差异只有两点：

- 保温仍按会话控制，默认需要用户显式开启；配置 `warmOnCreate` 后只自动开启新建的顶层会话；
- 需要跨重启恢复，且只恢复用户明确开启的会话。

其余语义尽量沿用官方 warming：

- ping 是真实的 `session.generate` 请求，不写会话历史；
- 不在模型请求进行时发 ping；
- ping 请求最终失败时停止（Stopped(`ping_failed`）），失败请求不产生缓存证据；
- ping 命中率明显下降视为缓存失效；官方 `write > read` 在标准 ping 下已被命中率判据覆盖。

MVP 不实现官方 warming 的 TTL 自动间隔、模型目录自动推导，也不接管官方 `warming` 配置项。

## 产品定义

| 项 | 行为 |
| --- | --- |
| 开启 | `/keep-warm`，幂等；只对当前顶层会话生效。`warmOnCreate` 开启时，新建顶层会话在创建时自动开启 |
| 关闭 | `/stop-warm`；保留 tombstone，见[持久化](warm-sessions-internals.md#持久化) |
| 默认 | 关闭；未开启的会话不参与任何保温判断 |
| 范围 | 只处理顶层会话，subagent 不参与 |
| 空会话 | 没有真实请求锚点，`/keep-warm` 进入 Stopped（💤）；`warmOnCreate` 自动开启的空会话也停在 Stopped，不排期，等首条真实请求再开始保温 |
| 模型资格 | `allow` 控制模型是否允许保温，默认 `false`；不允许的模型拒绝 `/keep-warm`，`warmOnCreate` 也不开启 |
| 归档 | `/archive-warm` 临时提供：校验后调用 `session.update({ archived: true })`，由 `session.archived` 事件停保温、去掉标题标记；Desktop 的 Hide 不产生归档。已归档 / 归档失败时命令报错 |
| 取消归档 | `/unarchive-warm` 临时提供：调用 `session.update({ archived: false })`，由 `session.unarchived` 事件保持 Off、剥离标题标记；不自动恢复保温，需要重新 `/keep-warm` |
| fork | 子会话未开启保温，剥离从父会话继承的标题标记 |
| 删除 | 结束生命周期并清理存储 |
| 反馈 | 标题标记 🌞 / 💤，日志留痕；不写合成消息 |

## Server RPC

`rpc.ts` 定义 `warm-sessions` RPC，作为 GUI / TUI 的唯一数据源（按 location 注册）：

- `status({ sessionID })`：保温面板入口所需的轻量状态：`phase` 与 `hitRate`；`changed` 事件也推送同样的结构。
- `snapshot({ sessionID })`：面板打开时按需拉取的单会话完整快照，含 `enabled`、`phase`（`off` / `scheduled` / `stopped`）、`stopReason`、模型与窗口配置、`requestAnchorAt` / `pingAnchorAt` / `nextPingAt` / `expiresAt`、`missStreak`、`hitRate`（`latest` / `cumulative`）、最近 ping 摘要、`requests`（当前 context 中有效 assistant 请求的逐条摘要：`index` 为 `messages[n]` 下标，含 `id` / `at` / `input` / `cacheRead` / `cacheWrite` / `output` / `total` / `hitRate`，用于趋势与悬停明细）。Off 会话读 tombstone 的 ping 证据并按当前模型解析配置。
- `enable({ sessionID })` / `disable({ sessionID })`：复用 `intent.enable` / `intent.disable` 的队列语义，失败通过声明的 `failed` 错误返回。
- `changed({ sessionID, phase, hitRate? })`：状态或命中率变化时推送轻量入口数据，UI 不需要为每次事件拉完整 snapshot；事件 live-only。
- `stopReason`、最近 ping 摘要、命中率摘要仅内存，不持久化；`nextPingAt` 取当前 timer 的目标时刻；`requests` 在拉取 snapshot 时由 `session.context` 计算。
- GUI part（`plugin.toml` + `init.js`）：`session.header` **保温面板入口** 用固定缺口环显示累计缓存命中率，中心固定为标题标记（实心太阳 / 月牙+z / 空心太阳），颜色随状态切换（保温色蜜桃橙 `#ea6a12`，暂停色浅色 `#3b6ea5` / 深色 `#6a9bd2`，未开启中立灰），点击切换侧边 `保温` panel。Panel 顶部是标准 **保温开关**（`保温 [switch] 状态文字`，开启 / 关闭只切换 `scheduled` / `stopped` 与 `off`，不再用“停止”），状态为“保温中 / 已暂停 / 未开启”，暂停原因（如“缓存已过期”）用括号小字跟在“已暂停”后；下方展示累计缓存命中率、Token 统计（缓存读取 / 未命中输入 / 输出）、命中率趋势（固定 4px 柱 + 2px 间距，滑条浏览全部请求，悬停显示请求 #、`messages[n]`、短 message id、本地时间与 tokens 明细）、最近 ping、计划（下次 ping / 窗口到期显示本地固定时间点 `MM-DD HH:MM:SS`，不显示倒计时）与模型配置。通过 `Server.RpcAsync` 调用本 RPC，声明 `server-rpc` capability。

## 核心模型

保温对象是**当前前缀缓存**，不是请求。请求只是缓存写入的载体。

- **模型绑定**：前缀缓存属于具体模型（`providerID/id/variant`）。请求锚点带实际请求模型（`Step.Started` payload 的 `model`，不以当前选择模型为准），ping 证据额外持久化 `pingModel`（完整 `ModelRef`）；不持久化也不在运行时缓存当前选择模型，下一次 ping 目标模型由 `onTimerFired` 的 `session.get().model` 决定。模型切换事件本身不销毁证据：实测切走再切回、中间没有真实请求时 provider 缓存仍有效；真正发 ping 前用当前 `info.model` 判断证据是否适用。
- **缓存锚点（anchor）**：一次缓存写入的时间证据。`Step.Started.started`（dispatch）即视为有效锚点；失败请求的补发 `Step.Started + Step.Failed` 会由 `Step.Failed` 立即清除该乐观锚点。`Step.Streamed` 确认请求体结束。恢复时从 `session.context` 找最后一条有效真实请求（可能是 `Step.Started` 乐观锚点）；它不属于当前模型则没有有效请求锚点。如果它还在流式，再向前找同模型最近确认锚点作为失败回退；失败且无 usage 的跳过，有 usage 或成功完成（即使无 usage）的算确认锚点。ping 证据要求 `pingModel` 与当前模型一致；缺 `pingModel` 的旧记录等价于没有 ping 锚点。乐观锚点失败后回退到确认锚点。prompt usage 不参与请求锚点的判断，只用于 ping 命中率。
- **缓存寿命**：等于配置的 ping 间隔（默认 8 分钟）。时间基准取 `max(最近真实请求 dispatch, 最近 ping.at)`。
- **缓存存活**：`now < 时间基准 + 缓存寿命`。
- **保温窗口（`duration`）**：默认 180 分钟，可被模型级配置覆盖；从最近一次真实请求的 dispatch 算，ping 不延长。时间到即停，即使缓存还活着。
- **状态**：Off / Scheduled / Stopped。Stopped 是运行时结果，不持久化 stop reason；重启时重新评估。

### 时间示例

上一条真实请求在 8:08，配置间隔 25 分钟：

```text
8:08  真实请求（缓存锚点）
8:18  执行 /keep-warm：缓存仍被判定存活，排期到 8:33
8:33  ping；命中则锚点更新为 8:33，下一次 8:58
8:30  才执行 /keep-warm：已经错过 8:33，视为已冷，Stopped
      不下发 ping，等下一条真实请求重新建立锚点
```

### 状态

| 状态 | 含义 | timer | 标题 |
| --- | --- | --- | --- |
| Scheduled | 已开启，缓存被判定存活，已排期 | 有 | 🌞 |
| Stopped | 已开启，但当前模型不允许保温，或缓存无法证明存活 | 无 | 💤 |
| Off | 未开启，或已关闭/归档 | 无 | 无标记 |

### 标题标记同步

- 作用域：只处理本实例 `warm.sessions` 里存在的已开启会话；标题不变量为 `mark + base`，只剥离开头自己的 `🌞` / `💤`。
- 同步逻辑按“期望值 vs 实际值”比较，`WarmSession.appliedMark` 记录上次成功写入的标记；非强制触发且标记未变时零 I/O。
- 触发点：状态迁移（activate / restore / auto_enable / step.streamed / step.failed / stop / compaction / off / 归档）非强制同步；`/keep-warm` 对已开启会话和 `session.renamed` 强制同步。
- `session.renamed` 只对本实例已管理的会话投递 `title.changed`，不 `ensureQueue`、不复活冷会话。
- 未命名或精确 timestamp fallback 标题（`New session - <created ISO>` / `Child session - ...`）阶段不主动写标题；自动命名完成后由 rename 事件补标记，避免打断标题生成。
- 未管理会话的标题残留：`session.forked` 子会话、`session.unarchived` 会话和 restore 发现的已归档会话直接剥离前导标记，保留其余文字和 `(fork #N)` 后缀；这些清理不进会话队列。取消归档发现存储仍为 `enabled:true` 时补写 disabled tombstone。
- 已管理会话的标题同步读 / 写失败静默跳过，不改保温状态、不更新 `appliedMark`，随下一次触发重试；未管理会话的残留清理不吞错误，由订阅或恢复的错误路径处理。

## 实现细节

架构、队列、事件、交接和持久化的实现细节见 [warm-sessions-internals.md](warm-sessions-internals.md)。

关键决策与放弃的替代方案见 [warm-sessions-decisions.md](warm-sessions-decisions.md)。

探针记录与真机验证见 [warm-sessions-verification.md](warm-sessions-verification.md)。

## 运行期

每个 enabled 会话一个一次性 timer fiber（`Effect.sleep` + `Effect.forkDetach`，靠 `clearTimer` / `drain` 显式中断）。timer 到期后只把 `timer.fired` 投进队列；handler 决定 ping 或停。没有长循环，也没有全局调度器。

### 开启 / 重启恢复

1. 启动 scan 读取持久化快照：enabled 记录进入恢复；disabled tombstone 只按 ping 证据判断缓存是否过期——缺 `pingModel` / 无 `pingAnchorAt`，或 `now >= pingAnchorAt + resolveWindow(pingModel).intervalMs` 才删除，否则保留。清理不读 session/context，不加字段、不加 timer。
2. 对每个 enabled session 读 `session.get`：父会话跳过；`location` 与实例不一致跳过；已归档写 `enabled:false`、保留有效 ping 证据（`pingAnchorAt` + `pingModel`）并剥离标题标记。当前模型 `allow:false` 时仍创建 dormant 运行时（不加载进行中请求锚点，标题 💤，不排期、不 ping），以便继续接收 `model.changed` 和请求事件。
3. 读 `session.context` 得到当前模型真实锚点和最新 completed compaction。先找最后一条有效真实请求；它属于当前模型才作为请求锚点，不属于则没有当前模型的有效请求锚点。ping 证据与当前模型不匹配则丢弃。恢复时 assistant 只要有 tokens 就可以作为请求锚点，不要求它成功结束；aborted 也可能带真实 tokens，全 0 tokens 才跳过。
4. 恢复直接应用状态（`applyFacts` + `resume`），不经过事件队列；恢复不是事件。
5. `resume` 使用 5s grace：超过间隔但在 5s 内仍判 warm，排到时间锚点 + 间隔（可能已过去，下一 tick 立即触发）；超出 grace 才进入 Stopped。
6. `/keep-warm` 用 `emitIntent` 投 `intent.enable` 并等待结果；handler 校验父会话、归档、location 和当前模型 `allow`，读取 `session.context` 与 tombstone 的 ping 证据（`pingModel` 必须匹配当前模型）；资格通过就写 `enabled:true` 并 `activateSession`，由 `resume` 判 warm 排期；证据过期、无锚点或超窗则留在 Stopped（💤），命令不失败。
7. `session.created`：`warmOnCreate` 开启时，handler 校验无 parentID、location 匹配、未归档、当前模型 `allow`，然后写现有 `{enabled:true}` 并 `activateSession`（空锚点 → Stopped，不排期、不 ping）；首个真实请求沿用 `Step.*` 路径恢复排期。重启前还没收到请求也成立：`enabled:true` 记录会被 restore 成无锚点的 Stopped 运行时。子会话、其他 location、`allow:false` 不开启；`/stop-warm` 与归档照旧写 `{enabled:false}`。

开启命令不伪造锚点、不立即 ping。

### timer

timer fiber 到期后只做一次 `warm.emit({ type: "timer.fired", ... })`，不做 I/O：

1. `session.get`、location 校验、timer 代际 ID 校验、`requestStreaming` 检查全部在 `onTimerFired` 里做；如果本会话已有 ping 在跑（`SessionQueue.ping.pollUnsafe()` 为 `undefined`），直接跳过这次 timer。
2. 响应体仍在流式返回（`requestStreaming`）→ 直接丢弃；`Step.Streamed` 会重新排，首 token 前的 `Step.Failed` 会重新评估。
3. 其余情况（空闲或 tool 相位）→ 正常检查窗口和缓存，决定 ping 或停。tool 相位不是特殊状态。
4. 窗口结束 / 缓存过期 → Stopped；否则调用 `ping()`。

### ping 结果

- 成功：用 ping **自己的 usage** 计算命中率 `cache.read / (input + read + write)`；达到 `minHitRate` 就更新 ping 锚点，`persist` + `schedule`，并清零连续 miss 计数。
- 失败：正常失败直接 Stopped(`ping_failed`)，不再排期；如果 ping 的 `at` 早于最新真实请求的 dispatch（`lastRequestAt`），结果作废，不停止，只按新锚点补排一次。
- 命中率不足：默认 `minHitRate = 0.8`，`read == 0` 由同一条覆盖。provider 会偶发提前回收缓存，单次 miss 不代表保温失效；miss 的那发 ping 本身已把完整前缀重新写入缓存。因此**容忍 1 次连续 `cache_miss`**：首次 miss 不清零、不停止，把该 ping 的 `at`/模型写入 ping 证据（`persist`）并继续排期；连续第 2 次 miss 才 Stopped(`cache_miss`)。成功后清零计数；真实请求开始/完成、窗口重置、关闭/丢弃证据时也清零。`total == 0` 仍按 `no_request` 直接停止。
- ping 的 `generate` 不占会话队列；在途 ping 记为 `SessionQueue.ping` fiber，worker 在 drain 下等它结束，锚点不会因卸载/交接丢失。
- ping prompt `P` 也计入分母，但实测只有 20~30 tokens，而 system + tools + instructions 固定前缀是几千 tokens，对阈值影响 <1%，不需要单独调整。
- 停止后不会立刻 ping；等下一条真实请求重新建立锚点。

### 真实请求

运行期按 step 事件迁移，不再使用 `context` hook：

- `Step.Started`：`started` 是 dispatch 时刻，payload 的 `model` 是实际请求模型；allow 判断和请求锚点模型都用它，不用当前选择模型。立即成为有效锚点（`lastRequestAt = started`，`requestStreaming = true`，`stopped = false`），取消当前 timer 并同步标题。它可能在首个输出时发，也可能在失败结算时和 `Step.Failed` 成对补发；后者会很快清除这个乐观锚点。
- `Step.Streamed`：响应体结束，请求完成。`requestStreaming = false`，`requestAnchorAt = lastRequestAt`，按 `lastRequestAt + interval` 排下一发，并把标题切到 🌞。请求准入的 `allow` 只在 `Step.Started` 判断；restore 时不允许的模型不会保留进行中请求锚点。tool 相位不单独建模，长工具期间到期即可 ping。
- `Step.Ended`：只提供 usage；不参与锚点、排期或标题。
- `Step.Failed`：
  - 见过 `Streamed`：请求已经完成，失败发生在 tool 相位，不改变保温状态；
  - 没见过 `Streamed`：首 token 前失败，清除本次 `Step.Started` 的乐观锚点，回退到最近确认的 `requestAnchorAt`（及其模型）重新评估；没有确认锚点就进入 Stopped(`no_request`)。
- 重试复用同一个 assistant message ID；每次 `Step.Started` 都覆盖 `lastRequestAt`，最终以最后一次 `Streamed` 为准。

请求是否继续保温以 `Step.Started` 的乐观锚点为准，`Step.Streamed` 负责确认；失败请求的 `Step.Failed` 会立即清除无效锚点。

### compaction

compaction 后前缀已经换了，旧缓存不再代表当前上下文：

- 只接 `session.compaction.started`。它覆盖自动、手动、native 和“预计算摘要被直接复用”的落地压缩；不覆盖后台 precompute。
- 后台 precompute 只生成摘要、不替换当前上下文，前缀没变，因此**不应该**停止保温。原来的 `compaction` hook 会把 precompute 当成压缩，导致误停；该 hook 已移除。
- handler 落 Stopped(`compacted`)，`clearTimer`，并由状态迁移同步标题（💤），清空内存中的请求锚点、ping 锚点和 `lastRequestAt`；
- 不主动 ping；
- 等下一条真实请求。

旧探针看到的“hook 早 3ms”是事件异步投递造成的观察差，不是发布顺序；现在两条路径都只依赖事件。

`session.context` 已经按最后一次 completed compaction 截断，恢复时不需要再扫描 compaction；只需要在缓存模型边界内从后往前找最后一条带有效非零 tokens 的 assistant。

探针实测：compaction 后 context 已重置，但此时再发 ping 仍可能读到旧的 cache read。**ping 的 read 不能证明当前上下文前缀还活着**，所以 compaction 必须直接停，不能靠 ping 结果判断。

### 会话切换模型

前缀缓存绑定模型，但切换模型这个本地选择动作本身不证明缓存过期：

- `session.model.selected` 只对已管理会话投递 `model.changed`；上游已过滤掉同模型/同 variant 的选择。handler 只刷新运行时 `settings`，不立即停止、不丢弃锚点。
- 下一次 `onTimerFired` 用 `session.get` 的最新 `info.model` 对照证据模型：请求/ping 证据模型与当前模型不一致，落 Stopped(`model_changed`)，丢弃证据并持久化 `{ enabled: true }`，不发 ping。
- 如果用户在 timer 前切到别的模型又切回同一模型，且中间没有真实请求，证据模型仍匹配，缓存继续有效并正常 ping。
- 新模型的第一次真实请求以 `Step.Started` 事件携带的实际请求模型更新请求锚点，不依赖当前选择模型；下一次 ping 仍以 timer 读取的 `session.get().model` 为准。实际请求模型 `allow:false` 时 Step 事件保持 Stopped，不排期、不 ping。
- 插件重启/离线期间切模型：恢复时请求锚点按最后有效请求的模型匹配当前模型，ping 证据按 `pingModel` 匹配当前模型；不依赖 `model-switched` 时间戳，也不持久化当前会话 model。

### 会话移动

move 只涉及 location 资格，不涉及所有权协商：

- `session.moved` 是一个操作事件，进入该会话的队列；源实例和目标实例都会收到。
- handler 先 `session.get`，拿到新 location；找到该 location 的实例作为目标。
- 关闭其他实例上的 runtime 和 timer；目标实例读 stored，enabled 就 `restoreSession`。
- 两边各执行一次时，后到的事件看到目标已有会话就自然 no-op。
- 不需要解析事件方向，也不需要请求对方释放。

同一进程内，`session.moved` 会同时投给旧 location 和新 location 的实例，所以两边都会看到。模块按 location 求值，两个实例各有自己的队列和会话状态，两份事件各自串行；目标实例会自己 restore，不需要共享队列。

## 停止判据

| 条件 | 结果 |
| --- | --- |
| `duration` 窗口结束 | Stopped(`idle`) |
| compaction | Stopped(`compacted`) |
| 连续 2 次命中率不足：`read / (input + read + write) < minHitRate`（含 `read == 0`） | 第 1 次容忍并把该 ping 当作新锚点，第 2 次 Stopped(`cache_miss`)，默认 `0.8` |
| ping 请求最终失败（且不是旧锚点结果） | Stopped(`ping_failed`) |
| 当前模型 `allow:false` | Stopped(`model_disallowed`)，不排期、不 ping |
| 手动关闭 | Off |
| 归档 | Off |
| 下一次 ping 前发现证据模型与当前模型不一致 | Stopped(`model_changed`)，丢弃旧锚点、保留 `enabled:true`；新模型下一次真实请求恢复 |
| 会话删除 | 生命周期结束 |
| 新实例接管 | 旧实例停 timer、排空队列后关闭 |
| 插件卸载 | 取消所有 timer |

原则：**不确定的钱一律不花**。无法证明缓存还活着，就不发下一次 ping。

### 缓存存活判据

ping 前用时间判断，ping 后用结果判断，两者对称：

- ping 前：请求锚点存在、未越过 `duration` 窗口、`max(最近真实请求 dispatch, 最近 ping.at)` 未越过间隔（timer 路径额外给 5 秒 grace）。
- ping 后：本次 ping 自身的缓存命中率达到 `minHitRate`。

ping 前只看时间，因为此时还没有新的 usage；任一条件不满足就停，不补 ping。

`duration` 窗口从最近真实请求的 dispatch 算，间隔从 `max(最近真实请求 dispatch, 最近 ping.at)` 算。5 秒 grace 同时用于 timer 抖动和 restore / 交接：边界落在最近 5 秒内时补一次 ping，而不是直接判过期。

模型响应体仍在流式返回（`requestStreaming`）时 timer 到期直接丢弃；`Step.Streamed` 会重新排，首 token 前的 `Step.Failed` 会重新评估。tool 相位不拦截 ping。

注意 `Step.Started` 要等首个输出才发布：dispatch 后、首 token 之前 timer 到期不会丢弃，按旧锚点照常 ping。`Step.Started` 到达后立即成为有效锚点；请求最终失败时由 `Step.Failed` 清除这次乐观锚点并回退旧锚点，这次 ping 是保住旧前缀缓存的保险；请求完成后由它自己的 dispatch 锚点续排，并与 ping 锚点取更晚者。

ping 成功时不走时间判断：旧锚点按定义已经到间隔边界，再拿它判断会误杀刚刚被证明存活的缓存。成功只更新 ping 锚点并直接排下一次。

ping 失败即停：失败没有产生缓存证据，按“无法证明缓存还活着”处理，不排下一次。

### Miss 判据

#### 官方实现：`read < write`

官方 warming 的 miss 判据是：

```text
cache.read < cache.write
```

来源：OpenCode 上游 warming 插件（`packages/core/src/plugin/warming.ts` 中的 cache miss 判断）。

这是**官方实现的特殊写法**，不是通用模型。它的问题：

1. DeepSeek 的 `cache.write` 恒为 0，`read < write` 永远不成立。
2. 它只比较 write 和 read，不比较“读到了多少已知前缀”，抓不到部分失效。
3. `write > read` 也可能只是新内容很多，不代表旧前缀失效。
4. `read == 0`、`total == 0` 需要额外规则。
5. 它没有“当前 prompt 长度”的概念，无法回答“这次请求本身有多少被缓存”。

#### warm-sessions：ping 自身命中率

warm-sessions 直接看本次 ping 的 usage：

```text
total = input + read + write
hit = read / total
miss = hit < minHitRate
```

- `total == 0`：没有可测的 prompt，按 `no_request` 保守停止；
- `read == 0`：`hit == 0`，直接 miss；
- 官方 `write > read`：在标准 ping 下会表现为 `hit < 0.5`，默认 `minHitRate = 0.8` 时判 miss；
- ping prompt `P` 也在分母里，但只有 20~30 tokens，而 system + tools + instructions 固定前缀是几千 tokens，影响 <1%，不需要为它调整阈值；
- 不需要上一发请求的 anchor 当 baseline，因此不受 stale anchor 和终端事件时序影响。

判断逻辑只有一条：

- `hit < minHitRate` → miss
- 否则继续保温

没有 baseline 不是 miss，而是“这次 ping 没有可测的 prompt”，按 `no_request` 处理。

不单独判断 `read == 0`、`total == 0`、`write > read`。

停止仍然是保守策略：不是断言“缓存一定失效”，而是“没有足够证据继续保温”。

## 配置

全局默认值和模型级覆盖都放在插件 options 里。`allow` 默认 `false`，未配置的模型没有保温资格；`warmOnCreate` 默认 `false`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "warming": false,
  "plugins": [
    {
      "package": "/home/opencode/.config/opencode/plugins/warm-sessions",
      "options": {
        "allow": false,
        "warmOnCreate": false,
        "interval": "8 minutes",
        "duration": "180 minutes",
        "minHitRate": 0.8,
        "models": {
          "opencode-go/deepseek-v4.1-flash": {
            "allow": true,
            "interval": "30 minutes",
            "duration": "12 hours"
          },
          "opencode-go/hy4-flash": {
            "allow": true,
            "interval": "8 minutes",
            "duration": "2 hours"
          }
        }
      }
    }
  ]
}
```

全允许时把顶层 `allow` 设为 `true`，用模型级 `"allow": false` 排除短 TTL 模型；全禁止时保持顶层 `allow:false`，只给需要保温的模型写 `"allow": true`。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `prompt` | 官方 keep-alive prompt | ping 使用的提示词，仅全局配置 |
| `allow` | `false` | 模型是否允许保温；不是会话状态的 `enabled` |
| `warmOnCreate` | `false` | 新建的顶层会话在 `session.created` 时自动开启保温；只对创建时模型 `allow:true` 且同 location 的会话生效，可被模型级配置覆盖 |
| `interval` | `8m` | ping 间隔 |
| `duration` | `180m` | 保温窗口，从最近一次真实请求算 |
| `minHitRate` | `0.8` | ping 自身缓存命中率阈值；日志样本（命中 ≥0.9145、miss ≤0.0221）校准后保留 |
| `models` | `{}` | `providerID/modelID` -> `{ allow?, warmOnCreate?, interval?, duration? }`，覆盖全局策略 |

- 读取时机：enable、restore、timer 触发和模型切换时，用 `session.get().model` 或选择事件里的模型直接查插件配置，不访问模型列表；
- 模型级未写的字段回退到全局配置，再回退到默认值；
- 当前模型 `allow:false` 时 `/keep-warm` 明确拒绝；已开启会话切到不允许的模型时保留 `enabled:true`，停在 Stopped（💤），不排期、不 ping；
- `prompt` / `minHitRate` 只支持全局配置；
- 配置值非法、出现未知字段或 key 不是 `providerID/modelID` 时插件加载失败并给出明确错误，不静默退回默认值；
- 不复用 `cache.warming`：官方插件会对它生效，即使全局 `warming: false`，会和本插件重复 ping。

### 保温时长与成本

判断 `duration` 是否合理，用单次 ping 和冷请求的 prompt 成本对比：

- 设 `r = cacheReadPrice / inputPrice`（模型目录里的缓存读取价 ÷ 输入价）。
- 一次命中缓存的 ping，prompt 成本约是一次同规模冷请求的 `r`；忽略少量新 input 和 output token。
- 回本次数 `N ≈ 1 / r`：累计约 `N` 次命中 ping 的成本 ≈ 1 次冷请求。
- 固定 `interval` 下，经济上限 `T_max ≈ N × interval = interval / r`。
- 一个 `duration` 内最多大约 `floor(duration / interval)` 次 ping；`duration` 不应逼近 `T_max`，因为用户不一定在窗口内回来，提前停止留出余量更稳妥。

以 `opencode-go` 当前价格为例（价格会随模型目录变化）：

| 模型 | input | cache read | `r` | `N` | 实测缓存边界 | 配置 `interval` | `T_max` | 推荐 `duration` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `deepseek-v4.1-flash` | 0.15 | 0.003 | 2.00% | 50 | (35, 40] 分钟 | 30 分钟 | 25h | `12 hours`（约 24 次 ping，0.48 次冷请求成本） |
| `hy4-flash` | 0.07 | 0.003 | 4.29% | 约 23.3 | (10, 12] 分钟 | 8 分钟 | 约 3h6m | `2 hours`（约 15 次 ping，0.64 次冷请求成本） |

注意：

- 若 `duration / interval > N`，最坏情况下（一直没有真实请求）累计 ping 成本会超过一次冷请求。
- ping 提前 `cache_miss`、`ping_failed` 或超过 `duration` 停止后，实际支出低于上限。
- `interval` 也参与 `T_max`：缩短 interval 虽然单次 ping 更便宜，但同样时长内 ping 次数更多，经济窗口反而更短。

## 验收标准

- `/keep-warm` 后按 `时间锚点 + 间隔` 排期；开启时证据已过期、无锚点或超窗则进入 Stopped（💤），不发 ping，等下一条真实请求恢复；当前模型未允许或会话已归档则命令失败。
- `allow` 默认 `false`；模型级覆盖全局，当前模型不允许时已开启会话停在 Stopped（💤）。
- 切到别的模型后下一次 ping 发现证据模型不一致时停止并丢弃旧锚点、保留 `enabled:true`；切走再切回且无真实请求时证据仍有效；重启恢复按最后有效请求与 `pingModel` 匹配当前模型。
- ping 成功会续上 ping 锚点并清零连续 miss 计数；首次 `cache_miss` 容忍并续上新锚点，连续第 2 次命中率不足才停止且不再发 ping；中间命中或真实请求清零计数。
- compaction 后停止，等下一条真实请求。
- 重启后从会话事实重新评估；tombstone 能在缓存仍存活时恢复。
- `/stop-warm` 保留 tombstone；归档等于 Off；删除会清理；startup scan 只清理缺 ping 证据或按 `pingModel` 窗口已过期的 disabled tombstone。
- fork 子会话和取消归档会话剥离残留标题标记；取消归档不自动恢复保温，并修正残留的 `enabled:true`。
- `Step.Started` 立即确立乐观锚点、清 `stopped` 并切标题；`Step.Streamed` 确认锚点并排下一发；`Step.Ended` 只提供 usage。
- `requestStreaming` 时 timer 到期直接丢弃，由 step 结束事件重新排；tool 相位不特殊处理。
- `Step.Streamed` 后请求视为确认完成，不依赖 usage；首 token 前失败由 `Step.Failed` 清除本次 `Step.Started` 的乐观锚点。
- ping 命中率使用 ping 自身 usage；结果是否有效按 `event.at` 与 `lastRequestAt` 的先后判断，不再依赖上一发 anchor。
- 只处理顶层会话。
- 同一实例内同一会话的事件按 FIFO 串行处理；操作事件内的 I/O 属于该操作；ping 的 `generate` 不占队列，由 warm 的在途工作集合跟踪，drain 时等它落地；不同会话、不同实例互不阻塞。
- 命令等待 intent handler 完成：校验失败回传给命令，成功时 timer 已排好；会话关闭后，已在队列里的 intent 事件仍会执行并结算 `reply`。
- 命令关闭和归档都走 `deactivate` + `closeSession`；旧 ping 结果带状态版本，重排后不会污染新状态。
- `step.started` 立即成为有效锚点并清 `stopped`；`step.failed` 清除本次 started 的乐观锚点并回退到确认锚点；`step.streamed` 确认锚点。
- 新实例 setup 时接管同 directory 的旧实例；旧实例 drain 完队列和在途 ping 后才被关闭；交接期间的旧实例写由新实例 reconcile。
- 交接期间到期的 ping 由新实例在 restore 后补发，不漏保温；普通 restart 也使用 5s grace。
- 命令在订阅之前注册，handoff 期间保持可见；调用由 `Plugin.awaitActivation` 保证在 restore 之后执行。
