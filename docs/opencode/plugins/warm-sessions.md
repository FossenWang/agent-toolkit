# warm-sessions — 按会话保温 prompt cache

> 状态：MVP 设计已确认，尚未实现。`opencode/plugins/warm-sessions/index.ts` 目前仍是骨架。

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

## 运行期

每个 enabled 会话一个**一次性 timer + tick**，不使用长循环，也不使用全局调度器。

### 开启 / 重启恢复

1. 读取持久化记录；`enabled:false` 的 tombstone 跳过。
2. 从 `session.context` 找最近一条有缓存证据的 step：成功结束，或失败/中断但上报了 tokens。
3. 早于最新 completed compaction 的 ping 锚点作废。
4. 计算有效锚点；如果锚点已过期、窗口已过、或没有锚点，落 Stopped。
5. 否则排下一次 tick 在 `有效锚点 + 间隔`。

开启命令只做判断，不伪造锚点、不立即 ping。

### tick

tick 到期时按顺序判断：

1. 12 小时窗口是否结束。
2. 会话是否 busy。busy 时按官方行为：等请求结束，再判断缓存是否还活着；不并发发 ping。
3. 缓存是否已过期；过期就 Stopped，不 ping。
4. 发 ping。

### ping 结果

- 成功：更新缓存锚点，排下一次 tick。
- 失败：按官方，只记日志、不更新锚点、等下一个间隔再试；12 小时窗口继续倒计时。
- `total == 0`：没有拿到用量，无法证明缓存还活着，停。
- `total > 0 && read == 0`：确定 miss，停。
- `write > read`：官方 miss 判据，停。
- 部分下降的比例阈值：待专门调研后再定。

停止后不会立刻 ping；等下一条真实请求重新建立锚点。

### 真实请求

真实请求刷新缓存锚点和 12 小时窗口，并重排 timer。具体通过哪个 hook、何时观察，属于实现细节。

### compaction

compaction 结束后前缀已经换了，旧缓存不再代表当前上下文：

- 落 Stopped(`compacted`)；
- 取消 timer；
- 不主动 ping；
- 等下一条真实请求。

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
- 不持久化 stop reason、窗口锚点、统计字段。
- 启动时 `scan` 前缀 `session:`，只恢复当前实例能观察到的会话；跳过 disabled 记录。
- 持久化的 ping 锚点如果早于最新 completed compaction，作废。
- 会话删除时删除 key；归档按 Off 处理。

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
- 长循环、全局调度器、事件对账状态机。
- 完整历史 hydrate、epoch/generation 之外的状态机。
- 自定义日志文件、统计字段存储。
- synthetic 消息提示（会改变上下文前缀）。
- 持久化 stop reason。

旧实现的 1700 行不是这次设计的基础；这次只保留“缓存锚点 + 一次性 timer + 按会话开关”。

## 待研究

- **部分 miss 的比例判据**：需要先用真实 ping usage 调研缓存块粒度、部分失效的表现和成本，再决定阈值；在结论出来前只按确定性失效停止。
- busy 时如何等待（具体 API / 轮询方式）、启动时 location 过滤、tick 的 generation、timer 清理、context 解析、存储版本字段：实现时定。

## 验收标准

- `/keep-warm` 后按 `锚点 + 间隔` 排期；开启时已过期则 Stopped，不发 ping。
- ping 成功会续上锚点；`total=0`、`read=0`、`write>read` 会停止，且不再发 ping。
- compaction 后停止，等下一条真实请求。
- 重启后从会话事实重新评估；tombstone 能在缓存仍存活时恢复。
- `/keep-warm off` 保留 tombstone；归档等于 Off；删除会清理。
- ping 永远不与真实请求并发。
- 只处理顶层会话。
