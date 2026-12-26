# ADR Format

ADRs are sections inside the topic doc they belong to, not separate files. There is no `docs/adr/` directory, no numbering, and no Status field.

## Where a decision lives

- Every decision has one owning topic doc: the doc about the thing the decision is about.
- A decision that spans topics goes in the most upstream topic doc that constrains them (for example the architecture overview or the doc closest to the shared mechanism). Other topic docs link to it rather than repeating it.
- If no topic doc owns the topic yet, create one. It is a normal end state, not a fallback.
- Do not start a separate decisions file for a topic. If a topic doc grows too large, split it into subtopic docs and move each decision with the topic it explains.

## Template

Put a `## ADR` section at the end of the topic doc, and one `###` block per decision:

```md
## ADR

### <Short title of the decision>

<Natural narrative: start from what forced the decision or from a failure scenario, explain why the other option did not work, and end on the trade-off you chose. Length varies.>
```

That's it. There are no fixed headings or labels. Write prose that lets a future reader see why the other option was rejected. Keep the title as a descriptive phrase about the topic, not a question.

Write only what prevents the decision from being re-litigated. Leave measured numbers, process steps, internal field names, and anything that just restates the current design to the topic doc body or the code. If the body already says it and it is the obvious choice, it is not an ADR.

## What qualifies

- **Architectural shape.** "We're using a monorepo." "The write model is event-sourced, the read model is projected into Postgres."
- **Integration patterns between contexts.** "Ordering and Billing communicate via domain events, not synchronous HTTP."
- **Technology choices that carry lock-in.** Database, message bus, auth provider, deployment target. Not every library: just the ones that would take a quarter to swap out.
- **Boundary and scope decisions.** "Customer data is owned by the Customer context; other contexts reference it by ID only." The explicit no-s are as valuable as the yes-s.
- **Deliberate deviations from the obvious path.** "We're using manual SQL instead of an ORM because X." Anything where a reasonable reader would assume the opposite. These stop the next engineer from "fixing" something that was deliberate.
- **Constraints not visible in the code.** "We can't use AWS because of compliance requirements." "Response times must be under 200ms because of the partner API contract."
- **Rejected alternatives when the rejection is non-obvious.** If you considered GraphQL and picked REST for subtle reasons, record it; otherwise someone will suggest GraphQL again in six months.

## Editing and superseding

- To clarify or adjust a decision, edit its current conclusion in place; do not add another block.
- To overturn or replace it, rewrite the block to the current conclusion and add one history line at the end: `History: YYYY-MM <old conclusion in one sentence>, superseded by <title/location>.` The old full text stays in git.
- Check whether the new decision is an evolution of an existing one first; if so, edit that block instead of adding a new one.
