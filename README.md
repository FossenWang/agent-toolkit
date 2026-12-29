# agent-toolkit

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-on-dark.svg">
    <img src="assets/logo-on-light.svg" alt="agent-toolkit" width="340">
  </picture>
</p>

[![CI](https://github.com/FossenWang/agent-toolkit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/FossenWang/agent-toolkit/actions/workflows/ci.yml)

个人在用的 agent 工具合集：skill 与 OpenCode 相关。只收通用、可复用的部分，不绑定特定机器、内网或模型账号。

## skill

源码在 `skills/`，用子目录分组；说明文档在 `docs/skills/`，编写与维护约定见 [skill-format.md](docs/skills/skill-format.md)。

| skill | 用途 |
| --- | --- |
| `align-scope` | 动手前对齐范围；默认对齐，明确说开始才动手 |
| `writing-dev-docs` | 编写、修改、整理或审查仓库开发文档；代码是唯一真相 |
| `prune-prompt` | 对 skill、AGENTS.md、自定义 agent 等可复用 prompt 做冗余测试；手动调用 |
| `fresh-code-review` | 派发全新上下文的子代理评审改动，按需求与代码质量分级返回问题 |
| `agents-draft` | 把本会话已加载的或用户点名的指令文件放进草稿箱，审阅后一次性写回 |
| `more-ideas` | 没灵感、卡住时用启发式角度抛出能激活思考的想法，不做选项清单、不替用户定方案；手动调用 |
| `list-options` | 待定选择列出可行方案同标准对比；有明显最优直接指出，确实各有代价才权衡；手动调用 |
| `no-fluff` | 少废话：只说会改变判断或动作的内容，答非所问也算废话 |

这里只列常用推荐，其余 skill 与说明见 [`docs/skills/`](docs/skills/)。这些 skill 都装到全局，先看有哪些：

```sh
npx skills add FossenWang/agent-toolkit --list
```

安装需要的：

```sh
npx skills add FossenWang/agent-toolkit -s '<name>' -a codex -g
```

从源码安装全部：

```sh
npx skills add ./skills -s '*' -a codex -g
```

`-g` 必带，装到 `~/.agents/skills`；`-s '*'` 表示全部 skill。细节见 [npx-skills-cli.md](docs/skills/npx-skills-cli.md)。

## OpenCode agent

源码在 `opencode/agents/`，开发与注意事项见 [developing.md](docs/opencode/agents/developing.md)。

| agent | 用途 |
| --- | --- |
| `prudence` | 谨言慎行，别名慎行者；可作主 agent 或子 agent |

`opencode/agents/` 是源码目录，OpenCode 不会自动加载；复制到 `~/.config/opencode/agents/` 或项目的 `.opencode/agents/` 后生效，详见 [prudence.md](docs/opencode/agents/prudence.md)。

## OpenCode 插件

源码在 `opencode/plugins/<name>/`，目录名就是插件 id；开发与测试见 [developing.md](docs/opencode/plugins/developing.md)、[testing.md](docs/opencode/plugins/testing.md)。

| 插件 | 用途 |
| --- | --- |
| `clean-tmp` | 清扫 OpenCode 自己的临时目录，供容器环境使用 |
| `title-local` | 用首条消息生成会话标题；付费或无法判定的模型本地生成，免费模型默认放行给 OpenCode |
| `warm-sessions` | 按会话保温 prompt cache，默认手动开启；`warmOnFirstOutput` 可让新建顶层会话在首次输出时自动开启；标题标记 Scheduled 🌞 / Stopped 💤 / Off 无标记 |

插件的安装方式见 [插件开发](docs/opencode/plugins/developing.md)，各插件的配置见各自文档；需要传 options 时必须用 `opencode.jsonc` 的 `plugins` 对象写法显式引用。

## License

MIT
