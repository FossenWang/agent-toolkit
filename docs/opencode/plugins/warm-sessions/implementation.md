# warm-sessions 实现设计

> 功能设计见 [design.md](design.md)；验证方法见 [verification-guide.md](verification-guide.md)。本文件保留实现边界与设计取舍；模块/文件职责与逐行实现以源码为准。

## 结构与依赖

- 插件是 Effect 原生实现，每个插件实例按 `(进程, location)` 隔离一份运行核心；scope 关闭即卸载，无长循环和全局调度器。
- `server/` 与 `gui/` 分目录，依赖单向无环；`server/` 内按基础层、运行核心、阶段行为、`session/` 领域分组。
- `events.ts` 只保留事件类型契约（插件内部事件与 OpenCode 原始事件类型分开声明）；`index.ts` 入口层负责 OpenCode 事件订阅与适配、直通动作及命令注册；`handlers.ts` 只注册内部事件 handler。
- `core` 不直接 import `handlers`，事件分发由 setup 注入，避免 `core → handlers → core` 循环。
- GUI 入口只加载轻量状态；面板、趋势等首次渲染时按需加载。
- 入口与文件职责见 `server/index.ts`、`server/core.ts`、`server/plugin.ts` 等源码。

## 两类事件

- **OpenCode 事件**：`index.ts` 订阅，`events.ts` 的 `BusEvent` 声明其公开部分；服务端插件只收到 Server 清单内事件与 `rpc.*` 事件，其余忽略。它们作为外部事实进入插件，需要时被翻译成内部事件。
- **插件内部事件**：`WarmCore.emit` 产生、在 setup 缓冲或会话 FIFO 队列中流动、由 `handlers.ts` 分派；不对外订阅或发布。
- `index.ts` 是两者边界：直通动作（`session.created` / `forked` / `unarchived` / `first-token`）直接处理，其余翻译成内部事件后按准入规则入队。

## 事件与队列

- 命令 intent、外部事实、内部事件统一进 setup 缓冲或每会话 FIFO 队列，由每个会话的 worker 顺序处理。
- 投递是纯内存操作（补齐 `at`、`id`）；setup 期间入缓冲，restore 后一次性入队。
- 按所有权准入：已关闭实例拒绝新队列；队列与在途 ping 跑完后才回收。生命周期事件先按需建队列，普通事实只在 setup 缓冲期或已接管会话时入队。
- `session.step.first-token` 走直通动作，不进队列：只对内存候选会话检查历史，满足 `warmOnFirstOutput` 时触发一次 `/keep-warm` intent。候选由 `first-output.ts` / `WarmCore.firstOutputCandidates` 管理，启动时用 `restoreFirstOutputCandidates()` 预筛补入，不落盘。
- 每条事件单独捕获失败，只记日志；fork / 取消归档在适配器直接处理，不进队列。
- timer / ping 结果按代际 ID 丢弃；同一会话只允许一个在途 ping。
- 请求生命周期用 step 事件，不注册 session hook；compaction 只订阅压缩开始事件。

## 会话状态与持久化设计

- 只持久化是否开启，以及最后一次成功 ping 的时间锚点与模型；stop reason、请求锚点、统计等不持久化或从会话上下文重建。
- ping 证据模型必须匹配当前模型；缺少模型信息的旧记录等价于没有 ping 锚点。
- 关闭 / 归档保留 tombstone；取消归档不恢复保温；删除清理记录。
- 启动时清理已过期或缺证据的 tombstone；读取会话仅在「会话不存在」时删除记录，其他错误保留。

## 实例交接

- 同一 data dir 单 server；`opencode reload` 时新旧实例可能短暂重叠。新实例登记后向同 location 的旧实例发停止信号并等它 drain；超时允许重叠，旧实例不再创建新运行时。
- 交接期 restore 给短 grace，避免错过一次 ping 被判 expired。

## RPC 与日志

- RPC 随插件 scope 注册与释放，是 GUI / TUI 的唯一数据源；`status` 是 RPC 方法，唯一推送事件是 `changed`，面板打开时按需拉完整 `snapshot`。
- 日志用事件名加字段，细节见 `server/rpc.ts`、`server/view.ts`、`server/log.ts`、`gui/`。

## ADR

### 请求生命周期用 step 事件，移除 session hooks

请求生命周期完全来自 step 事件，不注册 session hook。`context` hook 每次都要转换整段 history，是 O(history) 的开销，而 step 事件已经给了要的信息：请求开始事件带精确 dispatch 时间和实际请求模型，请求体结束事件标记请求完成，结束/失败事件带 usage。tool 相位不单独建模，只看是否还在流式。

有个已知边界：请求开始事件要到首个输出才发布，dispatch 到它之间 timer 到期仍会照常 ping，作为保住旧前缀缓存的保险——这段窗口不引入额外状态去堵。

### 每会话 FIFO 队列挂实例，移除全局入口层

每个插件实例直接持有自己的会话队列，按会话维护一条 FIFO 和一个 worker。之前考虑过全局事件总线 + 实例注册表 + 事件里带路由 id，但全局 hold 会卡住旧实例和其他 location，导致 off 丢失和跨实例干扰；队列挂在会话对象上也不行，移动事件由源实例和目标实例各自处理，转移所有权和顺序都说不清。

现在队列显式创建，投递本身不建队列；外部事实在适配器入口按所有权准入，移动事件由源和目标各自处理。setup 期间事件先放缓冲，restore 后一次性入队，setup 不等事件；投递只做内存入队，零 I/O、不抛错，handler 逐事件隔离失败。会话关闭只撤销所有权、不关队列，已入队事件和在途 ping 继续跑完，等队列空且 ping 落地后才回收。

### 新旧实例交接由新实例主动 takeover

`opencode reload` 的 location 重建会让新旧实例重叠：旧实例还被 step / shell 借用着，新实例已经 setup。旧实例不能靠 `location.shutdown` 关闭——没有替代实例时它应该继续保温，所以只在新实例出现时交接。

进程级实例目录挂在 `globalThis`，只存协议版本、实例标识、位置、登记顺序、停止/完成信号这类普通记录。新实例登记后，对同 location、更旧的实例发停止信号并等它完成（短超时）；旧实例收到后置关闭标记，drain 掉命令、订阅、timer、队列和在途 ping，再清空会话表并通知完成。cleanup 和 takeover 共用同一个 drain，不设超时；超时后两边允许重叠，旧实例停止创建新运行时，旧实例已经发生的写由新实例 restore 后 reconcile。

交接期宁多勿漏：错过一次 ping 可能直接判 expired、永久停止保温，多补一次 ping 只是少量成本。所以 restore（包括普通启动）统一给短 grace，间隔边界落在窗口里就立即排期补一发；`enable` 不用 grace，保持开启时不立即 ping。

### OpenCode bus 事件与插件内部事件分开，直通事件不进会话队列

原先 `dispatchBusEvent` 把每个 OpenCode bus 事件统一映射成内部 plan，再区分直接动作和入队动作。为 `warmOnFirstOutput` 增加首次模型输出的自动开启时，这条路径暴露出别扭之处：这个事件发生在会话尚未被接管、没有 `WarmSession` 和队列的时候，本质是一次“是否替用户执行 `/keep-warm`”的准入决策，不属于会话运行时事件；如果把它塞进会话队列，要么为未接管会话建无意义队列，要么在队列 handler 里调用 `runIntent` 造成自等待死锁，而且准入层还得堆叠候选/已检查等隐含状态。

现在把两类事件彻底拆开：`events.ts` 只保留类型契约（内部事件与 OpenCode 原始事件类型分开声明），`handlers.ts` 只注册内部事件 handler；OpenCode 事件订阅与原始事件适配收回入口层 `index.ts`，与命令注册同一处，按原始事件类型显式处理。`session.forked`、`session.unarchived`、`session.step.first-token` 这类直通动作直接完成，只有需要进入会话运行时的 OpenCode 事件才被翻译成内部事件并交给队列。`first-token` 直通动作等待 `runIntent` 的 reply 后才返回，因此同一条 OpenCode 事件订阅流里的后续 `step.streamed` 仍严格排在自动开启之后；代价是入口层的 switch 必须显式覆盖每个订阅事件，新增 OpenCode 事件时要手动决定直通还是翻译入队。
