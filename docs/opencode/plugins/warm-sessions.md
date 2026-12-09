# warm-sessions — 按会话保温 prompt cache

> 状态：MVP 主路径已实现（enable / timer / ping / 证据锚点 / compaction / off / 命中率 miss），剩余细节见 `local/TODO.md`。实现为 WarmBus 双层队列（入口队列 + 会话队列）+ 命名 handler；请求开始/结束锚定 `session.step.started` / `session.step.streamed`，ping 命中率使用 ping 自身 usage。

## 目标

按会话手动开启保温：在缓存即将失效前发一次最小真实请求（ping），让当前会话的前缀缓存继续存活。默认关闭，只有显式执行 `/keep-warm` 的顶层会话参与。

## 与官方 warming 的关系

官方 warming 是全局配置、自动生效，核心是一个每会话循环。warm-sessions 的差异只有两点：

- 保温必须由用户按会话显式开启；
- 需要跨重启恢复，且只恢复用户明确开启的会话。

其余语义尽量沿用官方 warming：

- ping 是真实的 `session.generate` 请求，不写会话历史；
- 不在模型请求进行时发 ping；
- ping 请求最终失败时停止（Stopped(`ping_failed`）），失败请求不产生缓存证据；
- ping 命中率明显下降视为缓存失效；官方 `write > read` 在标准 ping 下已被命中率判据覆盖。

MVP 不实现官方 warming 的 TTL 自动间隔、provider/model 级配置，也不接管官方 `warming` 配置项。

## 产品定义

| 项 | 行为 |
| --- | --- |
| 开启 | `/keep-warm`，幂等；只对当前顶层会话生效 |
| 关闭 | `/keep-warm off`；保留 tombstone，见“持久化” |
| 默认 | 关闭；未开启的会话不参与任何保温判断 |
| 范围 | 只处理顶层会话，subagent 不参与 |
| 空会话 | 可以开启，但没有真实请求锚点，停在 Stopped(`no_request`) |
| 归档 | 归档等于 Off；取消归档不自动恢复，需要重新 `/keep-warm` |
| 删除 | 结束生命周期并清理存储 |
| 反馈 | 标题标记 ☀️ / 💤，日志留痕；不写合成消息 |

## 核心模型

保温对象是**当前前缀缓存**，不是请求。请求只是缓存写入的载体。

- **缓存锚点（anchor）**：一次缓存写入的时间证据；真实请求和成功 ping 各自产生一个时间戳。prompt usage 只用来判断这次请求是否值得当证据，不再存储。
- **缓存寿命**：MVP 只走无 TTL 路径，等于配置的 ping 间隔，默认 25 分钟。时间基准取 `max(最近真实请求 dispatch, 最近 ping.at)`。
- **缓存存活**：`now < 时间基准 + 缓存寿命`。
- **12 小时窗口**：从最近一次真实请求的 dispatch 算；ping 不延长。窗口是成本上限，时间到即停，即使缓存还活着。
- **状态**：Off / Scheduled / Stopped。Stopped 是运行时结果，不持久化 stop reason；重启时重新评估。

### 时间示例

上一条真实请求在 8:08，默认间隔 25 分钟：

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
| Scheduled | 已开启，缓存被判定存活，已排期 | 有 | ☀️ |
| Stopped | 已开启，但缓存无法证明存活 | 无 | 💤 |
| Off | 未开启，或已关闭/归档 | 无 | 无标记 |

## 架构：WarmBus 双层队列

```text
生产者（事件订阅 / timer / ping / command）
  → command: emitIntent(emit, payload)     // 命令侧：塞入 settle，返回可 await 的结果
  → bus.emit(draft: EventDraft)            // 同步入队，返回 void
  → incoming                              // 第一层：无差别入口
  → bus.route（同步，微任务）：按 sessionId 找 / 建会话队列
  → SessionQueue.events                   // 第二层：每会话 FIFO，独立于 WarmSession
  → bus.consume(queue)（异步，每会话一个消费者）
  → handlers[event.type](event)
```

- 操作事件（`intent.*`、`session.*`）没有队列时会创建；事实事件只投已有队列。
- 命令用 `emitIntent` 把 `settle` 塞进 `intent.enable` / `intent.disable` payload，再 `await` handler 结果。
- 请求开始/结束不来自 hook：`request.started` 由 `session.step.started` 生成（`at` 用 payload 的 dispatch 时间），`request.streamed` 由 `session.step.streamed` 生成；`request.succeeded` / `request.failed` 来自 `session.step.ended` / `session.step.failed`。
- 插件不再注册任何 session hook：请求、compaction、生命周期全部来自事件订阅；command 只发 intent，timer / ping 只发内部事件。
- 会话队列独立于运行时：会话关闭后，队列里剩下的事件仍会被消费。

### 术语

| 项 | 含义 |
| --- | --- |
| `WarmBus` | 模块级：`warms` 注册表 + `incoming` + `queues` |
| `EventScope` | `{ warmId, sessionId, at? }`，事件路由字段，可整体绑定 |
| `EventDraft` | `EventScope & payload`，`emit` 的入参 |
| `Event` | `{ id, warmId, sessionId, at } & payload` |
| `SessionQueue` | 按 `sessionID` 的会话队列：`events` + `running`；与 `WarmSession` 分开 |
| `WarmSession` | `state` + timer + 写链 + `closed`；不再持有队列 |
| `bind(scope)` | 绑定路由字段（`warmId` / `sessionId` / 可选 `at`），返回 `(payload) => void`；`at` 缺省由 `emit` 补 `Date.now()` |
| `emitIntent` | 命令侧：给 `intent.*` payload 塞入 `settle`，返回可 `await` 的 Promise |
| `Handler<E>` | 事件 handler 类型：`(event: E) => Promise<void>` |
| `settle` | 仅 intent payload：`<E>(this: E, handler: Handler<E>) => Promise<void>`，执行 handler 并结算命令 Promise |
| handler | 只接收 `event`，内部从 `warms` / `sessions` 解析 |

### 事件契约

```ts
type Event = {
  id: string        // `${type}:${warmId}:${sessionId}:${at}`
  warmId: string
  sessionId: string
  at: number        // 事实发生的时刻；payload 有就用，否则 Date.now()
} & EventPayload
```

业务事件：

```text
intent.enable / intent.disable                     // 操作：payload 带 settle
session.archived / session.deleted / session.moved // 生命周期：操作
request.started                                    // Step.Started：请求 dispatch / assistant step 开始
request.streamed                                   // Step.Streamed：响应体结束，tool 仍在跑
request.succeeded                                  // Step.Ended：带 usage
request.failed                                     // Step.Failed：可能带 usage
compaction.started                                 // session.compaction.started
timer.fired
ping.succeeded / ping.failed
```

- 操作事件：没有会话队列时会创建；命令等待 `settle` 结算。
- 事实事件：只投已有队列，没有就丢弃。
- 生命周期事件也进入会话队列，由 handler 统一处理，不再直接调用适配器函数。
- `bus.emit` 负责补齐 `at` 和 `id`，id 只用于日志和排障，不做去重。

### Handler

```ts
type HandlerTable = {
  [K in EventType]: Handler<EventOf<K>>
}
```

- handler 签名只接收 `event`；
- 队列在进入 handler 之前不做 warm / session 检查，所有已入队事件都交给 handler；
- 事实 handler 用 `contextOf` 解析，拿不到就 no-op；生命周期 handler 用 `warmOf`，拿不到就 return；
- `intent.enable` / `intent.disable` 的 handler 通过 `event.settle(runIntentX)` 结算：`settle` 用当前事件执行 handler，成功 resolve、抛错 reject 命令的 Promise；命令侧用 `emitIntent` 造同一条结果通道；
- 每条事件在 `consume` 里单独 try/catch，失败不打断后续。

### 持久化边界

| 类别 | 例子 | 方式 |
| --- | --- | --- |
| 用户意图 / 终态 | `enabled`、删除、归档 | 在 handler 里同步写透；命令等待 `settle` |
| 派生证据 | ping 的 `pingAnchorAt` | 走写链，可异步、可丢 |

`intent.enable` handler 把清理后的快照（`enabled` + 可用锚点）一次同步写透，不经过写链；ping 产生的锚点仍走写链，允许异步和丢失。

卸载时不等队列排空：注册表注销后，剩余事件继续由 handler 收尾（intent 会结算 `settle`），运行时迁移失败只记日志。

### 会话与队列的生命周期

**会话对象存在 ⇔ 归本实例管理且 enabled。会话队列按 `sessionID` 独立存在。**

| 时机 | 动作 |
| --- | --- |
| 启动 scan 到 enabled | 读事实 → `createSession` |
| `/keep-warm` | `emitIntent` 投 `intent.enable` 并等待 → handler：写盘 → `createSession` → `applyFacts` → `resume` |
| move | `session.moved` handler：关旧运行时 → 目标实例 `restoreSession` |
| off | `emitIntent` 投 `intent.disable` 并等待 → handler：落盘 → `deactivate` + `closeSession` |
| 归档 | `session.archived` handler：落盘 → `deactivate` + `closeSession` |
| 删除 | `session.deleted` handler：删记录 → `closeSession` |
| 插件卸载 | 清 timer、flush 写链、注销；队列里剩余事件继续由 handler 收尾 |

事实读取失败就不创建；没有占位、没有 hydrate、没有重试。

### 每会话串行

- 会话队列按 `sessionID` 一个 FIFO、一个消费者；跨会话在 `await` 处交错。
- `warm.sessions.has(sessionId)` 表示当前实例负责这个会话的运行时。
- 版本 `version` 仍然按会话维护，用来丢弃过期的 timer / ping 结果。
- 这不是事件溯源：不持久化事件日志，不支持 replay。

### 为什么保留 WarmBus

WarmBus 的本质是 per-session 队列：同一会话的事件按 FIFO 串行处理，跨会话在 `await` 处交错。handler 全是同步的今天，串行性暂时不体现在并发上；但结构本身定义了单写通道，一旦某个 handler 需要 `await`，同会话也不会重叠。

- **切分**：生产者（事件订阅 / timer / ping / command）只产生事实与意图，不持有状态机；handler 做迁移，I/O 在 handler 内按操作需要执行。
- **故障隔离**：`consume` 对每条事件单独 try/catch；一条失败只记日志，后续事件和其他会话继续，异常不会回传给生产者。
- **统一投递**：所有事件走同一条入口，操作和事实共用会话队列，顺序由 FIFO 决定。
- **结果通道**：只有 intent 事件的 payload 带 `settle`，由 handler 调用并结算；队列本身不认识结果。

它不提供事务语义：handler 改到一半抛错，留下的仍是半截状态；也不提供并发正确性，那由 `enabled` / `lastRequestAt` / `requestStreaming` / `version` 和会话存在性判断保证。

保留的前提是三条契约：`emit` 同步、零 I/O、不抛错；handler 短小、尽量不抛；异常必须记录，不能静默吞掉。边界为功能服务；如果某天它开始逼着功能变形，再重新评估。

### 实例与 location

插件实例的身份是 `(进程, location)`。**设计前提：同一 data dir 只有一个 server 进程。**

- 进程之间不共享事件和 hook，只共享 storage；
- 同一 location 同时只有一个插件实例：reload 是 `cleanup → setup` 串行，2026-12-07 在 v2.4.5 上实测，间隔 1~6ms，没有重叠；
- 因此 ownership 不需要跨实例协商。`warm.sessions` 里有这个会话，就等于本实例在负责它（enabled 的会话才保留，off / archived 会关闭）。

唯一的资格判断是 location：实例的 `ctx.location.directory` 必须等于 session 当前的 `info.location.directory`。hook 和 step 事件都按 location 投递，别的 location 的实例看不见真实请求，也不该保温。

多进程共享 data dir 不由插件处理，那是 OpenCode 的职责。两个 server 同时运行可能出现双 ping，这是明确放弃的支持范围；不为一个上游没有实现的假设增加插件复杂度。

`session.get` 失败只在明确的 `Session.NotFoundError` 时删除记录；其他错误保留，避免把一条仍然有效的记录删掉。

`version` 仍然只服务本实例：timer 排期时捕获，ping 发起时携带，异步结果回来先比较版本，对不上就丢。

## 运行期

每个 enabled 会话一个一次性 timer。timer 到期后先做异步检查，再把 `timer.fired` 投进队列；handler 决定 ping 或停。没有长循环，也没有全局调度器。

### 开启 / 重启恢复

1. 启动 scan 读取所有 enabled 的持久化快照。
2. 对每个 session 读 `session.get`：父会话跳过；`location` 与实例不一致跳过；已归档写 `enabled:false` 并保留 `pingAnchorAt`。
3. 读 `session.context` 得到真实锚点和最新 completed compaction。assistant 只要有 tokens 就可以作为请求锚点，不要求它成功结束；aborted 也可能带真实 tokens，全 0 tokens 才跳过。
4. 恢复直接应用状态（`applyFacts` + `resume`），不经过事件队列；恢复不是事件。
5. 能排期就 `setTimer(时间锚点 + 间隔)`，否则进入 Stopped。
6. `/keep-warm` 用 `emitIntent` 投 `intent.enable` 并等待结果；handler 校验父会话、归档和 location，把清理后的快照（`enabled` + 可用锚点）**同步写透**，再 `createSession` → `applyFacts` → `resume`。

开启命令不伪造锚点、不立即 ping。

### timer

timer 到期时先 `session.get` 判断状态：

1. 响应体仍在流式返回（`requestStreaming`）→ 到期直接丢弃；`Step.Streamed` / `Step.Ended` / `Step.Failed` 会重新排。
2. 其余情况（空闲或 tool 相位）→ 正常检查窗口和缓存，决定 ping 或停。tool 相位不是特殊状态。
3. 其余情况投递 `timer.fired`，handler 检查 12h 窗口和缓存存活：
   - 没有请求锚点 → Stopped(`no_request`)
   - 窗口结束 → Stopped(`idle`)
   - 缓存已过期 → Stopped(`expired`)
   - 否则调用 `ping(version)`。

### ping 结果

- 成功：用 ping **自己的 usage** 计算命中率 `cache.read / (input + read + write)`；达到 `minHitRate` 就更新 ping 锚点，`persist` + `schedule`。
- 失败：直接 Stopped(`ping_failed`)，不再排期；失败请求不更新 ping 锚点。
- 命中率不足：Stopped(`cache_miss`)，默认 `minHitRate = 0.8`；`read == 0` 由同一条覆盖。
- ping prompt `P` 也计入分母，但实测只有 20~30 tokens，而 system + tools + instructions 固定前缀是几千 tokens，对阈值影响 <1%，不需要单独调整。
- 停止后不会立刻 ping；等下一条真实请求重新建立锚点。

### 真实请求

运行期按 step 事件迁移，不再使用 `context` hook：

- `Step.Started`：记录 `lastRequestAt = started`（dispatch 时刻），`requestStreaming = true`，取消当前 timer。它可能在首个输出时发，也可能在失败结算/stream 结束时补发；因此 pre-token 失败不会取消 timer。
- `Step.Streamed`：响应体结束，`requestStreaming = false`；按 `lastRequestAt + interval` 重新 arm 一个 timer，工具执行期间到期就可以 ping。tool 相位不单独建模。
- `Step.Ended`：带 usage；`requestAnchorAt = lastRequestAt`，结束 step，按最新时间锚点重新评估。
- `Step.Failed`：**只要带有效 tokens，也同样刷新 `requestAnchorAt`**；没有 usage 才只清请求状态、按旧锚点重新评估。
- 重试复用同一个 assistant message ID；每次 `Step.Started` 都覆盖 `lastRequestAt`，最终以最后成功或带 usage 的失败为准。

失败但带 tokens 的请求（工具执行期间 Esc、content-filter、unknown finish）也是缓存证据，不能再一律丢弃；全 0 tokens 的失败行没有证据，跳过。

### compaction

compaction 后前缀已经换了，旧缓存不再代表当前上下文：

- 只接 `session.compaction.started`。它覆盖自动、手动、native 和“预计算摘要被直接复用”的落地压缩；不覆盖后台 precompute。
- 后台 precompute 只生成摘要、不替换当前上下文，前缀没变，因此**不应该**停止保温。原来的 `compaction` hook 会把 precompute 当成压缩，导致误停；该 hook 已移除。
- handler 落 Stopped(`compacted`)，`clearTimer` + `setTitle(💤)`，并清空内存中的请求锚点、ping 锚点和 `lastRequestAt`；
- 不主动 ping；
- 等下一条真实请求。

旧探针看到的“hook 早 3ms”是事件异步投递造成的观察差，不是发布顺序；现在两条路径都只依赖事件。

`session.context` 已经按最后一次 completed compaction 截断，恢复时不需要再扫描 compaction；只需要从后往前找最后一条带有效非零 tokens 的 assistant。

探针实测：compaction 后 context 已重置，但此时再发 ping 仍可能读到旧的 cache read。**ping 的 read 不能证明当前上下文前缀还活着**，所以 compaction 必须直接停，不能靠 ping 结果判断。

### 会话移动

move 只涉及 location 资格，不涉及所有权协商：

- `session.moved` 是一个操作事件，进入该会话的队列；源实例和目标实例都会收到。
- handler 先 `session.get`，拿到新 location；找到该 location 的实例作为目标。
- 关闭其他实例上的 runtime 和 timer；目标实例读 stored，enabled 就 `restoreSession`。
- 两边各执行一次时，后到的事件看到目标已有会话就自然 no-op。
- 不需要解析事件方向，也不需要请求对方释放。

同一进程内，`session.moved` 会同时投给旧 location 和新 location 的实例，所以两边都会看到；会话队列按 `sessionID` 共享，两个事件串行执行。

## 停止判据

| 条件 | 结果 |
| --- | --- |
| 12 小时窗口结束 | Stopped(`idle`) |
| compaction | Stopped(`compacted`) |
| 命中率不足：`read / (input + read + write) < minHitRate`（含 `read == 0`） | Stopped(`cache_miss`)，默认 `0.8`，暂定 |
| ping 请求最终失败 | Stopped(`ping_failed`) |
| 手动关闭 | Off |
| 归档 | Off |
| 会话删除 | 生命周期结束 |
| 插件卸载 | 取消所有 timer |

原则：**不确定的钱一律不花**。无法证明缓存还活着，就不发下一次 ping。

### 缓存存活判据

ping 前用时间判断，ping 后用结果判断，两者对称：

- ping 前：请求锚点存在、未越过 12h 窗口、`max(最近真实请求 dispatch, 最近 ping.at)` 未越过间隔（timer 路径额外给 5 秒 grace）。
- ping 后：本次 ping 自身的缓存命中率达到 `minHitRate`。

ping 前只看时间，因为此时还没有新的 usage；任一条件不满足就停，不补 ping。

12h 窗口从最近真实请求的 dispatch 算，间隔从 `max(最近真实请求 dispatch, 最近 ping.at)` 算。timer 的 5 秒 grace 只吸收 `setTimeout` 抖动：timer 目标时刻正好落在间隔边界上，没有 grace 会把正常触发误判为过期。

模型响应体仍在流式返回（`requestStreaming`）时 timer 到期直接丢弃；`Step.Streamed` / `Step.Ended` / `Step.Failed` 会重新排。tool 相位不拦截 ping。

ping 成功时不走时间判断：旧锚点按定义已经到间隔边界，再拿它判断会误杀刚刚被证明存活的缓存。成功只更新 ping 锚点并直接排下一次。

ping 失败即停：失败没有产生缓存证据，按“无法证明缓存还活着”处理，不排下一次。

### Miss 判据

#### 官方实现：`read < write`

官方 warming 的 miss 判据是：

```text
cache.read < cache.write
```

来源：`local/reference/opencode-warming/warming.ts:123-130`。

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
- 不需要上一发请求的 anchor 当 baseline，因此不受 stale anchor 和 Step.Ended 时序影响。

判断逻辑只有一条：

- `hit < minHitRate` → miss
- 否则继续保温

没有 baseline 不是 miss，而是“这次 ping 没有可测的 prompt”，按 `no_request` 处理。

不单独判断 `read == 0`、`total == 0`、`write > read`。

停止仍然是保守策略：不是断言“缓存一定失效”，而是“没有足够证据继续保温”。

## 持久化

使用 `ctx.storage`，布局 A：每个会话一个 key。

```text
session:<sessionID> -> {
  enabled: boolean
  pingAnchorAt?: number
}
```

| 字段 | 含义 | 写入时机 |
| --- | --- | --- |
| `enabled` | 用户是否开启保温 | 开启 / 关闭 / 归档 |
| `pingAnchorAt` | 最后一次成功 ping 的时间锚点 | 每次 ping 成功 |

说明：

- `enabled` 是显式字段，不靠 key 是否存在来推断。
- `/keep-warm off` 保留 tombstone：`enabled:false`，`pingAnchorAt` 保留。再次开启时可以复用最后一次 ping 锚点；如果缓存已冷，仍然落 Stopped。
- 归档同样写 `enabled:false`；取消归档不自动恢复保温。
- 请求锚点不持久化，从 `session.context` 重建。
- 不持久化 stop reason、窗口锚点、统计字段、事件日志。
- 启动时 `scan` 前缀 `session:`，跳过 disabled 记录；enabled 记录经 location 校验后直接恢复。
- 如果 context 里没有请求锚点，持久化的 ping 锚点作废（可能属于旧前缀）。
- 会话删除时删除 key，并结束该会话的 timer；会话队列在空且无运行时后回收；归档按 Off 处理。

### 会话聚合状态

| 字段 | 含义 | 持久化 |
| --- | --- | --- |
| `enabled` | 用户意图 | 是 |
| `pingAnchorAt` | 最后一次成功 ping 的时间锚点 | 是 |
| `requestAnchorAt` | 最近一次有有效 usage 的真实请求时间锚点（成功或带 tokens 的失败） | 否，从 context 重建 / 事件更新 |
| `lastRequestAt` | 最近一次真实模型请求的 dispatch 时刻 | 否 |
| `requestStreaming` | 响应体是否正在流式返回（`Step.Started` → `Step.Streamed`）；tool 相位不单独建模 | 否 |
| `stopReason` | 运行时停止原因 | 否，仅用于日志和标题 |
| `version` | 状态版本；timer 和 ping 靠它判断异步结果是否过期 | 否 |

## 配置

配置面照官方 warming：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `prompt` | 官方 keep-alive prompt | ping 使用的提示词 |
| `interval` | `25m` | ping 间隔；无 TTL 路径下同时作为假定缓存寿命 |
| `duration` | `12h` | 保温窗口，从最近一次真实请求算 |
| `minHitRate` | `0.8` | ping 自身缓存命中率阈值；暂定，待实测校准 |

MVP 不读取 `model.settings.cache.ttl`，只实现无 TTL 路径。

## 明确不做

- TTL 自动间隔、provider/model 级 warming 配置。
- 事件日志、事件回放、事件溯源；事件只作为每会话队列的输入，不落盘、不 replay。
- 跨事件对账状态机、第二份真相；会话历史仍是事实来源。
- 长循环、全局调度器。
- 自定义日志文件、统计字段存储。
- synthetic 消息提示（会改变上下文前缀）。
- 持久化 stop reason。

旧实现的 1700 行不是这次设计的基础；这次只保留“缓存锚点 + WarmBus 双层队列 + 命名 handler”。

## 验证方式：一次性探针

这个设计不靠空想推进。涉及 hook 顺序、事件可见性、usage 形态的假设，先用**一次性探针**在真实会话里验证；探针源码不保留，按下一次的问题重新实现。

### 做法

- 在 `local/` 下写一个临时插件，注册一个类似 `/warm-probe` 的命令。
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
- 2026-12-07 重测（v2.4.5）：reload 是严格串行 `cleanup → setup`，没有重叠窗口，净耗时约 180ms。

### 第二轮 findings

| 场景 | 观察 |
| --- | --- |
| compaction | `Compaction.Started` 先发布，`compaction` hook 后触发；hook 会在后台 precompute 时也触发，但 precompute 不改变当前前缀，所以插件只订阅 `session.compaction.started`；`compaction.ended` 对插件可见，带 summary/tokens；context 重置为 `compaction + idle`，旧 assistant 消失 |
| compaction 后 ping | 仍可能读到 7616 的旧 read；ping 数值不能证明“当前上下文前缀”存活，所以 compaction 必须直接停 |
| 归档 / 取消归档 | `session.archived/unarchived` 事件可见，payload 只有 sessionID；归档后 context 仍可读；取消归档不自动恢复保温 |
| 删除 | `session.deleted` 可见；删除后 `session.get/context` 返回 404 `SessionNotFoundError` |
| busy / wait | `session.get().time.busy/idle` 可靠；插件不再用 busy 或 `session.wait` 判断，只拦 `requestStreaming` |
| 中断 | 先 `step.failed`（error=aborted），再 `execution.interrupted`；assistant 是否带 tokens 取决于 finish 是否已到达：finish 已到（工具执行中 Esc）会带真实 tokens |
| reload | 2026-12-07 实测 v2.4.5：`cleanup → setup` 严格串行，间隔 1~6ms；旧实例在 cleanup 期间仍收事件，但新 setup 开始后收到 0 条；命令 / hook 注册无重叠 |

### 实现后真机验证

2026-12-04，`opencode-go/deepseek-v4.1-flash`，临时用 `interval: "20s"`、`duration: "2m"` 跑通：

```text
enable 后标题：☀️ warm-real-deepseek
22s 后 session tokens.cache.read：2432 -> 10240
off 后标题：warm-real-deepseek（标记移除）
删除会话：404
```

说明主路径的 enable / timer / ping / 续期 / off 已在真实会话跑通。测试会话已删除，配置已恢复。

### 仍未验证

- 真正的 provider 错误（非用户中断）的 `step.failed` 形态
- 归档状态下直接 `session.generate`（不经 command）的行为
- 多次 compaction、`native` 形式、自动 compaction
- 两个 server 共享 data dir 时的双 ping（明确不支持）
- 命中率 miss 的更多样本

探针源码不保留；下一次需要时按当时的问题重新实现。

## 待研究

- **命中率判据**：已改为 ping 自身 `cache.read / (input + read + write) < minHitRate`，默认 `0.8`；不再依赖上一发 anchor。阈值仍需更多缓存块粒度、部分失效和成本样本校准。
- **失败/中断后的 timer 恢复**：已定；带 tokens 的 `Step.Failed` 也刷新锚点；没有 usage 就按旧锚点重新评估，锚点仍存活就重排，否则停止。
- **适配器接入顺序**：已定用 `session.step.started/streamed/ended/failed` 做请求生命周期；`Step.Started` 提供 dispatch 时间，`Step.Streamed` 标记请求结束，`Step.Ended/Failed` 提供 usage。`context` hook 已移除。
- **reload**：实测 `cleanup → setup` 串行，无重叠；新实例直接 restore。设计上依赖“同一 location 同时只有一个实例”，如果上游将来改成并行 reload，需要重新引入实例间守卫。
- **删除/归档清理**：事件形态已验证；懒清理 vs 事件即时清理仍待定。
- 真正的 provider 错误（非中断）、归档状态下直接 generate、`native` / 自动 compaction：还没验证。
- 存储版本字段暂不引入；锚点清理已按 compaction 下界处理。

## 验收标准

- `/keep-warm` 后按 `时间锚点 + 间隔` 排期；开启时已过期则 Stopped，不发 ping。
- ping 成功会续上 ping 锚点；零命中或自命中率不足会停止，且不再发 ping。
- compaction 后停止，等下一条真实请求。
- 重启后从会话事实重新评估；tombstone 能在缓存仍存活时恢复。
- `/keep-warm off` 保留 tombstone；归档等于 Off；删除会清理。
- 请求开始由 `Step.Started` 记录 dispatch 时间，请求结束由 `Step.Streamed` 标记；长工具/question 等待期间允许 ping。
- `requestStreaming` 时 timer 到期直接丢弃，由 step 结束事件重新排；tool 相位不特殊处理。
- 带 tokens 的失败请求也作为缓存证据；无 tokens 的失败不刷新锚点。
- ping 命中率使用 ping 自身 usage，不再依赖上一发 anchor。
- 只处理顶层会话。
- 同一会话的事件按 FIFO 串行处理；操作事件内的 I/O 属于该操作，ping 的 `generate` 不占队列；不同会话互不阻塞。
- 命令等待 intent handler 完成：校验失败回传给命令，成功时 timer 已排好；会话关闭后，已在队列里的 intent 事件仍会执行并结算 `settle`。
- 命令关闭和归档都走 `deactivate` + `closeSession`；旧 ping 结果带状态版本，重排后不会污染新状态。
- 中断/失败的 assistant 没有 tokens 时，不作为缓存证据；`request.started` 不刷新锚点，只有 `request.succeeded` 带 tokens 才刷新。
- reload 重叠期间重复的 eventID 只处理一次；旧实例的 timer 不会在新实例上生效。
