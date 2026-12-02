# M3 design — teams, tasks, delegation, and budget

Status: **Slice 1 implemented on `feat/m3-teams` (TEAM-01).** TEAM-02 (delegation), TEAM-03 (shared tasks and synthesis), and TEAM-04 (global budget) are designed here and remain planned. TEAM-01 moves to Done only when the offline, UI, and Linux evidence recorded in `docs/requirements-matrix.md` passes; Slice 2–4 remain unimplemented.

## Scope and M3 exit gate

Requirements: TEAM-01, TEAM-02, TEAM-03, TEAM-04, all P1.

The milestone is complete when a two-agent team completes a scripted coordinated task, delegation stays within policy, restart preserves task state, and a forced loop stops at the global budget without an extra model call.

Slice 1 covers only reusable teams and team mentions. It does not create tasks, parse delegation directives, or enforce the task budget.

## State v9

State version **9** is additive from v8. Loading a v8 state yields safe defaults and saves as v9 on the next write.

```js
{
  version: 9,
  teams: [
    {
      id: string,
      name: string,
      purpose: string,        // optional, stored as ""
      leadAgentId: string,
      memberIds: string[],
      enabled: boolean
    }
  ],
  tasks: [],                 // Slice 2 fills this
  executions: [
    {
      // existing fields...
      rootOriginId: string | null,      // root message for this chain
      parentExecutionId: string | null, // parent execution, null at top level
      depth: number,                    // 0 at top level
      delegatedBy: string | null,       // agent ID that issued the delegation
      taskId: string | null,
      teamId: string | null             // team mention that started the execution
    }
  ]
}
```

Migration rules:

- Missing `teams` or `tasks` load as `[]`.
- Loaded teams are normalized field by field (string name/id, array member IDs, `enabled !== false`).
- A v8 execution without the new fields gets `rootOriginId = originId`, `parentExecutionId = null`, `depth = 0`, `delegatedBy = null`, `taskId = null`, `teamId = null`. Terminal status and history are unchanged.
- New top-level executions record `rootOriginId = originId`, `depth = 0`, and null parent/delegator/task. `teamId` is set when the mention resolved through a team.
- No attachment, room, receipt, approval, or session schema changes.

## Teams (TEAM-01)

A team is a reusable named group with one lead and explicit members.

### Validation

- `name` is required, trimmed, at most 60 characters, single-line (no interior CR/control characters), and case-insensitively unique among teams.
- A team name cannot equal any agent name (case-insensitive) and cannot be the exact reserved mention `everyone`. A longer name such as `Everyone Crew` is allowed and resolves by longest match. Agent creation and rename apply the same collision rule in reverse, so the two namespaces never collide. Agent identity names and node IDs also reject interior CR/control characters.
- `leadAgentId` is required, must be a known agent, and must be in `memberIds`.
- `memberIds` is required on create, must contain known agent IDs, is deduplicated in order, and cannot be empty.
- `purpose` is optional, at most 240 characters, and defaults to `""`.
- `enabled` defaults to true.
- Removing an agent removes it from every team. If the removed agent was the lead, the team is disabled and its lead is cleared; an operator must edit the team before it can be mentioned again.
- Deleting a team removes only the team definition. Agents, rooms, messages, and executions remain.

### Mention resolution

Team mentions use the same start-of-message grammar as agent mentions. The resolver builds one consumption candidate list from all known team names (enabled and disabled) and all known agent names, but expands only enabled members of the current room. It repeatedly takes the longest matching name that ends at a word boundary, consumes it, and skips punctuation/whitespace before the next `@`.

- The longest team/agent candidate is evaluated before the `@everyone` keyword; only a standalone word-boundary `@everyone` whose length is not extended by a team/agent name selects the whole room. `@Everyone Crew` therefore addresses the team, while `@everyone` and `@everyone status` remain the keyword.
- A matched target that is disabled or outside the room consumes the token, contributes zero recipients, and never falls through to the keyword or a shorter name. This includes a disabled team named `Everyone Crew` and a disabled agent named `Everyone Bot`.
- An enabled team expands to the intersection of its members, enabled agents, and the current room's members.
- Explicit agent mentions and team expansions are deduplicated while preserving first-selected order.
- A team with zero enabled room members is still consumed but contributes no recipients; the message posts without execution.
- `@everyone` keeps its existing room-member meaning and consumes no team. A bare keyword still wins over an exact same-length candidate such as an agent named `Everyone`.
- The existing six-recipient cap applies after expansion and deduplication; exceeding it returns the existing actionable `409` and starts no work.
- Team `teamId` is recorded on executions created by that request. If multiple teams are mentioned, the first mentioned team that contains an agent annotates that agent's execution.

### APIs

- `GET /api/teams` → `{ teams: [...] }`.
- `POST /api/teams` → created team (`201`). Body: `name`, `purpose`, `leadAgentId`, `memberIds`, `enabled`.
- `PATCH /api/teams/:id` → updated team (`200`); omitted fields keep their value.
- `DELETE /api/teams/:id` → `{ removed: id }` (`200`).
- `/api/state` includes `teams` and `tasks` (empty in Slice 1) and delegation limits.

Snapshot limits:

```js
{
  maxTurnsPerRequest: 6,
  maxAttachmentBytes: 8 * 1024 * 1024,
  maxAttachmentsPerMessage: 4,
  maxDelegationDepth: 2,
  maxDelegationFanout: 3,
  maxTaskTurns: 6
}
```

### UI

- The mention row renders team chips before agent chips. A chip appears only when the team is enabled and at least one of its members is an enabled member of the current room. Clicking inserts `@TeamName`.
- The execution directory gains a Teams section: count, create button, and one row per team showing name, member count, lead, and enabled/disabled state. Clicking the row address control (or a mention chip) inserts `@TeamName`.
- The team dialog edits name, purpose, lead (all agents, including disabled ones), member checkboxes, and the enabled flag. The dialog auto-checks a newly selected lead and refuses to submit when the lead is not checked. Delete requires confirmation and states that agents/history are preserved.
- Layout reuses the existing management dialog and member-option styles; at 390 px the dialog fits the viewport and member options collapse to one column.

## Tasks and synthesis (TEAM-03, Slice 2)

A team mention starts one task. The task is persisted with the originating message and room.

```js
{
  id, roomId, originId, teamId,
  ownerAgentId,
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "interrupted" | "unknown",
  rootExecutionIds: string[],
  synthesisMessageId: string | null,
  createdAt, updatedAt, completedAt
}
```

- **Owner:** the lead when it is enabled and in the room; otherwise the first expanded room member. Exactly one owner per task.
- **Status:** derived from child executions. Any unknown/interrupted child makes the task unknown/interrupted; otherwise any failed child makes it failed; otherwise any active child keeps it queued/running/waiting; only all-completed becomes completed.
- **Synthesis:** when the last child reaches a terminal state, the Hub posts exactly one deterministic synthesis message in the originating room. It lists each execution's agent, status, reply link, and failure text (redacted) and marks the owner. The message carries `taskId` and a stable `originId` equal to the originating message.
- **Exactly once:** synthesis is guarded by `synthesisMessageId` under the per-room save queue; restart scans tasks with all-terminal children and no synthesis and posts once. A restart during posting is resolved by checking for an existing synthesis message for the task before creating another.
- Deleting a room deletes its tasks and synthesis messages with the rest of the room history.
- The UI adds a task card in the originating room with owner, derived state, child links, and the synthesis.

## Delegation (TEAM-02, Slice 3)

An agent reply may carry explicit line-start directives:

```text
@delegate @AgentName: instruction
```

- Directives must start a line. At most three directives per reply. They are removed from the visible reply text after parsing.
- Each directive creates a child execution with `parentExecutionId`, `rootOriginId` equal to the chain root, `depth = parent.depth + 1`, `delegatedBy = parent.agentId`, and the same `taskId`/`teamId` when present.
- Policy:
  - maximum depth 2 (top-level = 0);
  - maximum fan-out 3 children per execution;
  - maximum 6 total task turns (top-level + children);
  - no re-targeting an agent already present in the same chain;
  - target must be an enabled room member; unknown, disabled, out-of-room, or duplicate targets are rejected.
- An over-policy directive stops before any model call and records one actionable system warning event; other valid directives in the same reply may still run. A reply with only rejected directives keeps its visible text.
- Child execution links are shown on the parent execution and in the task card.

## Global budget and anti-loop (TEAM-04, Slice 4)

- Budget is per task and persisted: `turnsUsed`, `maxTurns = 6`. It is charged deterministically when an execution is created, before dispatch.
- A delegation that would exceed the remaining budget is rejected without a model call and records one warning; the chain stops.
- The existing `@everyone` six-recipient `409` behavior is preserved. The task budget is separate from, and never widens, that request cap.
- Restart preserves `turnsUsed`; no duplicate execution is created for a turn already charged.
- The forced-loop acceptance creates a scripted self-perpetuating chain and asserts exactly six turns, one warning, and no seventh prompt.

## Restart and idempotency

- Teams and tasks are ordinary persisted state; startup recovery does not rerun terminal work.
- Recovery marks unfinished child executions `unknown` as it does today, and task derivation then reflects that outcome.
- Synthesis and task status updates are idempotent on restart via persisted IDs and the room-scoped receipt/save queue.
- No delegation directive is replayed after restart unless it produced a persisted queued child.

## Slice plan

| Slice | Requirements | Contents | Exit evidence |
|---|---|---|---|
| 1 | TEAM-01 | State v9 foundation, teams model/CRUD, name and mention validation, team expansion, team chips and management UI, review hardening (`@everyone`-prefixed names, retry provenance, control characters, row address) | Offline team CRUD/validation/mention/limits/retry tests; UI desktop and 390 px; Linux `node:22` suite; check |
| 2 | TEAM-03 | Task creation on team mention, owner, derived status, deterministic synthesis, restart safety, task card | Scripted two-agent team task completes with one synthesis; restart preserves task state |
| 3 | TEAM-02 | Directive parser/stripping, child executions, policy limits, warnings, parent/child UI | Scripted delegation within policy; over-policy stops before a model call |
| 4 | TEAM-04 | Persisted per-task budget, charge-before-dispatch, forced-loop stop, existing `@everyone` behavior | Forced chain stops at exactly six turns with one warning |

## Tests

Slice 1 offline:

- v8 state loads with `teams: []`, `tasks: []`, and defaulted execution provenance; the next save is v9.
- Team create/list/update/delete; unknown IDs, empty members, absent lead, lead-not-member, overlong fields, and reserved `everyone` are rejected.
- Case-insensitive duplicate team names and agent/team name collisions in both directions (create, rename agent, rename team).
- Longest-name mention wins between overlapping team and agent names; team expansion is room-filtered, enabled-only, deduplicated with explicit mentions, and consumes punctuation correctly.
- A team with zero enabled room members yields no recipients; a disabled team is not mentionable.
- An `@everyone`-prefixed team name (`Everyone Crew`) addresses only its enabled room members; bare word-boundary `@everyone` still addresses the room.
- A disabled `Everyone Crew` team, a disabled `Everyone Bot` agent, and a normal disabled team name are consumed with zero recipients, create no executions, and do not broadcast; bare `@everyone` and ordinary names are unaffected.
- Interior CR/control characters are rejected in team names and agent name/node identity.
- A retried execution preserves `rootOriginId`, parent/depth/delegator, taskId, teamId, and promptText.
- Executions started by a team mention carry `teamId`, `rootOriginId`, and `depth: 0`.
- A team expansion over six recipients returns `409` and creates no message or execution.
- Removing a team lead disables the team; team state survives restart.

Slice 1 UI:

- Team chip appears only with an enabled room member, inserts the mention, and survives edit.
- The team-row address control inserts the mention without throwing.
- Team dialog create/edit/delete, lead/member checkboxes, viewport fit at desktop and 390 px.
- No browser runtime exceptions or horizontal overflow.

Later slices add scripted task/synthesis, delegation policy, and forced-loop tests described above.

## Open decisions

1. Should a team mention with zero enabled room members post a warning, or stay silent? Slice 1 posts the message with no execution and no warning, matching an unmatched mention.
2. Should deleting a team be blocked while a task from that team is active? Slice 1 has no tasks; Slice 2 should decide (current expectation: block or detach).
3. Should synthesis include raw child reply text in the card, or only a link and a short status? The design assumes links plus redacted status.
4. Should delegation directive names use exact agent names only, or allow team names to delegate to a team? The design assumes agents only; a team target could be a Slice 4 extension.
5. Should the task budget count user-initiated top-level turns or only delegated turns? The design charges every task turn, including the top-level ones, so the six-turn cap is absolute.

## Non-goals

- Cross-node teams beyond the existing agent/node model.
- Simultaneous multi-owner tasks or task reassignment.
- Delegation to unknown, disabled, or out-of-room agents.
- Changing the existing `@everyone` six-recipient rule.
- Automatic prompt rewriting for delegation or generated files.
