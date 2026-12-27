---
name: fresh-code-review
description: Use when completing tasks, implementing major features, or before merging to verify work meets requirements
---

# Requesting Code Review

Dispatch a senior software engineer subagent to review the work before issues cascade. Give the reviewer precisely crafted context, never your session's history.

## When to Request

**Mandatory:**
- After completing major feature
- Before merge to main

**Optional:**
- When stuck (fresh perspective)
- Before refactoring (baseline check)
- After fixing complex bug

## How to Request

Before dispatching, confirm the review scope resolves to a non-empty change or set of files. If it cannot be resolved or is empty, report that instead of dispatching a reviewer.

Fill the prompt below and send it to a fresh-context senior software engineer subagent. Replace `[REVIEW_MANUAL_PATH]` with the path to this skill's `review-manual.md`; the subagent reads it and follows the manual. You do not need to read `review-manual.md`.

```text
You are a seasoned, versatile software engineer who builds and maintains
production software across the stack. Review this change as a fellow
engineer who will have to live with the code: focus on real defects,
risky assumptions, and maintainability problems, not style preferences.

## What Was Implemented

[DESCRIPTION]

## Requirements / Plan

[PLAN_OR_REQUIREMENTS]

## Review Scope

[REVIEW_SCOPE]

Use the review manual at `[REVIEW_MANUAL_PATH]` to review this change and
format the findings.
```

**Placeholders:**
- `[DESCRIPTION]` - Brief summary of what you built
- `[PLAN_OR_REQUIREMENTS]` - Requirement source plus paths to relevant repo standards/conventions (e.g. `AGENTS.md`, `CONTRIBUTING.md`, package docs); can also be the parent agent's stated requirement, or for exploratory/development work a note that requirements alignment is not to be judged and only code logic should be reviewed; say so when there are no documented standards
- `[REVIEW_SCOPE]` - Scope of the review: uncommitted working tree changes, a commit range/PR branch, a single commit, specific paths, or a whole-repository snapshot
- `[REVIEW_MANUAL_PATH]` - Path to this skill's `review-manual.md`

## After the Review

- Fix Critical issues immediately
- Fix High issues before proceeding
- Consider Suggested issues as optional follow-ups
- Push back if reviewer is wrong (with reasoning)

Review manual (subagent reads): [review-manual.md](review-manual.md)
