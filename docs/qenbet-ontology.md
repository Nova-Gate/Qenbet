# Qenbet V1 — Ontology, Taxonomy, and Flow

**Historical research anchor:** `d26fa085cc3e2b48f5d0c2456e54b50e1afff4fa` (`d26fa08`, branch `v1`, tracking `origin/v1`).
**Current edition:** branch `feat/m4-1b` (state v10, node registry).
**Companion page:** [`web/ontology.html`](../web/ontology.html) → `/ontology.html` when served by Qenbet.
**Edition:** V1 field guide · 2026-12-05.

> **Source rule.** Code wins. This guide's historical research anchor is the commit above; the current edition also reflects M4.1a (node identity: token + label) and M4.1b (node registry, state v10). Behavior is described from the implementation, with docs used for design/acceptance intent and tests/artifact manifests used for proven behavior. If this guide and the code disagree, correct the guide. Screenshots are evidence only at the HEAD stamped with them. Planned concepts are labelled and are never evidence that behavior exists.

**Status legend**

| Status | Meaning |
|---|---|
| **Implemented** | Code path exists and is exercised by offline, UI, or live evidence at or before the anchor. |
| **Partial** | The concept exists but is not first-class, or has material limits. |
| **Planned** | Requirements/roadmap only; no V1 code or schema. |
| **Unknown** | Cannot be established from the repository. |

**Evidence discipline.** The historical anchor has 197 passing offline tests and 44 checked JavaScript files. The current `feat/m4-1b` edition has **219 passing offline tests and 47 checked files**; see §11. Test counts and screenshots from older HEADs are stamped with that HEAD (`0c6cdc7`, `f4104cb`, `1204b14`, `bfd3722`, `d26fa08`) and are not mixed with the current edition. M3 acceptance rests on offline/UI/Linux evidence; the supplementary live M3 demo in uncommitted artifacts is not an acceptance gate.

**The two sixes — never use “six-turn cap” unqualified:**

- **Six-recipient request cap** — `MAX_TURNS_PER_REQUEST = 6`; at most six root recipients; a seventh returns `409` and starts no work.
- **Six-turn task budget** — `MAX_TASK_TURNS = 6`; per-task `turnsUsed` / `maxTurns`, covering roots and accepted delegated children. It is not a room-wide or machine-wide budget.

---

## 1. Purpose and reading guide

Qenbet is one account-free, loopback-bound web application for coordinating agents that execute on their own machines. The Hub owns the transcript and coordination records; harnesses own native sessions, tools, and workload. This document fixes the vocabulary needed to discuss that system without turning labels into entities or plans into behavior.

The implemented coordination primitive is the **Task + execution tree**, not a workflow engine. The first-class persisted records are **Room, Agent, Node, Team, Task, Message, Execution, Approval, and Attachment** (plus the Hub's state document and receipts). **Node** is a minimal registry record (immutable `nodeId`, editable name, timestamps, optional verified-handshake observation); **Workspace** and **Session** are embedded state/path configurations; **Artifact** is unmodelled; **Workflow / Run / Step** are planned only.

**Reading order:** §2 mental model → §3 entities → §4 taxonomy → §5 flows → §6 coordination semantics → §7 files → §8 reliability → §9 known ambiguities → §10 open questions → §11 evidence → §12 glossary.

**What this guide does not do:** it is not an API reference, a milestone plan, or a claim of full-feature V1. Physical nodes, secure phone access, other harnesses, a room-wide budget, and workflow execution remain future work.

---

## 2. Mental model

```text
Browser (desktop or phone)
        │ HTTP + SSE, loopback by default
        ▼
┌─────────────────────────────────────────────────────┐
│ HUB — one Node process, state v10, account-free     │
│                                                     │
│  Rooms ── Messages ── Attachments                  │
│    │         │                                      │
│    │         └── Executions ── Events               │
│    │                 │        └── Approvals          │
│    ├── Teams ── Tasks ── Synthesis                  │
│    └── Agent registry ── Node registry              │
│              │                                      │
│      per-agent serial queues                        │
└──────────────┼──────────────────────────────────────┘
               │ transport
      ┌────────┴─────────┐
      ▼                  ▼
 local harness      remote ACP connector
 (fake / custom)    (authenticated TCP;
      │              physical nodes pending)
      ▼                  ▼
 workspace +        node-local workspace +
 ACP session        ACP session
```

**Canonical boundaries**

| Concept | Is it a peer record? | Canonical treatment |
|---|---|---|
| Hub | No row; the process/state owner | Draw as the enclosing application, not a table row. |
| Room | Yes | Conversation scope + membership boundary. |
| Agent | Yes | **Agent definition** (registry) + runtime session/health. |
| Team | Yes | Reusable addressable group with one lead and members. |
| Node | Yes | Minimal registry record: immutable `nodeId`, editable name, timestamps, optional authenticated-handshake observation. No endpoint, credential, health, online state, or enrollment. |
| Workspace | **No** | Transport-specific path configuration; no workspace entity. |
| Session | **No** | `state.agents[].sessionId`; durable ACP conversation ID. |
| Message | Yes | Transcript record; type derived from `authorType` + flags. |
| Attachment | Yes | Hub-stored hash-verified file metadata + UUID bytes. |
| Execution | Yes | One agent turn, including delegated children. |
| Approval | Yes | Decision request umbrella; kinds are permission and question. |
| Task | Yes | Per-request coordination record, team-origin only. |
| Artifact | **No** | Unmodelled workspace file; only outbox/remote-pull files become attachments. |
| Workflow / Run / Step | **No** | Planned only; no schema, API, UI, or state machine. |

**Recommended diagram rule.** Draw `Node` as a small registry record referenced by `Agent` (for example `nodeId: mac-mini`), without endpoint, credential, health, or online fields. Draw `Workspace` and `Session` as embedded attributes of an agent/runtime, not as peer nodes. Draw the future workflow overlay dashed and labelled **Planned**.

**Transient vocabulary.** In current code, a *transient runtime client/process* is created per execution/queue (`server/agent-runtime.mjs`). That is not a registry state. A future *transient agent* for workflows is **Planned** and distinct.

---

## 3. Entity reference

The table uses the recommended columns: **Entity | Definition | Stored fields | States | Relationships | UI | Status | Evidence**. Citations are `file:line` anchors from the research report; line numbers are advisory to the anchor commit.

| Entity | Definition | Stored fields | States | Relationships | UI | Status | Evidence |
|---|---|---|---|---|---|---|---|
| **Hub** | Central Qenbet application: one Node process hosting the `Hub` object, HTTP/SSE server, static UI, state file, attachment store, team/task logic, and agent runtime. Account-free, loopback-bound by default. | Not a persisted row. State v10 document: `version`, `rooms`, `agentDefinitions`, `nodes`, `teams`, `tasks`, runtime `agents` (`sessionId`, `health`), `messages`, `executions`, `approvals`, `attachments`, `attachmentReceipts`, `receipts`. | Process lifecycle starting → running → stopping; `stopping` rejects posts with `503`. No persisted Hub status. | Owns 1—N rooms, agent definitions, nodes, teams, tasks, messages, executions, approvals, attachments; hosts SSE. | Entire single-page app: rail, rooms, header, transcript, composer, inspector, dialogs. | **Implemented.** | `server/hub.mjs:290-391`, `:145-218`, `:648-748`; `server/server.mjs:238-250` |
| **Node** | Minimal execution-machine registry record in state v10. A node is trusted as a registry entry, not as a reachable or healthy process. | `nodeId` (immutable, ≤60, single line), `name` (editable, ≤60, case-insensitive unique), `createdAt`, `updatedAt`, optional `lastVerifiedAt` + `lastVerifiedHostname` from an authenticated connector handshake. No endpoint, workspace, credential, token, health, online state, or agent count. Defaults: `mac-mini` local, `demo-dell` remote fake. | No online/offline or health state. Verification is an observation, absent until a handshake is recorded. | Node 1—N agents via `agent.nodeId`. New/edited agents must reference a registered node; an unregistered reference fails closed before execution. Removal is a hard delete, blocked while any agent references it. Messages/events keep raw `nodeId` strings. | NODES inspector section plus add/edit/remove dialog; agent dialog uses a registered-node select; node tag on replies, execution cards, events. | **Implemented** (registry/fail-closed/UI); physical enrollment and token rotation remain planned. | `server/hub.mjs:145-218`, `:648-748`, `:1268`, `:1413`, `:2257`, `:2369`; `server/server.mjs:238-250`; `tests/nodes.test.mjs` |
| **Agent** | Registered execution identity: name, registered node, transport, transport-specific launch/path config, color, enabled flag; at runtime a durable ACP session ID and health. | Definition: `id`, `name`, `nodeId`, `transport`, `centralWorkspace`, `color`, `enabled`; plus `workspace`/`state` for local-fake, `command`/`args`/`env` for local-acp, `config` for remote-acp. Runtime: `id`, `sessionId`, `health`. | `enabled` true/false. Health `unknown` (UI UNTESTED), `checking`, `available`, `unavailable`, `misconfigured`, `disabled`. Active work blocks edit/remove. An unregistered `nodeId` reads as a configuration problem, not connectivity. | Agent N—1 Node; N—N Room; N—N Team; 1—N executions; 1—N authored messages; 1—N approvals. | Agent directory/health badges, mention chips, add/edit dialog with registered-node select, transport fields, DSH preset, path pickers. | **Implemented.** | `server/hub.mjs:1012-1176`; `web/app.js:917-1069`, `:1299-1343` |
| **Team** | Reusable, named group of agents with one lead and explicit members, addressable as `@TeamName`; routing/attribution construct, not a separate conversation/workspace. | `id`, `name`, `purpose`, `leadAgentId`, `memberIds[]`, `enabled`. | `enabled` true/false. Disabled teams do not expand. Removing the lead sets `leadAgentId = null` and `enabled = false`. | Team N—N agents; 1—1 lead (must be member); 1—N tasks via `taskId`; task keeps `teamName` snapshot after deletion. | Teams panel, team chips, team-row address insertion, create/edit/delete dialog. | **Implemented** (TEAM-01). | `server/hub.mjs:509-587`; `web/app.js:1024-1046` |
| **Room** | Conversation scope and membership boundary: one global Army room plus project rooms. | `id`, `name`, `purpose`, `global`, `agentIds[]`. | Global: membership/name/global locked, purpose editable, delete blocked. Project: rename/purpose/membership editable, delete requires `delete-history`; active work/upload blocks deletion. | Room 1—N messages, executions, tasks; N—N agents. Deletion cascades messages, executions, tasks, approvals, attachment metadata/receipts/files. | Room rail, header/pencil, room dialog with membership/rename/delete. | **Implemented.** | `server/hub.mjs:106-112`, `:422-424`, `:941-1010` |
| **Message** | Immutable transcript record. **No `kind` field**; type is derived from `authorType` plus flags. | `id`, `roomId`, `authorId`, `authorType`, `authorName`, `text`, `createdAt`; optional `nodeId`, `originId`, `recipients`, `attachments`, `taskId`, `synthesis`, `delegationWarning`. | No edit/delete state; persists until room deletion. User messages carry idempotency receipts; replies linked by `resultMessageId`. | Message 1—N executions (as `originId`); execution 0—1 result message; message 1—0..4 attachments; task 1—1 origin and 0—1 synthesis message. | Transcript user/system/agent/error classes, reply links, attachments, task card under origin. | **Implemented.** | `server/hub.mjs:867-914`, `:1337-1348`, `:1927-1944`, `:2038-2056` |
| **Attachment** | Hub-stored, hash-verified file bound to a message and room. Two origins: deliberate upload and agent generated output. Bytes under random UUID; metadata in state. | `id`, `roomId`, `name`, `mediaType`, `size`, `sha256`, `createdAt`, `messageId`, `origin`, `agentId`, `executionId`, `width`, `height` (dimensions currently null). | Uploaded → bound to message → downloadable; unsent expire/delete; generated sources removed after delivery; failed deliveries leave sources for quarantine. | Attachment 0—1 message; generated 0—1 execution and 1—1 agent provenance; 1—1 room scope. | Upload chips, attachment metadata/download, generated cards with GENERATED badge, thumbnail, preview, download. | **Implemented** (FILE-01/FILE-02). | `server/hub.mjs:1202-1217`, `:1701-1725`; `server/attachments.mjs:154-309` |
| **Execution** | One agent turn for one origin message: queued job in that agent's serial queue, with lifecycle, events, approvals, delivery records, and result link. Delegated children are executions too. | `id`, `roomId`, `originId`, `rootOriginId`, `parentExecutionId`, `depth`, `delegatedBy`, `taskId`, `teamId`, `agentId`, `promptText`, `status`, timestamps, `attempt`, `retryOf`, `retrySafe`, `dispatched`, `error`, `resultMessageId`, `events[]`, `history[]`, `attachmentDelivery[]`. | `queued`, `running`, `waiting`, `completed`, `failed`, `interrupted`, `unknown`; terminal states immutable. | Execution N—1 agent/room/origin message; 0—1 result message; 0—1 parent; 1—0..3 children per reply; 0..1 retry child; 1—N events (≤100); 1—0..N approvals (≤1 pending); 0—4 delivery records. | Execution card with status, node, stop/retry, events/plan, approvals/questions, nested children. | **Implemented.** | `server/hub.mjs:1349-1421`, `:1580-1615`, `:1974-2127` |
| **Approval** | Persisted decision request from an ACP harness, bound to one execution, agent, and current ACP session. Umbrella with two kinds: permission request and form question. | `id`, `kind`, `executionId`, `roomId`, `agentId`, `sessionId`, `title`, `operation`, `form`, `options[]`, `status`, `createdAt`, `updatedAt`, `expiresAt`, `resolvedAt`, `selectedOptionId`, `responseAction`, `responseContent`, `error`. | `permission` → `approved`/`rejected`; `question` → `answered`/`declined`/`cancelled`; both → `expired`/`interrupted`; common `pending`. | Approval N—1 execution/agent/room; N—1 ACP session by ID. At most one pending per execution. | In-card decision control for permissions/questions, operation details, options, deadline, terminal outcome. | **Implemented.** | `server/hub.mjs:1442-1578`; `server/elicitation.mjs:69-129` |
| **Task** | Per-request coordination record created only when a mentioned team contributes at least one recipient. Tracks team, owner, roots, derived status, budget, single synthesis. | `id`, `roomId`, `originId`, `teamId`, `teamName`, `ownerAgentId`, `status`, `rootExecutionIds[]`, `synthesisMessageId`, `turnsUsed`, `maxTurns`, timestamps, `completedAt`. | `queued`, `running`, `waiting`, `completed`, `failed`, `interrupted`, `unknown`; derived precedence. “Active” = any execution queued/running/waiting. | Task 1—1 team (snapshot name retained), 1—1 origin message, 1—N executions, 1—0..1 synthesis message; room 1—N tasks. | Task card under origin: team/status, owner, rows with parent/reply jumps, synthesis, `BUDGET n/6`, exhausted warning. | **Implemented for team-origin requests.** Delegation also works on non-team replies; no Task/synthesis there. | `server/hub.mjs:589-616`, `:671-704`, `:883-939`; `web/app.js:578-681` |
| **Artifact** | **No first-class entity.** Agent-created files live in the workspace; files written to a marked `outbox/` become generated attachments. Other workspace files are unmodelled artifacts. | None as “artifact.” Generated files reuse Attachment fields; workspace artifacts have filesystem existence only. | Outbox lifecycle: prepared → written → inspected → copied → bound → source removed; failures/quarantine. | Generated artifact → attachment on successful return; otherwise workspace-only. | Only generated attachments are visible; no artifact browser; workspace browsing is a non-goal. | **Not modeled / partial as generated attachments.** | `server/generated-files.mjs:176-467`; `docs/file-02-design.md:15-20`, `:189-195` |
| **Workspace** | Filesystem path configuration, not a stored entity; meaning depends on transport. | local-fake: `workspace` (work files) + `state` (fake session state). local-acp: `centralWorkspace` (ACP workspace), required/unique. remote-acp: `centralWorkspace` + connector config; real workspace is node-local. | None. Paths operator-editable; picker reads directories without writing. | Agent 1—1 configured workspace per transport; 1—N executions use it; `<workspace>/outbox` and `received-attachments/<uuid>` are conventions. | Workspace/session-state/ACP-central fields with Browse; picker dialog; connector config has no picker. | **Implemented as path fields; no workspace entity. Remote node-local workspace is partial (known cwd gap).** | `server/hub.mjs:1025-1043`; `server/server.mjs:81-146`; `docs/architecture.md:178` |
| **Session** | Durable ACP conversation identity per agent, stored as `state.agents[].sessionId`; not a Room, Task, or Execution. | `sessionId` (nullable), `health` on runtime agent record; snapshot derives `sessionReady`. | `sessionReady` true/false; reset on execution-config changes (node/transport/command/args/env/workspace/state/config/central workspace), preserved across presentation-only edits; disabling or renaming restarts the runtime client, while re-enabling resets health to `unknown` but does not restart or clear the session. | Session 1—1 agent (current record); 1—N executions using it; approvals bind to session ID. | No dedicated session screen; resume observable through execution behavior and `sessionReady`. | **Implemented.** | `server/hub.mjs:295-302`, `:367-374`, `:1112-1133` |
| **Transport / Connector** | **Transport** = Hub→harness channel type. **Connector** = remote-acp proxy/node service carrying ACP over authenticated TCP. **Harness** = ACP-speaking program; **adapter** = harness-side implementation. | Transport values: `local-fake`, `local-acp`, `remote-acp`. Remote agent references connector config + token-file; no secret inline. | Per-agent health. Remote `supported:false` is a compatibility no-op for older connectors. | Agent 1—1 transport; remote agent 1—1 connector config; connector ↔ remote node process; remote generated pull uses fd-3 JSON-RPC + separate control connection. | Transport select/conditional fields, connector config path, DSH preset, Check agent. | **Implemented for local-fake/local-acp and fake remote; physical-node remote partial/pending.** | `server/hub.mjs:18`, `:1031-1043`; `docs/file-02-design.md:135-150`; `docs/TESTING.md:27`, `:96` |
| **Workflow / Run / Step** | **Planned only.** No workflow schema, API, UI, status enum, run/step record, executor, or state field at the anchor. | None. | Unknown; no code. | Proposed only: Workflow 1—N Runs; Run 1—N Steps; Step 1—1 Execution. Not implemented. | None. | **Planned / Unknown design.** | `docs/product-requirements.md:160` (EXP-02) |

**Entity notes that prevent common mistakes**

- **Node:** state v10 stores a `nodes` array with exactly six fields: `nodeId`, `name`, `createdAt`, `updatedAt`, `lastVerifiedAt`, `lastVerifiedHostname`. `nodeId` is immutable; only `name` is editable. There is no endpoint, credential, health, online state, agent count, or enrollment table. Unregistered references fail closed before execution. Execution events/replies carry the label; execution records do not. Physical enrollment and token rotation are future gates (OPS-03).
- **Message:** never search for `message.kind`. Derive `user` / `agent reply` / `error` / `system bootstrap/room-ready` / `task synthesis` / `delegation warning` / `generated-file warning` from `authorType` and flags. All are messages; synthesis and warnings are **system-message roles**.
- **Task vs Execution vs Attempt:** a task is a per-request coordination record and exists only for team-origin requests. An execution is one agent turn, including delegated children. A retry is a **new execution** with `attempt`/`retryOf`; it is not a task turn. Step/Run are planned only.
- **Delegation:** available to **every agent reply**, not only team tasks. Task tracking, owner, and synthesis exist only when a team mention creates a Task. Non-task children are still executions but are not summarized by a Task.
- **Artifact:** only generated outbox/remote-pull files become Attachments (`origin: "generated"`). Other workspace files are unreported and have no Hub metadata. Do not treat every workspace file as an artifact.
- **Transient:** the current runtime client/process created per execution/queue is transient runtime, not a persistent registry state. A future workflow transient agent is Planned.
- **Workspace:** never use “workspace” alone across transports. Say “fake agent workspace”, “fake state directory”, “ACP workspace” (`centralWorkspace`), or “remote node-local workspace”. The UI label “Central workspace” and runtime label “ACP workspace” are the same stored value.
- **Warning:** qualify it — delegation warning message, generated-file warning message/event, or execution event kind `warning`. They are not errors or synthesis.
- **Session:** reserve “session” for the durable ACP `sessionId`; say “execution” and “task” otherwise.
- **Owner:** task owner only. Rooms have members, not owners. The team lead is a team role and may or may not be the task owner.
- **Mo:** the human actor stored as `authorId: "mo"` in user messages. “Owner” in this guide means task owner unless explicitly “owner/user”.

### 3.1 Relationship matrix

| From | Relationship | To | Cardinality | Notes / evidence |
|---|---|---|---|---|
| Hub | owns | State document | 1—1 | v10 JSON + attachment store (`server/hub.mjs:290-391`). |
| Hub | hosts | Room | 1—N | Army always seeded (`:106-112`). |
| Hub | registers | Agent definition | 1—N | Persistent registry (`:1012-1157`). |
| Hub | stores | Node | 1—N | `nodes[]` registry; no credentials or health (`:648-748`). |
| Hub | manages | Team | 1—N | (`:545-587`). |
| Hub | creates | Task | 1—N | Only team-origin requests (`:671-704`). |
| Hub | stores | Message | 1—N | (`:1337-1348`). |
| Hub | schedules | Execution | 1—N | (`:1349-1377`). |
| Hub | records | Approval | 1—N | (`:1470-1490`). |
| Hub | stores | Attachment | 1—N | UUID store + metadata (`server/attachments.mjs:154-309`). |
| Room | contains | Message | 1—N | Room deletion cascades (`server/hub.mjs:1001-1005`). |
| Room | contains | Execution | 1—N | Each execution has `roomId`. |
| Room | contains | Task | 1—N | (`:671-704`). |
| Room | members | Agent | N—N | Configured `agentIds`; Army implicit/enabled-only (`:422-424`). |
| Team | members | Agent | N—N | One lead must be a member; ≥1 member (`:509-559`). |
| Team | leads | Agent | 1—1 | `leadAgentId`; removal clears + disables team (`:1146-1153`). |
| Team | produces | Task | 1—N | `task.teamId`; `teamName` snapshot survives deletion. |
| Agent | belongs to | Node | N—1 | FK: `nodeId` must be registered; removal blocked while referenced (`:1413`, `:721-738`). |
| Agent | owns | Session record | 1—1 | `state.agents[]` (`:295-302`). |
| Agent | executes | Execution | 1—N | (`:1349-1377`). |
| Agent | authors | Message | 1—N | Reply/error messages. |
| Agent | requests | Approval | 1—N | (`:1470-1490`). |
| Message | originates | Execution | 1—N | `originId`; one execution per recipient. |
| Message | carries | Attachment | 1—0..4 | User uploads + generated reply attachments. |
| Execution | produces | Result Message | 1—0..1 | `resultMessageId`. |
| Execution | records | Execution Event | 1—N | ≤100 events (`:1580-1615`). |
| Execution | requests | Approval | 1—0..N | At most one pending at a time (`:1445`). |
| Execution | delegates | Child Execution | 1—0..3 per reply | `parentExecutionId`; depth ≤2 (`:792-804`, `:823-848`). |
| Execution | retries | Execution | 0..1 | `retryOf`; new `attempt`, same provenance (`:2086-2127`). |
| Task | originates from | Message | 1—1 | `originId`. |
| Task | covers | Execution | 1—N | Roots + `taskId` children (`:589-592`). |
| Task | synthesizes | Message | 1—0..1 | Exactly one; `synthesisMessageId` (`:883-924`). |
| Approval | binds | Execution | N—1 | `executionId`. |
| Approval | binds | Session | N—1 | `sessionId` must match current (`:1510-1514`). |
| Attachment | bound to | Message | 0..1 | `messageId`; uploads once, generated reply binding. |
| Attachment | generated by | Execution | 0..1 | `executionId`; generated only. |
| Receipt (`roomId:clientMessageId`) | dedupes | Message | 1—1 | Duplicate returns original, no new executions (`:1308-1313`). |
| Workflow | runs | Run | 1—N | **Planned only.** |
| Run | contains | Step | 1—N | **Planned only.** |
| Step | executes | Execution | 1—1 | **Planned only.** |

---

## 4. Taxonomy tables

All tables show **implemented** values unless marked otherwise. “Unknown” is a real health/execution state, not a documentation gap; “planned” means no code.

### 4.1 Agent kinds, transports, health, enabled, session

| Dimension | Values | Meaning / constraint | UI / usage | Evidence |
|---|---|---|---|---|
| Transport | `local-fake` | Deterministic local fake ACP harness; requires workspace + state. | Default for demos/tests. | `server/hub.mjs:18`, `:1031-1043` |
| Transport | `local-acp` | Operator command/args/env; DSH is the reference preset; requires command + ACP workspace. | Custom ACP harness. | same |
| Transport | `remote-acp` | Connector config; proxy + authenticated remote node. | Physical node support partial. | same |
| Retired transport | `local-opencode` | Loads/rewrites to `local-acp` (command `opencode`), session preserved; refused for new agents. | Legacy only. | `server/hub.mjs:114-136`, `:196-200`, `:295-304` |
| Enabled | `true` / `false` | Disabled agents cannot be addressed; mention expansion yields zero recipients; health becomes `disabled`. | Toggle in agent dialog. | `server/hub.mjs:426-479`, `:1126-1133` |
| Health | `unknown` | Untested or reset after enable/config change. UI badge **UNTESTED**. | Default. | `server/hub.mjs:295-302`, `:1159-1176` |
| Health | `checking` | Transient during connectivity test. | Badge while checking. | `:1162-1164` |
| Health | `available` | Test succeeded. | Badge **AVAILABLE**. | `:1167` |
| Health | `unavailable` | Test failed for non-configuration reasons. | Badge **UNAVAILABLE**. | `:1168-1171` |
| Health | `misconfigured` | Failure text matches config/credential/command/ENOENT patterns, or retired definition problem. | Badge **MISCONFIGURED**. | `:1168-1171`, `:295-302` |
| Health | `disabled` | Agent disabled; persisted health derived from enabled flag. | Badge **DISABLED**. | `:295-302` |
| Session | `sessionReady` derived | Whether a durable `sessionId` exists. Not a health value. | Shown through resume behavior, not a separate enum. | `:367-374` |
| Active work | Any execution queued/running/waiting | Blocks edit/remove of the agent. | Dialog/error copy. | `server/hub.mjs:1115-1117`, `:1139-1141` |

**Session reset rules (important):** execution-config changes reset `sessionId` (node, transport, command, args, env, fake workspace/state, ACP central workspace, remote config). Presentation-only edits (name, color, enabled, purpose, team membership) don't necessarily clear it. Disabling or renaming restarts the runtime client; re-enabling resets health to `unknown` but does not restart or clear the session. See `server/hub.mjs:1112-1133`.

### 4.2 Room kinds and membership

| Kind | Fields / behavior | Membership | UI / usage | Evidence |
|---|---|---|---|---|
| Global **Army** | `id: "army"`, `global: true`, name/purpose; membership/name/global locked; purpose editable; delete blocked. | Implicit: all **enabled** agents (`agentIds` stored empty). | Default room; room-edit pencil omits destructive controls. | `server/hub.mjs:106-112`, `:422-424`, `:965-975` |
| Project room | UUID, name, purpose, `global: false`, explicit `agentIds`; rename/purpose/membership editable; delete requires `delete-history`; deletion is blocked while work is active or an attachment upload is pending. | Configured known agent IDs, deduped; disabled members stay configured but are ineffective. | Room rail, create/edit dialog, delete confirmation. | `server/hub.mjs:941-1000`, `:983-990`, `:500-507` |
| Effective membership | Agent must be **known, explicitly a member (or enabled, for global), and enabled** to receive a mention. | Disabled member consumes a mention with zero recipients; no fallback. | Mention behavior. | `server/hub.mjs:426-479` |
| Deletion cascade | Messages, executions, tasks, approvals, attachment metadata/receipts/files. | Blocked while active work or pending upload exists; `delete-history` must match room ID. | Friction proportional to irreversible history loss. | `server/hub.mjs:983-990`, `:1001-1005` |

### 4.3 Message roles — derived, never a stored `kind`

| Derived role | Discriminator | Typical content | UI / usage | Evidence |
|---|---|---|---|---|
| User message | `authorType: "user"`, `authorId: "mo"` | Prompt text, recipients, attachments. | Right-aligned user bubble. | `server/hub.mjs:1337-1348` |
| Agent reply | `authorType: "agent"` | Visible answer with directives stripped, node tag, optional attachments; `resultMessageId` points here. | Agent bubble, reply link, attachments. | `:1927-1944` |
| Error reply | `authorType: "error"` | Failure/unknown explanation, node tag. | Error styling. | `:2038-2056` |
| System — bootstrap / room-ready | `authorType: "system"`, no task flags | Welcome/room-ready notices. | Muted system row. | `:307-315`, `:945-953` |
| System — task synthesis | `synthesis: true`, `taskId` | One deterministic task summary with reply links/failure text. | Synthesis block under task. | `:893-914` |
| System — delegation warning | `delegationWarning: true`, optional `taskId` | One bounded, path-free warning per reply for rejected directives. | Warning row in transcript. | `:867-881` |
| System — generated-file warning | `authorType: "system"`, no origin/task field | Bounded generated-file collection warnings. | Warning row; execution event too. | `:1809-1842` |
| Message with attachments | `attachments[]` | Upload or generated metadata; max 4. | Attachment chips/cards. | `:1344-1346`, `:1935-1943` |

**Rule:** “synthesis” and “warning” are **roles of system messages**, not peer entities. Do not add `message.kind` to diagrams. Do not infer synthesis from `authorType` alone; check `synthesis`.

### 4.4 Execution statuses and legal transitions

| From | Allowed to | Trigger notes | Evidence |
|---|---|---|---|
| `queued` | `running`, `waiting`, `failed`, `interrupted`, `unknown` | Stop queued work → `interrupted`; restart → `unknown`. | `server/hub.mjs:1400-1421` |
| `running` | `waiting`, `completed`, `failed`, `interrupted`, `unknown` | Approval pauses to `waiting`; dispatch failure may be `failed`/`unknown`. | same |
| `waiting` | `queued`, `running`, `failed`, `interrupted`, `unknown` | Approval response returns to `running`; stop/shutdown interrupts. | same |
| `completed` | — | Terminal, immutable. | same |
| `failed` | — | Terminal; only `failed && retrySafe` is retryable. | same; retry guard `:2088-2090` |
| `interrupted` | — | Terminal; never retryable. | same |
| `unknown` | — | Terminal; never retryable. | same |

**Attempt vs execution:** retry creates a **new execution** with `attempt = prior + 1` and `retryOf = prior.id`; the prior stays terminal. One retry per failure, only when `retrySafe` (today the `-32010` adapter/transport failure). Retry does not charge the task budget (`server/hub.mjs:2086-2127`, `:714-727`).

### 4.5 Approval kinds and statuses

| Kind | Request shape | Terminal statuses | UI / usage | Evidence |
|---|---|---|---|---|
| `permission` | Options with IDs/labels/kinds; operation snapshot | `approved` (selected non-reject option), `rejected` (reject/deny), `interrupted` (stop/shutdown/restart), `expired` (timeout) | Allow/Reject controls; detail disclosure. | `server/hub.mjs:1461-1490`, `:1535-1541`, `:1550-1578` |
| `question` | Normalized flat form schema; required fields; choices | `answered` (accept + validated content), `declined`, `cancelled`, `interrupted`, `expired` | Structured form; Send/Decline/Cancel. | `:1442-1506`, `:1521-1533`; `server/elicitation.mjs:69-89`, `:124-129` |

Common flow: `pending` → exactly one terminal state. At most one pending approval per execution (`server/hub.mjs:1445`). A response requires the execution to still be `waiting` and the current session to match (`:1510-1514`). Approval timeout is 5 minutes by default (configurable).

### 4.6 Attachment taxonomy, acquisition, delivery

| Dimension | Values | Meaning / constraint | UI / usage | Evidence |
|---|---|---|---|---|
| Origin | `upload` | Deliberate user upload; room-scoped receipt; one message use; UUID store. | Upload chips; 4/message. | `server/hub.mjs:1184-1217` |
| Origin | `generated` | Agent output; provenance `agentId` + `executionId`. | GENERATED badge, preview/download. | `:1701-1725`, `:1774-1786` |
| Generated acquisition | local outbox | `<workspace>/outbox/` with `.qenbet-outbox` marker; manifest optional; collect on completed. | Local fake/ACP. | `server/generated-files.mjs:176-358`; `docs/file-02-design.md:31-73` |
| Generated acquisition | remote pull | fd-3 control + authenticated TCP; chunked verified pull into Hub incoming dir. | Remote ACP only. | `docs/file-02-design.md:139-150`; `server/remote-generated.mjs:37-209` |
| Delivery | `inline` | ACP content block (text resource, image, or blob). | Remote/default. | `server/attachments.mjs:83-93`; `server/hub.mjs:1995-2022` |
| Delivery | `workspace` | `local-acp` binary copy to `received-attachments/<uuid>`; prompt gets path/size/SHA. | Local ACP binary. | `server/attachments.mjs:98-152` |
| Limits | Upload | 8 MiB/file, 4/message, 7 MIME types. | 413/415/400. | `server/attachments.mjs:8-18` |
| Limits | Generated | 4 files, 8 MiB each, 16 MiB total, depth 4, manifest 64 KiB. | Bounded collection. | `server/generated-files.mjs:6-12` |

**Disambiguation:** “remote pull” is an **acquisition** mode for generated files, not a third per-execution **delivery** mode. Delivery remains inline or workspace. A generated file is first an outbox file, then an Attachment only after successful collect/bind.

### 4.7 Task statuses and budget

| Dimension | Values | Meaning / constraint | UI / usage | Evidence |
|---|---|---|---|---|
| Task status | `queued`, `running`, `waiting`, `completed`, `failed`, `interrupted`, `unknown` | Derived from all task executions (roots + `taskId` children); precedence `unknown > interrupted > failed > waiting > running > queued > completed`. | Task card status. | `server/hub.mjs:604-616` |
| Active task | Any execution queued/running/waiting | Blocks team deletion; not a stored task status. | Team delete guard. | `:594-596`, `:580-582` |
| Budget | `turnsUsed` 0..6, `maxTurns: 6` | Per-task, persisted. | `BUDGET n/6` meter. | `:671-704`, `:714-752` |
| Budget state | Remaining > 0 | Further accepted delegation allowed. | Meter warning near limit. | `:714-727`, `:805-808` |
| Budget state | 0 remaining / 6/6 | Directive rejects before prompt/model call/charge; UI shows exhausted warning. | `BUDGET 6/6`; “task turn limit of 6 reached (6/6 turns used)”. | `:805-808`; `web/app.js:639-646` |
| Charge points | Task creation: N roots; accepted child: +1 before save/dispatch; **retry: no charge**. | Budget is task-scoped, not agent/room/machine. | Meter. | `:696`, `:850`, `:714-727` |
| Synthesis | Exactly one deterministic system message once every task execution is terminal. | Guarded by `synthesisMessageId`, in-process set, startup reconciliation; excludes warnings. | Synthesis block; reply links. | `:883-924`, `:926-939` |

### 4.8 Node registry (minimal entity)

| Dimension | Values | Meaning / constraint | UI / usage | Evidence |
|---|---|---|---|---|
| Registry row | `nodes[]` in state v10 | `nodeId`, `name`, `createdAt`, `updatedAt`, optional `lastVerifiedAt` + `lastVerifiedHostname`. Exactly six fields; no endpoint, workspace, credential, token, health, online state, or agent count. | NODES inspector; add/edit/remove dialog. | `server/hub.mjs:145-218`, `:648-748` |
| Node ID | Immutable `nodeId` (≤60, single line) | Exact-case unique key used by agents, messages, and evidence. `PATCH` rejects any `nodeId` change, even the same value. | Shown beside the editable display name. | `:674`, `:702-710` |
| Display name | Editable `name` (≤60) | Case-insensitive unique; migration suffixes collisions with ` (2)`; renaming a node never rewrites historical messages/events. | Node dialog name field. | `:663-676`, `:702-720` |
| Agent binding | `agent.nodeId` | New/edited agents must reference a registered node; unknown nodes fail closed at validation and execution with an explicit configuration error. `/api/state` adds `nodeRegistered` per agent. | Agent dialog registered-node select; unregistered agent rows show `NODE NOT REGISTERED`. | `:501-509`, `:1268`, `:1413`, `:2257`, `:2369` |
| Remove | Hard delete | `409` while any agent references the node, naming those agents; otherwise the row is deleted. Credentials, workspaces, and running servers are untouched. | Remove action with in-use error. | `:721-738` |
| Last verified | Timestamp + hostname | Recorded only after an authenticated connector handshake; never invented. Absence means “never verified”, not “offline”. | Read-only observer in the node dialog. | `server/agent-runtime.mjs` `onVerified`; `:740-748` |
| Physical enrollment | Planned | No pairing, node dashboard, per-node capacity, node-level revocation, or token rotation (OPS-03). | None. | `docs/product-requirements.md`; M5 OPS-03 |

**Boundary:** the registry is declarative identity plus an observed handshake. It is not node health, not an endpoint directory, and not a credential store. `GET /api/nodes` lists ID, name, configured agent count, configured transport kinds, and the optional verification pair only.

**Label-reuse trade-off:** removing a node does not rewrite message history or events. Because `nodeId` is the only wire identity, reusing the same ID later makes old and new history carry the same label; the registry has no tombstone or `removedAt` field in v10. A tombstone/no-reuse policy is a possible follow-up, not current behavior.

### 4.9 Workflow / Run / Step (planned only)

| Dimension | Values | Meaning / constraint | UI / usage | Evidence |
|---|---|---|---|---|
| Workflow kind | — | None implemented; no enum. | None. | No code |
| Workflow/Run/Step status | Unknown | No schema or state machine. | None. | `docs/product-requirements.md:160` |
| Proposed future overlay | Workflow 1—N Runs; Run 1—N Steps; Step 1—1 Execution | Design only; do not draw/implement as current. | None. | This guide’s **planned** model |

**Do not** borrow execution statuses for Workflow/Run/Step, add workflow fields to state, or call a Task a Run. If/ when workflows are built, their schema and transitions must be designed and evidenced separately.

---

## 5. Flows

Flows are written as **actor → effect**. Each row names the state or record touched, so the same flow can be checked against code and UI.

### 5.1 Mention → recipients → executions → task

| # | Actor | State / event | Effect | Evidence |
|---|---|---|---|---|
| 1 | User / API | `POST` message while Hub running | Trim; require non-empty ≤16,000 chars; resolve room. Reject `503` while stopping. | `server/hub.mjs:1302-1310` |
| 2 | Hub | Idempotency key `roomId:clientMessageId` | Duplicate returns original message with empty recipients/executions and `duplicate: true`. | `:1308-1313` |
| 3 | Hub | Attachments | ≤4, unique, existing, same-room, unused; bind to new message. | `:1314-1324`, `:1347-1348` |
| 4 | Hub | Mention resolution | Leading mentions only; known teams/agents; longest name at word boundary; disabled/out-of-room names consume with zero recipients and never fall back; standalone `@everyone`; team expands to enabled room members. | `:426-479` |
| 5 | Hub | Recipient cap | Deduped recipients >6 → `409` “A request can start at most 6 agent turns”. | `:1325-1329` |
| 6 | Hub | Message record | User message stored even with zero recipients; no execution starts. | `:1337-1348` |
| 7 | Hub | Executions | One `queued` root per recipient with `originId`, `rootOriginId`, `depth: 0`, `parentExecutionId: null`, `taskId: null`, team attribution, `promptText: null`. | `:1349-1377` |
| 8 | Hub | Team attribution | For each mentioned team, members among recipients get `teamId`; first team in mention order wins per agent. | `:1330-1336` |
| 9 | Hub | Task creation | If a mentioned team contributes ≥1 recipient: one Task for the first such team; owner; `turnsUsed = recipient count`; `maxTurns = 6`; assign `taskId` to roots. | `:671-704`, `:1378-1379` |
| 10 | Hub | Persist + dispatch | Save once; dispatch each execution asynchronously; return message/executions. | `:1384-1396` |

### 5.2 Execution lifecycle, stop, retry, restart

| # | Actor | State / event | Effect | Evidence |
|---|---|---|---|---|
| 1 | Runtime | Queue | Per-agent serial queue; follow-up waits for prior turn and delivery/cleanup. | `server/agent-runtime.mjs:97-150` |
| 2 | Hub | `onStart` | `queued → running`; save. | `server/hub.mjs:1988-1994` |
| 3 | Hub | Prepare | Quarantine outbox; read/verify attachments; choose delivery; save `attachmentDelivery`; stop/shutdown checks. | `:1995-2022`; `server/agent-runtime.mjs:107-130` |
| 4 | Hub | Prompt | Create/resume ACP session; prompt `promptText ?? origin.text`; save `dispatched = true`; wait for event persistence. | `:1987`, `:2023-2031` |
| 5 | Harness → Hub | Events | Tool calls coalesce by `toolCallId`; one plan; node-tagged; bounded 100. | `:1580-1615` |
| 6 | Harness → Hub | Approval | Bind execution/agent/session; persist; `running → waiting`; pause timer; response validates and returns `waiting → running`. | `:1442-1548` |
| 7 | Hub | Settle | Collect generated files; apply delegation; create reply; bind attachments; post warnings; `completed`/`failed`; dispatch accepted children. | `:1907-1972` |
| 8 | Hub | Failure classification | Unknown outcome → `unknown`, never retry-safe; known failure → `failed` with `retrySafe`; error reply stored. | `:2034-2061` |
| 9 | User / Hub | Stop | Active only; cancel; interrupt pending approvals; `interrupted`; `retrySafe = false`; interrupt runtime; remove incoming dirs; no reply. | `:2071-2084` |
| 10 | User / Hub | Retry | Only `failed && retrySafe`; one retry per failure; new execution with copied provenance, `attempt + 1`, `retryOf`; not charged; dispatch immediately. | `:2086-2127` |
| 11 | Hub | Restart | Active work → `unknown` with history and explanatory error; pending approvals → `interrupted`; no automatic rerun; tasks reconcile/synthesize once. `dispatched` distinguishes shutdown `interrupted` vs conservative `unknown`. | `:244-277`, `:926-939`; `docs/architecture.md:123-127` |

### 5.3 Team task, owner, synthesis

| # | Actor | State / event | Effect | Evidence |
|---|---|---|---|---|
| 1 | Hub | Task creation gate | One Task per request only when a team mention contributes a recipient. | `server/hub.mjs:671-679` |
| 2 | Hub | Owner | Recipient lead if present; else first expanded member in team order; else first recipient. | `:682-686` |
| 3 | Hub | Derived status | All task executions (roots + `taskId` children); precedence `unknown > interrupted > failed > waiting > running > queued > completed`. | `:604-616` |
| 4 | Hub | Completion time | `completedAt` only when every execution terminal; cleared if task becomes active again. | `:646-660` |
| 5 | Hub | Synthesis | One system message with team, owner, indexed agent/depth/status lines, reply IDs or bounded redacted failures, no workspace paths, `originId` = origin. | `:628-644`, `:883-914` |
| 6 | Hub | Synthesis idempotency | `synthesisMessageId` fast path; in-process guard; existing-message adoption; startup reconcile. | `:883-924`, `:926-939` |
| 7 | Hub | Warning exclusion | Delegation warnings and generated-file warnings are not adopted as synthesis. | `:889` |
| 8 | Hub | Deletion | Active team deletion blocked; completed task keeps `teamName` after team deletion; room deletion removes tasks and synthesis messages. | `:580-582`, `:1001-1005` |

### 5.4 Delegation directive, policy, budget

| # | Actor | State / event | Effect | Evidence |
|---|---|---|---|---|
| 1 | Hub | Scope | Every agent reply passes through `applyDelegations` during settle; **not** restricted to team tasks. | `server/hub.mjs:1924`, `:769-865` |
| 2 | Hub | Syntax | Line-start `@delegate @AgentName: instruction`, case-insensitive, leading spaces/tabs; instruction required; max 3 accepted per reply. | `:17`, `:782-804` |
| 3 | Hub | Policy order | Fan-out 3 → depth ≤2 → existing child fan-out 3 → task budget → exact enabled room-member target → not in ancestor chain → not duplicate in this reply. | `:792-821`, `:754-767` |
| 4 | Hub | Rejection | One bounded, path-free system warning per reply; no model call; no charged turn; accepted directive lines stripped; if all lines are directives and some accepted, visible text falls back to `Delegated to <names>.` | `:857-881` |
| 5 | Hub | Child record | Queued child inherits origin/root/parent, `depth + 1`, `delegatedBy`, `taskId`/`teamId`, target; `promptText` = instruction, so root attachments are not re-delivered. | `:823-848`, `:1995-1999` |
| 6 | Hub | Budget | With Task: persisted `turnsUsed`, +1 per accepted child before settle save/dispatch; over-budget rejects without charge. No Task: turn count derived from executions sharing `rootOriginId`, limit 6, not persisted as a Task budget. | `:714-752`, `:805-850` |
| 7 | Hub | Execution | Children pushed, then dispatched after parent reply saves. | `:850-864`, `:1949-1954` |
| 8 | Hub | Synthesis | `taskId` children included in status/synthesis; non-task children are not summarized by a Task. | `:589-592` |
| 9 | Hub | Restart | Provenance/links persist; task synthesis remains exactly once. | `docs/TESTING.md:102`; `server/hub.mjs:244-267`, `:926-939` |

**Known inference (marked):** a retried child copies `taskId`; `taskExecutions` includes it, so a retry may appear as an extra synthesis row without consuming a new turn. Whether this is intended is open question §10.9.

### 5.5 Attachments: upload, generated, remote pull

| # | Actor | State / event | Effect | Evidence |
|---|---|---|---|---|
| 1 | Browser → Hub | Upload | Raw octet-stream with room-scoped client attachment ID, filename/media-type headers, origin guards. | `server/server.mjs:172-218`; `docs/architecture.md:101-116` |
| 2 | Hub | Validate/store | Name/type/size/content header; stream to UUID temp; SHA-256; publish; metadata `origin: "upload"`, null provenance. | `server/attachments.mjs:247-296`; `server/hub.mjs:1184-1217` |
| 3 | Hub | Idempotency/binding | Identical retry returns original; conflicting receipt fails; one message and one room per attachment. | `server/hub.mjs:1184-1201`, `:1314-1324` |
| 4 | Hub | Delivery choice | At turn start reread bytes, verify size/SHA; text/MD/CSV/JSON → inline text; PNG/JPEG → image; other binary → inline blob for fake/remote or workspace copy for local-acp. | `server/attachments.mjs:83-100`; `server/hub.mjs:1995-2022` |
| 5 | Hub | Workspace copy | Realpath containment, no symlink/traversal, 0600, identical-byte reuse; prompt path/size/SHA. | `server/attachments.mjs:118-152` |
| 6 | Hub | Internal path privacy | `attachmentDelivery` keeps internal path; public/stop projection strips it; approval responses carry no delivery record. | `server/hub.mjs:60-68`; `docs/architecture.md:128-130` |
| 7 | Hub | Local outbox prepare | Prune stale UUID dirs (7 days/100); require marked outbox; unmarked non-empty → fail untouched; quarantine marked leftovers. | `server/generated-files.mjs:387-427`, `:431-467`; `docs/file-02-design.md:31-46` |
| 8 | Hub | Local outbox collect | On completed: inspect manifest/depth/containment/hardlinks/types/caps; copy with descriptor identity checks; bind reply; remove sources; bounded warnings. | `server/generated-files.mjs:176-358`; `server/hub.mjs:1907-1972` |
| 9 | Hub | Failed turns | Failed/interrupted/unknown deliver nothing; sources remain for next quarantine. Stop during cleanup can lose already-deleted outbox copies (known gap). | `docs/architecture.md:179`; `docs/file-02-design.md:150` |
| 10 | Hub ↔ connector | Remote pull | fd-3 control JSON-RPC + separate authenticated TCP chunked frames; Hub never accepts a raw node path. | `docs/file-02-design.md:139-150` |
| 11 | Hub | Remote store | `<state>/incoming/<executionId>` 0700; validate metadata/temp identities; store declared SHA; bind; remove incoming; two-phase cleanup. | `server/remote-generated.mjs:37-110`, `:173-209` |
| 12 | Hub | Remote failure | Whole-pull failure keeps reply text, marks execution failed, records warning, no auto-retry; older connectors `supported:false` no-op. | `docs/file-02-design.md:148`; `docs/TESTING.md:27` |

### 5.6 Agent onboarding, picker, testing, removal

| # | Actor | State / event | Effect | Evidence |
|---|---|---|---|---|
| 1 | User | “+ ADD” | Choose Local fake / Custom ACP / Remote ACP. | `web/index.html:124-179`; `web/app.js:1299-1326` |
| 2 | User | Transport fields | Fake: workspace + state. Custom: command, args, env, ACP workspace; DSH preset fills command/args/`ELECTRON_RUN_AS_NODE=1`, all editable. Remote: connector config path. | `web/app.js:759-767`, `:1327-1343`; `docs/TESTING.md:180-183` |
| 3 | User | Browse picker | Read-only directory listing at current path/repo root; directories only; realpath; sorted; 500-entry bound; symlink marking; Up, double-click/Enter, typed path + Go, Use, Cancel preserves field. No picker for connector config. | `server/server.mjs:81-146`; `web/app.js:769-915`; `docs/TESTING.md:9` |
| 4 | Hub | Save | Validate name/registered node/transport + transport requirements, unique name/ACP workspace, credential-like arg/env screening; create registry + runtime session. | `server/hub.mjs:1012-1110`, `:1268` |
| 5 | User / Hub | Check agent | `checking` → `available`/`unavailable`/`misconfigured` with redacted error. | `:1159-1176` |
| 6 | User | Edit | Blocked during active work; execution-config changes reset session; presentation-only changes preserve; disabling sets disabled and restarts client. | `:1112-1133` |
| 7 | User / Hub | Remove | Blocked during active work; removes registry/runtime/membership; teams lose member; if lead removed, `leadAgentId: null`, team disabled; messages remain. | `:1136-1157` |

### 5.7 Restart and recovery

| # | Actor | State / event | Effect | Evidence |
|---|---|---|---|---|
| 1 | Hub | State load | Missing → seed demo; unreadable/malformed/non-object → abort without replacing bytes; valid → `.load-backup` before recovery writes. | `docs/architecture.md:118-122` |
| 2 | Hub | v9→v10 migration / normalize | Exactly one new top-level `nodes` collection: derive one node per unique valid `agentDefinitions[].nodeId`, merging shared labels; never invent nodes for empty/invalid labels (those agents stay unregistered and fail closed). Write a durable `.v9-pre-v10` COPYFILE_EXCL backup before v10. Teams/tasks; delegation provenance defaults; active executions → `unknown`; pending approvals → `interrupted`; migrate receipts. Idempotent. | `server/hub.mjs:145-218`, `:290-391` |
| 3 | Hub | Startup | Construct runtime; sweep stale incoming; collect abandoned attachments; save; reconcile tasks. | `:329-354` |
| 4 | Hub | Reconciliation | Derive status; synthesize once if all terminal; no automatic rerun of unknown/interrupted work. | `:926-939` |
| 5 | Harness | Session reuse | Durable ACP sessions reused; DSH recall proves same-session continuation after restart. | `docs/TESTING.md:125-127` |
| 6 | Hub | Retention | Generated attachments/downloads survive; stale incoming swept after 24 hours; generated-stale 7 days/100 UUID entries. | `server/remote-generated.mjs:173-209`; `server/generated-files.mjs:431-467` |

### 5.8 Future workflow flow (planned only)

No implementation exists. A future Workflow would need at minimum a definition, run instance, step records, trigger/schedule semantics, step→execution linkage, and status vocabulary. The only repository evidence is EXP-02 at `docs/product-requirements.md:160`, proposing reusable task templates and scheduled agent workflows after execution recovery is reliable. The implemented coordination primitive is the **Task + execution tree**, not a workflow engine. All Workflow/Run/Step behavior is **Unknown**.

---

## 6. Coordination semantics

1. **A message starts work, a task only sometimes exists.** Every user message is stored. Only a team mention that contributes at least one recipient creates a Task. A plain `@Agent` message starts executions without a Task.
2. **A root recipient is one execution.** Six recipients means six root executions; the six-recipient cap is checked after dedupe, before persistence/dispatch. A seventh recipient is a `409`, not a truncated fan-out.
3. **Mentions are consumed, not searched.** Only leading mentions are parsed. A known but disabled/out-of-room target consumes the token, yields no recipient, and never falls back to `@everyone`. `@everyone` must stand alone.
4. **Team expansion is intersection.** Team members are intersected with enabled room members, preserving team order, deduping recipients and teams. The first mentioned team to contribute a recipient creates the Task.
5. **Owner is not lead by definition.** Owner = recipient lead if present, else first expanded member in team order, else first recipient. Removing the lead disables the team.
6. **Delegation is an execution-tree primitive, not a task privilege.** It works on every agent reply. With a Task, children share `taskId` and are synthesized; without one, they are still executions but no Task summarizes them. Child prompt is only the instruction; root attachments are not re-delivered.
7. **Budget is per task when a task exists.** `turnsUsed` counts roots + accepted children and is persisted. Without a Task, the six-child-turn limit is derived from executions sharing `rootOriginId` and is not persisted as a Task budget. Neither is a room-wide or machine-wide budget.
8. **Synthesis is exactly once.** It is a deterministic system message posted when all task executions are terminal; guarded by `synthesisMessageId`, an in-process set, and startup adoption/reconciliation. Warnings are excluded.
9. **Status is derived, not assigned.** Task status is a precedence fold over all task executions; `completedAt` is cleared if work becomes active again. Execution statuses are persisted and terminal once terminal.
10. **Persistence is the boundary.** A message/execution/task exists in `state.json` (version 10); a transient runtime client does not. Restart preserves records and session IDs, but marks in-flight work `unknown`/`interrupted` and never auto-reruns.

---

## 7. Files, workspaces, artifacts

**Three different things often called “files”:**

| Concept | Where it lives | Hub metadata? | Visible in transcript? | Canonical term |
|---|---|---|---|---|
| User upload | Hub UUID attachment store | Yes; `origin: "upload"` | Yes, as attachment | **Attachment (upload)** |
| Agent returned file | Hub UUID store (local outbox/remote pull) | Yes; `origin: "generated"` | Yes, as generated attachment | **Attachment (generated)** |
| Other agent-created file | Agent workspace / remote node filesystem | **No** | **No** | **Workspace file** (not an Artifact record) |

**Workspace vocabulary by transport**

| Transport | Stored field | Meaning | Required? |
|---|---|---|---|
| `local-fake` | `workspace` | Fake agent work directory | Yes |
| `local-fake` | `state` | Fake session-state directory | Yes |
| `local-acp` | `centralWorkspace` | ACP workspace passed to the harness; unique across agents | Yes |
| `remote-acp` | `centralWorkspace` + connector config | Hub-side/central value; real work occurs in node-local workspace | Central value + connector; remote workspace is not browsable |

**Outbox contract:** generated collection only reads a marked `outbox/` directory (`.qenbet-outbox`). An unmarked non-empty outbox fails untouched. The manifest is optional and bounded (64 KiB); collection is bounded (4 files, 8 MiB each, 16 MiB total, depth 4). Successful files are copied into the UUID store, bound to the reply, and the delivered source is removed. A failed turn delivers nothing.

**Delivery vs acquisition:** *delivery* is how an uploaded attachment reaches the harness (inline content block or local-acp workspace copy). *Acquisition* is how a generated file reaches the Hub (local outbox collect or remote pull). Remote pull is **not** a delivery mode.

**Privacy and containment:** uploads are checked for room/message binding; workspace copies use realpath containment, reject symlinks/traversal, and are 0600. Generated collection checks descriptor identity, hardlinks, depth, caps, and containment. Public snapshots strip internal delivery paths. The Hub never accepts arbitrary remote node paths for pull.

---

## 8. Reliability and recovery

| Situation | Recorded state | User-visible effect | Automatic rerun? | Evidence |
|---|---|---|---|---|
| Hub stopping | New posts `503`; in-flight cancelled | Stop/shutdown message | No | `server/hub.mjs:1303`; `:2071-2084` |
| Execution dispatch unknown | `unknown` | Error reply/history; terminal | No | `:2034-2061` |
| Known retry-safe failure | `failed`, `retrySafe: true` | Retry action on execution | On user retry only, once | `:2086-2127` |
| Known non-retry-safe failure | `failed`, `retrySafe: false` | Error reply; no retry | No | same |
| User stop | `interrupted`, `retrySafe: false` | Stopped card; no reply | No | `:2071-2084` |
| Pending approval at stop | `interrupted` | Approval resolved as interrupted | No | `:1550-1578` |
| Process restart with active work | `unknown` (or shutdown `interrupted` when dispatched marker proves it) | History + explanatory error | No | `:244-277`; `docs/architecture.md:123-127` |
| Pending approval at restart | `interrupted` | Approval terminal | No | `:244-277` |
| Task with terminal executions at startup | Derived status; synthesis once | Synthesis appears/reconciles | No | `:926-939` |
| Remote generated pull failure | Execution `failed`; warning | Reply text kept; no files | No | `docs/file-02-design.md:148` |
| Outbox cleanup interrupted | Sources may be partly deleted | Loss possible | No | `docs/architecture.md:179` |

**Durability boundaries.** `state.json` v10 is the coordination source. Hub-stored attachments and sessions survive restart; transient runtime clients do not. ACP sessions resume by `sessionId`. No in-flight execution is automatically replayed, because replay could duplicate side effects. The safe manual action is a new user request or an explicit retry of a `failed && retrySafe` execution. The v10 loader rejects a saved version newer than 10 without writing, and the current v9 loader (`fix/v9-state-guard`) rejects a saved version newer than 9 the same way. A v9 build predating that guard would silently load a v10 file and save it as v9 — the pre-upgrade `.v9-pre-v10` backup is the recovery path, so do not run a pre-guard v9 build against a v10 state.

**Known reliability gaps:** no node-level failover; remote physical-node acceptance pending; no room-wide budget; no scheduled retries; no artifact model; stop during outbox cleanup can lose files; approvals require the same live execution/session.

---

## 9. Known ambiguities and terminology decisions

The report's conflicts C1–C18 are reproduced with **current behavior** and the **canonical wording** this guide uses. C10–C13 concern status prose, not runtime behavior; they are kept so future writers don't resurrect stale claims.

| # | Conflict / ambiguity | Current behavior / evidence | Canonical wording used here |
|---|---|---|---|
| C1 | PRD says “global execution and anti-loop budget across agents and machines”. | Implementation is per-task and bounds one delegation chain, not room activity (`docs/product-requirements.md:117`; `server/hub.mjs:15`, `:671-704`; `docs/TESTING.md:257`). | “Per-task turn budget (6) across roots and delegated children. It is not a room-wide or machine-wide budget.” PRD wording is historical intent. |
| C2 | “Six-turn cap” is overloaded. | `MAX_TURNS_PER_REQUEST` is the six-**recipient** cap; `MAX_TASK_TURNS` is the six-**turn task budget** (`server/hub.mjs:12`, `:15`, `:1327-1329`; `docs/architecture.md:167`). | Always “six-recipient request cap” or “six-turn task budget”; never “six-turn cap” unqualified. |
| C3 | Older docs describe Node as a label, not an entity. | State v10 stores a minimal `nodes[]` registry: immutable `nodeId`, editable name, timestamps, optional authenticated-handshake pair. Agents must reference a registered node (`server/hub.mjs:145-218`, `:648-748`, `:1268`, `:1413`). | “Node is a minimal registry record with no endpoint, credential, health, online state, or enrollment.” |
| C4 | UI says “Central workspace”; runtime says “ACP workspace”. | Same `centralWorkspace` value (`web/index.html:166-172`; `web/app.js:1299-1326`). | Primary term: **ACP workspace** for `local-acp`; “Central workspace” only as stored-field/legacy label; explain identity. |
| C5 | “Workspace” means four paths. | Fake work dir, fake state dir, ACP/central workspace, remote node-local workspace (`server/hub.mjs:1025-1043`; `docs/architecture.md:136-140`, `:178`). | Define by transport; never “workspace” alone in a cross-transport table. |
| C6 | “Artifact” is used colloquially but unmodelled. | No `artifact` state field (`docs/file-02-design.md:189-195`). | “Generated attachment” for returned files; “workspace file” for unreturned; reserve “Artifact” for a future entity. |
| C7 | “Warning” means three things. | Delegation warning message; generated-file warning message/event; execution event kind `warning` (`server/hub.mjs:867-881`, `:1809-1842`, `:1603-1610`). | Qualify every use: “delegation warning”, “generated-file warning”, “warning event”. |
| C8 | Approval vs question. | Approval includes both kinds (`server/hub.mjs:1472`; `server/elicitation.mjs:69-89`). | “Approval is the umbrella; kinds are permission and question.” |
| C9 | “Session” means ACP session/execution/task in prose. | Only `sessionId` is durable ACP session (`server/hub.mjs:295-302`, `:1349-1377`). | Reserve “session” for durable ACP `sessionId`; say execution/task otherwise. |
| C10 | Matrix says no live M3 demo; ignored artifact documents one. | `docs/requirements-matrix.md:159`, `:163`; `artifacts/m3-demo/MANIFEST.md:1-9`. | “M3 acceptance rests on offline/UI/Linux evidence; a supplementary live demo exists in uncommitted artifacts and is not an acceptance gate.” |
| C11 | `poc-acceptance.md` still describes M2 closure. | `docs/poc-acceptance.md:5`; `docs/requirements-matrix.md:35-42`. | Checklist snapshot, not current ontology; cite matrix/migration plan for M3 status. |
| C12 | Architecture gaps still read as open FILE-02 P3. | FILE-02 Done; P3 non-blocking (`docs/architecture.md:179`; `docs/requirements-matrix.md:93`; `docs/file-02-design.md:150`). | “FILE-02 is Done; P3 residuals remain documented, non-blocking follow-ups.” |
| C13 | PRD TEAM-04 says budget doesn't exist yet. | Budget now exists (`docs/product-requirements.md:117`). | Historical requirement evolution; current = per-task budget + separate recipient cap. |
| C14 | Delegation reads team-only in prose. | Code applies it to any agent reply (`server/hub.mjs:1924`, `:769-865`; `docs/m3-team-design.md:155-176`). | “Delegation is a reply capability available to all agents; Task tracking/owner/synthesis exist only when a team mention creates a Task.” |
| C15 | “Reply”/“message” used interchangeably. | Synthesis and warnings are messages too (`server/hub.mjs:1927-1944`, `:893-914`, `:867-881`). | “All are Messages; ‘reply’ is an agent-authored message linked to an execution; ‘synthesis’/‘warning’ are system-message roles.” |
| C16 | Evidence HEADs drift. | Matrix rows 194 tests at `1204b14`/`bfd3722`; picker acceptance 197/197 at `f4104cb`; screenshots span `0c6cdc7`, `f4104cb`, `d26fa08` (`docs/requirements-matrix.md:84-89`; `artifacts/picker-f4104cb/VERDICT.md:14-20`; `artifacts/m3-demo/MANIFEST.md:3`). | Stamp every claim with its HEAD; never mix test counts or screenshots across HEADs. |
| C17 | “Agent” means registry row or live harness. | Definition `server/hub.mjs:1012-1045`, `:295-302`; runtime `server/agent-runtime.mjs:46-82`. | “Agent definition” for persisted registry row; “agent runtime/process” for transient client. |
| C18 | “Owner” can read as room owner. | No room owner (`server/hub.mjs:682-686`). | “Task owner” only; rooms have members, not owners. |

---

## 10. Open questions for the owner / leader

These are the report's §8 questions. The **default used in this guide** is stated so the artifact is internally consistent; none is a code change.

| # | Question | Default in this guide |
|---|---|---|
| 1 | Should the canonical document describe the implemented per-task budget or preserve the PRD's “global across agents and machines” as a future goal? | Per-task only; PRD wording flagged as historical intent. |
| 2 | For M4, will Node become a first-class entity (registry, health, enrollment), or remain a declared label? | M4.1b makes Node a minimal stored record: immutable ID, editable name, timestamps, optional verified-handshake observation. Health, endpoints, credentials, and enrollment remain out of scope. |
| 3 | Does the Hub verify a remote connector's reported `nodeId` against the registry value? | Registry presence is enforced and a remote handshake records the reported `nodeId`/hostname; this is not cryptographic identity. Token rotation/revocation remains M5 (OPS-03). |
| 4 | Should Workflow/Run/Step appear as a dashed future overlay, or be omitted? | Appear only as a dashed, clearly labelled Planned overlay. |
| 5 | Should “Artifact” be introduced as a future entity, or use only “generated attachment” and “workspace file”? | No Artifact entity in V1; reserve the word for a future model. |
| 6 | “ACP workspace” vs “Central workspace”? | Use “ACP workspace” for `local-acp`; note “Central workspace” is the stored/legacy label for the same value. |
| 7 | Present delegation as a general reply capability or a team-task feature? | General reply capability; Task/synthesis only for team-origin requests. |
| 8 | Should retry executions appear as extra synthesis rows, or collapse attempts per logical turn? | Current code includes them; documented as a **known inference/open semantic**, not asserted as intended. |
| 9 | Which screenshot sets are approved, and should every caption carry HEAD? | Carry source + HEAD where the source stamps one; label the unstamped M3 gate; no mixing. |
| 10 | Should known gaps (remote `cwd`, FILE-02 cleanup loss, `ps` dependency, picker `DT_UNKNOWN`) be documented? | Document only when material to ontology; listed in §8 and §11. |
| 11 | Document retired `local-opencode` migration or omit it? | Document as history: migrated on load, refused for new agents. |
| 12 | Is “Mo” the canonical human actor, or “owner/user”? | Stored actor is `Mo`; prose may say “user/owner” when role matters. |
| 13 | Should the doc say `demo-dell` is a simulation and physical/phone acceptance remain future gates? | Yes, explicitly: fake remote is local; physical Dell/phone/non-DSH are future gates. |
| 14 | Expose a derived message-kind taxonomy or raw fields only? | Expose derived roles, always labelled “derived; not a stored enum”. |

**Unknowns that cannot be closed from the repository alone:** whether node identity will become cryptographic (M4.1b stores no key material and does not verify a signature); exact future Workflow/Run/Step schema/statuses/UI; whether a global budget will ever exist; whether an Artifact entity will be introduced; whether the uncommitted live M3 demo will become committed acceptance evidence; real physical-node, phone-network, and non-DSH harness behavior.

---

## 11. Evidence index

### 11.1 HEADs and claims

| Evidence | HEAD | Claim it supports | Status |
|---|---|---|---|
| Historical `v1` anchor | `d26fa08` | M3 + workspace picker complete; 197 offline tests; 44 checked JS files | Historical research anchor |
| M4.1a base | `0796b82` | Node identity (bearer token + config label), proxy label check, node-owned workspaces; pre-v10 state | Base for M4.1b |
| Picker acceptance | `f4104cb` | 197/197 offline tests; picker UI; screenshots `picker-f4104cb/ui-validation/*` | Valid at that HEAD |
| M3 live demo artifact | `0c6cdc7` | Supplementary task/team/budget screenshots and 58.5 s video; **not** an acceptance gate | Uncommitted artifact; not mixed with d26fa08 |
| M3 matrix rows | `1204b14` / `bfd3722` | 194-test acceptance rows | Historical; do not mix with 197 |
| M3 UI validation | M3-era, artifact does not stamp a HEAD | Baseline room/approval/question/generated UI; `execution-detail.png` copied from it | “Unstamped M3 gate”; caption says so |
| M4.1b node registry | `feat/m4-1b` (rebased on `fix/v9-state-guard`) | State v10 `nodes[]`, node CRUD routes, fail-closed agent↔node FK, NODES UI, P3-1 wildcard-bind and P3-2 shutdown hardening, v9 newer-state guard, dot-only ID rejection, malformed-JSON 400; **222 offline tests, 48 checked files** | Current edition; UI evidence under `artifacts/ui-validation/` |
| Ontology branch smoke tests | `feat/ontology` | Page existence/key anchors/assets; **199 tests, 46 checked files after adding two tests** | Historical branch evidence; not merged |

**Current test/check commands (run at branch head):**

```sh
npm run check        # node --check + static rule scan; 47 files at the current edition
npm test             # node --test tests/*.test.mjs; 219 tests at the current edition
npm run test:ui      # offline UI validation with local fake harness
```

### 11.2 Screenshot map

All page images live in `web/ontology/assets/` with relative paths. “HEAD” is the capture/artifact HEAD, not the guide anchor.

| Page asset | Source | HEAD | What it proves |
|---|---|---|---|
| `room-thread.png` | `artifacts/picker-f4104cb/ui-validation/desktop-room.png` | `f4104cb` | Room header/thread, composer, inspector, control-plane context. |
| `agent-dialog.png` | `artifacts/picker-f4104cb/ui-validation/agent-dialog.png` | `f4104cb` | Agent create/edit dialog with transport-specific fields and Browse picker entry. |
| `directory-picker.png` | `artifacts/picker-f4104cb/ui-validation/directory-picker.png` | `f4104cb` | Read-only directory picker, listing, selection/use controls. |
| `phone-picker.png` | `artifacts/picker-f4104cb/ui-validation/mobile-directory-picker.png` | `f4104cb` | Picker at 390 px with no horizontal overflow. |
| `attachment.png` | `artifacts/picker-f4104cb/ui-validation/desktop-attachment.png` | `f4104cb` | Uploaded attachment chips, metadata, download, room lock. |
| `generated.png` | `artifacts/picker-f4104cb/ui-validation/desktop-generated.png` | `f4104cb` | Generated-file card: badge, preview/thumbnail, download. |
| `execution-detail.png` | `artifacts/ui-validation/desktop-progress-completed.png` | Unstamped M3 gate | Completed operation detail, command/output, node-tagged evidence. |
| `team-dialog.png` | `artifacts/m3-demo/01-team-dialog.png` | `0c6cdc7` | Team create/edit dialog with lead + member selection. |
| `team-list.png` | `artifacts/m3-demo/02-team-list.png` | `0c6cdc7` | Created teams, team rows, mention chips. |
| `task-delegation.png` | `artifacts/m3-demo/03-task-2of6.png` | `0c6cdc7` | Task card with owner, root + nested child, reply links, synthesis, `BUDGET 2/6`. |
| `budget-warning.png` | `artifacts/m3-demo/04-budget-warning.png` | `0c6cdc7` | Seventh turn rejected with actionable 6/6 delegation warning. |
| `task-budget.png` | `artifacts/m3-demo/05-forced-chain-6of6.png` | `0c6cdc7` | Six-row forced chain, `6/6`, exhausted state, one synthesis. |
| `phone-task-2of6.png` | `artifacts/m3-demo/07-phone-task-2of6.png` | `0c6cdc7` | Phone 390×844 task card with nested child and 2/6 budget. |
| `phone-task.png` | `artifacts/m3-demo/08-phone-6of6.png` | `0c6cdc7` | Phone 390×844 exhausted budget. |
| `approval.png` | Ontology capture from disposable local-fake server | `d26fa08` | Permission approval: command/operation/paths/diff and Allow/Reject options. Captured for this guide; not a standard harness screenshot. |
| `question.png` | Ontology capture from disposable local-fake server | `d26fa08` | Question approval: structured form, custom field, choice control, Send/Decline/Cancel. Captured for this guide. |

**Caution:** `artifacts/m3-demo` predates the picker merge. Its agent dialog must **not** be used to prove the picker. Picker proof is `picker-f4104cb` only. `approval.png`/`question.png` prove card layout/controls, not a production approval stream.

### 11.3 Artifact paths and live/offline claims

- Offline acceptance: `docs/TESTING.md`, `artifacts/picker-f4104cb/VERDICT.md`.
- M3 demo (uncommitted): `artifacts/m3-demo/MANIFEST.md`.
- Picker screenshots: `artifacts/picker-f4104cb/ui-validation/`.
- Post-merge picker rerun: `artifacts/picker-d26fa08/ui-validation/`.
- M3 UI gate: `artifacts/ui-validation/`.
- This page's own smoke test: `tests/ontology.test.mjs`.

**Not claimed:** the running app at `127.0.0.1:7100` serves the main workspace, not this branch. `/ontology.html` becomes live only after merge; static files are read per request, so no app restart is required for the page itself.

---

## 12. Glossary and disambiguations

| Term | Canonical meaning | Avoid / confused with | Evidence |
|---|---|---|---|
| **Hub** | Central Qenbet process/state owner/UI server. | Node; connector; harness. | `server/hub.mjs:290-322` |
| **Node** | Minimal registry record: immutable `nodeId`, editable name, timestamps, optional authenticated-handshake pair. No endpoint, credential, health, online state, or enrollment. | Hub; agent; connector; node health. | `server/hub.mjs:145-218`, `:648-748` |
| **Agent** | Registered execution identity/configuration + runtime session/health. | Harness process; adapter; node. | `server/hub.mjs:1012-1045` |
| **Harness** | ACP-speaking program (fake harness, DSH). | Qenbet Hub; transport. | `docs/architecture.md:83-85` |
| **Transport** | Channel type: `local-fake`, `local-acp`, `remote-acp`. | Harness; connector. | `server/hub.mjs:18` |
| **Connector** | Remote-node proxy/service carrying ACP over authenticated TCP; remote-acp only. | Transport enum; harness adapter. | `docs/file-02-design.md:139-150` |
| **Room** | Conversation scope + membership boundary. | Team; task; workspace. | `server/hub.mjs:941-1010` |
| **Team** | Reusable named addressable group with one lead and members. | Room; task; owner. | `server/hub.mjs:545-559` |
| **Task** | Per-request coordination record created by a team mention that contributes a recipient. | Team; execution; message. | `server/hub.mjs:671-704` |
| **Message** | Stored transcript record; type derived from `authorType`/flags. | Execution; approval; event. | `server/hub.mjs:1337-1348` |
| **Reply** | Agent-authored message linked by an execution's `resultMessageId`; may contain attachments and stripped delegation directives. | Task synthesis; warning. | `server/hub.mjs:1927-1944` |
| **Synthesis** | One deterministic system message summarizing a task; `synthesis: true`. | Agent reply; warning. | `:893-914` |
| **Warning** | Three distinct things: delegation warning message; generated-file warning message/event; execution event kind `warning`. | Errors; synthesis. | `:867-881`, `:1809-1842` |
| **Execution** | One agent turn, including delegated children. | Attempt; task; run/step. | `server/hub.mjs:1349-1377` |
| **Attempt** | Retry counter on an execution (`attempt`, `retryOf`); a retry is a new execution. | Execution; task turn. | `:2095-2119` |
| **Step / Run** | **Not implemented.** Planned workflow concepts only. | Execution. | `docs/product-requirements.md:160` |
| **Attachment** | Hub-stored hash-verified file metadata + UUID bytes. | Generated file; artifact; workspace file. | `server/attachments.mjs:154-309` |
| **Generated file** | Agent output collected from outbox/remote pull and stored as an Attachment with `origin: "generated"`. | Any workspace file; upload. | `server/hub.mjs:1701-1725` |
| **Artifact** | Unmodelled workspace file; only generated outbox files become Attachments. | Attachment. | `docs/file-02-design.md:189-195` |
| **Approval** | Persisted permission/question decision bound to execution + session. | Question; execution status. | `server/hub.mjs:1442-1506` |
| **Question** | Approval kind using a normalized form schema. | Permission; generic message. | `server/elicitation.mjs:69-89` |
| **Budget** | Per-task `turnsUsed`/`maxTurns = 6`; bounds one delegation chain. | Six-recipient request cap; global room budget. | `server/hub.mjs:714-752` |
| **Six-turn cap** | Ambiguous legacy phrase. Canonically: task budget vs recipient cap (`MAX_TURNS_PER_REQUEST`, max 6 recipients, 409). | Both are numerically 6. | `server/hub.mjs:12`, `:15`, `:1327-1329`; `docs/architecture.md:167` |
| **Owner** | Task's accountable agent (`ownerAgentId`): lead if recipient, else first expanded member, else first recipient. | Team lead; room owner (none). | `server/hub.mjs:682-686` |
| **Lead** | Team's required `leadAgentId`; must be a member. | Task owner. | `server/hub.mjs:545-559` |
| **Member** | Agent ID in a team or room list; effective only if enabled. | Recipient (enabled + effective). | `:422-424`, `:509-543` |
| **Persistent agent** | Registry definition that survives restart. | Durable ACP session; running process. | `server/hub.mjs:290-302` |
| **Transient** | Runtime client/process created per execution/queue; not a registry state. | Persistent definition. | `server/agent-runtime.mjs:46-82`, `:205-232` |
| **Workspace** | Path configuration; meaning depends on transport. | State dir; session; attachment store. | `server/hub.mjs:1025-1043` |
| **State** | Persisted JSON (v10) plus fake-agent state dirs; not the same as ACP session. | Workspace; session. | `server/hub.mjs:290-391` |
| **Session** | Durable ACP conversation ID (`state.agents[].sessionId`). | Execution; task; room. | `:295-302` |
| **Local fake** | Deterministic ACP harness, local process. | Custom ACP; remote ACP. | `server/hub.mjs:18` |
| **Custom ACP** | Operator-supplied command/args/env (`local-acp`), including DSH. | Remote ACP; local fake. | `:1031-1043` |
| **Remote ACP** | Connector-mediated remote node execution. | A local process with a remote-sounding name. | `:1038-1043` |
| **Mention** | Leading `@Name` token resolved against teams/agents/everyone. | Recipient; fan-out. | `:426-479` |
| **Recipient** | Deduped agent ID selected for execution. | Mention token; team member list. | `:1325-1329` |
| **Fan-out** | Team expansion to recipients, or delegation children (≤3 per reply). | Recipient cap (6). | `:792-804` |
| **Mo** | UI's human actor name for user messages (`authorId: "mo"`). | “Owner” as task owner; system. | `:1337-1344` |

---

## 13. Writing and maintenance rules

1. **Never invent** a `Node` field beyond the stored six, an `Artifact`, `Workflow`, `Run`, or `Step` record. Mark each as label, embedded, unmodelled, or Planned.
2. **Qualify** “warning”, “session”, “workspace”, “agent”, “owner”, and “six-turn”.
3. **State status** for every claim: Implemented, Partial, Planned, Unknown.
4. **Stamp evidence**: test counts and screenshots carry their HEAD; first-class claims cite `file:line`.
5. **No secrets or raw local paths**: cite repository-relative paths and `file:line`; redact operational paths/credentials in examples.
6. **Code wins.** Update this document when code changes. Keep the page and Markdown in sync; the page adds interaction, not new facts.
7. **Planned stays separate.** A future overlay may be visually dashed and labelled; it must never reuse execution statuses or imply an implementation.
8. **Historical status prose is not ontology.** `poc-acceptance.md` is a checklist snapshot; use the matrix/migration plan for current status.

---

*End of canonical Markdown source. Companion interactive page: `web/ontology.html` (served at `/ontology.html` after merge).*
