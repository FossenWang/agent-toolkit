# warm-sessions 功能设计

> 实现方案见 [implementation.md](implementation.md)；验证方法见 [verification-guide.md](verification-guide.md)。关键决策见各文档末尾的 ADR 章节。

## 目标

按会话手动开启保温：在缓存即将失效前发一次最小真实请求（ping），让当前会话的前缀缓存继续存活。默认关闭，只有显式执行 `/keep-warm` 的顶层会话参与；开启 `warmOnFirstOutput` 后，首次模型输出时自动触发一次 `/keep-warm`。

## 与官方 warming 的关系

官方 warming 是全局配置、自动生效，核心是一个每会话循环。warm-sessions 保留按会话控制（默认显式开启，`warmOnFirstOutput` 只在首次模型输出时自动触发 `/keep-warm`）和跨重启恢复（只恢复明确开启的会话），其余语义尽量沿用官方：

- ping 是真实的会话生成请求，不写会话历史；
- 不在模型请求进行时发 ping；
- ping 请求最终失败时停止（`ping_failed`），失败请求不产生缓存证据；
- 命中率明显下降视为缓存失效。

不实现官方 warming 的 TTL 自动间隔、模型目录自动推导，也不接管官方 `warming` 配置项。

## 产品定义

| 项 | 行为 |
| --- | --- |
| 开启 | `/keep-warm`，幂等；只对当前顶层会话生效。`warmOnFirstOutput` 开启时，首次模型输出（`session.step.first-token`）自动触发一次等价的 `/keep-warm`；空会话不开启 |
| 关闭 | `/stop-warm`；保留 tombstone，见[持久化设计](implementation.md#会话状态与持久化设计) |
| 默认 | 关闭；未开启的会话不参与任何保温判断 |
| 范围 | 只处理顶层会话，subagent 不参与 |
| 空会话 | 没有真实请求锚点，`/keep-warm` 进入 Stopped（💤）；`warmOnFirstOutput` 等首条真实请求产生锚点后才自动开启并排期 |
| 模型资格 | `allow` 控制模型是否允许保温，默认 `false`；不允许的模型拒绝 `/keep-warm`，`warmOnFirstOutput` 也不开启 |
| 归档 | `/archive-warm` 临时提供：校验后归档会话，停保温、去掉标题标记；Desktop 的 Hide 不产生归档。已归档 / 归档失败时命令报错 |
| 取消归档 | `/unarchive-warm` 临时提供：取消归档后保持 Off、剥离标题标记；不自动恢复保温，需要重新 `/keep-warm` |
| fork | 子会话未开启保温，剥离从父会话继承的标题标记 |
| 删除 | 结束生命周期并清理存储 |
| 反馈 | 标题标记 🌞 / 💤，日志留痕；不写合成消息 |

## 命令与界面

- 命令：`/keep-warm`、`/stop-warm`、`/archive-warm`、`/unarchive-warm`；`/warm` 打开当前会话的保温面板。
- 会话 header 入口环显示累计缓存命中率与保温状态，中心随状态显示标题标记（实心太阳 / 月牙+z / 空心太阳）；点击入口打开侧边「保温」面板。
- 面板内容：保温开关与状态文字（「保温中」/「已暂停（原因）」/「未开启」）、累计缓存命中率、Token 统计（缓存读取 / 未命中输入 / 输出）、命中率趋势、最近 ping、计划（下次 ping / 窗口到期，显示本地固定时间点，不显示倒计时）与模型配置（模型、interval、duration）。
- 趋势图：滑条浏览全部请求；柱按命中率着色，低命中柱与普通柱区分；选中柱深绿，悬浮柱与整列背景有高亮；明细默认收起，点击柱展开并锁定，点击已锁定柱或空白解锁，解锁后悬停预览。明细显示 `messages[n]`、本地时间、命中率与 tokens；不显示请求序号或 message id。

## 核心模型

保温对象是**当前前缀缓存**，不是请求。请求只是缓存写入的载体。

- **模型绑定**：前缀缓存属于具体模型（provider / model / variant）。请求锚点带实际请求模型，不以当前选择模型为准；ping 证据同时记录所属模型。模型切换事件不销毁证据，真正发 ping 前用当前模型判断证据是否适用。
- **缓存锚点**：请求开始事件的 dispatch 时间即有效锚点（乐观锚点），不要求 usage；失败请求结算时补发的开始 + 失败事件由失败事件清除该锚点。请求体结束事件确认请求完成。恢复时从会话上下文倒序找最后一条有效真实请求：失败且无 usage 的跳过，带 usage 的失败或成功完成（即使无 usage）的算确认锚点；若它还在流式，再向前找同模型最近确认锚点作回退。
- **缓存寿命**：等于配置的 ping 间隔。时间基准取 `max(最近真实请求 dispatch, 最近 ping.at)`。
- **缓存存活**：`now < 时间基准 + 缓存寿命`（timer 与 restore 额外给短 grace）。
- **保温窗口**：从最近一次真实请求的 dispatch 算，ping 不延长；时间到即停，即使缓存还活着。
- **状态**：Off / Scheduled / Stopped。Stopped 是运行时结果，不持久化 stop reason；重启时重新评估。

| 状态 | 含义 | timer | 标题 |
| --- | --- | --- | --- |
| Scheduled | 已开启，缓存被判定存活，已排期 | 有 | 🌞 |
| Stopped | 已开启，但当前模型不允许保温，或缓存无法证明存活 | 无 | 💤 |
| Off | 未开启，或已关闭/归档 | 无 | 无标记 |

## 停止判据

| 条件 | 结果 |
| --- | --- |
| 保温窗口结束 | Stopped(`idle`) |
| compaction | Stopped(`compacted`) |
| 连续 2 次命中率不足（含 `read == 0`） | 第 1 次容忍并把该 ping 当作新锚点，第 2 次 Stopped(`cache_miss`) |
| ping 请求最终失败（且不是旧锚点结果） | Stopped(`ping_failed`) |
| 当前模型 `allow:false` | Stopped(`model_disallowed`)，不排期、不 ping |
| 手动关闭 | Off |
| 归档 | Off |
| 下一次 ping 前请求证据模型与当前模型不一致 | Stopped(`model_changed`)，丢弃旧锚点、保留开启状态；新模型下一次真实请求恢复 |
| 会话删除 | 生命周期结束 |
| 新实例接管 | 旧实例停 timer、排空队列后关闭 |
| 插件卸载 | 取消所有 timer |

原则：**不确定的钱一律不花**。无法证明缓存还活着，就不发下一次 ping。

### 缓存存活判据

- ping 前：请求锚点存在、未越过保温窗口、`max(最近真实请求 dispatch, 最近 ping.at)` 未越过间隔（timer 与 restore 额外给短 grace）。
- ping 后：本次 ping 自身的缓存命中率达到 `minHitRate`。

ping 前只看时间；任一条件不满足就停，不补 ping。ping 成功时不走时间判断，只更新 ping 锚点并直接排下一次；ping 失败即停。流式期间或未成功 ping 的边界处理以实现为准。

### Miss 判据

判断逻辑只有一条：

```text
total = input + read + write
hit = read / total
miss = hit < minHitRate
```

`total == 0` 按 `no_request` 保守停止，`read == 0` 由同一判据覆盖；`minHitRate` 默认值见配置。停止是保守策略：不是断言缓存一定失效，而是没有足够证据继续保温。官方 `write > read` 写法的问题与最终选择见末尾 ADR。

## 配置

全局默认值和模型级覆盖都放在插件 options 里。`allow` 默认 `false`，未配置的模型没有保温资格；`warmOnFirstOutput` 默认 `false`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "warming": false,
  "plugins": [
    {
      "package": "/home/opencode/.config/opencode/plugins/warm-sessions",
      "options": {
        "allow": false,
        "warmOnFirstOutput": false,
        "interval": "8 minutes",
        "duration": "180 minutes",
        "minHitRate": 0.8,
        "models": {
          "provider/model": {
            "allow": true,
            "interval": "30 minutes",
            "duration": "12 hours"
          }
        }
      }
    }
  ]
}
```

| 字段 | 说明 |
| --- | --- |
| `prompt` | ping 使用的提示词，仅全局配置 |
| `allow` | 模型是否允许保温；不是会话的开启状态 |
| `warmOnFirstOutput` | 首次模型输出时自动触发 `/keep-warm`；只对顶层、同 location、模型允许、未手动关闭（无存储记录）且无历史真实请求的会话生效，可被模型级配置覆盖 |
| `interval` | ping 间隔 |
| `duration` | 保温窗口，从最近一次真实请求算 |
| `minHitRate` | ping 自身缓存命中率阈值 |
| `models` | `providerID/modelID` 级覆盖全局策略 |

- 读取时机：enable、restore、timer 触发和模型切换时直接查插件配置，不访问模型列表；模型级未写字段回退全局，再回退默认值。
- 当前模型不允许时 `/keep-warm` 明确拒绝；已开启会话切到不允许的模型时保留开启状态，停在 Stopped（💤）。
- `prompt` / `minHitRate` 只支持全局配置；配置非法时插件加载失败，不静默回退默认值。
- 不复用官方 warming 配置项，避免与官方插件重复 ping。

### 保温时长与成本估算

选择 `duration` 时可用单次 ping 与冷请求的 prompt 成本对比（以下为 2026-12 基于模型目录的估算，价格会变，只作参考）：

- 设 `r = cacheReadPrice / inputPrice`，一次命中缓存的 ping 成本约是同规模冷请求的 `r`。
- 回本次数 `N ≈ 1 / r`，固定 `interval` 下经济上限 `T_max ≈ N × interval = interval / r`。
- 一个 `duration` 内最多大约 `floor(duration / interval)` 次 ping；`duration` 不应逼近 `T_max`。
- 若 `duration / interval > N`，最坏情况累计 ping 成本会超过一次冷请求；提前停止时实际支出低于上限。
- `interval` 也参与 `T_max`：缩短 interval 虽单次更便宜，但同样时长内 ping 更多，经济窗口反而更短。

| 模型 | input | cache read | `r` | `N` | 实测缓存边界 | 配置 `interval` | `T_max` | 推荐 `duration` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `deepseek-v4.1-flash` | 0.15 | 0.003 | 2.00% | 50 | (35, 40] 分钟 | 30 分钟 | 25h | `12 hours`（约 24 次 ping，0.48 次冷请求成本） |
| `hy4-flash` | 0.07 | 0.003 | 4.29% | 约 23.3 | (10, 12] 分钟 | 8 分钟 | 约 3h6m | `2 hours`（约 15 次 ping，0.64 次冷请求成本） |

## 范围外

- synthetic 消息提示（会改变上下文前缀）。
- 持久化 stop reason。
- 长循环、全局调度器。
- 自定义日志文件、统计字段存储。
- CLI 控制、事件 id 去重、单会话队列背压。
- 两个 server 共享 data dir 的双 ping。

## ADR

### 保温对象是当前前缀缓存

这个插件的核心前提只有一个：要保温的是当前会话的前缀缓存，不是某条请求。请求成功与否只是缓存写入的旁证；只要请求已经 dispatch，前缀就可能已经进入缓存，所以请求开始事件的 dispatch 时间就算有效锚点，不要求 usage。代价是它可能来自最终失败的请求，所以失败事件要立即清掉这条乐观锚点，退回最近确认过的请求；恢复时同样按 usage / 完成状态区分哪些锚点算数。判断代码时先问一句：它保的是缓存，还是请求？

### ping 命中率用 ping 自身 usage

官方 warming 用 `cache.read < cache.write` 判 miss。这个写法在 DeepSeek 上不成立——它的 `cache.write` 恒为 0，等于永远判不中；而且只比较 write 和 read，抓不到部分失效。换成上一发请求的 anchor 当 baseline，又会被 stale anchor 和事件先后顺序影响。

所以每次 ping 只看自己的 usage：`read / (input + read + write)`，命中率低于 `minHitRate` 就算 miss，`total == 0` 按无请求保守停止。ping prompt 多出的几十个 token 对阈值影响可忽略，没有单独扣除。阈值默认值以配置为准，已用日志样本校准。

### 容忍一次连续 `cache_miss`

provider 偶尔会在正常 TTL 之前提前回收缓存，单次 miss 只能说明这一次没命中，不能说明保温策略失效。更关键的是，miss 的那发 ping 已经把完整前缀重新写进了缓存——这时候直接停暖，等于丢掉刚重建的缓存。

所以第一次 miss 不清零、不停止，把这个 ping 的时间和模型当成新的 ping 证据继续排期；连续第二次命中率不足才停。中间只要有一次命中或真实请求，计数就清零。以后如果 provider 不再提前回收缓存，可以回来删掉这次容忍。

### compaction 后直接停止，只订阅压缩开始事件

compaction 之后前缀已经换了一轮，旧缓存不再代表当前上下文。探针实测过：compaction 后紧接着发 ping，仍可能读到 compaction 前的 cache read，所以不能用 ping 结果证明当前前缀还活着——只要收到压缩开始事件，就直接停止、清掉 timer 和内存锚点，等下一条真实请求再说。

只订阅压缩开始事件，不接后台 precompute：precompute 只生成摘要、不替换前缀，原来的 compaction hook 会把预计算也算进来，导致误停，已经移除。

### 模型绑定与证据校验

前缀缓存属于具体模型，但“用户切了模型”这个本地选择动作本身并不证明缓存已经过期。实测过切到别的模型再切回来、中间没有真实请求时，原模型缓存仍然有效。所以模型选择事件只刷新运行时窗口，不立即停止或丢锚点；等下一次 timer 触发时，用当前会话模型对照证据模型——请求证据不匹配才停止、丢弃锚点并落盘；只有 ping 证据不匹配，就清掉 ping 证据和 miss 计数后继续。请求锚点记的是请求开始事件里的实际请求模型，不看当前选择模型；判 `allow` 也只在请求开始时做一次。

### 配置来自插件 options，`interval` 必须显式配置

插件配置不读模型目录，只来自插件 options。restore 时模型列表可能还没加载完，从目录读配置会把启动时序带进保温判定；而且当前模型目录没有可用的 `cache.ttl`，写成 `auto` 最后也只是回退到固定值。所以全局默认值和模型级覆盖都放 options，模型目录只提供运行时信息。

配置非法时直接让插件加载失败，不悄悄退回默认值——保温会花钱，配置写错时静默运行比报错更糟。

### 关闭保留证据，归档等于 Off，取消归档不恢复

用户关掉保温后可能很快又打开，这时候缓存往往还活着，所以 `/stop-warm` 和归档都只写关闭记录，保留最后一次成功 ping 的证据；是否还能复用，等下次开启时按当前窗口判断。归档就是 Off；删除才清理记录。取消归档不会自动恢复保温，仍保持 Off，并顺手修掉可能残留的开启记录。

归档 / 取消归档命令是临时补的，只负责校验和更新归档状态，后续清理交给对应事件处理。
