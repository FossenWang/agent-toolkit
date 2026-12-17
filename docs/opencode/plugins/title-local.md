# title-local — 用首条消息生成会话标题

**前提**：OpenCode 默认在会话首次提交输入时，交给 `title` agent 调一次模型生成标题。当这个辅助请求落在 zen 免费池时会被 gate 拒绝（`403 FreeTierError`）；标题链路对同一模型不重试（若配置了与主模型不同的小模型，只会回退主模型再试一次，仍可能落在同一免费池），结果是免费模型会话可能没有标题。

插件在标题请求发出前按本次标题请求所用模型分流：免费模型放行给 OpenCode 的标题模型生成；付费或判定不了的模型直接用会话首条消息给出标题，跳过模型调用：零 token、零网络，与主模型、代理、网络环境无关。也可以关掉放行或整个插件，详见配置。

## 行为

- **接管点**：`session.hook("title")`。设置 `event.result` 即跳过这次模型请求
- **标题来源**：会话首条 user 消息的第一个非空行；去掉行首 Markdown 标记（`#`、`>`、`*`、`-`），压缩连续空白。按码点计最多 40 字符，正好 40 个不加省略号；超长时有空格则优先在空格处断词（保留前缀不足 10 字符时改为硬截），硬截结果去掉尾部标点，再追加 `…`
- **已有标题时不接管**：`session.title` 有值且不是时间戳占位标题（`New session - <ISO>` / `Child session - <ISO>`）时直接返回，留给原本的链路；占位标题视为未命名
- **拿不到文本时不接管**：首条消息是纯附件、或读不到会话 / 读不到消息，都安静地让原链路处理；插件回调内的任何异常都不会抛出
- **免费模型放行（默认开启）**：若本次标题请求所用模型标价全零，则不写 `event.result`，交给 OpenCode 的标题模型生成；付费、查不到模型或查询出错的，仍走本地标题。配置 `passFreeModels: false` 关闭
- **可整体关闭**：配置 `enabled: false` 时插件不注册 hook，完全不工作，但仍保留在插件列表里，方便测试时临时停用
- **不解析提示词**：只用 `session.hook("title")`、`session.get`、`session.context`、`model.list` 这几个公开接口，不认识 OpenCode 的模板字符串
- **对未放行的模型不调用模型**，也不干预手动改名（`/rename <文字>` 走的是改名路径）

## 与 `agents.title.model` 的关系

- `passFreeModels: false`：插件总是优先，hook 写入 `event.result` 后 OpenCode 在发起模型请求前直接采用该结果，`agents.title.model`（以及旧配置 `small_model`）不会被调用。
- `passFreeModels: true`（默认）：标题请求所用模型为免费时放行，由 OpenCode 的标题模型路径生成——此时配置了 `agents.title.model` 就用它，否则按 OpenCode 默认选模型；付费或判定不了的模型仍由插件写本地标题，不调用模型。

## 子代理会话不会被接管

子代理的会话在创建时就带上了标题：子代理工具把自己收到的 `description` 直接写成该会话的 `title`（`@opencode/core` 的 `tool/plugin/subagent.ts` 里 `sessions.create({ parentID, title: input.description, ... })`）。

于是：

- OpenCode 不会为它发起标题请求——标题生成只在「根会话 + 还没有标题」时发生；
- 插件即使被调用，也会因为已有标题直接让行。

子代理卡片上显示的就是那个 `description`，和本插件无关。这也意味着给子代理起名要准确，它不会像普通会话那样按首行或模型结果改写。

## 安装

源码在本仓库 `opencode/plugins/title-local/`。两种加载方式**二选一**：

### 方式一：配置引用源码目录（本机开发推荐）

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/Path/to/agent-toolkit/opencode/plugins/title-local"]
}
```

- 必须指向**目录**，指向单个文件会被忽略
- 路径被 watcher 监听，改源码即时生效，无需重启服务

### 方式二：放进全局发现目录

`~/.config/opencode/plugins/` 是自动发现目录，复制进去即可，无需注册：

```sh
cp -r opencode/plugins/title-local ~/.config/opencode/plugins/
```

两种方式不要同时用，否则同一插件加载两次。用 `opencode plugin list` 检查，同一 ID 出现两次就是重复了。

## 配置

| 选项 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 插件总开关；显式 `false` 时 `setup` 直接返回，不注册任何 hook |
| `passFreeModels` | boolean | `true` | 免费模型放行给 OpenCode 的标题模型，付费或判定不了的仍走本地标题；显式 `false` 关闭放行 |

两个选项都只认布尔 `false`：未配置、字符串或其他值按默认值 `true` 处理；`enabled: false` 时忽略 `passFreeModels`。

传 options 必须用对象写法，字符串写法和全局发现目录都无法传参、使用默认值：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/Path/to/agent-toolkit/opencode/plugins/title-local",
      "options": { "enabled": true, "passFreeModels": true }
    }
  ]
}
```

测试时临时停用只需把 `enabled` 改成 `false`，不用卸载插件。

「免费」按 `model.list` 里的标价判断：模型存在且 `cost` 非空，所有档位的 input、output、cache 读写都为 0。查不到模型、定价为空或查询报错一律按非免费处理。它只看标价，不代表免费池额度可用；限时免费（promotion）不计入免费。

## 验证

1. 新开一个会话，发送任意消息
2. 付费模型或 `passFreeModels: false` 时，标题应当就是这条消息的首行（去掉了 Markdown 前缀），而不是模型生成的短语；默认配置且标题模型为免费时，标题来自模型；`enabled: false` 时插件不介入，标题完全由 OpenCode 原链路决定
3. `opencode api get /api/session` 可以直接查到 title

没生效时看日志：

```sh
grep title-local ~/.local/share/opencode/log/opencode.log
```

## 明确不做

| 不做 | 原因 |
| --- | --- |
| 解析提示词模板判断「初始生成 / 重新生成」 | 模板是 OpenCode 的内部实现，改一个字就失效，还会把包装文字当标题 |
| 重新生成标题 | 当前版本的重新命名只是改名，不会重新发起标题请求 |
| 用模型润色首行 | 目标就是零 token |
| 覆盖手动标题 | 已有标题时直接让行 |

## 版本相关

- 只在会话**还没有标题**时接管。除了 `undefined`，历史上持久化的时间戳占位标题（`New session - <ISO>`，上游 `isFallbackTitle` 也视其为未命名）同样按未命名处理；空字符串会被当成已有标题
- 「标题请求只在首条输入后、首轮请求前发出」是 OpenCode 的调度行为，插件不依赖这个时序，只是它决定了插件的实际触发时机
- OpenCode 若改回「改标题也重新生成」，本插件会因为「已有标题」而自动让行，不需要跟着改
- 子代理会话带标题这件事来自 OpenCode 的创建路径，不是插件行为；核对版本时一并看过
- 免费放行依赖 `model.list` 的定价字段（`Model.Info.cost`）和标题请求 hook 带的 `event.model`（本次 attempt 实际使用的模型）；`passFreeModels: false` 时不查询模型目录

核对版本：OpenCode 2.5.1（`@opencode/plugin` 类型依赖同为 2.5.1）。
