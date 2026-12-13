# warm-sessions — 按会话保温 prompt cache

> 状态：MVP 主路径已实现（enable / timer / ping / 证据锚点 / compaction / off / 命中率 miss / 新旧实例交接）。实现为 Effect 原生的 WarmBus + per-session 队列 + 命名 handler；请求开始/结束锚定 `session.step.started` / `session.step.streamed`，ping 命中率使用 ping 自身 usage。剩余事项见本文「仍未验证」与「待研究」。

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
| 关闭 | `/stop-warm`；保留 tombstone，见“持久化” |
| 默认 | 关闭；未开启的会话不参与任何保温判断 |
| 范围 | 只处理顶层会话，subagent 不参与 |
| 空会话 | 可以开启，但没有真实请求锚点，停在 Stopped(`no_request`) |
| 归档 | 归档等于 Off；取消归档不自动恢复，需要重新 `/keep-warm` |
| 删除 | 结束生命周期并清理存储 |
| 反馈 | 标题标记 ☀️ / 💤，日志留痕；不写合成消息 |

## 核心模型

保温对象是**当前前缀缓存**，不是请求。请求只是缓存写入的载体。

- **缓存锚点（anchor）**：一次缓存写入的时间证据。运行期以响应体结束（`Step.Streamed`）作为真实请求完成的证据；恢复时从 `session.context` 的 tokens 推断。prompt usage 不参与请求锚点的判断，只用于 ping 命中率。
- **缓存寿命**：等于配置的 ping 间隔；`interval: "auto"` 取 model `cache.ttl` 的 90%，没有 TTL 时 4 分钟。时间基准取 `max(最近真实请求 dispatch, 最近 ping.at)`。
- **缓存存活**：`now < 时间基准 + 缓存寿命`。
- **保温窗口（`duration`）**：默认 30 分钟，可被 model 的 `settings.warmSessions.duration` 覆盖；从最近一次真实请求的 dispatch 算，ping 不延长。时间到即停，即使缓存还活着。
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
| Scheduled | 已开启，缓存被判定存活，已排期 | 有 | ☀️ |
| Stopped | 已开启，但缓存无法证明存活 | 无 | 💤 |
| Off | 未开启，或已关闭/归档 | 无 | 无标记 |

## 架构：WarmBus + Effect 队列

```text
生产者（事件订阅 / timer / ping / command）
  → command: emitIntent(emit, payload)     // 命令侧：塞入 reply Deferred，返回可等待的结果
  → bus.emit(draft: EventDraft)            // 返回 Effect，补齐 at / id
  → warm.pending !== undefined ? warm.pending : SessionQueue
  → 每会话 worker fiber：Queue.take → handlers[event.type](event)
```

- 插件是 Effect 原生实现：`setup(ctx)` 返回 `Effect<void, never, Scope>`，命令注册、事件订阅与交接监听 fork 在插件 scope 上，scope 关闭即卸载；timer 用 `Effect.forkDetach`，靠 `clearTimer` / `drain` 显式中断。
- setup 期间事件进入 `warm.pending`，restore 后 `flushPending` 一次性入队。
- 队列按 `sessionId` 维护，由 `WarmBus` 持有；同一 session 只有一个 worker，跨 warm 共享；`WarmSession` 不引用队列。
- 队列创建是显式的：`createSession`、命令发 intent 前、生命周期事件适配器调用 `ensureQueue`；`ensureQueue` 不看 `sessions`，没有 WarmSession 也能建队列、收事件。
- 事实事件没有队列就丢弃；`emit` 不判断事件类型，也不创建队列。
- 命令用 `emitIntent` 把 `reply: Deferred` 塞进 `intent.enable` / `intent.disable` payload，再等待 handler 结算。
- 请求开始/结束不来自 hook：`step.started` 由 `session.step.started` 生成（`at` 用 payload 的 dispatch 时间），`step.streamed` 由 `session.step.streamed` 生成；`step.ended` / `step.failed` 来自 `session.step.ended` / `session.step.failed`。
- 插件不再注册任何 session hook：请求、compaction、生命周期全部来自事件订阅；command 只发 intent，timer / ping 只发内部事件。
- 会话关闭后队列 `closing=true`，事实事件不再入队；显式 `ensureQueue`（enable / 生命周期）会重新打开同一个队列，不替换；worker 处理完最后一条、队列为空且没有 runtime 后删除队列。
- worker 在 draining 下持续消费，直到队列为空且本队列没有在途 ping 才关闭并退出；正常模式下队列为空且没有 runtime 时退出。`Queue.take` 只在队列正常 end 时退出，fiber 被中断会继续向上抛。

### 术语

| 项 | 含义 |
| --- | --- |
| `WarmBus` | 模块级：`warms` 注册表 + 按 `sessionID` 的 `queues`，以及 `emit` / `ensureQueue` / `flushPending` |
| `EventScope` | `{ warmId, sessionId, at? }`，事件路由字段，可整体绑定 |
| `EventDraft` | `EventScope & payload`，`emit` 的入参 |
| `Event` | `{ id, warmId, sessionId, at } & payload` |
| `SessionQueue` | 按 `sessionID` 的 FIFO：`events`（Effect `Queue<Event, Cause.Done>`）+ `worker` fiber + `ping`（最近一次 ping 的 fiber）+ `closing`；由 `WarmBus` 持有 |
| `WarmPlugin.pending` | setup 期间的事件缓冲，restore 后 `flushPending` |
| `WarmSession` | `state` + timer（fiber + 身份 token）+ ping 身份 token；会话存在与否只看 `sessions` 里是否还有同一个对象 |
| `bind(scope)` | 绑定路由字段（`warmId` / `sessionId` / 可选 `at`），返回 `(payload) => Effect<void>`；`at` 缺省由 `emit` 补 `Date.now()` |
| `emitIntent` | 命令侧：给 `intent.*` payload 塞入 `reply` Deferred，返回可等待的 Effect |
| `Handler<E>` | 事件 handler 类型：`(event: E) => Effect<void>` |
| `reply` | 仅 intent payload：`Deferred<void, unknown>`，handler 结束时以成功或失败结算命令 |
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
intent.enable / intent.disable                     // 操作：payload 带 reply Deferred
session.archived / session.deleted / session.moved // 生命周期：操作
step.started                                       // Step.Started：dispatch / assistant step 开始
step.streamed                                      // Step.Streamed：响应体结束，tool 仍在跑
step.ended                                         // Step.Ended：step 结束，带 usage
step.failed                                        // Step.Failed：step 失败，可能带 usage
compaction.started                                 // session.compaction.started
timer.fired
ping.succeeded / ping.failed
```

`timer.fired` / `ping.*` 的 payload 携带身份 token；handler 用 token 判断结果是否过期。

- 队列显式创建：`createSession`、命令发 intent 前、生命周期事件适配器调用 `ensureQueue`。
- 事实事件只投已有队列，没有就丢弃；`emit` 不判断类型。
- 生命周期事件也进入会话队列，由 handler 统一处理，不再直接调用适配器函数。
- `bus.emit` 负责补齐 `at` 和 `id`，id 只用于日志和排障，不做去重。
- setup 期间 `emit` 写入 `warm.pending`；`flushPending` 之后才进入队列。

### Handler

```ts
type HandlerTable = {
  [K in EventType]: Handler<EventOf<K>>
}
```

- handler 签名只接收 `event`，内部是 `Effect.gen`，I/O 用 `yield*`；
- 队列在进入 handler 之前不做 warm / session 检查，所有已入队事件都交给 handler；
- 事实 handler 用 `contextOf` 解析，拿不到就 no-op；生命周期 handler 用 `warmOf`，拿不到就 return；
- `intent.enable` / `intent.disable` 的 handler 用 `Deferred.complete(event.reply, runIntentX(event))` 结算：成功完成命令的 Deferred，失败写入同一个 Deferred；命令侧用 `emitIntent` 造同一条结果通道；
- 每条事件在 worker 里单独 `Effect.catchCause`，失败只记 `handler_failed` 日志，不打断后续。

### 日志

- 事件名保持不变：`ping`、`stop`、`schedule`、`enable`、`disable`、`takeover`、`drain_done`、`storage_read_failed`、`title_failed`、`handler_failed` 等；
- 日志用 `Effect.logInfo(event, fields)` / `Effect.logDebug(event, fields)`：事件名是 message，细节放在字段里，便于在 `opencode.log` 中按字段 grep；不再把数组当 message；
- 所有日志带 `plugin: "warm-sessions"` annotation，handler 内再加 `sessionID`；
- 逐事件日志用 `logDebug`，`Info` 保留 enable / off / stop / 交接 / 错误；ping 用 Info。
- `ping`：开始时记 `providerID` / `modelID` / `intervalMs` / `durationMs` / `ttlMs` / `intervalSource` / `requestAnchorAt` / `pingAnchorAt` / `lastRequestAt` / `sinceLastRequestMs`。
- `ping_result` / `ping_failed`：带同样的 model 字段，以及 `input` / `output` / `reasoning` / `cacheRead` / `cacheWrite` / `total` / `hitRate` / `minHitRate` / `verdict` / `durationMs`；成功时带 `nextAt`。锚点已旧时记 `ping_stale`。
- `ping_skipped`：`reason` 为 `timer_stale` / `streaming` / `in_flight` / `location_changed`。
- `stop`：带 `reason`、`requestAnchorAt`、`pingAnchorAt` 和 model 字段。
- 真实请求的命中率不另记日志：直接读会话消息里的 assistant tokens。
- ping、enable 用 `Effect.withSpan` 包裹。

### 持久化边界

| 类别 | 例子 | 方式 |
| --- | --- | --- |
| 用户意图 / 终态 | `enabled`、删除、归档 | 在 handler 里 `yield*` 写透；失败回给命令 |
| 派生证据 | ping 的 `pingAnchorAt`、标题 | 在同一个 handler 里 `yield*`；失败只记日志 |

`intent.enable` handler 把清理后的快照（`enabled` + 可用锚点）一次写透；ping 产生的锚点在对应 handler 内写完再继续排期。所有写都由每会话队列串行化，不再有独立的写链。

命令驱动的写透失败会回传给命令，不静默成功：`intent.enable` 写盘失败、`intent.disable` 的读取或落盘失败都会让 `/stop-warm` 报错，运行时保持原状。归档、删除这类事实驱动路径仍只记日志，因为运行时必须继续收尾。

卸载时 `drain` 会等队列剩余事件和在途 ping；`bus.unregister` 之后 `emit` 直接丢弃，handler 拿不到 warm 就 no-op 或结算失败。

### 会话与队列的生命周期

**会话对象存在 ⇔ 归本实例管理且 enabled。会话队列按 `sessionID` 由 `WarmBus` 持有；`WarmSession` 不引用队列。**

| 时机 | 动作 |
| --- | --- |
| 启动 scan 到 enabled | 读事实 → `createSession` → `ensureQueue` |
| `/keep-warm` | `ensureQueue` → `emitIntent` 投 `intent.enable` 并等待 → handler：写盘 → `createSession` → `applyFacts` → `resume` |
| `/stop-warm` | `ensureQueue` → `emitIntent` 投 `intent.disable` 并等待 → handler：落盘 → `deactivate` + `closeSession` |
| move | 适配器 `ensureQueue`；`session.moved` handler：关旧运行时 → 目标实例 `restoreSession` |
| `/stop-warm` | 命令 `ensureQueue`；`intent.disable` handler：落盘（失败则命令失败、运行时保持原状）→ `deactivate` + `closeSession` |
| 归档 | 适配器 `ensureQueue`；handler：落盘 → `deactivate` + `closeSession` |
| 删除 | 适配器 `ensureQueue`；handler：删记录 → `closeSession` |
| 会话关闭 | 没有其他 warm 管理时 `closeQueue` 标记 `closing`，停止接收事实事件；显式 `ensureQueue` 会重新打开；worker 处理完剩余事件且无 runtime 后删除队列 |
| 插件卸载 | scope 关闭：dispose 命令、中断订阅，`drain` 显式中断 timer fiber、排空队列和在途工作，再注销；不设超时 |

事实读取失败就不创建；没有占位、没有 hydrate、没有重试。

### 每会话串行

- 每个 `sessionID` 一条 FIFO、一个 worker fiber；同一 session 的事件天然串行，不需要额外锁。worker 在 draining 下排空队列且没有在途 ping 后退出。
- 跨会话在 `yield*` 处交错。
- `warm.sessions.has(sessionId)` 表示当前实例负责这个会话的运行时。
- 过期的 timer / ping 结果由 token 身份丢弃：handler 比较 `session.timer.token` / `session.ping` 与事件携带的 token。正在执行的 ping 由 `SessionQueue.ping.pollUnsafe()` 判断；只允许一个 ping，有在途 ping 时 timer 触发直接跳过。
- 这不是事件溯源：不持久化事件日志，不支持 replay。

### 为什么保留 WarmBus

WarmBus 的本质是 per-session 队列：同一会话的事件按 FIFO 串行处理，跨会话在 `yield*` 处交错。handler 可以等待存储和 session API；同一会话仍有单写通道，后续事件不会和当前 handler 重叠。

- **切分**：生产者（事件订阅 / timer / ping / command）只产生事实与意图，不持有状态机；handler 做迁移，I/O 在 handler 内按操作需要执行。
- **故障隔离**：worker 对每条事件单独 `catchCause`；一条失败只记日志，后续事件和其他会话继续，异常不会回传给生产者。
- **统一投递**：所有事件走同一条入口，操作和事实共用会话队列，顺序由 FIFO 决定。
- **setup 缓冲**：`warm.pending` 有值时 `emit` 只写入其中；`flushPending` 把它清为 `undefined` 后按顺序入队。没有全局入口队列，也没有 hold/busy。
- **结果通道**：只有 intent 事件的 payload 带 `reply` Deferred，由 handler 结算；队列本身不认识结果。

它不提供事务语义：handler 改到一半失败，留下的仍是半截状态；也不提供并发正确性，那由 `enabled` / `lastRequestAt` / `requestStreaming` / timer 与 ping 的 fiber 身份和会话存在性判断保证。

保留的前提是三条契约：`emit` 零 I/O（只做内存入队）、不抛错、handler 短小；异常必须记录，不能静默吞掉。边界为功能服务；如果某天它开始逼着功能变形，再重新评估。

### 实例与 location

插件实例的身份是 `(进程, location)`。**设计前提：同一 data dir 只有一个 server 进程。**

- 进程之间不共享事件和 hook，只共享 storage；
- 同一 location 通常只有一个插件实例，但 reload 是否串行取决于路径：
  - **location 重建**（`opencode reload` → `location.reload`）：先 evict 旧 location，再并行重建。eviction 是引用计数式的，正在跑的 step / shell 会继续借用旧 location，旧插件实例要等它交还后才 cleanup；新实例已经建好，二者重叠。重叠时长等于剩余执行时间，可能远超 2 秒。
  - **插件 generation 重载**（配置 / 插件文件变更 → `Plugin.activate`）：先等旧 generation 的 scope 关闭，再加载新插件，严格串行。
  - 2026-12-10 在 v2.4.5 上复测，数据见「第三轮 findings」。
- 重叠期由「新旧实例交接」处理，不依赖 `location.shutdown`；没有新实例时旧实例正常运转到 cleanup。见下一节。
- ownership 不需要跨实例协商。`warm.sessions` 里有这个会话，就等于本实例在负责它（enabled 的会话才保留，off / archived 会关闭）。

location 身份是 `directory + workspaceID`，统一由 `sameLocation` 比较。它只用在 restore、timer 的 location 变化和 move 目标匹配；命令入口信任 OpenCode 的 location 路由。

多进程共享 data dir 不由插件处理，那是 OpenCode 的职责。两个 server 同时运行可能出现双 ping，这是明确放弃的支持范围；不为一个上游没有实现的假设增加插件复杂度。

`session.get` 失败只在明确的 `Session.NotFoundError` 时删除记录；其他错误保留，避免把一条仍然有效的记录删掉。

timer / ping 的过期判断只服务本实例：timer 用 token 比较；ping 用 `SessionQueue.ping` 判断是否在跑，用 `session.ping` token 判断结果是否有效。ping 结果按锚点判断：`event.at < lastRequestAt` 说明真实请求在 ping 之后才 dispatch，结果作废，只按新锚点补排一次；否则正常结算。只有 stop / off / archive / compaction 和本次 `commitPing` 会清 `session.ping`。

## 新旧实例交接

location 重建导致新旧实例重叠时，由新实例主动接管旧实例。

### 实例目录

进程级 `globalThis` 上放一个普通对象，不包含类实例：

```ts
type InstanceRecord = {
  protocol: 1
  id: string
  directory: string
  seq: number
  stop: Deferred<void>
  done: Deferred<void>
}
```

- 按 id 存放；`seq` 是登记顺序，新实例只接管更旧的同 directory 实例；
- 协议不匹配时新建 registry，接受一次不交接的 reload；
- 记录保留到 cleanup；`stop` / `done` 是新旧模块共用的 Deferred，不依赖对方模块实例。

### 新实例 setup

1. 注册命令：早于订阅，handoff 期间命令列表不断档；
2. 启动事件订阅，setup 期间 `emit` 只写入 `warm.pending`；
3. 登记实例，拿 `seq`，并 fork 一个等待 `stop` 的 fiber；
4. 对同 directory、更旧的实例 `Deferred.succeed(record.stop)`，等 `record.done`，总上限 1s；
5. `restore`：创建 `WarmSession` 和队列，使用 5s grace；
6. `flushPending`：把 `warm.pending` 清为 `undefined`，其中的事件按顺序入队。

setup 完全不等事件；`flushPending` 之后返回。

### 旧实例接管

旧实例在登记时 fork 一个 fiber：`Deferred.await(stop)` → `drain` → `Deferred.succeed(done)`。`takeOverWarm` 用 `Effect.cached` 保证幂等，结果就是交接完成：

1. 置 `draining`；
2. 清掉所有 timer fiber；
3. `drain`：dispose 命令 → 中断订阅 → 清 timer → 等 worker 排空队列和在途 ping → 清空 `sessions` → 注销；
4. 完成 `done`；实例记录留到 cleanup。

交接期间：

- 已排队的事实和 intent 正常执行；
- 旧实例的 title / ping 锚点写入允许发生，新实例 restore 后会 reconcile；
- 在途 `session.generate()` 会被 drain 等到结果，锚点不会因为交接丢失；
- 新实例的 1 秒 takeover 上限保留：超时后允许重叠，旧实例靠 `restoreSession` 的 `draining` 检查停止继续创建 runtime。

### Ping 的交接保证

- restore 统一使用 `TIMER_GRACE_MS`（5s），普通启动也一样；
- 如果间隔边界落在交接窗口内，restore 判 warm，timer 立即触发，补发一次 ping；
- 普通启动的副作用只是：边界落在最近 5s 内时补一次 ping，而不是直接停；
- `enable` 仍使用 grace 0，保持“开启时不立即 ping”。

### 命令

- 旧命令在 evict 时停止被路由，cleanup 只是销毁内存；
- 新命令在订阅之前注册，handoff 期间列表保持可见；
- `session.command` 由 `Plugin.awaitActivation` 保证在 restore 完成之后执行；
- evict → 新命令注册之间约 200ms 空档，无重叠期。

### 边界

| 场景 | 行为 |
| --- | --- |
| 没有旧实例 | 正常启动，restore 仍用 5s grace |
| 没有新实例 | 旧实例正常运转到 cleanup |
| 多个旧实例 | 并发发起 takeover，各自等 `done`，总上限 1s |
| 协议不匹配 | 跳过交接，旧实例跑到 cleanup |
| 旧实例不 ack | 1s 超时后新实例继续 |
| N setup 失败 | 注销实例记录；异常路径，不纳入常规流程 |

## 运行期

每个 enabled 会话一个一次性 timer fiber（`Effect.sleep` + `Effect.forkDetach`，靠 `clearTimer` / `drain` 显式中断）。timer 到期后只把 `timer.fired` 投进队列；handler 决定 ping 或停。没有长循环，也没有全局调度器。

### 开启 / 重启恢复

1. 启动 scan 读取所有 enabled 的持久化快照。
2. 对每个 session 读 `session.get`：父会话跳过；`location` 与实例不一致跳过；已归档写 `enabled:false` 并保留 `pingAnchorAt`。
3. 读 `session.context` 得到真实锚点和最新 completed compaction。恢复时 assistant 只要有 tokens 就可以作为请求锚点，不要求它成功结束；aborted 也可能带真实 tokens，全 0 tokens 才跳过。
4. 恢复直接应用状态（`applyFacts` + `resume`），不经过事件队列；恢复不是事件。
5. `resume` 使用 5s grace：超过间隔但在 5s 内仍判 warm，排到时间锚点 + 间隔（可能已过去，下一 tick 立即触发）；超出 grace 才进入 Stopped。
6. `/keep-warm` 用 `emitIntent` 投 `intent.enable` 并等待结果；handler 校验父会话、归档和 location，把清理后的快照（`enabled` + 可用锚点）**写透后再继续**，再 `createSession` → `applyFacts` → `resume`。

开启命令不伪造锚点、不立即 ping。

### timer

timer fiber 到期后只做一次 `bus.emit(timer.fired, timer)`，不做 I/O：

1. `session.get`、location 校验、timer token 校验、`requestStreaming` 检查全部在 `onTimerFired` 里做；如果本会话已有 ping 在跑（`SessionQueue.ping.pollUnsafe()` 为 `undefined`），直接跳过这次 timer。
2. 响应体仍在流式返回（`requestStreaming`）→ 直接丢弃；`Step.Streamed` 会重新排，首 token 前的 `Step.Failed` 会重新评估。
3. 其余情况（空闲或 tool 相位）→ 正常检查窗口和缓存，决定 ping 或停。tool 相位不是特殊状态。
4. 窗口结束 / 缓存过期 → Stopped；否则调用 `ping()`。

### ping 结果

- 成功：用 ping **自己的 usage** 计算命中率 `cache.read / (input + read + write)`；达到 `minHitRate` 就更新 ping 锚点，`persist` + `schedule`。
- 失败：正常失败直接 Stopped(`ping_failed`)，不再排期；如果 ping 的 `at` 早于最新真实请求的 dispatch（`lastRequestAt`），结果作废，不停止，只按新锚点补排一次。
- 命中率不足：Stopped(`cache_miss`)，默认 `minHitRate = 0.8`；`read == 0` 由同一条覆盖。
- ping 的 `generate` 不占会话队列；在途 ping 记为 `SessionQueue.ping` fiber，worker 在 drain 下等它结束，锚点不会因卸载/交接丢失。
- ping prompt `P` 也计入分母，但实测只有 20~30 tokens，而 system + tools + instructions 固定前缀是几千 tokens，对阈值影响 <1%，不需要单独调整。
- 停止后不会立刻 ping；等下一条真实请求重新建立锚点。

### 真实请求

运行期按 step 事件迁移，不再使用 `context` hook：

- `Step.Started`：记录 `lastRequestAt = started`（dispatch 时刻），`requestStreaming = true`，取消当前 timer。它可能在首个输出时发，也可能在失败结算/stream 结束时补发；因此 pre-token 失败不会取消 timer。
- `Step.Streamed`：响应体结束，请求完成。`requestStreaming = false`，`requestAnchorAt = lastRequestAt`，清 `stopped`，按 `lastRequestAt + interval` 排下一发，并把标题切到 ☀️。tool 相位不单独建模，长工具期间到期即可 ping。**这是保温状态真正启动/恢复的时点。**
- `Step.Ended`：只提供 usage；不参与锚点、排期或标题。
- `Step.Failed`：
  - 见过 `Streamed`：请求已经完成，失败发生在 tool 相位，不改变保温状态；
  - 没见过 `Streamed`：首 token 前失败，没有新的缓存证据；清请求状态后按现有时间锚点重新评估，标题只在最终状态变化时更新。
- 重试复用同一个 assistant message ID；每次 `Step.Started` 都覆盖 `lastRequestAt`，最终以最后一次 `Streamed` 为准。

请求是否算缓存证据只看 `Step.Streamed`，不要求 usage；首 token 前失败没有证据。

### compaction

compaction 后前缀已经换了，旧缓存不再代表当前上下文：

- 只接 `session.compaction.started`。它覆盖自动、手动、native 和“预计算摘要被直接复用”的落地压缩；不覆盖后台 precompute。
- 后台 precompute 只生成摘要、不替换当前上下文，前缀没变，因此**不应该**停止保温。原来的 `compaction` hook 会把 precompute 当成压缩，导致误停；该 hook 已移除。
- handler 落 Stopped(`compacted`)，`clearTimer`，并由状态迁移同步标题（💤），清空内存中的请求锚点、ping 锚点和 `lastRequestAt`；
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

同一进程内，`session.moved` 会同时投给旧 location 和新 location 的实例，所以两边都会看到。模块按 location 求值，两个实例各有自己的 `bus` 和会话队列，两份事件各自串行；目标实例会自己 restore，不需要共享队列。

## 停止判据

| 条件 | 结果 |
| --- | --- |
| `duration` 窗口结束 | Stopped(`idle`) |
| compaction | Stopped(`compacted`) |
| 命中率不足：`read / (input + read + write) < minHitRate`（含 `read == 0`） | Stopped(`cache_miss`)，默认 `0.8`，暂定 |
| ping 请求最终失败（且不是旧锚点结果） | Stopped(`ping_failed`) |
| 手动关闭 | Off |
| 归档 | Off |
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

注意 `Step.Started` 要等首个输出才发布：dispatch 后、首 token 之前 timer 到期不会丢弃，按旧锚点照常 ping。dispatch 不是缓存证据（运行期以 `Step.Streamed` 为完成证据），这次 ping 是请求最终失败时保住旧前缀的保险；请求完成（`Streamed`）后由它自己的 dispatch 锚点续排，并与 ping 锚点取更晚者。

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
- `/stop-warm` 保留 tombstone：`enabled:false`，`pingAnchorAt` 保留。再次开启时可以复用最后一次 ping 锚点；如果缓存已冷，仍然落 Stopped。
- `/stop-warm` 的读取或落盘失败会让命令失败，内存里的保温状态保持不变；不会出现“界面已关闭、重启后又恢复”的情况。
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
| `requestAnchorAt` | 最近一次响应体结束（`Streamed`）的真实请求 dispatch 时间；恢复时从 context tokens 重建 | 否，从 context 重建 / 事件更新 |
| `lastRequestAt` | 最近一次真实模型请求的 dispatch 时刻 | 否 |
| `requestStreaming` | 响应体是否正在流式返回（`Step.Started` → `Step.Streamed`）；tool 相位不单独建模 | 否 |
| `stopped` | 是否已停止保温（停止原因只进日志） | 否，仅用于推导标题标记 |

timer / ping 的过期判断不使用状态字段，直接比较事件携带的 fiber 与会话上的 `timer` / `ping`。

## 配置

全局默认值放在插件 options：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `prompt` | 官方 keep-alive prompt | ping 使用的提示词 |
| `interval` | `"auto"` | ping 间隔；`auto` 取 `cache.ttl` 的 90%，没有 TTL 时 4 分钟 |
| `duration` | `30m` | 保温窗口，从最近一次真实请求算 |
| `minHitRate` | `0.8` | ping 自身缓存命中率阈值；暂定，待实测校准 |

每个 model 可以在 `settings.warmSessions` 覆盖 `interval` / `duration`：

```jsonc
{
  "providers": {
    "opencode-go": {
      "models": {
        "deepseek-v4.1-flash": {
          "settings": {
            "cache": { "ttl": "1h" },
            "warmSessions": { "interval": "auto", "duration": "12 hours" }
          }
        }
      }
    }
  }
}
```

- 读取时机：enable、restore、timer 触发时，用 `session.get().model` 找 model 设置；
- 没有 `settings.warmSessions` 的模型继续用全局默认；
- `interval: "auto"` 使用同一 model 的 `cache.ttl` 的 90%，没有 TTL 时 4 分钟；
- 不复用 `cache.warming`：官方插件会对它生效，即使全局 `warming: false`，会和本插件重复 ping。

## 关键决策

记录设计过程中真正影响实现的选择，以及放弃过的替代方案，避免以后重复讨论。

**决策原则：为运行时真实情况服务。** 这个插件有明确的运行时意义，按真实会话的请求节奏、缓存命中和成本做取舍。所有决策优先回答“运行时会不会发生、发生多频繁、代价多大”，用会话数据、日志和上游行为作依据：能证明会发生的才防，不能证明的极端假设不预置防御，防御成本必须与运行时收益相称。下面每条决策都按这条原则评估。

### 保温语义

- **保温对象是缓存，不是成功请求**：运行期以 `Step.Streamed` 作为请求完成和缓存写入的证据，不要求 usage；首 token 前失败不算。恢复时以 `session.context` 的 tokens 作为锚点来源。
- **失败按是否见过 `Streamed` 分流**：见过就是请求已完成后的 tool 相位失败，不改变保温状态；没见过就按现有锚点重新评估，不建立新锚点。首 token 前的失败仍沿用自身 dispatch 做基线，与官方 warming 在请求开始时重启 loop 的语义一致。
- **只处理顶层会话，默认关闭，`/keep-warm` 显式开启**：避免子会话和批量成本，用户显式付费。
- **锚点只保存时间戳**：排期只需要时间；`session.context` 是事实来源，不持久化 usage 明细。
- **ping 命中率用 ping 自身 usage**：避免用上一发 anchor 做分母造成 stale；`minHitRate=0.8` 仍是暂定值，待真实样本校准。
- **Streamed 后的失败不需要 usage 也是证据**：响应体已经结束，前缀已被处理；Ended/Failed 的 usage 只用于观测，不参与排期。
- **compaction 后直接停止，不靠 ping 证明前缀**：compaction 后 ping 仍可能命中旧缓存，数值会误导。
- **只订阅 `session.compaction.started`，忽略后台 precompute**：precompute 不替换当前前缀，不应停止保温。

### 事件与队列

- **移除 session hooks，请求生命周期用 `Step.*`**：context hook 的 message 转换是 O(history)，step 事件已经足够；`Step.Started.started` 作为 dispatch 时间。
- **`Step.Streamed` 作为请求体结束，tool 相位不单独建模**：长工具 / question 期间要允许 ping；状态只保留 `requestStreaming`。
- **pre-token 窗口接受为已知边界**：`dispatch → Step.Started` 之间不额外建模。dispatch 不是缓存证据（运行期以 `Streamed` 为准），请求可能失败；此时 timer 到期仍照常 ping，作为保住旧前缀缓存的保险，避免请求失败时旧链到期、后续全冷。若以后要严格抑制并发 ping，需要先有可靠的 dispatch 信号，并接受“请求失败就丢旧链”的风险。
- **去掉全局入口层 `incoming` / `route` / `busy` / hold**：全局 hold 会卡住旧实例和其他 location，导致 off 丢失和跨实例干扰。
- **队列按 session 归 `WarmBus`，`WarmSession` 不引用队列**：`session.moved` 时队列归属不应随 warm 转移；队列也可能先于 runtime 存在。
- **`ensureQueue` 显式调用，`emit` 不建队列、不判断类型**：队列创建是策略，不藏在入口；事实事件没有 runtime 就丢弃。调用点是 `createSession`、命令发 intent 前、`archived/deleted/moved` 适配器。
- **`WarmPlugin.pending` 承担 setup 缓冲**：setup 期间没有 runtime，事件先入 pending，restore 后 `flushPending`；不需要全局 hold，setup 不等事件。
- **closing 队列停收事实但不替换，显式 `ensureQueue` 重新打开**：同一 session 必须保持一条 FIFO；off→enable、move 才不会拆成两个消费者。删除条件是 drain 空且没有 runtime。
- **命令先注册、再订阅**：handoff 期间命令列表不断档；调用由 `Plugin.awaitActivation` 保证在 restore 之后执行。
- **intent 用 `reply` Deferred 结果通道，命令只发事件**：所有操作走同一条队列，命令侧不直接改状态。

### reload 与新实例交接

- **旧实例不订阅 `location.shutdown`，正常运转到 cleanup**：没有替代实例时继续保温是正确行为；旧实例只在被接管时停止。
- **新实例通过进程内实例目录主动 takeover，不用 `location.shutdown`**：显式 ack、可等待 in-flight handler、不依赖上游事件语义。记录使用 `globalThis`、协议版本和 `seq`；只接管同 directory、更旧的实例。
- **takeover 顺序固定为**：置 draining → drain（dispose 命令 → 中断订阅 → 清 timer → 投 `drain` 事件唤醒 worker → 等队列排空和在途 ping → 清空 `sessions` → 注销）。旧实例的写允许发生，新实例 restore 后 reconcile。
- **cleanup 与 takeover 共用 drain，不设超时**：慢 IO 是故障，cleanup 跟着慢；不用超时换“关闭后仍在写”的不确定状态。drain 用 `Effect.cached` 保证幂等。
- **允许 setup/takeover 重叠，但只允许一个实例继续写状态**：takeover 的 1 秒上限保留；超时后旧实例靠 `restoreSession` 的 `draining` 检查停止创建 runtime。
- **ping 结果必须等落地**：`session.generate` 不占队列，在途 ping 记在 `SessionQueue.ping`；worker 在 drain 下等队列空且 ping 结束才退出，锚点不会丢。
- **交接期 ping 宁多勿漏**：restore 统一使用 5s grace；错过一次可能直接判 expired，永久停止保温，多一次 ping 可接受。`enable` 仍用 grace 0。
- **命令列表约 200ms 空档接受**：evict 后旧命令不可达，新命令在 location 重建后注册；提前注册把空档缩到最小，没有重叠期。
- **并发 setup、N setup 失败不纳入常规流程**：当前依赖 location 重建串行；这些属于严重 bug，不为它们增加门控。
- **drain 处理完队列里的事件**：worker 在 draining 下一直消费到队列空，关闭前仍在队列里的事件不会被丢弃。

### 写入与持久化

- **用户意图和终态在 handler 内直接 `yield*`**：`enabled`、归档、删除等必须完成，失败要回给命令。
- **派生写也在 handler 内 `yield*`**：ping 锚点和标题由当前 handler 写完再继续；失败只记日志，不影响后续状态迁移。
- **每会话队列就是唯一序列化点**：所有写按事件 FIFO 执行，终端写自然排在前面的派生写之后，不需要额外写链。
- **关闭 session 直接删除**：handler 已完成自己的写，`closeSession` 只清 timer、从 `sessions` 删除并停收队列。
- **takeover / cleanup 等 in-flight handler 和在途 ping**：用 `drain`（队列 + `SessionQueue.ping`）；cleanup 不设超时，不额外维护写屏障。
- **enable 写盘期间 cleanup 按成功结算**：写盘完成后不再创建 runtime；命令入口在 `draining` 时直接失败。
- **`bus.emit` 不检查 drain 状态**：drain 完成后先 unregister，晚到的事件查不到 warm；会话是否还活着只看 `sessions` 里是否还是同一个对象。
- **命令在 drain 开始时 dispose transform**：cleanup 窗口内不再有新命令；已开始执行的命令由 drain 等待并结算。
- **标题只在可见状态迁移时更新**：mark 由 `enabled` + `stopped` 推导；只在 enable / restore、stop、请求结束后的重新排期、off / 归档时写，排期和请求生命周期不重复写标题。
- **持久化只存 `enabled` + `pingAnchorAt`**：锚点已经足够；不存 usage 明细、停止原因或版本字段。派生写失败只记日志。
- **会话先于 warm 退出**：drain 先 `warm.sessions.clear()` 再 `closeQueue` / `unregister`；`hasRuntime` 只看 `sessions` 里是否还有该会话。
- **只有 `Session.NotFoundError` 才删记录**：其他读取错误保留记录，避免误删仍然有效的数据；restore 顶层错误重新抛出并清理半初始化 runtime。

### 工程约束

- **不为运行时不存在的路径加防御**：只在真实生命周期窗口加检查；不为假想竞态增加 abort、回滚、超时或额外状态。
- **测试不得生造运行时不会发生的 bug**：测试只覆盖真实调用路径，不通过直接调用已注销的闭包、保留已销毁状态来构造挂起。
- **cleanup 期间的命令检查是真实需求**：cleanup 先置 `draining`，再等 in-flight handler；命令注册可能要到 cleanup 返回后才销毁，所以 command 入口必须检查 `warm.draining` / `bus.get`。

### 放弃的替代方案

- **跨进程 ownership：owner / socket / epoch / claim**：同一 data dir 只有一个 server，没有并行 reload；这套机制是在补偿不存在的场景。
- **per-warm bus / per-location bus**：bus 粒度和队列归属会被 move、共享模块、旧新实例重叠搅在一起；最终用 per-warm pending + per-warm idle。
- **全局 `incoming` + hold + route**：hold 是全局的，会阻塞其他实例；而且 route 会把已排队的 hold 清掉。
- **`WarmSession` 拥有队列 / `WarmPlugin.queues`**：`session.moved` 时 source 和 target 各有一份，归属权和顺序都不清。
- **事件溯源 / replay / reducer / Step 中间架构**：当前只需要 FIFO + handler，不引入第二份真相。
- **TTL 自动间隔、provider/model 级配置、CLI 控制**：MVP 范围外。
- **事件 id 去重、背压、事件日志/统计文件**：目前 id 只用于日志；没有实际需要。
- **两个 server 共享 data dir 的双 ping**：上游职责，明确不支持。

## 明确不做

范围外的方案及原因集中在「关键决策 / 放弃的替代方案」。这里只补充：

- synthetic 消息提示（会改变上下文前缀）。
- 持久化 stop reason。
- 长循环、全局调度器。
- 自定义日志文件、统计字段存储。

旧实现的 1700 行不是这次设计的基础；这次只保留“缓存锚点 + WarmBus + per-session 队列 + 命名 handler”。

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

### 仍未验证

- 真正的 provider 错误（非用户中断）的 `step.failed` 形态
- 归档状态下直接 `session.generate`（不经 command）的行为
- 多次 compaction、`native` 形式、自动 compaction
- 两个 server 共享 data dir 时的双 ping（明确不支持）
- 命中率 miss 的更多样本

探针源码不保留；下一次需要时按当时的问题重新实现。

## 待研究

- **命中率判据**：已改为 ping 自身 `cache.read / (input + read + write) < minHitRate`，默认 `0.8`；不再依赖上一发 anchor。阈值仍需更多缓存块粒度、部分失效和成本样本校准。
- **失败/中断后的 timer 恢复**：已定；见过 `Step.Streamed` 的失败不改变保温状态；首 token 前的失败按现有锚点重新评估，锚点仍存活就重排，否则停止。
- **适配器接入顺序**：已定用 `session.step.started/streamed/ended/failed` 做请求生命周期；`Step.Started` 提供 dispatch 时间，`Step.Streamed` 标记请求结束，`Step.Ended/Failed` 提供 usage。`context` hook 已移除。
- **reload**：已实现「新旧实例交接」。`opencode reload` 的 location 重建路径在被执行中的 step / shell 拖住时，新旧实例会重叠；新实例通过进程内实例目录接管旧实例。改配置 / 插件文件走 `Plugin.activate`，严格串行。
- **删除/归档清理**：事件形态已验证；懒清理 vs 事件即时清理仍待定。
- 真正的 provider 错误（非中断）、归档状态下直接 generate、`native` / 自动 compaction：还没验证。
- 存储版本字段暂不引入；锚点清理已按 compaction 下界处理。

## 验收标准

- `/keep-warm` 后按 `时间锚点 + 间隔` 排期；开启时已过期则 Stopped，不发 ping。
- ping 成功会续上 ping 锚点；零命中或自命中率不足会停止，且不再发 ping。
- compaction 后停止，等下一条真实请求。
- 重启后从会话事实重新评估；tombstone 能在缓存仍存活时恢复。
- `/stop-warm` 保留 tombstone；归档等于 Off；删除会清理。
- 请求完成由 `Step.Streamed` 标记：立刻确立锚点、清 `stopped`、排下一发并切标题；`Step.Ended` 只提供 usage。
- `requestStreaming` 时 timer 到期直接丢弃，由 step 结束事件重新排；tool 相位不特殊处理。
- `Step.Streamed` 后请求即视为完成，不依赖 usage；首 token 前失败不建立新锚点。
- ping 命中率使用 ping 自身 usage；结果是否有效按 `event.at` 与 `lastRequestAt` 的先后判断，不再依赖上一发 anchor。
- 只处理顶层会话。
- 同一会话的事件按 FIFO 串行处理；操作事件内的 I/O 属于该操作；ping 的 `generate` 不占队列，由 warm 的在途工作集合跟踪，drain 时等它落地；不同会话互不阻塞。
- 命令等待 intent handler 完成：校验失败回传给命令，成功时 timer 已排好；会话关闭后，已在队列里的 intent 事件仍会执行并结算 `reply`。
- 命令关闭和归档都走 `deactivate` + `closeSession`；旧 ping 结果带状态版本，重排后不会污染新状态。
- `step.started` 不刷新锚点；`step.streamed` 确定锚点与排期；首 token 前的 `step.failed` 只重新评估，不建立新锚点。
- 新实例 setup 时接管同 directory 的旧实例；旧实例 drain 完队列和在途 ping 后才被关闭；交接期间的旧实例写由新实例 reconcile。
- 交接期间到期的 ping 由新实例在 restore 后补发，不漏保温；普通 restart 也使用 5s grace。
- 命令在订阅之前注册，handoff 期间保持可见；调用由 `Plugin.awaitActivation` 保证在 restore 之后执行。
