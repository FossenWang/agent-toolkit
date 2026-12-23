---
name: commit
description: 'Use when the user wants to commit changes or says commit. Writes Conventional Commits messages from the diff; not for message-only requests or history changes.'
license: MIT
---

# Git Commit

Write the commit message in Conventional Commits style. Before writing it, read the repository's own rules (commitlint config, `CONTRIBUTING.md`, recent `git log --oneline -10`); if they differ, follow the repository.

## Workflow

1. Inspect staged, unstaged, and untracked changes. If nothing is changed, check whether a merge is in progress; otherwise tell the user instead of making an empty commit.
2. Stage from the repository root. If an operation is in progress (merge, cherry-pick, revert, rebase, or `git am`) or unmerged files exist, do not unstage or split: stop for a rebase or `git am`; for merge, cherry-pick, or revert, stage only resolved files after `git diff --check` and ask the user about binary or structural conflicts.
3. Otherwise keep one logical change per commit: unstage other changes, quote globs, put `--` before paths, never use `git add -p` or `git add -i`, review the staged file list, and do not commit secrets.
4. If a merge, cherry-pick, or revert is in progress, use `git commit --no-edit`; otherwise write the message from the diff (a message file for long messages).
5. Confirm the new commit contains only intended files and leave unrelated working-tree changes alone.

## Safety

- Do not change Git configuration or bypass hooks unless the user says so.
- If a hook fails, fix it, restage, and commit again; do not amend.
- Do not rewrite history, push, or force push unless the user says so.
