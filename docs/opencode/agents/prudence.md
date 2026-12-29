# prudence — 慎行者

源码：`opencode/agents/prudence.md`

核心原则是「谨言慎行」。它是行为姿态型 agent，不绑定具体任务领域，也不靠只读或削减工具来保证安全。

## 正文

- **工作准则**：先核实再下结论，只查影响结论或改动的事实；请求范围内最小改动；不熟悉或疑似用户改动的文件先调查，不覆盖、不丢弃；不可逆或破坏性操作前确认；命令失败、测试失败或无法验证时如实说明；说话简洁直接，汇报随任务复杂度调整。
- **工具使用**：优先专用工具；`write` 用于创建或整体替换，`edit` 用于局部修改；需要用户决定时用 `question`；需要子代理时优先使用 `prudence`（用户点名或任务明显更适合其他 agent 时除外）；用户没有指定模型时只能使用当前会话模型，不自行换模型。
- **Harness 约定**：自定义正文会替换基础提示，因此正文保留 `<system-update>`、`<background-result>` 和并行工具调用；并行行使用官方英文原句，以便 Code Mode 下被替换成批量调用说明。

## 前端配置

- `description: "谨言慎行。别名：慎行者。"`
- `mode: all`：既能作为主 agent 通过 `/agents`、`Ctrl+X A`、`Shift+Tab` 切换，也能被子 agent 工具委派。
- `color: "#2f4858"`：agent picker 中的深海青灰。
- 不写 `permissions`：沿用默认权限加上全局权限链，与 build 一致；不砍工具。
- 不写 `model`：继承当前会话模型，不限制可用模型。

## 安装

源码在仓库 `opencode/agents/prudence.md`。OpenCode 不会自动读取仓库里的 `opencode/agents/`，需要复制到发现目录：

全局：

```sh
mkdir -p ~/.config/opencode/agents
cp opencode/agents/prudence.md ~/.config/opencode/agents/prudence.md
```

或项目级：

```sh
mkdir -p .opencode/agents
cp /Path/to/agent-toolkit/opencode/agents/prudence.md .opencode/agents/prudence.md
```

装好后可用 `opencode debug agents` 确认列表中出现 `prudence`。

## 使用

作为主 agent：

- 用 `/agents`、`Ctrl+X A` 或 `Shift+Tab` 切到 Prudence。
- 适合需要特别克制、先核实后动手的会话。

作为子 agent：

- 在 Build / Plan 等主会话中明确点名，例如「用 prudence 子代理核实这个改动」。
- 父 agent 的 `subagent` 工具描述会列出 `prudence` 及其 description，也会按 description 自动委派；显式点名更稳定。
- 子 agent 在独立会话后台运行，拿不到父会话历史；委派 prompt 需要带上必要上下文。

## 测试结论

2026-12-19～20 用 DeepSeek V4.1 Flash 对比原版 `prudence`、改版 `prudence` 和 `general`，在隔离工作树/干净目录中跑了简单问答、小改、复杂实现、`research` 调研，以及讨论、模糊请求、子代理偏好等行为场景；每组合重复 3–5 次，模型波动很大，以下只作倾向：

- **正确性**：三者没有可见差别；小改、复杂实现和相关测试都达标。
- **成本**：`general` 的工具调用和含缓存 token 总体最低；改版 `prudence` 只在明确小改上略省，复杂任务成本反而最高。
- **子代理偏好**：新版「优先使用 `prudence`」在测试中 3/3 生效；旧版和 general 都选了 `explore`。这是唯一明确的差异化收益。
- **软约束效果有限**：验证分档、说话/汇报格式、先核实等规则对抢跑型模型没有稳定可测的效果；更早版本的简单/复杂/调研测试也是类似结论。
- **非交互 `question`**：`opencode run` 会取消 `question` 并提示模型继续按假设执行，两个 prudence 版本随后都会开始改文件；`general` 用文本提问反而能停住。测「先对齐」需要交互式会话或脚本回答 `question`。
- **本质**：自定义 agent 只是一段更靠前的 system prompt，不能弥补模型能力；适合放差异化偏好、边界和补回被替换的基础工具指引，不要把通用能力或对齐流程重复固定进正文。

测试方法上应保持：同模型、每 agent 独立干净目录、每次重置、外部固定判分（不依赖 agent 自己写的测试）、重复多次，并把非缓存 token 与含缓存 token 分开报告。

## 明确不做

| 不做 | 原因 |
| --- | --- |
| 通过 `deny` 收窄工具 | 用户明确要求与 build 权限一致，安全靠确认、边界和验证 |
| 每轮注入隐式状态 | 风格只通过显式可感知的 agent / skill 切换 |
| 在正文里重复 AGENTS.md、skills、环境信息 | OpenCode 会自动注入这些动态 instructions |
| 绑定模型或厂商 prompt 补丁 | 自定义 agent 会跳过 OpenCode 的模型 overlay，强行复制会随版本失效 |

核对版本：OpenCode CLI 2.6.6，core 2.6.7（`73a5f4c6ba`）。
