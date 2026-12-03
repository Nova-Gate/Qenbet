# M3 design — teams, tasks, delegation, and budget

Status: **Slices 1–4 implemented:** TEAM-01 at `1204b14`, TEAM-03 at `eab2567`, TEAM-02 at `d76d50f`, and TEAM-04 at `bfd3722`. Slices 1–4 are Done on the offline, UI, and Linux evidence recorded in `docs/requirements-matrix.md`; the M3 exit gate is demonstrated by a scripted two-agent team task, policy-bounded delegation, restart recovery, and a forced loop that stops at the task budget.

## Scope and M3 exit gate

Requirements: TEAM-01, TEAM-02, TEAM-03, TEAM-04, all P1.

The milestone is complete when a two-agent team completes a scripted coordinated task, delegation stays within policy, restart preserves task state, and a forced loop stops at the global budget without an extra model call.

Slice 1 covers reusable teams and team mentions. Slice 2 adds persisted task state, one owner, derived status, deterministic synthesis, restart safety, and the task card. Slice 3 adds controlled delegation with child executions and warnings. Slice 4 adds the task budget; no slice implements team-target delegation.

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
  tasks: [                   // Slice 2 task records
    {
      id: string,
      roomId: string,
      originId: string,
      teamId: string | null,
      teamName: string,
      ownerAgentId: string,
      status: string,
      rootExecutionIds: string[],
      synthesisMessageId: string | null,
      turnsUsed: number,               // charged roots plus accepted children
      maxTurns: number,                // 6 for every task created in M3
      createdAt: string,
      updatedAt: string,
      completedAt: string | null
    }
  ],
  executions: [
    {
      // existing fields...
      rootOriginId: string | null,      // root message for this chain
      parentExecutionId: string | null, // parent execution, null at top level
      depth: number,                    // 0 at top level
      delegatedBy: string | null,       // agent ID that issued the delegation
      taskId: string | null,
      teamId: string | null,            // team mention that started the execution
      promptText: string | null         // delegated instruction; null uses the origin text
    }
  ]
}
```

Migration rules:

- Missing `teams` or `tasks` load as `[]`.
- Loaded teams are normalized field by field (string name/id, array member IDs, `enabled !== false`).
- A v8 execution without the new fields gets `rootOriginId = originId`, `parentExecutionId = null`, `depth = 0`, `delegatedBy = null`, `taskId = null`, `teamId = null`. Terminal status and history are unchanged.
- A task without `turnsUsed` derives it once from its persisted non-retry executions (`taskId` or root ID); `maxTurns` defaults to 6. Later loads preserve the stored values, so restart never re-charges a turn.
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
- A matched target that is disabled or outside the room consumes the token, contributes zero recipients, and never falls through to the keyword or a shorter name. This includes disabled `Everyone Crew` and `Everyone Bot` names.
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
- The execution directory gains a Teams section: count, create button, and one row per team showing name, member count, lead, and enabled/disabled state.
- The team dialog edits name, purpose, lead (all agents, including disabled ones), member checkboxes, and the enabled flag. The dialog auto-checks a newly selected lead and refuses to submit when the lead is not checked. Delete requires confirmation and states that agents/history are preserved.
- Layout reuses the existing management dialog and member-option styles; at 390 px the dialog fits the viewport and member options collapse to one column.

## Tasks and synthesis (TEAM-03, Slice 2)

A team mention starts one task. The task is persisted with the originating message and room.

```js
{
  id, roomId, originId, teamId,
  teamName,                    // snapshot at task creation
  ownerAgentId,
  status: "queued" | "running" | "waiting" | "completed" | "failed" | "interrupted" | "unknown",
  rootExecutionIds: string[],
  synthesisMessageId: string | null,
  createdAt, updatedAt, completedAt
}
```

- **Creation:** exactly one task is created when a request contains a team mention that contributes at least one recipient. Multiple team mentions select the first mentioned team whose expansion contributes a recipient. No task is created when the request has no recipients, when no mentioned team contributes a recipient, or on an idempotent duplicate.
- **Owner:** the lead when it is enabled and in the room; otherwise the first expanded room member. Exactly one owner per task; the owner is never empty while a task exists.
- **Status:** derived from every task execution (roots plus delegated descendants) in this precedence: any unknown → unknown; else any interrupted → interrupted; else any failed → failed; else waiting → waiting; else running → running; else queued → queued; else completed. `completedAt` is set only when every task execution is terminal.
- **Synthesis:** when the last task execution reaches a terminal state, the Hub posts exactly one deterministic synthesis message in the originating room. It lists every execution's agent, depth, status, and either its reply message ID or a bounded redacted failure text, and names the owner. The message carries `taskId`, `originId` equal to the originating message, `authorType: "system"`, and a bounded body with no workspace paths.
- **Exactly once:** synthesis is guarded by `synthesisMessageId` and an in-process synthesizing set; the message and task pointer are persisted in one save. Delegation-warning system messages are explicitly excluded when adopting an existing synthesis message. Restart scans all-terminal tasks without synthesis and posts once. A failed save rolls back both the message and the pointer.
- **Team deletion:** blocked with `409` while any execution of a task for that team is active. Once terminal, the team may be deleted; the task and synthesis remain with the `teamName` snapshot.
- Deleting a room deletes its tasks and synthesis messages with the rest of the room history.
- The UI adds a task card under the originating user message with team/status, owner, one row per task execution (children indented with a parent jump), and the synthesis text.

Known limitation: a safe retry of a failed root or delegated child creates a new execution outside the task's execution set; the task and its already-posted synthesis remain historical. Reopening tasks on retry is a later decision.

## Delegation (TEAM-02, Slice 3, implemented)

An agent reply may carry explicit line-start directives:

```text
@delegate @AgentName: instruction
```

- Directives must be the first non-whitespace content of a line and have the form `@delegate @Name: instruction`. Ordinary prose mentions do not match. At most three directives are accepted per reply; excess directives are rejected and left visible.
- Accepted directive lines are removed from the visible reply text. If every directive is rejected, the visible text is unchanged. If stripping leaves no text, the reply says `Delegated to <names>.`.
- Each accepted directive creates a child execution through the normal queue/save/run path with `parentExecutionId`, `rootOriginId` equal to the chain root, `depth = parent.depth + 1`, `delegatedBy = parent.agentId`, the same `taskId`/`teamId`, `agentId` equal to the resolved target, and `promptText` equal to the instruction. `execute()` uses `promptText ?? origin.text`, and a child never receives the root user's attachments.
- The child reply returns to the originating room with the root message's `originId`, so it stays attributable to the task while retaining its own agent and node identity.
- Policy:
  - maximum depth 2 (top-level = 0);
  - maximum 3 children per parent execution;
  - maximum 6 total task turns (top-level + children), counted from persisted task executions;
  - no re-targeting an agent already present in the same chain;
  - target must be an enabled member of the current room by exact case-insensitive agent name; unknown, disabled, out-of-room, ambiguous, or duplicate targets are rejected.
- Every rejection stops before any model call. Each reply with rejections posts one bounded system warning message listing the rejected targets and reasons, with no raw workspace paths. Other valid directives in the same reply still run.
- Warnings carry `taskId` when present but are marked `delegationWarning` and are never adopted as the task synthesis.
- Child execution links are shown nested on the parent execution and in the task card, with depth and reply/parent jumps.
- Restart preserves parent/root/task links; unfinished children recover `unknown`, task status re-derives, and synthesis stays exactly once.

## Global budget and anti-loop (TEAM-04, Slice 4, implemented)

- Budget is per task and persisted: `turnsUsed`, `maxTurns = 6`.
- Every top-level root is charged when the task is created, before the message, task, and executions are saved and before any dispatch. A request that would exceed the request cap is still rejected by the existing six-recipient `409` before a task exists.
- Every accepted delegated child is charged synchronously when it is created, before the settle save and child dispatch. A directive that would exceed the remaining budget is rejected without a model call, consumes no turn, and records one bounded warning; valid directives in the same reply still run, and that chain stops.
- Warning text reports the used and total turns, for example `task turn limit of 6 reached (6/6 turns used)`, with no workspace paths.
- The existing `@everyone` six-recipient `409` behavior is preserved. The task budget is separate from, and never widens, that request cap.
- A safe retry re-runs an already-charged turn and does not consume a new turn; retry eligibility rules are unchanged.
- Restart preserves `turnsUsed`; a task without the field derives it once from its persisted non-retry executions. No duplicate execution is created for a turn already charged.
- The forced-loop acceptance creates a scripted self-perpetuating chain and asserts exactly six turns, one warning, six fake-harness prompts, and no seventh prompt. Boundary coverage proves the last remaining turn accepts one child and the next is rejected without charge; restart coverage proves the remaining budget survives a mid-task load.

## Restart and idempotency

- Teams and tasks are ordinary persisted state; startup recovery does not rerun terminal work.
- `turnsUsed` is persisted with the task. Recovery neither re-charges a turn nor creates a replacement execution for one already charged.
- Recovery marks unfinished child executions `unknown` as it does today, and task derivation then reflects that outcome.
- Synthesis and task status updates are idempotent on restart via persisted IDs and the room-scoped receipt/save queue.
- No delegation directive is replayed after restart unless it produced a persisted queued child.

## Slice plan

| Slice | Requirements | Contents | Exit evidence |
|---|---|---|---|
| 1 | TEAM-01 | State v9 foundation, teams model/CRUD, name and mention validation, team expansion, team chips and management UI, review hardening (`@everyone`-prefixed/disabled names, retry provenance, control characters, row address) | Offline team CRUD/validation/mention/limits/retry tests; UI desktop and 390 px; Linux `node:22` suite; check |
| 2 | TEAM-03 | Task creation on team mention, owner, derived status, deterministic synthesis, restart safety, task card | Scripted two-agent team task completes with one synthesis; restart preserves task state |
| 3 | TEAM-02 | Directive parser/stripping, child executions, policy limits, warnings, parent/child UI | Scripted delegation within policy; over-policy stops before a model call |
| 4 | TEAM-04 | Persisted per-task budget, charge-before-dispatch, forced-loop stop, boundary/restart coverage, existing `@everyone` behavior | Forced chain stops at exactly six turns with one warning and six prompts; task card shows 6/6 exhausted |

Slices 1–4 are implemented; all four TEAM requirements are Done.

## Tests

Slice 1 offline:

- v8 state loads with `teams: []`, `tasks: []`, and defaulted execution provenance; the next save is v9.
- Team create/list/update/delete; unknown IDs, empty members, absent lead, lead-not-member, overlong fields, and reserved `everyone` are rejected.
- Case-insensitive duplicate team names and agent/team name collisions in both directions (create, rename agent, rename team).
- Longest-name mention wins between overlapping team and agent names; team expansion is room-filtered, enabled-only, deduplicated with explicit mentions, and consumes punctuation correctly.
- A team with zero enabled room members yields no recipients; disabled/out-of-room known names consume with zero recipients and never fall through to `@everyone`.
- `@everyone`-prefixed team names resolve by longest match; disabled `Everyone Crew`/`Everyone Bot` consume without broadcasting.
- Interior CR/control characters are rejected in team names and agent name/node identity.
- Executions started by a team mention carry `teamId`, `rootOriginId`, and `depth: 0`; retry preserves root/parent/depth/delegator/task/team/prompt provenance.
- A team expansion over six recipients returns `409` and creates no message or execution.
- Removing a team lead disables the team; team state survives restart.

Slice 1 UI:

- Team chip appears only with an enabled room member, inserts the mention, and survives edit.
- The team-row address control inserts the mention without throwing.
- Team dialog create/edit/delete, lead/member checkboxes, viewport fit at desktop and 390 px.
- No browser runtime exceptions or horizontal overflow.

Slice 2 offline:

- A two-agent team task completes with exactly one deterministic synthesis; every root carries a reply link and the synthesis avoids workspace paths.
- Owner selection uses the lead when available and falls back to the first expanded room member when the lead is disabled or outside the room.
- Zero recipients create no task; failed and interrupted roots derive failed/interrupted tasks and synthesize once.
- Restart mid-task recovers roots as unknown, derives unknown, and synthesizes exactly once across repeated loads.
- Simultaneous terminal transitions produce one synthesis.
- Team deletion is blocked while a root is active and keeps the task/teamName snapshot after completion.
- Room deletion removes its tasks and synthesis messages.

Slice 2 UI:

- Task card under the originating message shows team, derived status, owner, root status/reply link, and synthesis.
- Desktop and 390 px fit with no overflow or runtime exceptions.

Slice 3 offline:

- A scripted delegation creates a linked child with parent/root/depth/delegatedBy/task/team provenance, runs only after the parent reply is saved, waits for the child, and synthesizes once including both executions.
- Depth 2 rejects a third-level delegation; fan-out accepts three and rejects a fourth; a six-root task rejects every child at the task-turn cap. Each rejection is proven prompt-free via the fake harness event log.
- Unknown, disabled, out-of-room, duplicate, and chain-retarget targets are rejected with one bounded warning per reply and no model call; all-rejected replies keep their visible text.
- Mixed valid and rejected directives strip accepted lines, keep rejected lines, and run valid children.
- A child receives only its `promptText`; root attachments are not re-delivered.
- Restart preserves parent/depth/task links, recovers unfinished children as unknown, and synthesizes once across repeated loads.

Slice 3 UI:

- Delegated child executions render nested on the parent and as indented task-card rows with parent/reply jumps.
- The delegation warning renders as a system message; task totals include children; desktop and 390 px fit without overflow.

Slice 4 offline:

- A team request of N members charges N turns at creation and persists `turnsUsed`/`maxTurns` in state.
- A scripted self-perpetuating delegation tree stops at exactly six executions and six fake-harness prompts; the seventh delegation attempt produces one bounded warning, creates no child, and consumes no turn.
- With five roots already charged, a delegation at the last remaining turn creates one child (6/6); every later attempt is rejected without a charge.
- Restart preserves `turnsUsed` and remaining budget, does not duplicate or re-charge executions, and still synthesizes once.
- A v9 task without a stored budget derives it once from non-retry executions; a retry is not charged again.
- The top-level seven-recipient `409` still creates no task, message, execution, or prompt.

Slice 4 UI:

- The task card shows `turnsUsed/maxTurns` turns and switches to a visible exhausted state at the limit.
- A six-root request renders `6/6 TURNS` with the exhausted warning; desktop and 390 px fit with no overflow or runtime exceptions.

## Open decisions

1. ~~Should a team mention with zero enabled room members post a warning, or stay silent?~~ Decided: silent, and no task is created because the team contributes no recipient.
2. ~~Should deleting a team be blocked while a task from that team is active?~~ Decided: block while any execution of the task is active; allow after terminal and keep the task/teamName snapshot.
3. Should synthesis include raw child reply text in the card, or only a link and a short status? Implemented: reply ID in the synthesis plus a reply jump in the card, with redacted failure text when no reply exists.
4. ~~Should delegation directive names use exact agent names only, or allow team names to delegate to a team?~~ Decided for Slice 3: exact enabled agent names only; team-target delegation is not implemented.
5. ~~Should the task budget count user-initiated top-level turns or only delegated turns?~~ Decided for Slice 4: the design charges every task turn, including the top-level ones, so the six-turn cap is absolute; a safe retry of an already-charged turn is not a new turn.
6. Should a safe retry of a failed root or delegated child reopen or extend its task? Not implemented; the task and its posted synthesis remain historical.

## Non-goals

- Cross-node teams beyond the existing agent/node model.
- Simultaneous multi-owner tasks or task reassignment.
- Delegation to unknown, disabled, or out-of-room agents.
- Changing the existing `@everyone` six-recipient rule.
- Automatic prompt rewriting for delegation or generated files.
