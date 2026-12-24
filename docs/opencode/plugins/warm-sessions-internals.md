# warm-sessions 实现细节

> 主文档见 [warm-sessions.md](warm-sessions.md)。

## 架构：实例队列 + Effect

```text
生产者（事件订阅 / timer / ping / command）
  → command: emitIntent(emit, payload)     // 命令侧：塞入 reply Deferred，返回可等待的结果
  → 外部事实: 适配器准入 → warm.emit(draft) // 只接收已接管会话；setup 缓冲期例外
  → 内部事件 / 生命周期: warm.emit(draft)   // 返回 Effect，补齐 at / id
  → pending !== undefined ? pending : SessionQueue
  → 每会话 worker fiber：Queue.take → handlers[event.type](event)
```

- 插件是 Effect 原生实现：`setup(ctx)` 返回 `Effect<void, never, Scope>`，命令注册、事件订阅与交接监听 fork 在插件 scope 上，scope 关闭即卸载；timer 用 `Effect.forkDetach`，靠 `clearTimer` / `drain` 显式中断。
- `WarmRuntime` 是 `Context.Service`，插件实例在 setup 边界注入；handler、worker、timer、ping 和订阅 fiber 从 context 获取同一个实例，不再逐层传 `warm` 参数。
- setup 期间事件进入实例的 `pending`，restore 后 `warm.flushPending` 一次性入队。
- 每个插件实例直接持有 `queues`；队列按 `sessionId` 维护，同一实例内同一 session 只有一个 worker。`WarmSession` 不引用队列，不同实例的队列不共享。
- 队列创建是显式的：`createSession`、命令发 intent 前、生命周期事件适配器调用 `warm.ensureQueue`；`warm.ensureQueue` 不看 `sessions`，没有 WarmSession 也能建队列、收事件。实例 `draining` 后已存在的队列仍可复用，但不允许再新建队列。
- 外部事实在适配器 `dispatchBusEvent` 里准入：只放行本实例已接管的会话，或 setup 缓冲期；生命周期事件直接 `warm.ensureQueue` + `warm.emit`，没有 runtime 也能处理。队列函数只负责投递和串行化，不判断会话是否该收事实。
- 命令用 `emitIntent` 把 `reply: Deferred` 塞进 `intent.enable` / `intent.disable` payload，再等待 handler 结算。
- 请求开始/结束不来自 hook：`step.started` 由 `session.step.started` 生成（`at` 用 payload 的 dispatch 时间，`model` 透传实际请求模型），`step.streamed` 由 `session.step.streamed` 生成；`step.ended` / `step.failed` 来自 `session.step.ended` / `session.step.failed`。
- 插件不再注册任何 session hook：请求、compaction、生命周期全部来自事件订阅；command 只发 intent，timer / ping 只发内部事件。
- 会话关闭只撤销所有权：`closeSession` 清 timer、从 `sessions` 删除，不关闭队列；外部事实从此不再入队，已入队事件和内部事件继续由 worker 处理完。
- worker 在 draining 下持续消费，直到队列为空且本队列没有在途 ping 才关闭并退出；正常模式下队列为空且没有 runtime 时退出。`Queue.take` 只在队列正常 end 时退出，fiber 被中断会继续向上抛。

### 术语

| 项 | 含义 |
| --- | --- |
| `WarmRuntime` | `Context.Service`，当前插件实例的依赖；R 类型为 `WarmRuntime` |
| `WarmPlugin.queues` | 实例持有的 `sessionID -> SessionQueue`；队列生命周期独立于 `WarmSession` |
| `WarmPlugin.pending` | setup 期间的事件缓冲，restore 后 `warm.flushPending` |
| `WarmPlugin.draining` | 实例级关闭标记，停止接收新命令/事件 |
| `queueScope` | 队列 worker 的宿主 scope |
| `EventScope` | `{ sessionId, at? }`，事件路由字段，可整体绑定 |
| `EventDraft` | `EventScope & payload`，`warm.emit` 的入参 |
| `Event` | `{ id, sessionId, at } & payload` |
| `SessionQueue` | 按 `sessionID` 的 FIFO：`events`（Effect `Queue<Event, Cause.Done>`）+ `worker` fiber + timer（fiber + 数字代际 ID）+ ping fiber / `pingId`；所有会话异步操作的宿主 |
| `WarmSession` | `state` + `settings` + `appliedMark`（上次成功写入的标题标记，仅内存）；会话存在与否只看 `sessions` 里是否还有同一个对象 |
| `warm.bind(scope)` | 绑定路由字段（`sessionId` / 可选 `at`），返回 `(payload) => WarmEffect<void>`；`at` 缺省由 `warm.emit` 补 `Date.now()` |
| `emitIntent` | 命令侧：给 `intent.*` payload 塞入 `reply` Deferred，返回可等待的 Effect |
| `Handler<E>` | 事件 handler 类型：`(event: E) => Effect<void, unknown, WarmRuntime>` |
| `reply` | 仅 intent payload：`Deferred<void, unknown>`，handler 结束时以成功或失败结算命令 |
| handler | 只接收 `event`，通过 `yield* WarmRuntime` / `warm.contextOf(event)` 解析当前实例和会话 |

### 事件契约

```ts
type Event = {
  id: string        // `${type}:${sessionId}:${at}`
  sessionId: string
  at: number        // 事实发生的时刻；payload 有就用，否则 Date.now()
} & EventPayload
```

业务事件：

```text
intent.enable / intent.disable                     // 操作：payload 带 reply Deferred
session.created                                     // session.created：warmOnCreate 自动开启新会话
session.archived / session.deleted / session.moved // 生命周期：操作
title.changed      // session.renamed 适配器 -> 强制标题同步（仅已管理会话）
model.changed      // session.model.selected 适配器 -> 只刷新运行时窗口（仅已管理会话，payload 带新模型）
step.started                                       // Step.Started：dispatch / assistant step 开始
step.streamed                                      // Step.Streamed：响应体结束，tool 仍在跑
step.ended                                         // Step.Ended：step 结束，带 usage
step.failed                                        // Step.Failed：step 失败，可能带 usage
compaction.started                                 // session.compaction.started
timer.fired
ping.succeeded / ping.failed
```

`timer.fired` / `ping.*` 的 payload 携带数字代际 ID（`timerId` / `pingId`）；handler 与 `SessionQueue.timer.id` / `SessionQueue.pingId` 比较判断结果是否过期。

- 队列显式创建：`createSession`、命令发 intent 前、生命周期事件适配器调用 `warm.ensureQueue`。
- 外部事实由适配器准入：本实例已接管该会话，或处于 setup 缓冲期，才写入队列；没有 runtime 的会话不再接收新的外部事实。
- 生命周期事件也进入会话队列，由 handler 统一处理，不再直接调用适配器函数；它们先 `warm.ensureQueue`，没有 runtime 也能执行。
- `session.renamed` 只对 `warm.sessions` 已存在的会话投递 `title.changed`，不创建队列。
- `session.forked` / `session.unarchived` 在适配器直接处理，不进 `pending`、不进队列、不新增内部事件：目标会话不在 `warm.sessions` 时剥离标题残留；未归档还会在存储为 `enabled:true` 时补写 disabled tombstone。
- `warm.emit` 负责补齐 `at` 和 `id`，id 只用于日志和排障，不做去重。
- `session.created` 与其它生命周期事件同路：适配器 `warm.ensureQueue` 后入队；handler `onSessionCreated` 在 `warmOnCreate` 开启时校验顶层、同 location、未归档、创建时模型 `allow` 与 `warmOnCreate`（全局或模型级覆盖），写 `{enabled:true}` 并 `activateSession`（无锚点 → Stopped）。
- setup 期间 `warm.emit` 写入实例的 `pending`；`warm.flushPending` 之后才进入队列。
- 会话关闭后，已经入队的内部事件（timer / ping / intent）和已排队事实继续处理；只有之后到达的外部事实在适配器入口被拒绝。

### Handler

```ts
type HandlerTable = {
  [K in EventType]: Handler<EventOf<K>>
}
```

- handler 签名只接收 `event`，内部是 `Effect.gen`，I/O 用 `yield*`；
- 队列在进入 handler 之前不做实例 / session 检查，所有已入队事件都交给 handler；
- 事实 handler 用 `warm.contextOf(event)` 解析，拿不到就 no-op；生命周期 handler 直接 `yield* WarmRuntime`；
- `intent.enable` / `intent.disable` 的 handler 用 `Deferred.complete(event.reply, runIntentX(event))` 结算：成功完成命令的 Deferred，失败写入同一个 Deferred；命令侧用 `emitIntent` 造同一条结果通道；
- 每条事件在 worker 里单独 `Effect.catchCause`，失败只记 `handler_failed` 日志，不打断后续。

### Effect 依赖注入

`WarmRuntime` 使用 Effect 4 的 `Context.Service` 定义：

```ts
export class WarmRuntime extends Context.Service<WarmRuntime, WarmPlugin>()(
  "agent-toolkit/warm-sessions/WarmRuntime",
) {}

type WarmEffect<A, E = never> = Effect.Effect<A, E, WarmRuntime>
```

- 业务函数不再接收 `warm: WarmPlugin`，而是在 Effect 内 `const warm = yield* WarmRuntime`；R 类型明确记录依赖，漏提供会在类型检查时失败。
- `setup` 创建实例后，用 `Effect.provideService(WarmRuntime, warm)` 包住 activation。worker、订阅、timer、ping 和交接监听都是从已注入的 fiber fork 出来，自动继承 context。
- 命令 executor 由 OpenCode 在 setup Effect 之外调用；`activateFlow` 内创建 `executeIntent` 闭包，命令执行时用 `Effect.provideService` 补 `WarmRuntime`。纯查询用 `WarmPlugin` 的同步方法，不包成 Effect。
- 这里不需要 `Layer`：每个 setup 只构造一个具体实例，没有多层装配或共享依赖图；`Layer.succeed` 也能提供同一个值，但会额外引入 memo map 和 layer scope，收益不足。
- 队列状态随实例创建，因此事件不需要 `warmId`；实例注册表仍保留在模块级，只负责新旧实例交接，不参与事件路由。

### 日志

- 事件名保持不变：`ping`、`stop`、`schedule`、`enable`、`disable`、`takeover`、`drain_done`、`handler_failed` 等；
- 日志用 `Effect.logInfo(event, fields)` / `Effect.logDebug(event, fields)`：事件名是 message，细节放在字段里，便于在 `opencode.log` 中按字段 grep；不再把数组当 message；
- 所有日志带 `plugin: "warm-sessions"` annotation，handler 内再加 `sessionID`；
- 逐事件日志用 `logDebug`，`Info` 保留 enable / off / stop / 交接 / 错误；ping 用 Info。
- `ping`：开始时记 `providerID` / `modelID` / `intervalMs` / `durationMs` / `intervalSource` / `requestAnchorAt` / `pingAnchorAt` / `lastRequestAt` / `sinceLastRequestMs`。
- `ping_result` / `ping_failed`：带同样的 model 字段，以及 `input` / `output` / `reasoning` / `cacheRead` / `cacheWrite` / `total` / `hitRate` / `minHitRate` / `result` / `durationMs`；成功时带 `nextAt`。锚点已旧时记 `ping_stale`。`durationMs` 在 ping 完成/失败时计算并随事件携带，不包含 handler 队列等待时间。
- `ping_skipped`：`reason` 为 `timer_stale` / `streaming` / `in_flight` / `location_changed`。
- `stop`：带 `reason`、`requestAnchorAt`、`pingAnchorAt`。
- 真实请求的命中率不另记日志：直接读会话消息里的 assistant tokens。
- ping、enable 用 `Effect.withSpan` 包裹。

### 持久化边界

| 类别 | 例子 | 方式 |
| --- | --- | --- |
| 用户意图 / 终态 | `enabled`、删除、归档 | 在 handler 里 `yield*` 写透；失败回给命令 |
| 派生证据 | ping 的 `pingAnchorAt` + `pingModel`、标题 | 在同一个 handler 里 `yield*`；失败只记日志 |

`intent.enable` handler 先用 `session.context` 与 tombstone 的 ping 证据（`pingAnchorAt` + `pingModel`，`pingModel` 必须匹配当前模型）取锚点；模型允许就写 `enabled:true` 并创建 runtime，证据过期、无锚点或模型不匹配由 `resume` 留在 Stopped，命令不失败。ping 产生的锚点与模型在对应 handler 内写完再继续排期。所有写都由每会话队列串行化，不再有独立的写链。

命令驱动的写透失败会回传给命令，不静默成功：`intent.enable` 写盘失败、`intent.disable` 的读取或落盘失败都会让 `/stop-warm` 报错，运行时保持原状。归档、删除这类事实驱动路径仍只记日志，因为运行时必须继续收尾。

### RPC

- `activateFlow` 内注册 `WarmRpc`（`rpc.ts`），注册句柄存 `warm.rpc`；RPC 随插件 scope 一起释放。
- `snapshot` 由运行时状态 + `session.get` 的模型 + Off 会话的 tombstone 拼出；`nextPingAt` 取 `SessionQueue.timer.at`；`stopReason` / `lastPing` / `hitRate` 是 `SessionState` 的仅内存字段。`hitRate` 在 restore/enable 时从 context 初始化，之后由 `step.ended` 的 usage 增量更新，compaction 时清空；`status` 和 `changed` 只读这份内存状态，不读 context。`requests` 由 snapshot 现读 `session.context` 计算，每条有效 assistant 请求带 `messages[n]` 下标、id、时间、tokens 与命中率；只在面板拉取 snapshot 时发生。
- `enable` / `disable` 直接复用 `runIntent`；handler 把命令失败转成声明的 `failed` 错误。
- `changed` 在 `handleEvent` 的状态相关事件后统一推送，payload 是按钮所需的轻量状态（`sessionID` / `phase` / `hitRate`）；`session.unarchived` 在适配器直接清理后单独推送。事件 live-only，不重放。GUI 只在面板可见时拉完整 `snapshot`。

卸载时 `drain` 会等本实例队列剩余事件和在途 ping；drain 后队列为空且没有 runtime，晚到事件因无队列而丢弃。事实 handler 拿不到 session 就 no-op，命令入口在 `draining` 时直接失败。

### 会话与队列的生命周期

**会话对象存在 ⇔ 归本实例管理且 enabled。当前模型 `allow:false` 的会话也保留 dormant 运行时，以接收后续模型/请求事件。每个实例的 `queues` 按 `sessionID` 持有自己的队列；`WarmSession` 不引用队列。**

| 时机 | 动作 |
| --- | --- |
| 启动 scan 到 enabled | 读事实 → `createSession` → `warm.ensureQueue`；模型不允许时停在 Stopped |
| 切模型 | `model.changed` handler：只刷新运行时模型与窗口；下一次 timer 用最新 `session.get` 判断证据模型 |
| `/keep-warm` | `warm.ensureQueue` → `emitIntent` 投 `intent.enable` 并等待 → handler：校验模型 `allow` → 写盘 → `createSession` → `applyFacts` → `resume` |
| `/stop-warm` | `warm.ensureQueue` → `emitIntent` 投 `intent.disable` 并等待 → handler：落盘 → `deactivate` + `closeSession` |
| 新会话（`warmOnCreate`） | 适配器 `warm.ensureQueue` → handler：校验顶层、location、归档、创建时模型 `allow` → 写 `{enabled:true}` → `activateSession`（无锚点 → Stopped，不排期） |
| `/archive-warm` | 命令侧直接校验会话存在且未归档 → `session.update({ archived: true })`，不经过会话队列；后续清理由 `session.archived` 事件走 `onArchived` |
| `/unarchive-warm` | 命令侧直接校验会话存在且已归档 → `session.update({ archived: false })`，不经过会话队列；后续清理由 `session.unarchived` 适配器走 `handleUnarchived` |
| move | 各实例适配器 `warm.ensureQueue`；`session.moved` handler：非目标实例关闭自己的运行时，目标实例 `restoreSession` |
| `/stop-warm` | 命令 `warm.ensureQueue`；`intent.disable` handler：落盘（失败则命令失败、运行时保持原状）→ `deactivate` + `closeSession` |
| 归档 | 适配器 `warm.ensureQueue`；handler：落盘 → `deactivate` + `closeSession` |
| 删除 | 适配器 `warm.ensureQueue`；handler：删记录 → `closeSession` |
| 会话关闭 | `closeSession` 清 timer、从 `sessions` 删除，不再接收外部事实；队列继续处理已入队事件和在途 ping，空且无 runtime 后删除 |
| 插件卸载 | scope 关闭：dispose 命令、中断订阅，`drain` 显式中断 timer fiber、排空队列和在途工作，再注销；不设超时 |

事实读取失败就不创建；没有占位、没有 hydrate、没有重试。

enable 与 restore 各自读取会话事实并判断资格，再共用 `activateSession` 创建/复用会话、应用锚点、排期和更新标题。

### 每会话串行

- 每个实例内，每个 `sessionID` 一条 FIFO、一个 worker fiber；同一实例收到的同一 session 事件天然串行，不需要额外锁。worker 在 draining 下排空队列且没有在途 ping 后退出。
- 跨会话、跨实例在 `yield*` 处交错；`session.moved` 由源实例和目标实例各自处理，不转移队列。
- `warm.sessions.has(sessionId)` 表示当前实例负责这个会话的运行时；没有 runtime 的队列处理完当前事件后回收。
- 过期的 timer / ping 结果由数字代际 ID 丢弃：handler 比较 `queue.timer?.id` / `queue.pingId` 与事件携带的 `timerId` / `pingId`。正在执行的 ping 由 `SessionQueue.ping.pollUnsafe()` 判断；只允许一个 ping，有在途 ping 时 timer 触发直接跳过。timer 和 ping 的 fiber/身份都挂在 `SessionQueue` 上，`WarmSession` 不持有异步操作。
- 这不是事件溯源：不持久化事件日志，不支持 replay。

### 为什么队列挂在实例上

队列的本质是 per-session FIFO：同一会话的事件按 FIFO 串行处理，跨会话在 `yield*` 处交错。handler 可以等待存储和 session API；同一会话仍有单写通道，后续事件不会和当前 handler 重叠。队列状态直接挂在插件实例上，因为实例就是当前唯一的事件序列化边界。

- **切分**：生产者（事件订阅 / timer / ping / command）只产生事实与意图，不持有状态机；handler 做迁移，I/O 在 handler 内按操作需要执行。
- **故障隔离**：worker 对每条事件单独 `catchCause`；一条失败只记日志，后续事件和其他会话继续，异常不会回传给生产者。
- **统一投递**：所有事件走同一条入口，操作和事实共用会话队列，顺序由 FIFO 决定。
- **setup 缓冲**：`pending` 有值时 `warm.emit` 只写入其中；`warm.flushPending` 把它清为 `undefined` 后按顺序入队。没有全局入口队列，也没有 hold/busy。
- **结果通道**：只有 intent 事件的 payload 带 `reply` Deferred，由 handler 结算；队列本身不认识结果。

它不提供事务语义：handler 改到一半失败，留下的仍是半截状态；也不提供并发正确性，那由 `enabled` / `lastRequestAt` / `requestStreaming` / timer 与 ping 的 fiber 身份和会话存在性判断保证。

保留的前提是三条契约：`warm.emit` 零 I/O（只做内存入队）、不抛错、handler 短小；异常必须记录，不能静默吞掉。边界为功能服务；如果某天它开始逼着功能变形，再重新评估。

### 实例与 location

插件实例的身份是 `(进程, location)`。**设计前提：同一 data dir 只有一个 server 进程。**

- 进程之间不共享事件和 hook，只共享 storage；
- 同一 location 通常只有一个插件实例，但 reload 是否串行取决于路径：
  - **location 重建**（`opencode reload` → `location.reload`）：先 evict 旧 location，再并行重建。eviction 是引用计数式的，正在跑的 step / shell 会继续借用旧 location，旧插件实例要等它交还后才 cleanup；新实例已经建好，二者重叠。重叠时长等于剩余执行时间，可能远超 2 秒。
  - **插件 generation 重载**（配置 / 插件文件变更 → `Plugin.activate`）：先等旧 generation 的 scope 关闭，再加载新插件，严格串行。
  - 2026-12-10 在 v2.4.5 上复测，数据见「第三轮 findings」。
- 重叠期由「新旧实例交接」处理，不依赖 `location.shutdown`；没有新实例时旧实例正常运转到 cleanup。见下一节。
- ownership 不需要跨实例协商。`warm.sessions` 里有这个会话，就等于本实例在负责它（enabled 的会话才保留，off / archived 会关闭）。

location 身份是 `directory + workspaceID`，统一由 `warm.sameLocation` 比较。它只用在 restore、timer 的 location 变化和 move 目标匹配；命令入口信任 OpenCode 的 location 路由。

`session.moved` 会投给所有实例，但每个实例只处理自己的队列和运行时：新 location 不匹配时关闭自己的会话，匹配时读取存储并恢复。队列不随 move 转移，也不跨实例共享；源实例和目标实例之间没有额外的所有权协商。

多进程共享 data dir 不由插件处理，那是 OpenCode 的职责。两个 server 同时运行可能出现双 ping，这是明确放弃的支持范围；不为一个上游没有实现的假设增加插件复杂度。

`session.get` 失败只在明确的 `Session.NotFoundError` 时删除记录；其他错误保留，避免把一条仍然有效的记录删掉。

timer / ping 的过期判断只服务本实例：timer 用 `queue.timer?.id === event.timerId` 比较；ping 用 `SessionQueue.ping` fiber 判断是否在跑，用 `queue.pingId === event.pingId` 判断结果是否有效。ping 结果按锚点判断：`event.at < lastRequestAt` 说明真实请求在 ping 之后才 dispatch，结果作废，只按新锚点补排一次；否则正常结算。stop / off / archive / compaction / 模型不匹配 / stale ping 和本次成功结算会清 `queue.pingId`，fiber 保留给 worker 判断是否结束。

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
2. 启动事件订阅，setup 期间 `warm.emit` 只写入 `pending`；
3. 登记实例，拿 `seq`，并 fork 一个等待 `stop` 的 fiber；
4. 对同 directory、更旧的实例 `Deferred.succeed(record.stop)`，等 `record.done`，总上限 1s；
5. `restore`：创建 `WarmSession` 和队列，使用 5s grace；
6. `warm.flushPending`：把 `pending` 清为 `undefined`，其中的事件按顺序入队。

setup 完全不等事件；`warm.flushPending` 之后返回。

### 旧实例接管

旧实例在登记时 fork 一个 fiber：`Deferred.await(stop)` → `drain` → `Deferred.succeed(done)`。`takeOverWarm` 用 `Effect.cached` 保证幂等，结果就是交接完成：

1. 置 `draining`；
2. 清掉所有 timer fiber；
3. `drain`：dispose 命令 → 中断订阅 → 清 timer → 等本实例 worker 排空队列和在途 ping → 清空 `sessions` → 注销；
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


## 持久化

使用 `ctx.storage`，布局 A：每个会话一个 key。

```text
session:<sessionID> -> {
  enabled: boolean
  pingAnchorAt?: number
  pingModel?: { providerID: string; id: string; variant?: string }
}
```

| 字段 | 含义 | 写入时机 |
| --- | --- | --- |
| `enabled` | 用户是否开启保温 | 开启 / 关闭 / 归档 |
| `pingAnchorAt` | 最后一次成功 ping 的时间锚点 | 每次 ping 成功 |
| `pingModel` | 该次 ping 的完整模型身份 `ModelRef` | 每次 ping 成功，与 `pingAnchorAt` 成对 |

说明：

- `enabled` 是显式字段，不靠 key 是否存在来推断。
- `/stop-warm` 保留 tombstone：`enabled:false`，ping 证据（`pingAnchorAt` + `pingModel`）保留。再次开启时可以复用最后一次 ping 锚点；如果缓存已冷、模型变更或缺少模型，锚点失效。
- `/stop-warm` 的读取或落盘失败会让命令失败，内存里的保温状态保持不变；不会出现“界面已关闭、重启后又恢复”的情况。
- 归档同样写 `enabled:false`；restore 发现已归档会话也会写 disabled 并剥离标题标记；取消归档不自动恢复保温，发现残留 `enabled:true` 时补写 disabled tombstone。
- `/archive-warm` 不经过会话队列，只校验并调用 `session.update({ archived: true })`，不重复做清理；归档失败时命令失败，保温状态保持原状，避免只停保温却没归档；后续停保温、去标记由 `session.archived` 事件复用 `onArchived`。`/unarchive-warm` 同样不经过队列，只调用 `session.update({ archived: false })`，后续由 `session.unarchived` 适配器复用 `handleUnarchived` 保持 Off 并清理残留；两个命令分别拒绝已归档 / 未归档状态，draining 时直接失败。
- 请求锚点不持久化，从 `session.context` 重建：取最后一条有效真实请求并记录其模型；它匹配当前模型才算有效；若它还在流式，再向前找同模型最近确认锚点。
- 不持久化当前会话 model、stop reason、窗口锚点、统计字段、事件日志。当前模型从 session / 选择事件读取；`pingModel` 只是缓存证据的归属模型，用于配置窗口查找、模型一致性校验和 tombstone 清理；模型身份统一为 `providerID/id/variant`（`variant` 缺省 `default`）。
- ping 证据校验：`pingModel` 必须与当前模型 `sameModel`。没有 `pingModel` 的旧记录等价于没有 ping 锚点：restore 时丢弃并写回清理后的快照；disabled 清理时直接删除 key。`model-switched` 时间戳不再作为缓存失效依据（实测切走再切回且无真实请求时 provider 缓存仍有效）。
- 启动时 `scan` 前缀 `session:`。disabled tombstone 清理只按缓存证据是否过期：
  - 无 ping 证据（包括缺 `pingModel`）直接删除；
  - 按 `resolveWindow(pingModel).intervalMs` 判断，`now >= pingAnchorAt + intervalMs` 直接删除，否则保留；不调用 session API，不比较当前模型或 `model-switched`。
- enabled 记录经 location 校验后恢复；ping 证据无效时写回清理后的快照，当前模型 `allow:false` 时创建 dormant 运行时并停在 Stopped。
- 会话删除时删除 key，并结束该会话的 timer；会话队列在空且无运行时后回收；归档按 Off 处理。

### 会话聚合状态

| 字段 | 含义 | 持久化 |
| --- | --- | --- |
| `enabled` | 用户意图 | 是 |
| `pingAnchorAt` | 最后一次成功 ping 的时间锚点 | 是 |
| `pingModel` | ping 锚点所属模型（完整 `ModelRef`） | 是 |
| `requestAnchorAt` | 最近一次确认的真实请求 dispatch 时间（`Streamed` / 已 streamed 的进行中请求 / 恢复确认锚点）；失败时作为回退锚点 | 否，从 context 重建 / 事件更新 |
| `requestAnchorModel` | 确认请求锚点所属模型 | 否 |
| `lastRequestAt` | 最近一次真实模型请求的 dispatch 时刻（`Step.Started` 写入）；进行中作为有效乐观锚点，失败时回退到 `requestAnchorAt` | 否 |
| `lastRequestModel` | 最近一次请求所属模型（`Step.Started` 写入） | 否 |
| `requestStreaming` | 响应体是否正在流式返回（`Step.Started` → `Step.Streamed`）；enable 从 context 未完成 assistant 推断；tool 相位不单独建模 | 否 |
| `stopped` | 是否已停止保温（停止原因只进日志） | 否，仅用于推导标题标记 |
| `appliedMark` | 上次成功写入的标题标记 | 否，仅内存 |

timer / ping 的过期判断不使用状态字段，直接比较事件携带的 fiber 与会话上的 `timer` / `ping`。

`WarmSession.settings` 只存在于运行时，包含当前选择模型的 `allow`、窗口和 `intervalSource`；不缓存 `session.model`。`model.changed` 只刷新 `settings`；`onTimerFired` 用 `session.get` 的最新 `info.model` 刷新 `settings` 并校验证据模型，发现证据属于其他模型时才停止、丢弃锚点并持久化，不拿旧模型证据给新模型发 ping。`Step.Started` 用 payload 的实际请求模型查 `resolveWindow` 判断 `allow` 并记录请求模型，不允许时清掉本次乐观请求时间；`Step.Streamed` 只确认锚点与排期，不再重复判断 `allow`（restore 为不允许模型时不加载进行中请求锚点）；`Step.Failed` 用回退请求模型的窗口重新评估。Step 事件不额外读 `session.get`。
