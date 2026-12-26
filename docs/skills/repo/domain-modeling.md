# domain-modeling

梳理项目领域模型，维护 `GLOSSARY.md` 与主题文档里的决策（ADR）。分叉自
[mattpocock/skills › skills/engineering/domain-modeling](https://github.com/mattpocock/skills/tree/d80fa0f4ebe0c5714af0adf8670336065233ecc6/skills/engineering/domain-modeling)。

## 分叉说明

- 分叉点：`d80fa0f4ebe0c5714af0adf8670336065233ecc6`（2026-08-15）
- 不跟随上游更新，升级时按该 commit 手动对照
- 未收录上游的 `agents/openai.yaml`

## 改动

- 决策不再写成独立的编号文件（上游是 `docs/adr/NNNN-slug.md`）：改为写进所属主题文档末尾的 `## ADR` 章节，每条决策一个 `### <标题>` 块；不设编号、Status、独立目录。
- 归属：一条决策对应一篇主责主题文档；跨主题的决策放最上游那篇，其他文档链接过去；还没有主题文档就新建一篇。
- 写法：自然叙述（动机或失败场景 → 另一方案为什么不行 → 当前取舍），不设固定字段/标签；不复述当前设计，不写实测数字、流程步骤、内部字段名；标题用描述式短语，不用问句；被推翻时就地改结论并留一行历史，旧全文交 git。
- 保留上游的 `GLOSSARY.md` / `GLOSSARY-MAP.md` 约定与三条 ADR 门槛；`GLOSSARY-FORMAT.md` 未改。
- 精简重复表述：三条 ADR 门槛留在 `SKILL.md` 正文（不需要建 ADR 时不必读格式文件），`ADR-FORMAT.md` 只保留 `What qualifies` 清单；GLOSSARY-only 说明压成一句。
- 删去 `SKILL.md` 里的单/多上下文文件树示例；多上下文布局由 `GLOSSARY-FORMAT.md` 说明。
- frontmatter：description 的触发词改为 recording or editing a decision (ADR) in a topic document；不补 `license` 字段（上游没有，正文里已有 License 说明）。

## License

MIT License, Copyright (c) 2026 Matt Pocock. Upstream: [mattpocock/skills/LICENSE](https://github.com/mattpocock/skills/blob/d80fa0f4ebe0c5714af0adf8670336065233ecc6/LICENSE).
