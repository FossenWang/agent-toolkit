# OpenCode 插件开发

源码在 `opencode/plugins/<name>/`，目录名就是插件 id；本目录放说明文档。其他 harness 的插件文档放到 `docs/<harness>/plugins/`。

## 维护约定

- 一个插件一个目录，目录名就是插件 id；说明文档放 `docs/opencode/plugins/<name>.md`。文档较多时放 `docs/opencode/plugins/<name>/`，按主题分文件（如 `design.md`、`implementation.md`、`verification-guide.md`：功能设计、实现方案、验证方法）；文档职责与 ADR 写法见 [文档与 ADR 写法](../../writing-docs.md)。
- 安装方式统一见下方「安装」；各插件文档只写自己的配置项，并链接到本节。
- 插件之间不互相 import。
- 插件行为变更时同步更新对应文档；索引页不写易变数字（用例数等）。

## 安装

源码在 `opencode/plugins/<name>/`。两种加载方式二选一：

- 在 `opencode.jsonc` 的 `plugins` 引用源码目录（需要传 options 时必须用对象写法）。必须指向**目录**，指向单个文件会被忽略；路径被 watcher 监听，改源码即时生效，无需重启服务。

  ```jsonc
  {
    "$schema": "https://opencode.ai/config.json",
    "plugins": ["/Path/to/agent-toolkit/opencode/plugins/<name>"]
  }
  ```

- 复制到全局发现目录 `~/.config/opencode/plugins/`（无法传参，使用默认值）：

  ```sh
  cp -r opencode/plugins/<name> ~/.config/opencode/plugins/
  ```

两种方式不要同时用，否则同一插件加载两次。用 `opencode plugin list` 检查，同一 ID 出现两次就是重复了。

测试约定见 [testing.md](testing.md)。
