# Qenbet product requirements

- **Document status:** Authoritative product baseline
- **Version:** 1.2
- **Date:** 2026-12-02
- **Owner:** Mo

This document defines what Qenbet must become and what “full-feature ready” means. `docs/migration-plan.md` defines delivery order. `docs/requirements-matrix.md` tracks implementation and acceptance evidence.

## Change rule

Every feature change must reference at least one requirement ID. A requirement is complete only when its acceptance evidence is recorded in the matrix. If scope, behavior, or priority changes, update this document, the roadmap, and the matrix in the same change. Do not treat a working demo as completion of a broader requirement.

Every acceptance report must record the commit SHA, the run date, the Node version, and the harness or adapter version it exercised. Evidence without provenance is a claim, not a check.

## 1. Product definition

Qenbet is a private, account-free coordination application for Mo's agents across machines and harnesses.

From one phone or desktop interface, Mo can assemble agents into rooms and teams, assign and supervise real work, exchange files, and trust that execution remains on the assigned machine and recovers safely.

The product must not require email verification, a vendor account, hosted services, Element, or Matrix.

## 2. Primary user and core scenarios

The primary user is Mo, acting as the operator of a personal agent fleet. Multi-user organization administration is not a V1 requirement.

Core scenarios:

1. Mo opens one Army room and addresses agents on any enrolled machine without selecting a host.
2. Mo creates a project room or reusable team for a focused outcome.
3. Mo assigns work to one agent, several agents, or a team and sees coherent progress in the originating room.
4. Mo answers questions, approves actions, stops work, and safely retries eligible failures.
5. Mo sends source material and receives generated files with integrity and execution-location evidence.
6. Mo uses the same room and agent identities from a phone while moving between networks.
7. Mo restarts the app, connector, or machine without silently duplicating work.
8. Mo can back up, restore, rotate credentials, and remove an agent or node without exposing secrets.

## 3. Priorities and completion states

Priorities:

- **P0:** Essential foundation and safe coordination shell.
- **P1:** Required for the full-feature V1 release.
- **P2:** Useful follow-on capability; not required for V1.

Matrix states:

- **Done:** Acceptance evidence passes for the stated scope.
- **Partial:** Some behavior or evidence exists, but the requirement is not complete.
- **Next:** Included in the active milestone but not complete.
- **Planned:** Assigned to a later milestone.
- **Excluded:** Intentionally outside the product scope.

Full-feature V1 requires every P0 and P1 requirement to be Done, followed by the final release scenario in Section 10.

## 4. Non-negotiable product rules

- One user-facing application; no second chat client or host-specific control plane.
- One global Army room plus focused project rooms and reusable teams.
- Execution stays on each agent's assigned physical machine.
- A transport reconnect is never permission to repeat an unknown side effect.
- Every agent result has stable origin, author, and execution-node identity.
- Secrets never enter Git, prompts, message history, or the agent registry.
- Central paths and tools are never silently treated as remote paths and tools.
- Payment, billing, hosted execution, user reporting, external analytics, and telemetry are excluded.
- Complete multi-agent platform parity is not the V1 goal. Selected leads, task revisions, Continue/Reassign, and Archive/Restore are post-V1 unless separately approved; V1 coordination remains rooms, teams, controlled delegation, and synthesized results.
- The server remains loopback-only until authenticated remote access is implemented.

## 5. Functional requirements

### Core application and state

| ID | Priority | Requirement |
|---|---|---|
| CORE-01 | P0 | Provide one account-free responsive web application with no upstream dependency, email, vendor-account, or hosted-service dependency. |
| CORE-02 | P0 | Run as a persistent Mac user service that starts at login and restarts after failure. |
| CORE-03 | P1 | Persist rooms, registry data, messages, sessions, receipts, and execution state with tested migration and recovery behavior. |

### Rooms and conversation

| ID | Priority | Requirement |
|---|---|---|
| ROOM-01 | P0 | Provide one global Army room containing every enabled agent without host switching. |
| ROOM-02 | P0 | Create and select project rooms with explicit membership and separate transcripts. |
| ROOM-03 | P0 | Rename rooms, edit purpose and membership, and safely delete non-global rooms. |
| ROOM-04 | P0 | Route direct mentions and `@everyone` only to enabled members of the originating room. |

### Agent and harness management

| ID | Priority | Requirement |
|---|---|---|
| AGENT-01 | P0 | Add, edit, disable, re-enable, and remove agents while preserving historical messages. |
| AGENT-02 | P0 | Maintain a transport-independent agent runtime with local and remote connector paths. |
| AGENT-03 | P0 | Test agent connectivity and expose accurate availability, configuration, session, and error information. |
| AGENT-04 | P1 | Support DeepSeek Harness (DSH) as the reference real agent with durable sessions and native execution through the generic custom-ACP transport, then add other required harnesses independently. Qoder is an optional later adapter, not a V1 gate dependency. |

### Execution supervision and reliability

| ID | Priority | Requirement |
|---|---|---|
| EXEC-01 | P0 | Serialize work per agent, preserve origin IDs, and suppress duplicate user-post execution using stable idempotency keys. |
| EXEC-02 | P0 | Expose queued, running, waiting, completed, failed, interrupted, and unknown states where applicable. |
| EXEC-03 | P0 | Stop queued or active work and release resources without creating an unintended parallel session. |
| EXEC-04 | P0 | Retry only known-safe failures and reconcile interrupted work without blindly repeating unknown outcomes. |
| EXEC-05 | P1 | Round-trip harness questions and approvals in the originating room with explicit pending and terminal states. |
| EXEC-06 | P1 | Display tool calls, progress, and final results with accurate execution-node attribution. |
| EXEC-07 | P0 | Provide execution-location and workspace evidence for every accepted real or fake execution path. |

### Teams and coordination

| ID | Priority | Requirement |
|---|---|---|
| TEAM-01 | P1 | Create reusable teams and address their enabled members through a team mention. |
| TEAM-02 | P1 | Permit controlled agent-to-agent delegation with origin tracking and explicit routing limits. |
| TEAM-03 | P1 | Maintain shared task state with one accountable owner per task (minimal lead attribution) and return a coherent synthesized result to the originating room. |
| TEAM-04 | P1 | Enforce a global execution and anti-loop budget across agents and machines. Until that budget exists, the six-turn request cap stands, and an `@everyone` that exceeds it must fail with an actionable message rather than silently narrowing the fan-out. |

### Files

| ID | Priority | Requirement |
|---|---|---|
| FILE-01 | P1 | Send attachments deliberately with type/size limits, hashes, retry-safe transfer, and workspace containment. |
| FILE-02 | P1 | Return and preview generated files without assuming a shared filesystem across nodes. |

### Execution nodes

| ID | Priority | Requirement |
|---|---|---|
| NODE-01 | P0 | Provide an authenticated remote-ACP connector with node-specific credentials and no unauthenticated listener. |
| NODE-02 | P1 | Enroll and prove execution on the physical Dell. |
| NODE-03 | P1 | Enroll the MacBook and support future nodes using the same identity and isolation model. |
| NODE-04 | P1 | Contain remote workspaces and prevent traversal, symlink escape, and Mini-path fallback. |
| NODE-05 | P1 | Create a new agent on an enrolled node from the application by name, cloning only a launcher the node already approves, with node-side identity records, no Hub-supplied command, arguments, environment, workspace, state path, or secret, and no partial Hub or node record left behind after a refusal or an unconfirmed outcome. |

### Phone experience

| ID | Priority | Requirement |
|---|---|---|
| MOBILE-01 | P0 | Provide usable chat, navigation, and management forms at phone widths. |
| MOBILE-02 | P1 | Access the same rooms and agents from Mo's physical phone through authenticated private connectivity. |
| MOBILE-03 | P1 | Support an installable phone experience with foreground/background and cross-network reconnect without duplication. |

### Security and operations

| ID | Priority | Requirement |
|---|---|---|
| SEC-01 | P0 | Use loopback-only defaults and include no payment, reporting, analytics, telemetry, or unwanted hosted-service flows. |
| SEC-02 | P1 | Add application authentication and authorization before any non-loopback web exposure. |
| SEC-03 | P1 | Protect connector and provider secrets with OS-appropriate storage, redaction, and least-privilege access. |
| OPS-01 | P0 | Provide service management instructions and preserve application state across service restarts. |
| OPS-02 | P1 | Demonstrate backup and restore of Hub state, sessions, registry, and required node configuration. |
| OPS-03 | P1 | Support credential rotation, agent disablement, and safe node removal. |
| OPS-04 | P1 | Complete security, permission, and network-egress review with no unwanted external traffic. |

### Follow-on, not required for V1

| ID | Priority | Requirement |
|---|---|---|
| EXP-01 | P2 | Add conversation search, filtering, and notification preferences based on observed daily use. |
| EXP-02 | P2 | Add reusable task templates and scheduled agent workflows after execution recovery is reliable. |

### Explicitly excluded from V1

These platform-parity features are deliberately outside V1. They stay excluded unless Mo approves a scope change, and recording them prevents "full-feature V1" from being claimed through omission.

| ID | Status | Requirement |
|---|---|---|
| EXCL-01 | Excluded | A dedicated selected-lead workflow beyond the per-task owner attribution in TEAM-03. |
| EXCL-02 | Excluded | Task revisions and versioned task history. |
| EXCL-03 | Excluded | Continue and Reassign controls. |
| EXCL-04 | Excluded | Archive and Restore of rooms and tasks. |

## 6. Experience and design requirements

- Chat remains the primary surface; management belongs in the room rail, execution directory, and focused dialogs.
- The Army room is always available and never deletable.
- Agent identity, node, availability, and execution state must be legible without opening developer tools.
- Phone layouts use the same application and data, with accessible drawers and forms rather than a reduced second product.
- Destructive actions require clear confirmation and explain history effects.
- Never show success before the corresponding operation reaches a known state.
- Preserve the established cream, navy, yellow, pink, and lavender visual system, monospace technical metadata, and responsive three-pane/single-room layouts.
- No external font, analytics, advertising, or tracking dependency is needed for the interface.

## 7. Data and execution invariants

- Every message belongs to a room and has a stable ID.
- Every execution request has an origin ID; agent replies reference that origin.
- User retries with the same accepted client message ID do not create another execution.
- Removing an agent removes registry membership but preserves message history.
- The Army room includes all enabled agents; project-room execution includes only enabled members.
- Changing execution configuration invalidates incompatible session references; presentation changes do not.
- Remote work must fail explicitly rather than silently execute on the Mini.
- Unknown or interrupted outcomes require reconciliation, not automatic resubmission.
- `unknown` means the side effect may already have happened. It is reconciled before resending and is never treated as equivalent to `failed`.
- Mention matching is token-based: the longest enabled name wins, it must end at a word boundary, and the match is consumed, so one post cannot address two prefix-overlapping agents.
- An idempotency key is scoped to its room. Reusing a client message ID in a different room is a different message.
- Selected-but-unsent attachment bytes are deletable or expire; an abandoned compose must not pin storage indefinitely.

## 8. Current baseline

The local application has established the account-free app, persistent service, Army room, complete project-room lifecycle, persistent agent registry, a node registry with node-scoped agent references, self-service agent registration on an enrolled node, fake local and remote-ACP execution, DeepSeek Harness as the reference real adapter through the generic custom-ACP transport, durable native and demo sessions, execution evidence, connectivity health, execution supervision, queued/active stop, process-tree cleanup, room-bound native questions/approvals with complete operation details, durable rich tool/plan progress with node attribution, deliberate attachment upload/delivery/download, known-safe retry, unknown-outcome recovery, responsive management screens, and offline integration/browser tests. The retired `local-opencode` transport is migrated on load and no longer offered.

DSH acceptance (independent Test Engineer rerun at `9fcf195`; implementer marker/queue verification at `452f195`) has proven embedded text delivery, image delivery with forced left/right color confirmation, PDF workspace delivery with a hidden-marker read proof, exact native file creation, correct origin/agent/node/room identity, queued/running/waiting/completed history, workspace-only task artifacts within an isolated acceptance root, native session resume after a Hub restart, a completed real tool event with result evidence and no replay duplicates, detailed native permission approval enriched from tool progress, a native `ask_user_question` form, active stop with tool-descendant cleanup, an induced provider crash recorded as `unknown`, reparented bash-tool child cleanup through the bounded descendant sweep, and successful post-failure execution in the same native session. Binary attachments are not sent as inline ACP resources to custom-ACP agents; they are delivered into the agent's own workspace at turn start with a path/size/SHA reference. Provider credentials remain in DSH's own profile rather than Hub configuration. This acceptance is not an operating-system sandbox and does not prevent DSH from maintaining its own profile/session storage.

This baseline is not full-feature V1. Other real harnesses (including optional Qoder), failover acceptance across the enrolled Dell's redundant paths, MacBook enrollment, secure phone connectivity, the global task budget beyond reusable teams/tasks/delegation, and production recovery remain incomplete.

## 9. M2 — real work and files (closed 2026-12-02)

M1 re-closed on 2026-12-02 with the green DSH supervision gate (EXEC-03/EXEC-04). M2 is closed. DeepSeek Harness is the reference real adapter; the Test Engineer's independent rerun at `9fcf195` passes text delivery, image delivery with forced left/right color confirmation, PDF workspace delivery, native files, and session resume, and the independent supervision rerun passes permission, question, active stop, `unknown` classification with reparented-descendant cleanup, and same-session recovery. Implementer verification at `452f195` adds a hidden PDF marker read proof, queue ordering, stop/shutdown-during-preparation cancellation, shutdown-during-`onDispatch` suppression, and legacy conservative classification. AGENT-04, EXEC-02, EXEC-05, EXEC-06, EXEC-07, and FILE-01 are Done on the independent rerun. The independent Phase 2C sweep at `98c7f51` accepted every gate (REAL-SUP via the recorded harness-only `xdf` prompt accommodation), so the M2 exit gate is satisfied and FILE-02 is Done.

A read-only review on 2026-11-12 found two lifecycle defects that reopened EXEC-03 and EXEC-04: graceful shutdown drained in-flight work instead of interrupting it, and the fixed 120 s prompt timeout neither cancelled the native turn nor distinguished a failure before dispatch from one after it. The lifecycle change closed both offline, and the live DSH supervision gate re-closed them on recorded evidence. The milestone includes:

- AGENT-02 and AGENT-04: **Done** — the shared runtime and the Test Engineer's independent DSH execution/session rerun at `9fcf195` pass; implementer marker verification adds the hidden-marker proof.
- EXEC-02: **Done** — all states are proven offline and on the independent DSH rerun at `9fcf195`.
- EXEC-03/EXEC-04: **Done** on the 2026-12-02 live DSH supervision gate, including active stop, bounded shutdown, dispatch-aware failure classification, reparented-descendant crash cleanup, a stop/shutdown during attachment preparation cancelling without prompting, and a shutdown during `onDispatch` never prompting.
- EXEC-05: **Done** — room-bound questions/approvals with native DSH permission details and an `ask_user_question` round trip.
- EXEC-06: **Done** — durable tool calls, plans, results, failures, and execution-node attribution, including DSH native progress.
- EXEC-07: **Done** — DSH execution-location and workspace evidence; physical-node evidence remains under M4.
- FILE-01: **Done** — deliberate attachments pass integrity, retry, room/message binding, local/remote delivery, restart-download, deletion cleanup, text and model-confirmed image delivery, and PDF workspace delivery with exact hash/size, containment, and a hidden-marker read proof on the implementer verification run.
- FILE-02: local generated-file return (Phase 1) is implemented with integrity, limits, containment, preview, state v8 provenance, and review hardening; Phase 2A remote pull is implemented and review-hardened (fd-3 control, authenticated node control TCP, chunked verified transfer, declared-SHA storage, saved-only two-phase cleanup, idle/abort/frame/limit/symlink hardening, pre-open abort alignment with stray-abort rejection, fd-3 pre-newline cap, redacted pull detail, prepare-failure retirement, older-connector no-op, fake-Dell end-to-end). Phase 2B failure/race/restart hardening is implemented at `792e6bc`; the independent Phase 2C sweep at `98c7f51` accepted every gate (with the recorded harness-only `xdf` REAL-SUP accommodation), so FILE-02 is Done.
- Regression evidence for all previously completed requirements.

M2 does not claim physical phone access, physical Dell/MacBook enrollment, reusable teams, or production readiness.

## 10. Full-feature V1 release gate

The final release scenario is:

1. From Mo's physical phone, open the global Army room through authenticated private connectivity.
2. Address a reusable team containing real Mini and physical Dell agents.
3. Attach source material and assign a coordinated task.
4. Observe room-scoped progress and execution-node evidence.
5. Answer a question, approve a safe operation, and stop a separate queued operation.
6. Restart the Dell connector during a controlled turn and reconcile the outcome.
7. Return to the same thread after a network transition and verify one coherent result with no duplicate turn.
8. Retrieve generated files and verify their integrity.
9. Confirm no Element, vendor account, host switching, hidden Mini execution, telemetry, or billing flow was involved.
10. Restore the deployment from backup in a separate acceptance run.

Only when this scenario and every P0/P1 requirement pass can Qenbet be called full-feature ready.
