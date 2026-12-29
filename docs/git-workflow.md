# 分支与发版

本仓库不接受 PR，也没有 PR 流程。

`main` 是稳定线，`develop` 是日常线。功能在 `feature/*` 上开发，rebase 后合入 `develop`；热修按需落到 `main` 或 `develop`；`main` 只接受 `develop` 和 `hotfix/*` 的合入；约定要求快进，不要对 `main` 勾 `need-merge-commit`。

合入由 `merge-branch.yml` 完成，认三条：**已 rebase、可快进**，**测试通过**，以及 **`main` 的来源限制**（只接受 `develop` 或 `hotfix/*`）。测试跑在要推送的那个提交上，绿了才推送，失败什么都不动。

## 分支角色

| 分支 | 角色 | 来源 | 落点 | 可改写 |
| --- | --- | --- | --- | --- |
| `main` | 稳定线，默认分支 | `develop` / `hotfix/*` | — | 永不 |
| `develop` | 日常不稳定版 | `main`（热修同步） | `main`（发版） | 永不 |
| `feature/*` | 功能开发 | `develop` | `develop` | 可以 |
| `agent/*` | agent使用的日常开发分支 | `develop` | `develop` | 可以 |
| `hotfix/*` | 线上修复 | `main` 或 `develop` | `main` / `develop` | 可以 |

`agent/*` 是 agent 日常开发工作的分支，一些不成完整功能的小改动不必开专门的 feature 分支，直接在此分支开发，让 agent 自主提交和推送，不要在 `main` 和 `develop` 分支开发。

## 不变量

1. `main` 只接受 `develop` 和 `hotfix/*` 的合入，约定要求快进，不接受直接提交；`need-merge-commit` 不应用于 `main`（工作流当前不校验这一点）。
2. 合入前分支必须 rebase 到目标，具备可快进状态；把 `main` 合回 `develop` 时例外，那是本地普通合并。
3. 发版前 `main` 必须是 `develop` 的祖先，否则说明热修还没合回 `develop`。
4. `main` 和 `develop` 永不改写，任何情况下都不 force push。
5. 合入后分支保留，方便在同一个分支上继续修问题。

## 合并

合入统一走 `merge-branch.yml`，不要本地合并后直推。它保证三件事：合入前检查可快进、测试跑在真正要推送的提交上、`main` 的来源受控。

触发工作流前先确认分支已推到远端：`git ls-remote origin refs/heads/<branch>` 应等于 `git rev-parse HEAD`。推送超时或被管道吞掉退出码时不能当作成功；远端分支还是旧提交时，工作流会因为分支与目标仍同提交而“成功”，但实际没有合入任何提交。

```sh
git ls-remote origin refs/heads/feature/x && git rev-parse HEAD
gh workflow run merge-branch.yml --ref main \
  -f branch=feature/x -f target=develop
```

工作流输入（`branch`、`target`、`need-merge-commit`）见 `.github/workflows/merge-branch.yml` 的 `workflow_dispatch.inputs`。

合入 `main` 成功后会再触发一次 `ci.yml`，跑在新提交上。`GITHUB_TOKEN` 的 push 不会触发其他 workflow，少了这一步，`main` 的 CI 记录和徽章会停在旧提交。合入 `develop` 不补跑：门禁测试（`bun run test` 与 smoke）已经跑过，但 `ci.yml` 额外覆盖的 `typecheck:tsc` 不会重跑，需要时手动触发。

- 不勾 `need-merge-commit`：直接把分支推到目标；目标是分支的祖先，所以是快进。
- 勾选：以目标为基点先生成合并提交，再测试、再推送；前提仍是可快进，不放松 rebase 要求。
- 只保护 `main`：来源不是 `develop` 或 `hotfix/*` 一律拒绝；`develop` 不限制来源。
- 任何一步失败都不推送，远端保持原样。

唯一的例外是把 `main` 合回 `develop` 的热修同步：那是本地普通合并，原因见「热修」。

## 常用路径

### 功能

```sh
git switch develop && git switch -c feature/x
# 开发、提交
git fetch origin && git rebase origin/develop
git push -u origin feature/x
gh workflow run merge-branch.yml --ref main -f branch=feature/x -f target=develop
```

### 热修

只在必要时使用，落在哪个分支按现场决定：

| 情况 | 目标 |
| --- | --- |
| `main` 与 `develop` 刚同步过，或 bug 只存在于未发布代码 | `develop` |
| 生产在旧代码上出问题，`develop` 暂时不需要 | `main` |
| 两侧都要 | 先 `main`，再把 `main` 合回 `develop` |

```sh
git switch -c hotfix/y origin/main   # 或 origin/develop
# 修复、提交
git push -u origin hotfix/y
gh workflow run merge-branch.yml --ref main -f branch=hotfix/y -f target=main
```

修复落到 `main` 后，如果 `develop` 也要带上它，就把 `main` 合回 `develop`。这一步不进 Actions：`develop` 通常已有 `main` 没有的提交，无法快进，冲突也只能人工处理。

```sh
git fetch origin
git switch develop
git pull --ff-only
git merge origin/main       # 有冲突在这里解决
bun test tests/<相关套件>   # 只跑相关套件；全量交给 CI
git push
```

上面只跑 bun 套件；涉及 bats 套件时改用 `bun run test:bats` 或 `bash tests/run.sh --filter ...`。

`git merge` 本身会产生合并提交，不要加 `--ff-only`。测试在推送前跑过，`develop` 一般不会红。时机自行决定，推迟到发版前也可以；发版时的快进检查会失败并提示先同步。

冲突复杂、想先让 Actions 验证时，把结果放到分支上再走合并流程：

```sh
git fetch origin
git switch -c hotfix/merge-main-into-develop origin/develop
git merge origin/main
git push -u origin hotfix/merge-main-into-develop
gh workflow run merge-branch.yml --ref main \
  -f branch=hotfix/merge-main-into-develop -f target=develop
```

### 发版

```sh
gh workflow run merge-branch.yml --ref main -f branch=develop -f target=main
```

快进，`main` 与 `develop` 同树。

## 合并方式一览

| 用途 | 合并提交 | 快进要求 |
| --- | --- | --- |
| 日常功能 → `develop` | 无 | 必须已 rebase |
| 大型功能 → `develop` | 勾选 `need-merge-commit` | 必须已 rebase |
| `hotfix/*` → `main` | 无 | 必须已 rebase |
| `develop` → `main`（发版） | 无 | 必须已 rebase |
| `main` → `develop`（热修同步） | 有 | 本地合并，不走 Actions |

## 历史约定

- 看功能级历史用第一父链：`git log --first-parent --oneline main`
- 整段回退带合并提交的功能：`git revert -m 1 <merge-commit>`
- 已合入的提交不改写：不 squash，不 rebase `develop`，不改写 `main`
- 分支保留后继续提交再 rebase 到目标分支，已在目标历史里的提交会按祖先关系被跳过，只留下新提交

## 尚未落地

- 按版本打 tag 与 Release
- 远端旧分支的定期清理
