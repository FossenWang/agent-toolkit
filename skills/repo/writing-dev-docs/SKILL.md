---
name: writing-dev-docs
description: Use when writing, updating, trimming, or reviewing repository development docs (the notes, conventions, and verification guides that support a repository's code).
---

# writing-dev-docs

## Workflow

If the repo has its own documentation conventions, follow them too. The defaults below only fill gaps and apply only when the user was silent.

**Which docs**

- If the user named files or directories, or the conversation already settled on the doc, work on those; ask once if the target file is unclear.
- If the working tree has changes, stay within them. Review the changed docs; if only code changed, find the development docs it affects; treat new docs as new docs. Don't widen to the whole repo.
- Otherwise, ask the user which docs to work on (a specific path, a subdirectory, or the whole repo); don't scan the repo on your own.

**What to do**

- If the user says "review", "take a look", or "give me a list", stay read-only, give your judgments with evidence, and change no files. When several docs are in play, judge every file, skip none, check cross-doc repetition and contradictions, and don't split them into single-file runs.
- If the user says "tidy", "trim", "update", or "sync", edit the target docs. For "update" or "sync", find the docs affected by the code change first.
- If the user didn't say whether to review or edit, default to editing when the target docs are clear, and report what you changed and why. If they aren't clear, ask first.
- Stop and ask before crossing the boundary, deleting a business-meaningful rule or decision (check git history first), or taking on many files; you can also list the files first and work in batches.

## Writing guide

Development docs are read by both people and agents, with agents as the primary reader. Write for both; what helps an agent read a doc (clear pointers, short sections, exact terms) should also help a person, and the two should not conflict. To learn how to write for agents, load the `writing-for-agents` skill with the Skill tool.

### What counts as a development doc

A document counts as a development doc when it describes how the codebase currently works, its maintenance conventions, how to run / test / verify it, or why a decision was made, and its readers are the people and agents who work on the code. Code is the source of truth. Functional design, implementation design, and verification-method docs about current implementation and behavior count too, even if the title says "design"; judge by content, not by title. Repository convention entry points and writing-spec docs for maintainers and agents also count. Reasons and trade-offs in ADRs belong here because code cannot capture them.

Docs that are not development docs include user-facing product docs, API reference, and tutorials (authority is the public contract); **requirements, design proposals, specs, and RFCs that precede or stand apart from code to guide future work** (authority is the document's intent; detail is the point); change logs, release notes, meeting notes, and historical archives (time-bound records); generated docs (change the source and regenerate, never hand-edit); licenses and compliance text; reusable skill bodies and custom prompt files themselves (their writing conventions live elsewhere). Process states and approval records follow local conventions. Skip docs that are not development docs, and say so.

### What belongs in a development doc

For each block of content, check it against its source of truth first, then apply the test.

**Check against the source of truth.** Check symbols, signatures, CLI flags, paths, config keys, versions, behavior, examples, and links against the code, config, tests, or docs they come from, not from memory. Prefer read-only checks such as `--help` and link checks. If an example is not entirely read-only, don't run it; judge from the text whether it is correct and whether it is needed. If you cannot verify something, say what is missing instead of stating it as fact. Don't settle for "it looks right".

**Apply the test.** **Does the target reader need to know this, and can they get it reliably from code, configuration, tests, upstream docs, or commands?** If not, keep it. If they can, drop it or replace it with a pointer. If it belongs to a different reader or place, move it. New docs and cleanup use the same test; cleanup is just running it over what already exists.

**Keep** what the code cannot tell its readers, such as reasons and trade-offs, hidden conventions, safety boundaries, entry points, pitfalls, and how to verify. **Cut** what the code, config, tests, or upstream docs already say (signatures, field lists, implementation steps), plus filler, stale paths or versions, dependency groups, redundant examples, and references to files outside the repo.

**Move** content that belongs elsewhere. Package-level notes go to the package's docs, implementation detail to code comments or docstrings, and anything written for a different reader to that reader's doc.

**Rewriting or deleting.** When you compress or rewrite, keep the reasons, trade-offs, external constraints, and hidden conventions. Delete a section or file once nothing meaningful is left.
