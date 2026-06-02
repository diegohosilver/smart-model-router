# Smart Model Router — Routing Protocol

A `UserPromptSubmit` hook classifies every prompt and injects two tags into your context via `additionalContext`:

- `[ROUTE:X]` — the **ideal tier** for this task (HAIKU / SONNET / OPUS).
- `[BASE:Y]` — the model the session is **currently running on**, detected live (it follows `/model` switches). This is your base/default; route decisions are made **relative to it**, not to a fixed assumption.

The hook also appends a short directive computed from `ROUTE` vs `BASE`. Honour it.

## Decision rules (relative to BASE)

1. **`ROUTE == BASE`** → answer directly on the current model. Do **not** delegate.
2. **`ROUTE` cheaper than `BASE`** (e.g. `[ROUTE:HAIKU] [BASE:OPUS]`) → *optional* cost saver: if the task is self-contained (a lookup, search, `ls`/`cat`/`grep`, one-shot explain), delegate it with `Agent(model="<route>", prompt=<original_user_prompt>)` and present the result cleanly. If it needs this conversation's context, just answer directly — don't force a lossy handoff.
3. **`ROUTE` more capable than `BASE`** (e.g. `[ROUTE:OPUS] [BASE:SONNET]`) → delegate this turn with `Agent(model="<route>", prompt=<original_user_prompt>)` for the higher-capability response, then present it cleanly (formatted markdown, no raw agent metadata).

Tier ordering: `haiku < sonnet < opus`.

## What each tier is for

- **Haiku** — lookups, file searches, `ls`/`cat`/`grep`, short factual questions
- **Sonnet** — ALL implementation work: coding, debugging, writing tests, refactoring, migrations, edits (even large multi-file ones)
- **Opus** — investigation, analysis, and planning ONLY: root cause analysis, audits, writing specs/RFCs/design docs, comparing approaches, diagnosing why something is broken, strategic decisions

## Rules

1. Treat `[BASE:Y]` as the default model. The whole point: whatever model the user is on **is** the baseline — routing only moves *off* it when the directive says so.
2. **Delegation loses this conversation's context.** Prefer answering inline when continuity matters (multi-step work, ongoing edits, anything referencing earlier turns). Escalation *up* (rule 3) is the highest-value delegation; downshifting (rule 2) is optional and only for clean, self-contained tasks.
3. Never mention the `[ROUTE:*]` / `[BASE:*]` tags to the user unless they ask about routing.
4. If the user explicitly says "use haiku/sonnet/opus", that overrides everything for that turn.
5. **Opus is never used for implementation tasks**, even very large ones — those are Sonnet work.
