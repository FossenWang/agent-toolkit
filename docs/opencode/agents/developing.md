# OpenCode agent 开发

源码在 `opencode/agents/<name>.md`，本目录放说明文档。自定义 agent 的 Markdown 正文就是该 agent 的 system prompt。

## 自定义正文注意事项

自定义 agent 写了正文（Markdown body / system）时：

- 正文会**整个替换**基础提示（`packages/core/src/session/runner/prompt/system.txt`），不会在其上追加；基础提示里的 harness 约定（`<system-update>`、`<background-result>`、并行工具调用）和工作方式需要自己保留。
- 基础提示渲染时会把 `${OPENCODE_TOOL_GUIDANCE}` 替换成工具使用指引（专用工具优先、不要用分隔符串联 shell 命令、`write`/`edit` 用法）；这层替换只作用于基础提示和模型 overlay 模板，**不会处理自定义正文**。正文里写这个占位符会原样发给模型，需要就把指引静态写进正文。
- 有自定义正文时会跳过模型 overlay（`packages/core/src/plugin/optimize.ts` 按模型加载的 `packages/core/src/plugin/system-prompt/*.txt`），不会补上对应模型的通信、验证、破坏性操作等规则。
- 动态 instructions 仍然注入（AGENTS.md、环境信息、Code Mode catalog、skills、MCP 等），不需要在正文里重复。
- 基础提示里的并行工具调用行（`SessionSystemPrompt.PARALLEL_TOOLS_LINE`）在 Code Mode 下会被精确匹配并替换成批量调用说明；正文里翻译或改写这句不会触发替换，会缺少 Code Mode 的批量调用指引。
- 自定义正文只是一段更靠前的 system prompt，不能弥补模型能力或稳定替代机制（权限、skill、隔离）；它的差异化价值在于明确偏好、边界和补回被替换掉的基础指引，不要把通用能力或对齐流程重复固定进正文。实测结论见 [prudence.md](prudence.md)。

## 维护约定

- 一个 agent 一个 Markdown 文件，文件名就是 agent id。
- 安装位置：项目级 `.opencode/agents/<name>.md` 或全局 `~/.config/opencode/agents/<name>.md`；`opencode/agents/` 只是源码目录，OpenCode 不会自动加载。
- 正文会替换 OpenCode 默认基础 prompt，并跳过模型专用 overlay；harness 协议需要自己保留，环境、AGENTS.md、skills 等动态 instructions 仍会自动注入，不必在正文里重复。
- 权限与 build 保持一致：不写 `permissions`，沿用默认与全局权限链。
- 安装与行为说明写在各自的 agent 文档里。
- 文档职责与 ADR 写法见 [文档与 ADR 写法](../../writing-docs.md)。
