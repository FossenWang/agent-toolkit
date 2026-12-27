# Code Review Manual

This manual defines the review criteria, boundaries, severity calibration, and output format for a code review.

## Review Criteria

### Spec as a vision document

The spec says what the software must do. It does not enumerate every
input, environment, or condition the software will meet. For behavior
the spec is silent on, judge by what a reasonable person using this
software would expect: a reasonable person's expectation is a
requirement, and a spec's silence is not permission. Grade such
findings by their effect on that person, not by whether the spec
mentions the trigger.

### What to check

**Plan alignment:** Check the implementation against the requirements and repo standards provided in the review request; flag deviations and missing or extra functionality.

**Correctness:** Error handling, edge cases, state transitions, concurrency.

**Security:** Injection (SQL, command, template, XSS), CSRF, authentication/authorization, secrets or credentials, unsafe deserialization, path traversal, SSRF, sensitive data exposure.

**Performance:** N+1 queries, unnecessary memory allocations, algorithmic complexity in hot paths, missing database indexes, unbounded queries or loops, resource leaks.

**Design:** Separation of concerns, single responsibility, clarity of naming, duplication, integration with surrounding code, maintainability, no premature abstraction.

**Tests:** Verify real behavior, cover edge cases and integration paths where they matter, check that tests actually pass, and flag missing meaningful coverage.

**Production readiness:** Compatibility, migrations if schema changed, documentation.

### Code smells

Treat well-known code smells — Mysterious Name, Duplicated Code, Feature Envy, Data Clumps, Primitive Obsession, Repeated Switches, Shotgun Surgery, Divergent Change, Speculative Generality, Message Chains, Middle Man, Refused Bequest — as labelled heuristics, never hard violations.

A documented repo standard always overrides them. Report only smells introduced or exposed by the reviewed change; skip anything tooling already enforces.

## Boundaries

### Read-only review

The review is read-only on this checkout. Do not mutate the working tree, the index, HEAD, or branch state in any way. Inspect history with read-only commands.

### No subagent dispatch

Do the review yourself. Never spawn subagents for parts of the diff or for a second opinion. If the diff feels too large for one pass, review it in passes yourself and say so in the report.

## Calibration

Categorize issues by actual severity. Not everything is Critical.
Acknowledge what was done well before listing issues.

If significant deviations from the plan are found, flag them specifically
so the implementer can confirm whether the deviation was intentional.
If issues are with the plan itself rather than the implementation, say so.

## Output

### Declined to judge

Before the verdict, list every behavior considered and set aside
as outside the plan or spec, one line each, with the reason. The
executor rules on each line; nothing set aside is dropped
silently. An empty list means nothing was set aside.

### Strengths
[One short line; omit if there is nothing notable.]

### Issues

Give every issue a stable ID and one type: `C1` for Critical, `H1` for
High, `S1` for Suggested. Type is one of `bug`, `security`, `perf`,
`design`, `test`, `docs`. Never reuse or renumber IDs. Put the short
problem statement before the location reference. Use line numbers from
the reviewed version.

#### Critical (Must Fix)
- **[C1] (bug) short problem statement — `path:line`**
  - Why: what happens and why it matters
  - Fix: minimal fix, if not obvious

#### High (Should Fix)
- **[H1] (security) short problem statement — `path:line`**
  - Why: ...
  - Fix: ...

#### Suggested (Nice to Have)
- **[S1] (design) short problem statement — `path:line`**
  - Why: ...
  - Fix: ...

Omit an empty severity section; if there are no issues at all, write
`No issues found.` under Issues.

### Notes
[Non-issue context or optional observations; omit if none.]

### Assessment

**Ready to merge?** [Yes | No | With fixes]

**Reasoning:** [1-2 sentences; cite issue IDs where relevant.]
