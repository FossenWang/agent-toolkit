# warm-sessions — 按会话保温 prompt cache

> 状态：MVP 设计已确认，事件模型已补齐，尚未实现。`opencode/plugins/warm-sessions/index.ts` 目前仍是骨架。

## 目标

按会话手动开启保温：在缓存即将失效前发一次最小真实请求（ping），让当前会话的前缀缓存继续存活。默认关闭，只有显式执行 `/keep-warm` 的顶层会话参与。

## 与官方 warming 的关系

官方 warming 是全局配置、自动生效，核心是一个每会话循环。warm-sessions 的差异只有两点：

- 保温必须由用户按会话显式开启；
- 需要跨重启恢复，且只恢复用户明确开启的会话。

其余语义尽量沿用官方 warming：

- ping 是真实的 `session.generate` 请求，不写会话历史；
- 不在模型请求进行时发 ping；
- ping 失败只记日志，不改变会话，按原间隔再试；
- `write > read` 视为缓存失效。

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

- **缓存锚点**：当前前缀缓存最近一次被写入的时刻。真实请求和成功 ping 都会更新它。
- **缓存寿命**：MVP 只走无 TTL 路径，等于配置的 ping 间隔，默认 25 分钟。
- **缓存存活**：`now < 缓存锚点 + 缓存寿命`。
- **有效锚点**：`max(真实请求锚点, 持久化的最后一次成功 ping 锚点)`。
- **12 小时窗口**：从最近一次真实请求锚点算；ping 不延长。窗口是成本上限，时间到即停，即使缓存还活着。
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

## 架构：统一事件流 + 事件归约

所有触发方式——命令、归档、hook、OpenCode 事件、timer、ping 结果、启动扫描——先**归一化**成同一种内部输入事件，再进入每会话的 **reducer**。不同来源只是不同的适配器；核心不关心事件来自哪里。

### 术语

| 词 | 含义 |
| --- | --- |
| 输入事件 | reducer 的输入，包含 `intent` / `fact` / `result` 三类 |
| 外部事件 | `ctx.event.subscribe` 收到的 OpenCode 事件，只是来源之一 |
| 统一事件流 | 所有来源归一化后进入同一套内部事件模型；不是传输总线 |
| 事件归一化 | 适配器把命令、hook、外部事件、异步结果翻译成输入事件 |
| 事件归约 | 每会话 reducer 把事件折叠成“新状态 + 效果” |
| 会话聚合 | 每个会话一个状态边界，独立归约 |
| 效果 | reducer 返回的待执行动作，由 runtime 执行 |
| 事件溯源 | 持久化事件日志并 replay；本设计**不做** |

“事件”在这里指**输入事件**，不是外部 OpenCode 事件，也不是事件溯源里的持久化事件。

### 输入事件

```text
intent  用户或系统表达的意图，例如 enable / disable
fact    已经发生的事实，例如 request.started / timer.fired
result  异步操作的结果，例如 ping.succeeded / ping.failed
```

### 事件目录

| 事件 | 类型 | 来源 | 说明 |
| --- | --- | --- | --- |
| `intent.enable` | intent | `/keep-warm` | 开启当前会话 |
| `intent.disable` | intent | `/keep-warm off` / 归档 | `reason: off | archived` |
| `state.restored` | fact | 启动 scan + `session.context` | 带持久化快照、真实锚点、compaction 下界、当前时刻 |
| `request.started` | fact | `context` hook | 真实模型请求开始，带 `at`；只记 pendingAt，不刷新锚点 |
| `request.succeeded` | result | 可选：`session.step.ended` | 真实请求成功，带 usage |
| `request.failed` | result | 可选：`session.step.failed` | 真实请求失败/中断，带 usage（如有） |
| `compaction.started` | fact | `compaction` hook | 开始压缩，带 `at` |
| `compaction.ended` | fact | 可选：`session.compaction.ended` | 压缩结束，带 `at` |
| `timer.fired` | fact | timer 适配器 | 到期；busy 时适配器等空闲后再投递，带实际 `now` |
| `ping.succeeded` | result | ping 效果 | 带 `at`、usage、generation |
| `ping.failed` | result | ping 效果 | 带 `at`、error、generation |
| `session.archived` | fact | 可选：`session.archived` | 归一化为 `intent.disable(archived)` |
| `session.deleted` | fact | 可选：`session.deleted` | 结束生命周期并清理 |

`session.archived` 和 `intent.disable` 走同一条 reducer 分支：归档就是关闭。

`request.succeeded/failed` 是证据刷新所需的适配器，来自 `step.ended/failed`；`compaction.ended`、`session.archived/deleted` 可选。先接 hook 还是先接事件不影响 reducer；核心事件集不变。

### Reducer

```text
reduce(state, event) -> { state, effects }
```

- **纯函数**：同样的 state + event 永远得到同样的结果。
- 不读当前时间、不读数据库、不发请求；时间和 usage 都放在事件里。
- 只决定“状态怎么变、下一步要做什么”，不执行效果。
- `intent.disable` 和 `session.archived` 可以走同一个分支：归档就是关闭。

示例：

```text
state:  { enabled: true, pingAnchor: 8:08, realAnchor: 8:08 }
event:  timer.fired { now: 8:33 }
result: { state: 不变 }
        effects: [ ping(generation=1) ]

event:  ping.succeeded { at: 8:33, usage: { total: 12000, read: 11900 } }
result: { state: { pingAnchor: 8:33 } }
        effects: [ persist({ enabled: true, anchor: 8:33 }), schedule(8:58) ]
```

### 效果

| 效果 | 执行者 | 说明 |
| --- | --- | --- |
| `schedule(at)` | timer 适配器 | 排下一次 `timer.fired` |
| `cancelTimer` | timer 适配器 | 取消当前 timer |
| `persist(snapshot)` | storage 适配器 | 只写 `{ enabled, anchor }` |
| `removeStored` | storage 适配器 | 会话删除时清理 |
| `ping(generation)` | session 适配器 | 调 `session.generate`，结果作为 `ping.succeeded/failed` 投回 |
| `setTitle(mark)` | session 适配器 | ☀️ / 💤 / 无标记 |
| `log(event)` | 日志适配器 | 记录 enable/disable/schedule/stop/ping |

### 每会话串行

- 每个会话一个 FIFO 事件队列；同一会话的事件按顺序归约，避免并发改状态。
- 不同会话互不影响。
- 效果可以异步执行；ping 结果作为新事件回到队列。ping 事件带 `generation`，重排后到达的旧结果直接丢弃。
- **事件去重**：外部事件带稳定 `eventID`；runtime 保留最近 N 个 eventID，重复事件直接丢弃。reload 时新旧实例有约 2 秒重叠，同一事件可能被两个实例各收到一次。
- timer 触发的事件带实例标识；旧实例 cleanup 晚于新 setup 时，旧 timer 不得再生效。
- 这不是事件溯源：不持久化事件日志，不支持 replay；持久化的是当前快照。

## 运行期

`timer + tick` 仍然存在，但它只是 timer 适配器；整体按事件流处理。

### 开启 / 重启恢复

1. 启动 scan 读取持久化快照。
2. 读 `session.context` 得到真实锚点和最新 completed compaction。assistant 必须成功结束，或失败/中断但确实上报了 tokens；中断请求的 `tokens` 通常是 `null`，必须跳过。
3. 投递 `state.restored`；reducer 计算有效锚点。
4. 能排期就返回 `schedule(锚点 + 间隔)`，否则进入 Stopped。
5. `/keep-warm` 投递 `intent.enable`，走同一套判断。

开启命令只做判断，不伪造锚点、不立即 ping。

### timer

timer 到期时：

1. 如果会话 busy，timer 适配器按官方行为等待请求结束。
2. 等空闲后投递 `timer.fired { now }`，带实际时刻。
3. reducer 检查 12h 窗口和缓存存活：
   - 窗口结束 → Stopped(`idle`)
   - 缓存已过期 → Stopped(`expired`)
   - 否则返回 `ping(generation)` 效果。

### ping 结果

- 成功：reducer 更新 ping 锚点，返回 `persist` + `schedule`。
- 失败：按官方，只记日志、不更新锚点、排下一个间隔再试；12h 窗口继续倒计时。
- `total == 0`：没有拿到用量，无法证明缓存还活着，停。
- `total > 0 && read == 0`：确定 miss，停。
- `write > read`：官方 miss 判据，停。
- 部分下降的比例阈值：待专门调研后再定。
- 停止后不会立刻 ping；等下一条真实请求重新建立锚点。

### 真实请求

运行期按证据刷新：

- `request.started`：记录 `pendingAt`，取消当前 timer；不刷新锚点和窗口。
- `request.succeeded` 且带 tokens：`realAnchor = pendingAt`，刷新 12 小时窗口，排下一次 timer。
- `request.failed` / 中断：丢弃 `pendingAt`，不刷新锚点和窗口；失败请求没有缓存证据。

探针已确认中断请求 `tokens = null`，乐观刷新会把没有缓存证据的请求算进去。

### compaction

compaction 结束后前缀已经换了，旧缓存不再代表当前上下文：

- 投递 `compaction.started`；探针显示 `compaction` hook 比 `session.compaction.started` 更早，适合作为即时来源。
- reducer 落 Stopped(`compacted`)，返回 `cancelTimer` + `setTitle(💤)`；
- 不主动 ping；
- 等下一条真实请求。

探针实测：compaction 后 context 已重置，但此时再发 ping 仍可能读到旧的 cache read。**ping 的 read 不能证明当前上下文前缀还活着**，所以 compaction 必须直接停，不能靠 ping 结果判断。

## 停止判据

| 条件 | 结果 |
| --- | --- |
| 12 小时窗口结束 | Stopped(`idle`) |
| compaction | Stopped(`compacted`) |
| ping 返回 `total == 0` | Stopped(`cache_miss`) |
| `total > 0 && read == 0` | Stopped(`cache_miss`) |
| `write > read` | Stopped(`cache_miss`) |
| 部分下降低于待定阈值 | 待调研后补充 |
| ping 请求本身失败 | 不停止；按官方重试 |
| 手动关闭 | Off |
| 归档 | Off |
| 会话删除 | 生命周期结束 |
| 插件卸载 | 取消所有 timer |

原则：**不确定的钱一律不花**。无法证明缓存还活着，就不发下一次 ping。

## 持久化

使用 `ctx.storage`，布局 A：每个会话一个 key。

```text
session:<sessionID> -> { enabled: boolean, anchor?: number }
```

| 字段 | 含义 | 写入时机 |
| --- | --- | --- |
| `enabled` | 用户是否开启保温 | 开启 / 关闭 / 归档 |
| `anchor` | 最后一次成功 ping 的时间戳 | 每次 ping 成功 |

说明：

- `enabled` 是显式字段，不靠 key 是否存在来推断。
- `/keep-warm off` 保留 tombstone：`enabled:false`，`anchor` 保留。再次开启时可以复用最后一次 ping 锚点；如果缓存已冷，仍然落 Stopped。
- 真实请求锚点不持久化，从 `session.context` 重建。
- 不持久化 stop reason、窗口锚点、统计字段、事件日志。
- 启动时 `scan` 前缀 `session:`，只恢复当前实例能观察到的会话；跳过 disabled 记录。
- 持久化的 ping 锚点如果早于最新 completed compaction，作废。
- 会话删除时删除 key；归档按 Off 处理。

### 会话聚合状态

| 字段 | 含义 | 持久化 |
| --- | --- | --- |
| `enabled` | 用户意图 | 是 |
| `pingAnchor` | 最后一次成功 ping | 是 |
| `realAnchor` | 最近真实请求锚点 | 否，从 context 重建 / 事件更新 |
| `pendingAt` | 已经开始、尚未成功结束的真实请求 dispatch 时间 | 否 |
| `stopReason` | 运行时停止原因 | 否，仅用于日志和标题 |
| `generation` | 丢弃旧 ping 结果 | 否 |
| `lastUsage` | 部分 miss 判定基线 | 否，待调研后定 |

## 配置

配置面照官方 warming：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `prompt` | 官方 keep-alive prompt | ping 使用的提示词 |
| `interval` | `25m` | ping 间隔；无 TTL 路径下同时作为假定缓存寿命 |
| `duration` | `12h` | 保温窗口，从最近一次真实请求算 |

MVP 不读取 `model.settings.cache.ttl`，只实现无 TTL 路径。

## 明确不做

- TTL 自动间隔、provider/model 级 warming 配置。
- 事件日志、事件回放、事件溯源；事件只作为 reducer 输入，不落盘、不 replay。
- 跨事件对账状态机、第二份真相；会话历史仍是事实来源。
- 长循环、全局调度器。
- 自定义日志文件、统计字段存储。
- synthetic 消息提示（会改变上下文前缀）。
- 持久化 stop reason。

旧实现的 1700 行不是这次设计的基础；这次只保留“缓存锚点 + 统一事件流 + 每会话 reducer”。

## 验证方式：一次性探针

这个设计不靠空想推进。涉及 hook 顺序、事件可见性、usage 形态的假设，先用**一次性探针**在真实会话里验证；探针源码不保留，按下一次的问题重新实现。

### 做法

- 在 `local/` 下写一个临时插件，注册一个类似 `/warm-probe` 的命令。
- 只观察，不决策：注册 `context` / `compaction` / `generate` hook，订阅 `step.*` / `execution.*` / `compaction.*` / `archived` / `deleted` 等事件。
- 命令执行时记录 `session.get`、`session.context` 摘要，并在需要时调用一次 `session.generate` 记录 usage。
- 输出 JSONL trace；跑完把插件从配置移除、reload、删除探针会话。
- 用 trace 反推 reducer 的事件目录、锚点来源和适配器选择。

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
- reload 存在约 2 秒新旧实例重叠；事件可能重复，必须去重或带实例标识。

### 第二轮 findings

| 场景 | 观察 |
| --- | --- |
| compaction | `compaction` hook 早于 `compaction.started` 约 3ms；`compaction.ended` 对插件可见，带 summary/tokens；context 重置为 `compaction + idle`，旧 assistant 消失 |
| compaction 后 ping | 仍可能读到 7616 的旧 read；ping 数值不能证明“当前上下文前缀”存活，所以 compaction 必须直接停 |
| 归档 / 取消归档 | `session.archived/unarchived` 事件可见，payload 只有 sessionID；归档后 context 仍可读；取消归档不自动恢复保温 |
| 删除 | `session.deleted` 可见；删除后 `session.get/context` 返回 404 `SessionNotFoundError` |
| busy / wait | `session.get().time.busy/idle` 可靠；`session.wait` 等整个 execution 结束，约在 `execution.succeeded` 后 20ms 返回 |
| 中断 | 先 `step.failed`（error=aborted），再 `execution.interrupted`；assistant `tokens` 为 `null`，没有 usage |
| reload | 新实例 setup 先发生，旧实例 cleanup 晚约 2.1 秒；重叠窗口内同一事件会被新旧实例各收到一次 |

### 仍未验证

- 真正的 provider 错误（非用户中断）的 `step.failed` 形态
- 归档状态下直接 `session.generate`（不经 command）的行为
- 多次 compaction、`native` 形式、自动 compaction
- reload 重叠窗口内 timer 的实际行为
- 部分 miss 的更多样本

探针源码不保留；下一次需要时按当时的问题重新实现。

## 待研究

- **部分 miss 的比例判据**：首轮样本支持“上一次 total 作 expected”，但还需要更多缓存块粒度、部分失效和成本样本，再决定阈值；在结论出来前只按确定性失效停止。
- **失败/中断后的 timer 恢复**：`request.started` 取消 timer；失败后是立即按旧锚点重排，还是直接 Stopped，实现时定。
- **适配器接入顺序**：已定用 `request.succeeded/failed` 做证据刷新；`context` hook 及时、`step.started` 发布晚约 2.9 秒、`usage.recorded` 对插件不可见。`step.ended/failed` 适配器先接，`execution.*` 只用于 busy。
- **reload 重叠**：已验证新 setup 先于旧 cleanup，事件可能重复；去重方案（eventID / 实例标识）需要定。旧 timer 在重叠窗口内的行为还没验证。
- **删除/归档清理**：事件形态已验证；懒清理 vs 事件即时清理仍待定。
- 真正的 provider 错误（非中断）、归档状态下直接 generate、`native` / 自动 compaction：还没验证。
- tick 的 generation、context 解析、存储版本字段：实现时定。

## 验收标准

- `/keep-warm` 后按 `锚点 + 间隔` 排期；开启时已过期则 Stopped，不发 ping。
- ping 成功会续上锚点；`total=0`、`read=0`、`write>read` 会停止，且不再发 ping。
- compaction 后停止，等下一条真实请求。
- 重启后从会话事实重新评估；tombstone 能在缓存仍存活时恢复。
- `/keep-warm off` 保留 tombstone；归档等于 Off；删除会清理。
- ping 永远不与真实请求并发。
- 只处理顶层会话。
- 相同事件序列经过 reducer 得到相同状态和效果；reducer 不读 I/O、不读当前时间。
- 命令关闭和归档走同一条 disable 分支；旧 ping 结果带 generation，重排后不会污染新状态。
- 中断/失败的 assistant 没有 tokens 时，不作为缓存证据；`request.started` 不刷新锚点，只有 `request.succeeded` 带 tokens 才刷新。
- reload 重叠期间重复的 eventID 只处理一次；旧实例的 timer 不会在新实例上生效。
