# 文档与 ADR 写法

本仓库说明文档的通用约定：文档怎么分、决策（ADR）怎么管理。写或改开发文档时用 [`writing-dev-docs`](../skills/repo/writing-dev-docs/SKILL.md) skill——正文写什么、留删标准、事实核对都在那里，本文不重复；写 ADR 用 [`domain-modeling`](../skills/repo/domain-modeling/SKILL.md) skill（样例见 `docs/opencode/plugins/warm-sessions/design.md` 与 `implementation.md` 的 ADR 章节）。各领域另有专门的格式约定时以领域文档为准（如 [skill-format.md](skills/skill-format.md)、[插件开发](opencode/plugins/developing.md)）。

## 文档怎么分

- 一个主题一个文档；内容多了可以拆成多篇（按职责区分，比如功能行为、实现设计、验证方法），但不规定固定文件名，也不要求一定拆几篇。
- 仓库级说明文档只留指向主题文档的入口，不复述细节。
- 文档不多时保持单文件；多了再按主题分目录（`docs/<域>/<主题>/`）。
- 例：`docs/opencode/plugins/warm-sessions/` 把功能设计、实现设计、验证方法分成了三篇。
