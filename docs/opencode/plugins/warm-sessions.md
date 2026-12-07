# warm-sessions — 按会话保温 prompt cache

> 状态：MVP 主路径已实现（enable / timer / ping / 证据锚点 / compaction / off / 命中率 miss），剩余细节见 `local/TODO.md`。实现为每会话事件队列 + 命名 handler + 直接 I/O；设计已用两轮真实探针校准。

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

- **缓存锚点（CacheAnchor）**：一次缓存写入的证据，包含时间 `at` 和 prompt usage：`{ at, input, read, write }`。真实请求和成功 ping 各自产生一个。
- **缓存寿命**：MVP 只走无 TTL 路径，等于配置的 ping 间隔，默认 25 分钟。
- **缓存存活**：`now < 有效缓存锚点.at + 缓存寿命`。
- **有效缓存锚点**：`max(请求锚点, ping 锚点)`，按 `at` 取更晚的一个。
- **12 小时窗口**：从最近一次请求锚点算；ping 不延长。窗口是成本上限，时间到即停，即使缓存还活着。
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

## 架构：事件队列 + 命名 handler

所有触发方式——命令、归档、hook、OpenCode 事件、timer、ping 结果、启动扫描——先**归一化**为事件，进入每会话队列。每会话一个消费者，按顺序调用命名 handler；handler 同步改状态，直接调用 I/O。

```text
适配器 → 事件 → 每会话队列 → 单消费者 → handlers[event.type] → 直接 I/O
```

### 术语

| 词 | 含义 |
| --- | --- |
| 事件 | 外部事实，包含 `type`、payload 和传输身份 `id` |
| 事件契约 | `EventPayload`；契约优先，handler 和 adapter 都依赖它 |
| 队列 | 每会话 FIFO；`addEvent` 去重入队，`processEvents` 单消费者 |
| handler | 命名函数，参数写 `EventOf<"...">`；绑定表用 `satisfies` 保证完整 |
| `WarmSession` | 每会话对象：`state` + 事件队列 + timer + 写入顺序 |
| I/O | 直接调用函数；不把副作用变成数据，也没有 effect 分发器 |

### 事件契约

```ts
type EventPayload =
  | { type: "intent.enable"; at: number; stored?: StoredState; requestAnchor?: CacheAnchor }
  | { type: "intent.disable"; at: number; reason: "off" | "archived" }
  | { type: "state.restored"; at: number; stored?: StoredState; requestAnchor?: CacheAnchor }
  | { type: "request.started"; at: number }
  | { type: "request.succeeded"; at: number; usage: TokenUsageInfo }
  | { type: "request.failed"; at: number }
  | { type: "compaction.started"; at: number }
  | { type: "timer.fired"; now: number }
  | { type: "ping.succeeded"; at: number; version: number; usage: TokenUsageInfo }
  | { type: "ping.failed"; at: number; version: number; error?: string }
  | { type: "session.archived"; at: number }
  | { type: "session.deleted"; at: number }
  | { type: "session.moved"; at: number }

type Event = EventPayload & { id: string }
type EventOf<K extends EventType> = Extract<EventPayload, { type: K }>
```

`id` 是传输身份，只用于去重，不属于领域 payload。

### Handler

```ts
type EventHandler<K extends EventType> = (
  warm: WarmPlugin,
  session: WarmSession,
  event: EventOf<K>,
) => void

const handlers = {
  "intent.enable": onIntentEnable,
  "timer.fired": onTimerFired,
  ...
} satisfies { [K in EventType]: EventHandler<K> }
```

- 契约优先：事件定义在 `EventPayload`，handler 不反向定义事件。
- 定义与绑定分开：每个 handler 是独立命名函数，绑定表只做路由。
- 同步处理：handler 不 `await`；长 I/O 在适配器或 I/O 函数里完成，结果再入队。
- 逐项 try/catch：一个事件失败不打断后续队列。

### I/O 按等待方式分三类

| 类别 | 函数 | 方式 |
| --- | --- | --- |
| 立即执行 | `setTimer` / `clearTimer` / `log` | 同步，直接生效 |
| 按顺序写 | `persist` / `removeStored` / `setTitle` | 共用 `session.writes`，保证先后 |
| 后台执行 | `ping` | 发起后不等待，结果作为事件回到队列 |

### 每会话串行

- 每个会话一个 FIFO 事件队列、一个消费者；同一会话的事件按顺序处理。
- `warm.sessions` 里有该 session 就表示当前实例仍负责它，包括 off / stopped 状态。
- 不同会话互不影响。
- 事件去重：外部事件带稳定 `eventID`，runtime 保留最近 N 个，重复直接丢弃。
- `warm.sessions` 只包含当前实例拥有的 session；事件入口用它过滤。
- `fireTimer` 在 `session.get` / `session.wait` 之后、投递 `timer.fired` 前重查状态版本；`session.get` 之后还要校验 location。
- 状态版本：每个会话一个 `version`，每次状态迁移递增。timer 在排期时捕获，ping 在发起时携带；等待结束或结果返回后版本不一致就丢弃。
- 这不是事件溯源：不持久化事件日志，不支持 replay。

### 实例与 location

插件实例的身份是 `(进程, location)`。**设计前提：同一 data dir 只有一个 server 进程。**

- 进程之间不共享事件和 hook，只共享 storage；
- 同一 location 同时只有一个插件实例：reload 是 `cleanup → setup` 串行，2026-12-07 在 v2.4.5 上实测，间隔 1~6ms，没有重叠；
- 因此 ownership 不需要跨实例协商。`warm.sessions` 里有这个会话，就等于本实例在负责它（off / stopped / archived 也保留）。

唯一的资格判断是 location：实例的 `ctx.location.directory` 必须等于 session 当前的 `info.location.directory`。hook 和 step 事件都按 location 投递，别的 location 的实例看不见真实请求，也不该保温。

多进程共享 data dir 不由插件处理，那是 OpenCode 的职责。两个 server 同时运行可能出现双 ping，这是明确放弃的支持范围；不为一个上游没有实现的假设增加插件复杂度。

`session.get` 失败只在明确的 `Session.NotFoundError` 时删除记录；其他错误保留，避免把一条仍然有效的记录删掉。

`version` 仍然只服务本实例：timer 排期时捕获，ping 发起时携带，异步结果回来先比较版本，对不上就丢。

## 运行期

每个 enabled 会话一个一次性 timer。timer 到期后先做异步检查，再把 `timer.fired` 投进队列；handler 决定 ping 或停。没有长循环，也没有全局调度器。

### 开启 / 重启恢复

1. 启动 scan 读取所有 enabled 的持久化快照。
2. 对每个 session 读 `session.get`：父会话跳过；`location` 与实例不一致跳过；已归档写 `enabled:false` 并保留 anchor。
3. 读 `session.context` 得到真实锚点和最新 completed compaction。assistant 必须成功结束，或失败/中断但确实上报了 tokens；中断请求的 `tokens` 通常是 `null`，必须跳过。
4. 投递 `state.restored`；handler 重建状态。
5. 能排期就 `setTimer(锚点 + 间隔)`，否则进入 Stopped。
6. `/keep-warm` 校验父会话、归档和 location，写 `enabled:true`，再投递带 facts 的 `intent.enable`；启动恢复仍用 `state.restored`。

开启命令只做判断，不伪造锚点、不立即 ping。

### timer

timer 到期时：

1. 如果会话 busy，timer 适配器按官方行为等待请求结束。
2. 等空闲后投递 `timer.fired { now }`，带实际时刻。
3. handler 检查 12h 窗口和缓存存活：
   - 没有请求锚点 → Stopped(`no_request`)
   - 窗口结束 → Stopped(`idle`)
   - 缓存已过期 → Stopped(`expired`)
   - 否则调用 `ping(version)`。

### ping 结果

- 成功：更新 ping 锚点，`persist` + `schedule`。
- 失败：直接 Stopped(`ping_failed`)，不再排期；失败请求没有缓存证据，不更新锚点。
- 命中率不足：`read / 当前缓存锚点 total < minHitRate`，默认 `0.8`，停；`read == 0` 也由这一条覆盖，不单独判断。官方 `write > read` 在标准 ping 下同样被覆盖。
- 停止后不会立刻 ping；等下一条真实请求重新建立锚点。

### 真实请求

运行期按证据刷新：

- `request.started`：`context` hook 先解析/恢复会话，再把事件入队；handler 记录 `pendingAt`、取消当前 timer；不刷新锚点和窗口。
- `request.succeeded` 且带 tokens：`requestAnchor = { at: pendingAt, ...usage }`，刷新 12 小时窗口，排下一次 timer。
- `request.failed` / 中断：丢弃 `pendingAt`，按旧锚点重新评估；失败请求没有缓存证据。

探针已确认中断请求 `tokens = null`，乐观刷新会把没有缓存证据的请求算进去。

### compaction

compaction 结束后前缀已经换了，旧缓存不再代表当前上下文：

- 投递 `compaction.started`；探针显示 `compaction` hook 比 `session.compaction.started` 更早，适合作为即时来源。
- handler 落 Stopped(`compacted`)，`clearTimer` + `setTitle(💤)`，并清空内存中的请求锚点和 ping 锚点；
- 不主动 ping；
- 等下一条真实请求。

`session.context` 已经按最后一次 completed compaction 截断，恢复时不需要再扫描 compaction；只需要从后往前找最后一条带 tokens 的 assistant。

探针实测：compaction 后 context 已重置，但此时再发 ping 仍可能读到旧的 cache read。**ping 的 read 不能证明当前上下文前缀还活着**，所以 compaction 必须直接停，不能靠 ping 结果判断。

### 会话移动

move 只涉及 location 资格，不涉及所有权协商：

- 源实例收到 `session.moved` 后关闭自己的 runtime、取消 timer；
- 目标 location 的实例收到同一事件后先 `session.get`；projector 已提交，`location.directory` 已是新值；
- 源实例此后 `info.location.directory !== 自己的 location`，即使 moved 事件没到，下一次 timer 里的 location 校验也会让它停下；
- 不需要解析事件方向，也不需要请求对方释放。

同一进程内，`session.moved` 会同时投给旧 location 和新 location 的实例，所以两边都会看到。

## 停止判据

| 条件 | 结果 |
| --- | --- |
| 12 小时窗口结束 | Stopped(`idle`) |
| compaction | Stopped(`compacted`) |
| 命中率不足：`read / 当前缓存锚点 total < minHitRate`（含 `read == 0`） | Stopped(`cache_miss`)，默认 `0.8`，暂定 |
| ping 请求最终失败 | Stopped(`ping_failed`) |
| 手动关闭 | Off |
| 归档 | Off |
| 会话删除 | 生命周期结束 |
| 插件卸载 | 取消所有 timer |

原则：**不确定的钱一律不花**。无法证明缓存还活着，就不发下一次 ping。

### 缓存存活判据

ping 前用时间判断，ping 后用结果判断，两者对称：

- ping 前：请求锚点存在、未越过 12h 窗口、有效缓存锚点未越过间隔（timer 路径额外给 5 秒 grace）。
- ping 后：本次 `read` 占已知前缀的比例达到 `minHitRate`。

ping 前只看时间，因为此时还没有新的 usage；任一条件不满足就停，不补 ping。

12h 窗口从请求锚点算，间隔从有效缓存锚点算。timer 的 5 秒 grace 只吸收 `setTimeout` 抖动：timer 目标时刻正好落在间隔边界上，没有 grace 会把正常触发误判为过期。

ping 成功时不走时间判断：旧锚点按定义已经到间隔边界，再拿它判断会误杀刚刚被证明存活的缓存。成功只更新锚点并直接排下一次。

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
5. 它没有 expected 的概念，无法回答“上一次 prompt 还有多少被缓存”。

#### warm-sessions：已知前缀覆盖率

warm-sessions 只测一个量：

- `E` = 当前缓存锚点的 total = `input + read + write`
- `R` = 本次 ping 的 `cache.read`
- `coverage = R / E`
- `miss = coverage < minHitRate`

零命中、`total == 0`、官方 `write > read` 都是 coverage 低的表现：

- `R == 0`：`coverage == 0`，直接满足 `0 < minHitRate`
- `total == 0`：等价于 `R == 0`
- 官方 `write > read`：标准 ping 下 `P = input + read + write ≈ E`，`write > read` 推出 `P > 2R`，所以 `R / E < 0.5`；默认 `minHitRate = 0.8`，必然命中
- baseline 缺失或 baseline total `<= 0`：没有可测的前缀，不进入覆盖率判断，按 `no_request` 保守停止

因此判断逻辑只有一条：

- 有可用 baseline 时，计算 `coverage`
- `coverage < minHitRate` → miss
- 否则继续保温

baseline 缺失不是 miss，而是“这次 ping 不应该再被采纳”，按 `no_request` 处理。

不单独判断 `read == 0`、`total == 0`、`write > read`。

停止仍然是保守策略：不是断言“缓存一定失效”，而是“没有足够证据继续保温”。

## 持久化

使用 `ctx.storage`，布局 A：每个会话一个 key。

```text
session:<sessionID> -> {
  enabled: boolean
  anchor?: CacheAnchor
}
```

`CacheAnchor` 是 `{ at: number, input: number, read: number, write: number }`。

| 字段 | 含义 | 写入时机 |
| --- | --- | --- |
| `enabled` | 用户是否开启保温 | 开启 / 关闭 / 归档 |
| `anchor` | 最后一次成功 ping 的缓存锚点 | 每次 ping 成功 |

说明：

- `enabled` 是显式字段，不靠 key 是否存在来推断。
- `/keep-warm off` 保留 tombstone：`enabled:false`，`anchor` 保留。再次开启时可以复用最后一次 ping 锚点；如果缓存已冷，仍然落 Stopped。
- 归档同样写 `enabled:false`；取消归档不自动恢复保温。
- 请求锚点不持久化，从 `session.context` 重建。
- 不持久化 stop reason、窗口锚点、统计字段、事件日志。
- 启动时 `scan` 前缀 `session:`，跳过 disabled 记录；enabled 记录经 location 校验后直接恢复。
- 如果 context 里没有请求锚点，持久化的 ping 锚点作废（可能属于旧前缀）。
- 会话删除时删除 key，并结束该会话的队列和 timer；归档按 Off 处理。

### 会话聚合状态

| 字段 | 含义 | 持久化 |
| --- | --- | --- |
| `enabled` | 用户意图 | 是 |
| `pingAnchor` | 最后一次成功 ping 的 `CacheAnchor` | 是 |
| `requestAnchor` | 最近真实请求的 `CacheAnchor` | 否，从 context 重建 / 事件更新 |
| `pendingAt` | 已经开始、尚未成功结束的真实请求 dispatch 时间 | 否 |
| `stopReason` | 运行时停止原因 | 否，仅用于日志和标题 |
| `version` | 状态版本；timer 和 ping 靠它判断异步结果是否过期 | 否 |

## 配置

配置面照官方 warming：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `prompt` | 官方 keep-alive prompt | ping 使用的提示词 |
| `interval` | `25m` | ping 间隔；无 TTL 路径下同时作为假定缓存寿命 |
| `duration` | `12h` | 保温窗口，从最近一次真实请求算 |
| `minHitRate` | `0.8` | 命中率阈值；暂定，待实测校准 |

MVP 不读取 `model.settings.cache.ttl`，只实现无 TTL 路径。

## 明确不做

- TTL 自动间隔、provider/model 级 warming 配置。
- 事件日志、事件回放、事件溯源；事件只作为每会话队列的输入，不落盘、不 replay。
- 跨事件对账状态机、第二份真相；会话历史仍是事实来源。
- 长循环、全局调度器。
- 自定义日志文件、统计字段存储。
- synthetic 消息提示（会改变上下文前缀）。
- 持久化 stop reason。

旧实现的 1700 行不是这次设计的基础；这次只保留“缓存锚点 + 每会话事件队列 + 命名 handler”。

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
| `context` hook 与 dispatch | hook 时间与 assistant 的 `time.created` 基本一致 |
| `session.step.started` | `started` 是精确 dispatch 时间，但事件发布晚约 2.9 秒 |
| `session.context` | assistant 有 `time.created`、`tokens`、`finish`；还有 `user` / `idle` 消息需要过滤 |
| ping usage | 只能从 `session.generate` 返回值拿；`session.usage.recorded` 不会发给插件 |
| `generate` hook | ping 会触发；同一时刻没有 `context` hook |
| busy/idle | `session.get().time.busy/idle` 可用；空闲后 busy 仍保留 |
| expected 基线 | 真实请求 total 7625，首次 ping read 7616，比例约 0.9988 |

### 对设计的含义

- 运行期排期用 `context` hook 的时间足够；需要精确锚点时读 `session.context` 的 `time.created`。
- 启动/重启锚点继续用 `session.context`，过滤 assistant；中断/失败的 assistant `tokens` 可能是 `null`，不能当缓存证据。
- ping 结果直接消费 `session.generate` 返回值，不订阅 usage 事件。
- compaction 用 hook 立即停止；不要用一次 compaction 后的 ping 证明当前前缀存活。
- 归档/删除有公开事件；删除后要容忍 404。
- `step.*` / `execution.*` 可作可选事件适配器；`usage.recorded` 不能作为插件来源。
- 2026-12-07 重测（v2.4.5）：reload 是严格串行 `cleanup → setup`，没有重叠窗口，净耗时约 180ms。

### 第二轮 findings

| 场景 | 观察 |
| --- | --- |
| compaction | `compaction` hook 早于 `compaction.started` 约 3ms；`compaction.ended` 对插件可见，带 summary/tokens；context 重置为 `compaction + idle`，旧 assistant 消失 |
| compaction 后 ping | 仍可能读到 7616 的旧 read；ping 数值不能证明“当前上下文前缀”存活，所以 compaction 必须直接停 |
| 归档 / 取消归档 | `session.archived/unarchived` 事件可见，payload 只有 sessionID；归档后 context 仍可读；取消归档不自动恢复保温 |
| 删除 | `session.deleted` 可见；删除后 `session.get/context` 返回 404 `SessionNotFoundError` |
| busy / wait | `session.get().time.busy/idle` 可靠；`session.wait` 等整个 execution 结束，约在 `execution.succeeded` 后 20ms 返回 |
| 中断 | 先 `step.failed`（error=aborted），再 `execution.interrupted`；assistant `tokens` 为 `null`，没有 usage |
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

- **命中率判据**：已先实现 `cache.read / 当前缓存锚点 total < minHitRate`，默认 `0.8`；阈值是暂定值。仍需更多缓存块粒度、部分失效和成本样本校准；样本优先从已有会话数据（DB / 日志）取，暂不跑新探针。
- **失败/中断后的 timer 恢复**：已定；`request.failed` 清 pending，再按旧锚点重新评估，锚点仍存活就重排，否则停止。
- **适配器接入顺序**：已定用 `request.succeeded/failed` 做证据刷新；`context` hook 及时、`step.started` 发布晚约 2.9 秒、`usage.recorded` 对插件不可见。`step.ended/failed` 适配器先接，`execution.*` 只用于 busy。
- **reload**：实测 `cleanup → setup` 串行，无重叠；新实例直接 restore。设计上依赖“同一 location 同时只有一个实例”，如果上游将来改成并行 reload，需要重新引入实例间守卫。
- **删除/归档清理**：事件形态已验证；懒清理 vs 事件即时清理仍待定。
- 真正的 provider 错误（非中断）、归档状态下直接 generate、`native` / 自动 compaction：还没验证。
- 存储版本字段暂不引入；锚点清理已按 compaction 下界处理。

## 验收标准

- `/keep-warm` 后按 `锚点 + 间隔` 排期；开启时已过期则 Stopped，不发 ping。
- ping 成功会续上锚点；零命中或命中率不足会停止，且不再发 ping。
- compaction 后停止，等下一条真实请求。
- 重启后从会话事实重新评估；tombstone 能在缓存仍存活时恢复。
- `/keep-warm off` 保留 tombstone；归档等于 Off；删除会清理。
- ping 永远不与真实请求并发。
- 只处理顶层会话。
- 同一会话的事件按 FIFO 串行处理；handler 同步执行，长 I/O 脱离队列；不同会话互不阻塞。
- 命令关闭和归档走同一条 disable 分支；旧 ping 结果带状态版本，重排后不会污染新状态。
- 中断/失败的 assistant 没有 tokens 时，不作为缓存证据；`context` hook 不刷新锚点，只有 `request.succeeded` 带 tokens 才刷新。
- reload 重叠期间重复的 eventID 只处理一次；旧实例的 timer 不会在新实例上生效。
