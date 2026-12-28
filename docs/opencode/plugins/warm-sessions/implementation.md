# warm-sessions 实现设计

> 功能设计见 [design.md](design.md)；验证方法见 [verification-guide.md](verification-guide.md)。本文件描述实现方案与边界；逐行实现以源码为准。

## 总体架构

插件是 Effect 原生实现，每个插件实例是一份独立的运行核心，按 `(进程, location)` 隔离。`setup` 在插件 scope 内注册命令、事件订阅与交接监听；scope 关闭即卸载。timer 用一次性 fiber，靠 `clearTimer` / `drain` 显式中断；没有长循环和全局调度器。

核心分为两部分：

- `WarmCore`：持有共享运行态（会话表、每会话队列、setup 缓冲、关闭标记、配置/上下文、注入的事件分发与 RPC 句柄）及队列/查询方法。
- `WarmPlugin`：组合 `core`，保留实例标识与生命周期句柄（drain、takeover、命令释放、订阅）。
- `WarmCoreService`：`Context.Service`，在 setup 边界一次注入；handler、worker、timer、ping 和订阅 fiber 共享同一实例，不逐层传 `warm` 参数。命令 executor 在 setup 之外调用，执行时补注入；纯查询用同步方法。不引入 `Layer` 或额外 shape 接口。

入口与组装：`server/index.ts`、`server/core.ts`、`server/plugin.ts`。

## 模块划分与依赖

- 按业务职责聚类，分 `server/` 与 `gui/`，依赖保持单向、无环（含 type-only 与动态 require）。
- `server/` 内部分组：基础层（配置、日志、RPC、视图、纯判断）、运行核心（`WarmCore` / `WarmPlugin`）、阶段行为（timer / ping / request / intent）、`session/` 领域（api、状态、存储、标题、生命周期）。
- [events.ts](../../../../opencode/plugins/warm-sessions/server/events.ts) 保留事件类型契约：插件内部事件与 OpenCode 原始事件类型分块声明，仅作类型定义；[index.ts](../../../../opencode/plugins/warm-sessions/server/index.ts) 的入口层负责 OpenCode 事件订阅、原始事件适配与直通动作（以及命令注册），与内部事件完全分开；[handlers.ts](../../../../opencode/plugins/warm-sessions/server/handlers.ts) 只放内部事件 handler 注册表与推送 `changed` 的判定。
- `core` 不直接 import `handlers`，事件分发由 setup 注入，避免 `core → handlers → core` 循环。
- GUI 在 [gui/](../../../../opencode/plugins/warm-sessions/gui/)：入口只加载轻量状态/格式化/header，面板、趋势与 widgets 首次面板渲染时按需加载。

## 两类事件

插件同时面对两套事件，名称相近但来源、用途都不同：

- **OpenCode 事件**（`index.ts` 订阅，类型为 `events.ts` 的 `BusEvent`）：上游 `Event.Payload` 的公开部分。服务端插件 `ctx.event.subscribe` 能收到 `EventManifest.ServerEvent`（含 `SessionEvent.*` 与 `TuiEvent.*` 等公开事件）以及 `rpc.*` 插件 RPC 事件；不在 Server 清单且不以 `rpc.` 开头的事件按 unknown 忽略。它们只作为外部事实进入插件，需要时被翻译成内部事件。
- **插件内部事件**（`events.ts` 定义）：`WarmCore.emit` 产生、在 setup 缓冲或会话 FIFO 队列中流动、由 `handlers.ts` 分派的事件，如 `intent.enable`、`step.started`、`timer.fired`。它们不属于 OpenCode 事件契约，不对外订阅或发布。
- **`index.ts` 的 OpenCode 事件入口**是两者的适配边界：直通动作（`session.created` / `forked` / `unarchived` / `first-token`）直接处理；其余 OpenCode 事件翻译成内部事件后按准入规则入队。它与命令注册同处入口层，但不代表插件维护事件总线。

## 事件与队列设计

生产者分三类：命令（发 intent）、外部事实（bus 事件适配）、内部事件（timer / ping / 队列自身生命周期）。它们统一通过事件入口进入 setup 缓冲或对应会话队列，由每会话 worker 按 FIFO 调用 handler。

- **投递**：事件入队是纯内存操作，零 I/O、不抛错，补齐 `at` 与 `id`；`id` 只用于日志排障，不做去重。
- **setup 缓冲**：setup 期间事件写入实例缓冲，restore 后一次性入队；缓冲清空表示 setup 完成，setup 不等事件。
- **队列归属**：队列按 `sessionID` 挂在实例上，生命周期独立于会话对象；队列显式创建，不看当前会话表。实例进入关闭后拒绝新建队列，已有队列可复用。
- **准入**：生命周期事件先按需建队列（关闭中丢弃）再入队；普通事实只在 setup 缓冲期或本实例已接管该会话时入队；已管理会话专用事件（重命名、模型选择等）只对已接管会话入队。准入和投递封装在 `WarmCore.deliver`，入口层只翻译 OpenCode 事件，不直接碰会话表/缓冲/关闭状态。`session.step.first-token` 走适配器直通动作，不进队列：只对内存候选会话检查历史并在满足 `warmOnFirstOutput` 时触发一次等价的 `/keep-warm` intent，后续事件因会话已接管正常入队。
- **首次输出候选**：候选相关逻辑集中在 `first-output.ts`，状态仍挂 `WarmCore.firstOutputCandidates`。`session.created`（无 `parentID`）登记候选；启动时 `restoreFirstOutputCandidates()` 用 `ctx.session.list` 按 location + 非归档 + 顶层 + 非 fork + 无已完成 execution 预筛后补进内存候选，并跳过已接管会话。候选命中 `first-token` 时消费一次：若有存储记录、非顶层/fork/不同 location/已归档、模型不满足 `allow && warmOnFirstOutput`，或 `context` 中存在除当前 `assistantMessageID` 外的 assistant / compaction / idle 历史，则跳过；否则执行自动开启。候选不落盘，未命中候选的 `first-token` 只有内存 `Set.has` 开销；归档/删除/移出 location/手动开停在入口层统一清候选。
- **生命周期与内部事件**同一队列、同一 handler 入口；插件不注册 session hook，请求生命周期来自 step 事件集，compaction 只订阅压缩开始事件。
- **fork / 取消归档**在适配器直接处理，不进队列：未管理会话剥离标题残留；取消归档在存储仍为开启记录时补写 disabled tombstone。
- **intent 命令**用 `reply` Deferred 结果通道：handler 结束（成功或失败）时结算，命令侧等待结果，不直接改运行时状态。
- **故障隔离**：每条事件在 worker 里单独捕获失败，只记日志，不打断后续事件与其他会话。
- **串行与回收**：每个实例每个会话一条 FIFO、一个 worker；跨会话、跨实例在 `yield*` 处交错。会话表里有该会话表示本实例负责其运行时；没有运行时的队列处理完当前事件后回收。
- **关闭**：撤销会话只清 timer、使旧 ping 结果失效、从会话表删除；外部事实不再入队，已入队事件和在途 ping 继续处理。worker 在 drain 下等队列空、在途 ping 结束且没有运行时后才回收队列。
- **代际**：过期 timer / ping 结果按数字代际 ID 丢弃；只允许一个 ping，有在途 ping 时 timer 直接跳过；最近一次 ping fiber 保留到队列回收，drain 会等它落地。

实现见 `core.ts`、`index.ts`、`handlers.ts`、`ping.ts`、`request.ts`、`intent.ts`、`session/lifecycle.ts`。

## 会话状态与持久化设计

- **会话存在性**：会话对象存在 ⇔ 归本实例管理且已开启；当前模型不允许的会话也保留 dormant 运行时（标题 💤，不排期、不 ping），以接收后续模型与请求事件。
- **状态来源**：请求锚点不持久化，从会话上下文重建；运行时锚点、流式标记、命中率统计等由事件更新；stop reason 只进内存。
- **持久化范围**：只持久化两类信息——是否开启保温、最后一次成功 ping 的时间锚点及其所属模型（成对写入）。是否开启必须显式存储，不靠 key 是否存在推断。
- **不持久化**：请求锚点、当前模型、stop reason、窗口锚点、usage 明细、事件日志。
- **失败语义**：用户意图写透失败会让命令失败、运行时保持原状；派生证据（ping 锚点、标题）写失败只记日志。
- **关闭/归档**：保留 tombstone（关闭记录 + ping 证据）；归档与 restore 发现已归档会话写关闭记录并剥离标题标记；取消归档不自动恢复保温，发现残留的开启记录补写 disabled tombstone；删除清理记录并结束 timer。
- **证据校验**：ping 证据模型必须匹配当前模型；缺少模型信息的旧记录等价于没有 ping 锚点。
- **启动清理**：disabled tombstone 只在启动扫描清理——缺 ping 证据直接删；否则按证据模型对应的 `interval` 判断，已过期删除、未过期保留。清理不读会话上下文、不比较当前模型。
- **读取错误**：读取会话信息只在“会话不存在”时删记录，其他错误保留，避免误删有效数据。

字段定义与读写见 `server/session/store.ts`、`server/session/state.ts`。

## 实例与交接设计

前提：同一 data dir 只有一个 server 进程；实例身份是 `(进程, location)`，location 为 `directory + workspaceID`。命令入口信任 OpenCode 的位置路由。

- **重叠来源**：`opencode reload` 的 location 重建先 evict 再重建，被 step / shell 借用的旧实例要等交还后才 cleanup，新旧实例重叠；改配置 / 插件文件走 `Plugin.activate`，严格串行。
- **实例目录**：进程级实例目录挂在 `globalThis`，只存普通记录（协议版本、实例标识、位置、登记顺序、停止/完成信号），不含类实例；协议不匹配时新建 registry，接受一次不交接的 reload。
- **新实例 setup**：注册命令 → 启动订阅（事件进 setup 缓冲）→ 登记实例 → 对同 location、更旧的实例发停止信号并等完成（短超时）→ restore（短 grace）→ 冲入缓冲事件。
- **旧实例 drain**：收到停止信号后置关闭标记，释放命令 → 中断订阅 → 清 timer → 排空队列和在途 ping → 清空会话表 → 注销，最后通知完成；takeover 幂等。
- **交接期间**：已排队的事实和 intent 正常执行；旧实例的标题 / ping 锚点写入允许发生，新实例 restore 后 reconcile；在途生成请求会被 drain 等到结果；超时后允许重叠，旧实例停止创建新运行时。
- **所有权**：不需要跨实例协商；会话表里有该会话就表示本实例负责它。没有新实例时旧实例正常运转到 cleanup；旧实例不订阅 `location.shutdown`。

实现见 `server/plugin.ts`；多进程共享 data dir 不由插件处理。

## RPC、GUI 与日志设计

- **RPC**（`server/rpc.ts`、`server/view.ts`）：随插件 scope 注册与释放，是 GUI / TUI 唯一数据源。入口用 `status` / `changed` 推轻量状态（live-only）；面板打开时按需拉取完整 `snapshot`，逐条请求摘要现读会话上下文计算。已管理会话的入口状态读内存统计；Off / 未管理会话从上下文计算命中率。`changed` 在状态相关事件后统一推送，取消归档清理后单独推送。
- **GUI**（`gui/`）：入口只加载轻量状态/格式化/header，面板与趋势首次渲染时加载。趋势滑条由固定宽度的滑轨容器统一处理拖动，按 thumb 中心对齐指针，thumb 自身不绑定指针事件；柱色方案见 ADR。交互与视觉细节以 GUI 源码与测试为准。
- **日志**（`server/log.ts`）：message 用事件名，细节放字段，便于按字段 grep；统一带插件 annotation，handler 内再加会话标注。高频 / 调度细节用 debug，状态迁移、ping 结果、交接与错误用 info；真实请求命中率不另记日志，直接读会话消息里的 assistant tokens；关键操作包 span。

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
