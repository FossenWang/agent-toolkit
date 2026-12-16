# OpenCode agent

源码在 `opencode/agents/<name>.md`，本目录放说明文档。自定义 agent 的 Markdown 正文就是该 agent 的 system prompt。

| agent | 用途 | 说明 |
| --- | --- | --- |
| `prudence` | 谨言慎行的审慎工作方式，可作主 agent 或子 agent | [prudence.md](prudence.md) |

## 维护约定

- 一个 agent 一个 Markdown 文件，文件名就是 agent id。
- 安装位置：项目级 `.opencode/agents/<name>.md` 或全局 `~/.config/opencode/agents/<name>.md`；`opencode/agents/` 只是源码目录，OpenCode 不会自动加载。
- 正文会替换 OpenCode 默认基础 prompt，并跳过模型专用 overlay；harness 协议、环境、AGENTS.md、skills 等动态 instructions 仍需按需处理。
- 权限与 build 保持一致：不写 `permissions`，沿用默认与全局权限链。
- 安装与行为说明写在各自的 agent 文档里，本页只做索引。
