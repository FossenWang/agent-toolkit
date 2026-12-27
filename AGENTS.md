# AGENTS.md

## 维护方式
- AI 不直接修改本文件；需要更新时，用 `agents-draft` skill 走草稿、审阅、写回。

## 项目简介
- agent-toolkit：公开合集，收通用的 agent 工具，包括 skill 与 OpenCode 相关。
- 只收可复用的部分，不依赖特定机器、内网或模型账号。

## 操作边界

- **可自主执行**：
  - 不连外部服务、不写全局状态的只读操作：读代码、文档与日志，搜索代码。
  - 跑测试：默认只跑与改动相关的套件；全量交给 CI，改动涉及共享测试设施或用户明确要求时再跑。具体见 `docs/tests.md`。
  - 向 `agent/*` 和 `feature/*` 分支提交与推送。
  - 不确定是否属于以上范围时，先询问用户。
- **必须先取得用户确认**：先说明意图并取得确认，再执行；**每批操作单独确认**，不因为上一批确认过就接着做。
  - 删除数据、删除文件、清理目录、批量或通配删除。
  - 改写已推送历史、丢弃未提交改动、删除分支。
  - 提交或推送 `develop` 分支、发布 tag 或 release。
  - 安装或升级依赖：`bun install`、`npx skills add`。
  - 写本机全局状态：`~/.config/opencode/`、`~/.agents/skills/`。
- **禁止 Agent 执行**：
  - 在 `main` 分支上开发、提交、推送。
  - 在入库文件中引用未入库的文件（如 `local/` 下的笔记、草稿）。
  - 不得读取运行配置或凭据内容，也不得用搜索、脚本或日志带出；不确定时先问用户。

## 项目环境
- 脚本以 bash 为主，运行期依赖 bash、coreutils、git；插件测试和类型检查使用 bun，版本见 `.bun-version`，环境准备见 `docs/tests.md`。

## 验证
- 按改动选择相关套件，具体命令与环境见 `docs/tests.md`；全量交给 CI。
- 插件测试：`bun test tests/<suite>`；类型检查：`bun run typecheck`。

## 仓库索引
- `skills/`：skill 源码，用子目录分组；写作与维护约定见 `docs/skills/skill-format.md`。
- `opencode/`
  - `agents/`：OpenCode agent 源码；文档与维护约定见 `docs/opencode/agents/developing.md`。
  - `plugins/`：OpenCode 插件源码；文档与维护约定见 `docs/opencode/plugins/developing.md`。
- `tests/`：bats 与插件测试，约定见 `docs/tests.md`。
- `docs/`
  - `docs/writing-docs.md`：文档与 ADR 通用写法。
  - `docs/git-workflow.md` 记录分支模型、Actions 合并流程与发版规则，处理 git 相关事务时必须遵守该文档的约定。
- `local/`：不入库的本地目录。

## 语言约定
- 默认情况下，文档、注释、提交信息用中文。
- 英文内容作为可选增量，可以后续再补，不需要同步双语内容。
- 常用的专业术语可以直接用英文，如 agent、skill 等。
- 原文是英文的内容保持英文，不翻译；既有英文内容不追溯。
- 文件名、目录名、代码标识符用英文，不用中文路径。

## 本地规则
加载文件 `AGENTS.local.md`，缺失时提示用户可在此文件中补充本地规则。
