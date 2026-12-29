# fresh-code-review

在完成功能、实现较大改动或合并前，派发一个使用全新上下文的代码评审子代理，按需求与代码质量检查变更，并把问题分级返回。设计受
[obra/superpowers › skills/requesting-code-review](https://github.com/obra/superpowers/tree/522986dabe61efd8bee711a6ffe30df679cf6195/skills/requesting-code-review)
启发。

## 来源与改造

- 参考来源：`522986dabe61efd8bee711a6ffe30df679cf6195`（2026-12-12）
- 不跟随上游更新，升级时按该 commit 手动对照
- 保留上游评审请求流程与核心检查项，重建为 `SKILL.md` + `review-manual.md`

## 改动

- 评审报告的每个 issue 增加稳定短 ID：Critical 用 `C1`/`C2`，High 用 `H1`/`H2`，Suggested 用 `S1`/`S2`，不重用、不重编号；便于直接指定要修复的条目。每个 issue 带类型标签：`bug` / `security` / `perf` / `design` / `test` / `docs`。
- issue 行格式为「ID + 类型 + 问题描述 + location reference」；location reference 只需给文件路径与行号/行范围，不限定具体写法（示例用 `path:line`）。
- 需求与仓库规范由父代理一起写入 `[PLAN_OR_REQUIREMENTS]`；没有文档化规范时明确说明。
- issue 输出压缩为「**[ID] (类型) 问题 — `path:line`**」，下附 `Why` 与 `Fix`；空级别省略，无问题时写 `No issues found.`。
- `Strengths` 压缩为一行，`Notes` 仅在确有非 issue 补充观察时保留。
- 删除上游模板尾部的重复 placeholders/returns、旧示例输出、长 checklist、`Red Flags` 与 `Critical Rules` 等重复内容；保留只读、不派生子代理、`Declined to judge`、严重级别与输出格式。
- 把模板拆成两部分：`review-manual.md` 是给子代理读的自洽评审手册（检查项、边界、严重级别与输出格式）；给子代理的评审指令直接内联在 `SKILL.md` 正文中，并在最后要求按手册评审。父代理填写 `[REVIEW_MANUAL_PATH]` 指向 `review-manual.md`，子代理自行读取，父代理不需要读手册。评审范围由 `[REVIEW_SCOPE]` 指定，不固定 Base/Head。

## License

MIT License, Copyright (c) 2025 Jesse Vincent. Upstream: [obra/superpowers/LICENSE](https://github.com/obra/superpowers/blob/main/LICENSE).
