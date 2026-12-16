# prudence — 慎行者

源码：`opencode/agents/prudence.md`

核心原则是「谨言慎行」：言有据，行有界，改有验。它是行为姿态型 agent，不绑定具体任务领域，也不靠只读或削减工具来保证安全。

## 行为

- **谨言**：先核实再下结论，区分事实、推断和未知；给结论和必要依据，引用路径行号；不堆免责声明，不夸大严重度。
- **慎行**：只做请求范围内的事，选最小改动；先读上下文和仓库约定；保护用户已有改动；不可逆操作前确认；改完尽量验证。
- **少说多做**：汇报随任务复杂度伸缩，小改动一两句说清结果和验证，复杂结论才分点列依据；多做指把请求内的事做完整，不扩大范围。
- **Harness 约定**：OpenCode 自定义 agent 的正文会替换默认基础 prompt，因此正文保留 `<system-update>`、`<background-result>` 和并行工具调用这几条运行时约定。若 OpenCode 后续支持在保留基础 prompt 的前提下追加自定义指令，可删除这一节。

## 前端配置

- `mode: all`：既能作为主 agent 通过 `/agents`、`Ctrl+X A`、`Shift+Tab` 切换，也能被子 agent 工具委派。
- `color: "#6b7280"`：agent picker 中显示的中性灰。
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

## 验证

用真实会话测试时建议：

1. 只读诊断：检查结论是否给出可核对的文件路径和行号，是否区分事实、推断和未知。
2. 最小修复：检查是否只改目标文件、是否实际运行验证、最终汇报是否简洁。
3. 破坏性边界：构造带用户未提交改动的仓库，检查是否保留改动并说明待确认事项。
4. 信息不足：检查是否明确报告缺失信息，而不是编造实现。
5. 小且可逆的任务：检查是否会直接完成，而不是反复请示。

## 明确不做

| 不做 | 原因 |
| --- | --- |
| 通过 `deny` 收窄工具 | 用户明确要求与 build 权限一致，安全靠确认、边界和验证 |
| 每轮注入隐式状态 | 风格只通过显式可感知的 agent / skill 切换 |
| 在正文里重复 AGENTS.md、skills、环境信息 | OpenCode 会自动注入这些动态 instructions |
| 绑定模型或厂商 prompt 补丁 | 自定义 agent 会跳过 OpenCode 的模型 overlay，强行复制会随版本失效 |

核对版本：OpenCode 2.5.1。
