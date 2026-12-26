# OpenCode 插件开发

源码在 `opencode/plugins/<name>/`，目录名就是插件 id；本目录放说明文档。其他 harness 的插件文档放到 `docs/<harness>/plugins/`。

## 维护约定

- 一个插件一个目录，目录名就是插件 id；说明文档放 `docs/opencode/plugins/<name>.md`。文档较多时放 `docs/opencode/plugins/<name>/`，按主题分文件（如 `design.md`、`implementation.md`、`verification-guide.md`：功能设计、实现方案、验证方法）；文档职责与 ADR 写法见 [文档与 ADR 写法](../../writing-docs.md)。
- 安装与配置写在每个插件的文档里。加载方式二选一：`opencode.jsonc` 的 `plugins` 引用源码目录（需要传 options 时必须用对象写法），或复制到 `~/.config/opencode/plugins/` 自动发现（无法传参，使用默认值）。不要两种方式同时用。
- 插件之间不互相 import。
- 插件行为变更时同步更新对应文档；索引页不写易变数字（用例数等）。

测试约定见 [testing.md](testing.md)。
