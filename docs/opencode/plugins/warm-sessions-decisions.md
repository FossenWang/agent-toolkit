# warm-sessions 决策记录

> 主文档见 [warm-sessions.md](warm-sessions.md)。

## 关键决策

记录设计过程中真正影响实现的选择，以及放弃过的替代方案，避免以后重复讨论。

**决策原则：为运行时真实情况服务。** 这个插件有明确的运行时意义，按真实会话的请求节奏、缓存命中和成本做取舍。所有决策优先回答“运行时会不会发生、发生多频繁、代价多大”，用会话数据、日志和上游行为作依据：能证明会发生的才防，不能证明的极端假设不预置防御，防御成本必须与运行时收益相称。下面每条决策都按这条原则评估。

### 保温语义

- **保温对象是缓存，不是成功请求**：`Step.Started.started`（dispatch）即视为有效锚点，不要求 usage；失败请求可能补发 `Step.Started + Step.Failed`，配对事件很快到达，`Step.Failed` 会立即清除这次乐观锚点。`Step.Streamed` 作为请求体结束的确认。恢复时从 `session.context` 倒序找最近有效请求和最近确认锚点：有 usage 或成功完成（成功请求无 usage 也有效）的是确认锚点，失败且无 usage 的跳过；乐观锚点失败后回退到确认锚点。
- **失败按是否见过 `Streamed` 分流**：见过就是请求已完成后的 tool 相位失败，不改变保温状态；没见过就清除本次 `Step.Started` 的乐观锚点，回退到最近确认的 `requestAnchorAt` 重新评估，没有确认锚点则按 `no_request` 停止。
- **只处理顶层会话，默认关闭，`/keep-warm` 显式开启，可选 `warmOnCreate` 自动开启新会话**：避免子会话和批量成本，用户显式付费。
- **新会话自动开启直接写现有 `enabled:true`**：`warmOnCreate`（默认 `false`）在 `session.created` 对顶层、同 location、创建时模型 `allow:true` 且 `warmOnCreate:true` 的新会话写 `{enabled:true}` 并走现有 `activateSession`；无请求锚点自然停在 Stopped，首条真实请求由现有 `Step.*` 路径恢复，重启前未请求也由 enabled 记录恢复。不新增候选字段、内存集合或时间 cutoff；已开启会话的 `/stop-warm`、归档仍写 `{enabled:false}`，不会因自动开启而复活。放弃：持久化候选标记、内存候选 Set、全局 cutoff、把所有无记录会话当候选。
- **请求锚点运行时记录模型，ping 证据同时持久化模型**：请求锚点从 `session.context` 重建，取最后一条有效真实请求并校验其模型；不持久化请求锚点或 usage 明细。ping 不写会话历史，持久化 `pingAnchorAt` 时必须同时保存 `pingModel`（完整 `ModelRef`），用于模型一致性校验、按模型窗口判断过期和 tombstone 清理。
- **ping 命中率用 ping 自身 usage**：避免用上一发 anchor 做分母造成 stale；`minHitRate=0.8` 已用日志 `ping_result` 样本校准：413 条 deepseek 样本中 401 次命中最低 0.9145、12 次 miss 最高 0.0221，没有 0.1–0.9 之间的部分命中样本；0.8 两侧余量充足，保留默认值。
- **容忍 1 次连续 `cache_miss`**：实测 provider 会在正常 TTL 之外偶发提前回收缓存（DeepSeek 约 35–40 分钟边界，偶发更早；命中跨 30 分钟可续期）；单次 miss 不能说明保温策略失效。且 miss 的那发 ping 已把完整前缀写回缓存，直接停暖等于丢掉刚重建的缓存。因此首次 miss 把该 ping 的 `at` 当新锚点继续排期，连续第 2 次 miss 才停；中间命中、真实请求或丢弃证据时清零计数。不为单次 miss 调整 interval，也不静默重发额外冷请求。
- **Streamed 后的失败不需要 usage 也是证据**：响应体已经结束，前缀已被处理；Ended/Failed 的 usage 只用于观测，不参与排期。
- **compaction 后直接停止，不靠 ping 证明前缀**：compaction 后 ping 仍可能命中旧缓存，数值会误导。
- **只订阅 `session.compaction.started`，忽略后台 precompute**：precompute 不替换当前前缀，不应停止保温。

### 事件与队列

- **移除 session hooks，请求生命周期用 `Step.*`**：context hook 的 message 转换是 O(history)，step 事件已经足够；`Step.Started.started` 作为 dispatch 时间和有效锚点，失败时由 `Step.Failed` 清除。
- **`Step.Streamed` 作为请求体结束，tool 相位不单独建模**：长工具 / question 期间要允许 ping；状态只保留 `requestStreaming`。
- **pre-token 窗口接受为已知边界**：`dispatch → Step.Started` 之间不额外建模；`Step.Started` 到达后立即成为有效锚点，若请求失败由随后到达的 `Step.Failed` 立即清除。timer 到期仍照常 ping，作为保住旧前缀缓存的保险，避免请求失败时旧链到期、后续全冷。
- **去掉全局入口层 `incoming` / `route` / `busy` / hold**：全局 hold 会卡住旧实例和其他 location，导致 off 丢失和跨实例干扰。
- **每个插件实例直接持有队列状态，`WarmSession` 不引用队列**：队列按 session 串行化本实例的事件；`session.moved` 时源实例和目标实例各自处理，不转移队列，也不需要全局 `warms` 注册表。
- **`WarmRuntime` 用 `Context.Service` 注入实例依赖**：业务函数通过 R 类型声明 `WarmRuntime`，在 `setup` 边界一次 provide；命令 executor 由 OpenCode 在 setup Effect 之外调用，`activateFlow` 内创建 `executeIntent` 闭包，命令执行时用 `Effect.provideService` 补 `WarmRuntime`。避免用 `provideContext` 替换整个 Context。
- **纯查询用实例方法，不包 Effect**：`queueOf` / `sameLocation` / `ownsSession` / `contextOf` 只读实例状态，直接做成 `WarmPlugin` 方法；不要为了省一个 `warm` 参数把它们变成 `WarmEffect`，Effect 值比函数参数重。
- **`warm.ensureQueue` 显式调用，`warm.emit` 不建队列**：队列创建是策略，不藏在入口；外部事实由适配器准入后再 `warm.emit`，内部事件与生命周期事件直接通过 `warm.emit` 投递。调用点是 `createSession`、命令发 intent 前、`archived/deleted/moved` 适配器。`draining` 后拒绝新建队列，只允许复用尚未回收的队列。
- **实例的 `pending` 承担 setup 缓冲**：setup 期间没有 runtime，事件先入 pending，restore 后 `warm.flushPending`；不需要全局 hold，setup 不等事件。
- **不引入队列 `closing` 状态**：关闭会话只撤销所有权，不再从队列侧丢弃内部事件；外部事实在适配器准入处停止。同一实例内同一 session 仍只保留一条 FIFO；off→enable 不会拆成两个消费者。
- **关闭后已入队事件要处理完**：timer / ping / intent 和在关闭前已经入队的事实继续按 FIFO 执行；worker 等队列空、在途 ping 结束且没有 runtime 后才删除队列。
- **命令先注册、再订阅**：handoff 期间命令列表不断档；调用由 `Plugin.awaitActivation` 保证在 restore 之后执行。
- **intent 用 `reply` Deferred 结果通道，命令只发事件**：涉及保温运行时的操作走同一条队列，命令侧不直接改状态。`/archive-warm` / `/unarchive-warm` 不碰运行时，只校验并调用 `session.update({ archived })`，直接执行、不入队列，清理交给事件 handler。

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

### 配置来源

- **配置放插件 options，不读模型列表**：全局默认值和 `providerID/modelID` 级覆盖都在 `ctx.options` 里；`restore` 时模型列表可能尚未加载完成，从模型目录读配置会把启动时序带进保温判定。模型目录只提供运行时信息，不作为配置来源。
- **`interval` 必须显式配置，不支持 `auto`**：当前模型目录没有可用的 `cache.ttl`，`auto` 实际总是回退 4 分钟；默认 interval 明确为 8 分钟、duration 为 180 分钟，避免隐式推导。配置非法直接让插件加载失败，不静默退回默认值。

### 写入与持久化

- **用户意图和终态在 handler 内直接 `yield*`**：`enabled`、归档、删除等必须完成，失败要回给命令。
- **派生写也在 handler 内 `yield*`**：ping 锚点和标题由当前 handler 写完再继续；失败只记日志，不影响后续状态迁移。
- **每会话队列就是唯一序列化点**：所有写按事件 FIFO 执行，终端写自然排在前面的派生写之后，不需要额外写链。
- **关闭 session 直接删除**：handler 已完成自己的写，`closeSession` 只清 timer、从 `sessions` 删除；队列继续处理已入队事件和在途 ping。
- **takeover / cleanup 等 in-flight handler 和在途 ping**：用 `drain`（队列 + `SessionQueue.ping`）；cleanup 不设超时，不额外维护写屏障。
- **enable 写盘期间 cleanup 按成功结算**：写盘完成后不再创建 runtime；命令入口在 `draining` 时直接失败。
- **外部事实在适配器入口拒绝未接管会话**：不靠队列 `closing` 丢事件，队列函数不判断 `sessions` 所有权；`warm.emit` 仍不检查 drain 状态，drain 完成后没有可写队列，晚到事件自然丢弃。会话是否还活着只看 `sessions` 里是否还是同一个对象。
- **命令在 drain 开始时 dispose transform**：cleanup 窗口内不再有新命令；已开始执行的命令由 drain 等待并结算。
- **标题按期望值同步**：mark 由 `enabled` + `stopped` 推导；状态迁移外，`session.renamed` 也触发一次比较式同步，标记未变时靠 `appliedMark` 零 I/O。未命名 / fallback 阶段不写，等 rename 事件补标记。
- **未管理会话直接清理标题残留**：fork 子会话、取消归档会话和 restore 发现的归档会话剥离前导标记；`session.forked` / `session.unarchived` 在适配器直接处理，不进队列。取消归档同时修正残留的 `enabled:true`，保持 Off 语义。
- **临时在插件里提供归档命令**：Desktop/Web/TUI 的 Hide 不产生 `session.archived`，所以插件临时注册 `/archive-warm` 和 `/unarchive-warm`（避开内置 `session.archive`）。命令只做校验并直接调用 `session.update({ archived })`，不入会话队列；后续清理复用现有 `session.archived` / `session.unarchived` 事件 handler，不重复实现；归档失败时保持原状，取消归档保持 Off，不自动恢复。
- **关闭不按时间删锚点**：`/stop-warm` / 归档只写 `{enabled:false, pingAnchorAt, pingModel}`；是否还能复用由 enable 时的当前窗口判定，不在关闭时丢证据。
- **enable 直接写 enabled:true 再交给 resume**：证据过期、无锚点或超窗时命令成功并进入 Stopped（💤），等下一条真实请求恢复；只有归档和模型不允许才让命令失败。不在命令里用 `evaluateWarmth` 预判拒绝，避免同一事实在命令和恢复两条路径给出不同结果。
- **持久化存 `enabled` + ping 证据（`pingAnchorAt` + `pingModel`）**：不存当前会话 model、usage 明细、停止原因或版本字段；派生写失败只记日志。没有 `pingModel` 等价于没有 `pingAnchorAt`，旧记录在启动时丢弃/清理，不按最大 interval 猜测。
- **disabled tombstone 只在启动扫描按缓存过期清理**：无 ping 证据（含缺 `pingModel`）或 `now >= pingAnchorAt + resolveWindow(pingModel).intervalMs` 直接删除；未过期就保留。清理不读 session/context，不比较当前模型或 `model-switched`，不引入字段、常驻定时器或周期扫描。
- **模型切换事件不立即销毁证据**：`session.model.selected` 只刷新运行时 `settings` 窗口；实测切到别的模型再切回且中间无真实请求时，原模型缓存仍有效。下一次 `onTimerFired` 用最新 `info.model` 对照证据模型，模型不一致才停止、丢弃锚点并持久化；这样只有发 ping 时的模型判断才决定证据是否有效。
- **请求锚点用实际请求模型**：`Step.Started` payload 自带实际 `model`；请求的 `allow` 判断和锚点归属都用它，不用当前选择模型。选择事件只决定下一次 ping 的目标模型（由 timer 的 `session.get` 读取）。
- **请求准入只在 `Step.Started` 判 `allow`**：同一次请求的模型在结束时不变，`Step.Streamed` 只确认和排期，不重复判 `allow`；restore 到不允许模型时不加载进行中请求锚点，避免重启后错过 `Step.Started` 的情况下被 `Step.Streamed` 激活。
- **会话先于 warm 退出**：drain 先 `warm.sessions.clear()` 再 `unregister`；`hasRuntime` 只看 `sessions` 里是否还有该会话，队列按空 + 无 runtime 自行删除。
- **只有 `Session.NotFoundError` 才删记录**：其他读取错误保留记录，避免误删仍然有效的数据；restore 顶层错误重新抛出并清理半初始化 runtime。

### 工程约束

- **不为运行时不存在的路径加防御**：只在真实生命周期窗口加检查；不为假想竞态增加 abort、回滚、超时或额外状态。
- **测试不得生造运行时不会发生的 bug**：测试只覆盖真实调用路径，不通过直接调用已注销的闭包、保留已销毁状态来构造挂起。
- **cleanup 期间的命令检查是真实需求**：cleanup 先置 `warm.draining`，再等 in-flight handler；命令注册可能要到 cleanup 返回后才销毁，所以 command 入口必须检查 `warm.draining`。

### 放弃的替代方案

- **跨进程 ownership：owner / socket / epoch / claim**：同一 data dir 只有一个 server，没有并行 reload；这套机制是在补偿不存在的场景。
- **全局 `WarmBus` + `warms` Map + 事件 `warmId`**：实例身份已经由 `WarmRuntime` 和函数调用边界确定，再在事件里重复路由会让 handler 依赖全局注册表；改为实例直接持有队列，事件只带 `sessionId`。
- **为单个实例依赖引入 `Layer`**：每个 setup 只提供一个具体 `WarmRuntime`，没有多层依赖图；`Effect.provideService` 足够，`Layer` 的 memo map 和 scope 只会增加装配成本。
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

旧实现的 1700 行不是这次设计的基础；这次只保留“缓存锚点 + 实例级队列 + per-session 队列 + WarmRuntime 注入 + 命名 handler”。
