# Qenbet architecture

## Decision

Qenbet is a custom, account-free application hosted on the Mac mini. It provides one responsive web interface and one global Army room; execution is distributed to agents on their assigned machines.

The application does not require an external agent platform, email verification, vendor accounts, hosted services, billing, reporting, analytics, or telemetry.

This deliberately avoids:

- Element, Matrix, or a second chat application.
- A separate control plane and host-specific room on every machine.
- Blindly running remote agents on the Mac mini.

Army Hub remains a separate, untouched repository and runtime.

## Current topology

```text
                    Desktop or phone browser
                              │
                              ▼
              Mac mini: Qenbet web application
              ┌───────────────────────────────────┐
              │ One global Army room              │
              │ Agent directory and durable state │
              │ Per-agent queues and live updates │
              └───────────────┬───────────────────┘
                              │
                    Local ACP │ Remote ACP connector
                              │
              ┌───────────────┴───────────────┐
              ▼                               ▼
       Mini-local harness             Execution-node server
       and workspace                  on Dell / MacBook / future node
                                      ┌─────────┴─────────┐
                                      ▼                   ▼
                                Native harness      Node workspace
                                and sessions        and durable state
```

The current demo implements both paths on the Mac mini. Its `demo-dell` node proves transport and workspace separation, not execution on a physical Dell.

## Ownership

### Central Qenbet application

Owns:

- The global Army room, project rooms, shared transcripts, and agent directory.
- Project-room rename, purpose/membership editing, and confirmed history deletion.
- Persistent agent definitions and references to their harness sessions.
- Per-agent execution queues and persisted supervision records.
- Durable, size-bounded tool and plan progress on each execution, with coalesced tool updates, sanitized operation input/output, and authoritative execution-node attribution.
- Room-bound ACP permission requests and native form questions with explicit pending and terminal decision records; permission operation details are preserved, redacted, and rendered as text.
- Direct mentions, room-scoped `@everyone`, idempotent user-post receipts, a six-recipient request cap, and a separate persisted six-turn task budget.
- Deliberate room-bound attachments with owner-only UUID storage, size/type checks, SHA-256 receipts, retry deduplication, verified downloads, and one-message use. Bytes remain outside JSON state; text and images travel as ACP content blocks, while binaries for custom-ACP agents are written into that agent's workspace. Each execution records the prepared delivery mode (workspace or inline) in its state for acceptance and status inspection.
- Local generated-file return through a Hub-marked agent `outbox/`: a marker distinguishes managed directories from operator data (an unmarked non-empty outbox fails the turn untouched with a path-free message), manifest-optional names/types with a 64 KiB manifest cap, streamed SHA-256 and size, 4-file/8 MiB each/16 MiB total limits (re-checked after copy), sanitized inferred names, containment checks, non-blocking `O_NOFOLLOW` descriptor reads with size/identity checks and `nlink <= 1` (hardlinks rejected), bounded rejection warnings, delivered-source removal with separately labelled and path-redacted cleanup failures, managed-leftover quarantine with 7-day/100-entry UUID-only retention, state v8 provenance, a bounded text preview endpoint, and generated reply cards. Prepare → prompt → collect → cleanup is one per-agent queue critical section.
- Live browser updates over server-sent events.
- Host-independent agent addressing.

FILE-02 Phase 2C acceptance is complete (M2 closed). M3 is complete on offline/UI/Linux evidence: reusable teams and team mentions (TEAM-01), persistent team tasks with exactly-once synthesis (TEAM-03), controlled delegation (TEAM-02), and the persisted per-task turn budget (TEAM-04) are implemented. No live M3 demo is claimed.

### Execution-node connector

Owns:

- Authenticated connector handshakes.
- Translation between central ACP requests and the node-local harness.
- Node-specific workspace and state roots.
- Durable harness sessions and execution-location evidence.
- A separate authenticated generated-files control connection. For `remote-acp` the Hub launches the proxy with an extra fd 3 and calls `qenbet/generated/prepare|pull|cleanup`; the proxy opens a second TCP connection (`qenbet.control`) and streams verified chunks into a Hub-provided incoming directory. The control accept branch never starts a harness. An older node without the feature returns `supported:false`, which is a silent no-op. The Hub validates metadata, stores with the declared SHA-256, deletes the incoming directory, then requests two-phase cleanup. Whole-pull failures keep the reply text, warn, and are not retry-safe; cleanup warnings never fail the turn. Only rels actually saved and bound are cleaned up. Phase 2B adds fail-closed corruption handling for oversized/malformed frames, unknown events, sequence/size/SHA/count mismatches, duplicate headers, and chunks after `file.end`; disconnect cases before chunks, after chunks, and between files; stop/shutdown cleanup; restart and incoming-stale retention; node/Hub rejection matrices; and duplicate-name suffixing. A stop after collection rolls back copied attachments, and stop/shutdown remove Hub-owned incoming directories through a containment-checked helper that validates the execution UUID, refuses a symlinked/non-directory incoming root, verifies the state-tree realpath, and removes only a final-component symlink itself. An idle/stalled or oversized control stream rejects the pull without crashing the proxy; a mid-file read aborts only that file, and a pre-open failure emits an abort with the attempted index so the next file keeps its position while stray or duplicate aborts are ignored. Unterminated fd-3 frames close the sideband and reject in-flight control requests instead of waiting for a timeout. Pull failures include a bounded, redacted detail in the warning and execution error. Prepare calls `controlRequest`, which starts the ACP client (and normal harness session) before dispatch; the control TCP itself never spawns a harness, and a failed prepare retires the started client. Local Phase 1 behavior is unchanged.

It must not:

- Expose an unauthenticated ACP listener.
- Put credentials in prompts, logs, registry files, or Git.
- Silently execute a remote agent's work on the Mini.
- Blindly retry a turn whose execution outcome is unknown.

The connector uses authenticated raw TCP. It is proven in the local loopback demo and on the physical Dell (node `dell`, three redundant connector paths, authenticated handshake recorded in Hub state). Traffic still depends on a protected path rather than TLS: the node is reached over Tailscale/WireGuard, and explicit binding rules plus TLS remain required before any wider exposure.

### Harness on each machine

Owns its native provider authentication, tools, workspace behavior, and local project memory. Local-fake and remote-fake harnesses support deterministic offline acceptance. The generic `local-acp` adapter launches any ACP-speaking command with operator-supplied arguments and non-secret environment, with a workspace unique per agent. DeepSeek Harness (`/Applications/DeepSeek Harness.app` with `--profile acp` and `ELECTRON_RUN_AS_NODE=1`) is the reference real adapter: it reuses its native provider profile and session storage and passes real work through the same Hub queue and execution boundary. The retired `local-opencode` transport is migrated to `local-acp` on load when the stored command and workspace are sufficient, and is refused for new agents.

## Agent and room configuration

The built-in demo seeds two agents on first run. After that, the persistent registry in the Hub state file is authoritative; the UI can create, edit, disable, re-enable, and remove definitions. The server also accepts `--agents <json-file>` to seed isolated test instances. Secrets must never be stored in the registry or committed.

Each agent maps:

```text
Hub agent ID ↔ execution node ID ↔ harness session ID ↔ workspace
```

Local-fake agents define `workspace` and `state`; remote-ACP agents reference a connector config containing node address, agent ID, and a local token-file reference. Custom ACP agents (including DSH) require a non-secret command, optional arguments and non-secret environment, and an explicit workspace; one workspace cannot be owned by multiple ACP agents. Editing execution configuration stops the old connector and resets its session reference; editing only presentation or enabled state preserves it. Removing an agent deletes its registry membership but not its historical messages.

The Army room is global and always addresses every enabled agent. Project rooms persist explicit member lists. Removing an agent also removes its project-room memberships.

## Node self-service agent registration

Creating an agent on an enrolled node is a node decision, not a Hub decision.

Node policy and root:

- The node config may contain `registration: { root, sources, maxAgents? }`. With no block the feature is off: no feature string is advertised, no directory is scanned, and the static ACP service continues unchanged.
- `sources` must name static agents that exist in the same config. `maxAgents` is optional; with no value there is no cap.
- `root` resolves through `fromRoot` (the parent of the config file's directory), so a configured `config/registrations` lands beside the config directory rather than inside it. The root is created or tightened to `0700`; `removed/` (tombstones) and `quarantine/` must be real directories that resolve directly inside the root and are never symlinks.

Records and locking:

- One `<agentId>.json` per agent holding `version`, `nodeId`, `agentId`, `title`, `sourceAgentId`, and `createdAt` — identity only, with no command, arguments, environment, workspace, state path, or secret.
- A record is written to a `0600` temporary file, fsynced, then published with `link()`, so an existing record is never overwritten and a lost race is settled by reading the winner. A failed write leaves no temporary file.
- `.register.lock` is a `0600` file; release compares the path's current inode and device against the held handle before unlinking, so a stale takeover cannot delete another process's live lock.

Startup refusals (loud, and the static ACP service continues): the root overlaps `workspaceRoot` or `stateRoot`; the root contains the connector token file; a source is not a static agent in this config; the root is accessible to other users and not owned by the node user; the root changed while it was being prepared; the root is unusable.

Runtime behavior:

- `resolve()` reads the directory on every connection instead of a startup cache, so a registration written by another listener process is visible on the next handshake and an unregistered file is refused everywhere that shares the root.
- Removing an agent renames its record into `removed/`, which permanently blocks reuse of that ID.
- Unsafe file names, non-regular files, unparsable records, and file-name/agent-ID mismatches are moved into `quarantine/` and logged; one bad file never stops the listener or gets executed.
- An agent with an active connection cannot be unregistered.

Control surface and error codes:

- `qenbet/agents/list`, `qenbet/agents/register`, and `qenbet/agents/unregister` are advertised through `controlFeatures` as `agent-registration/1` only when the policy block exists.
- Node codes: `AGENT_STATIC`, `AGENT_EXISTS`, `AGENT_REMOVED`, `AGENT_LIMIT`, `AGENT_UNKNOWN`, `SOURCE_UNAVAILABLE`, `REGISTRATION_INVALID`, `REGISTRATION_IO`, `REGISTRATION_BUSY`, `REGISTRATION_DISABLED`.

Hub side:

- `GET /api/nodes/:nodeId/agents` lists node capability, sources, and agents; `POST` registers by name and may name a source, otherwise the Hub picks the node's bootstrap agent or the first available source. The node never accepts a command, arguments, environment, workspace, or state path from the Hub — the node bearer token stays the only authority.
- Bootstrap requires an existing remote-ACP agent whose connector config declares `host`, `port`, and `tokenFile`; an endpoints-only configuration is refused as `BOOTSTRAP_INVALID`. The generated connector config is written `0600` into `generated/` beside the bootstrap config and must not be a symlink or resolve elsewhere.
- Removal runs through the existing agent-removal path: the agent is stopped first, the node identity is unregistered through another remote-ACP agent on the same node (the target's own config would recreate the connection and be refused as busy), and only then is the Hub record removed. Message history is preserved.
- An unconfirmed registration or revocation is reconciled, never blindly retried. Hub statuses: `NODE_FEATURE_UNSUPPORTED` 501, `REGISTRATION_DISABLED` 501, `REGISTRATION_INVALID` 400, `REGISTRATION_FAILED` 502, `REGISTRATION_IO` 500, `REGISTRATION_BUSY` 503, `REGISTRATION_TIMEOUT` 504, `REGISTRATION_ROLLED_BACK` 400, `ROLLBACK_FAILED` 500, `BOOTSTRAP_UNAVAILABLE` 409, `BOOTSTRAP_INVALID` 409, `GENERATED_CONFIG_IO` 500, `GENERATED_CONFIG_EXISTS` 500, `AGENT_NAME_TAKEN` 409, `AGENT_EXISTS` 409, `AGENT_STATIC` 409, `AGENT_UNKNOWN` 409, `AGENT_REMOVED` 409, `AGENT_LIMIT` 409, `AGENT_BUSY` 409, `SOURCE_UNAVAILABLE` 409, `NODE_UNREACHABLE` 502; an unconfirmed outcome falls through to 502.
- Hub state stays at version 10. Node-side registration records live on the node; the Hub record is an ordinary agent definition that references a registered `nodeId`.

## Message and session flow

1. Optional files upload as raw binary bodies with a room-scoped client attachment ID. The Hub validates filename, media type, size, and content, writes bytes under a random UUID, and persists only metadata, SHA-256, and the receipt. An identical retry returns the original attachment; a conflicting retry fails without duplicating bytes.
2. Mo posts in the selected room with a client message ID and up to four unused attachment IDs from that room.
3. Hub marks the attachments used, stores their public metadata on the message and its idempotency receipt, then starts execution.
4. Leading mentions select enabled room members; `@everyone` selects all enabled members in that room. The composer suggests enabled room agents, teams, and `@everyone` for the leading mention run and inserts the full name by click, Enter, or Tab. New agent names cannot contain whitespace (Hub create/edit and node self-service registration); existing spaced names stay valid and resolve by their whole name. A message that begins with `@` but selects nobody is refused with the typed name instead of being stored with zero recipients.
5. Each selected agent enters its own serial queue.
6. Before prompting, the Hub rereads every attachment and verifies size and SHA-256. Text resources and images become ACP content blocks after the text block; central paths are never substituted. For a custom-ACP (`local-acp`) agent, binary content such as PDF is written into that agent's own `received-attachments/<uuid>` path with a symlink/traversal-checked workspace path, and the prompt carries the absolute path, byte size, and SHA-256. No binary ACP resource is sent. Fake and remote connectors keep the existing inline byte behavior; any harness that still rejects an inline binary gets an actionable failure.
7. The runtime creates or resumes the agent's durable ACP session.
8. Local agents execute directly; remote agents pass through the authenticated node connector with the same content blocks and source bytes.
9. ACP `session/update` notifications are handled sequentially and bound to the active execution/session; session-load replay is drained before activation. Tool calls and plans persist as coalesced, redacted execution events with Hub-assigned node IDs, and `prompt` waits for event persistence before returning. ACP `session/request_permission` requests pause the execution as `waiting` and appear in the originating room with the complete sanitized operation snapshot. When a harness sends only a tool-call ID, the Hub enriches the decision from the recorded tool progress for that call. The browser renders commands, raw input, paths/locations, content, and diffs as text before Mo selects an option. ACP `elicitation/create` form questions use the same room and execution binding; structured answers, decline, and cancel return to the native session. Rejection, expiry, stop, and provider failure produce explicit terminal records.
10. Replies return to the originating room with author, origin, and execution-node identity.
11. Saved session IDs and attachment metadata are reused after application restart; downloads verify the bytes again, and room deletion removes that room's attachment receipts and files.
12. Prepare, prompt, collect, bind, and cleanup all run inside the per-agent queue, so a later turn cannot quarantine or read files before the earlier turn finishes delivery. At turn start the Hub prunes `generated-stale` (UUID directories only, older than 7 days or beyond 100 entries), fails the turn if `<workspace>/outbox/` is a non-empty directory without the `.qenbet-outbox` marker, and quarantines marked leftovers to `<state>/generated-stale/<executionId>/`. On completion it validates the outbox, copies valid regular files into the UUID store with streamed SHA-256 (opened non-blocking with `O_NOFOLLOW` and checked against the earlier `lstat` identity/size), binds generated attachments to the reply, removes delivered sources, and records a bounded warning event plus a short room message for rejected entries; prepare/cleanup failures use fixed path-free messages with outbox-relative paths. Failed/interrupted/unknown turns deliver nothing and leave the outbox for the next quarantine. `GET /api/attachments/:id/preview` returns at most 4096 bytes of text-like content as `text/plain`; generated cards render a `GENERATED` badge, lazy image thumbnail, and plain-text preview. The remote connector pull is implemented (Phase 2A/2B) and Phase 2C-accepted.

A repeated client message ID returns the original receipt and starts no new execution. Automatic recovery of an interrupted active turn is not implemented and must not be assumed safe. The DSH acceptance covers native file and image delivery, session resume, detailed permission approval, a native form question, active stop, an `unknown` provider crash with reparented-descendant cleanup, and subsequent execution in the same native session.

## State and failure rules

- A missing state file seeds a new demo; an unreadable, malformed, or non-object state file aborts startup without replacing the original.
- Loading a valid existing state creates a `.load-backup` copy before the Hub writes its recovered representation.
- ACP spawn/stream failures reject pending work and reset startup state rather than terminating the Node process.
- Manual stops and unexpected provider exits clean up the ACP process tree; subsequent work starts a fresh ACP process without creating a second native session.
- Attachment preparation and workspace delivery run inside the per-agent queue. A stop or shutdown during preparation re-checks cancellation after `prepare()` and again after `onDispatch()`; a stop during preparation returns before creating a session, while a stop during session setup may have created or loaded the session, but the prompt is never sent. Executions record `dispatched` only immediately before the prompt, so shutdown marks a never-dispatched running turn `interrupted` rather than `unknown`; if the dispatch marker was already saved, the conservative `unknown` classification is kept and the prompt is still suppressed. A legacy running execution without the marker is treated as dispatched (conservative `unknown`). A delivery failure after the turn starts records `queued → running → failed` with `startedAt` and stays not retry-safe.
- The state API and the stop endpoint omit the internal absolute workspace path from `execution.attachmentDelivery`; the persisted record keeps it for diagnostics. Approval responses carry no execution delivery records. Delivery temporaries are swept only when their names match the delivery temporary pattern.
- While a turn is live, the ACP client samples the agent's descendant tree (PID, PPID, PGID, session, state, and start time). On crash, timeout, stop, or shutdown it sends SIGTERM then SIGKILL to recorded descendants and their own process groups within a bounded grace, re-checking the process start time before every signal so a reused PID is never touched; a zombie state counts as gone. This reaches reparented DSH tool children that left the agent's process group. `/api/health` reports `descendantCleanup: available|unavailable`; on a host without a compatible `ps` no broad kill is attempted.
- Permission and question decisions are bound to the exact execution and native session. Pending decisions cannot be answered twice, answered with an invalid value, or resumed after stop, expiry, provider failure, or restart. The pending resolver and expiry timer are registered before persistence, so a recorded selection cannot be returned to ACP as a cancellation.
- Active agents cannot be edited or removed; room deletion is blocked during active work or attachment uploads. Once those settle, deletion removes that room's execution and approval history plus attachment metadata, upload receipts, and stored files. Pending-upload guards release on success and failure.
- Provider and connector errors are redacted before health records, execution history, room messages, or HTTP responses persist or display them. Progress titles and operation payloads use the same redaction path, retained events are capped, and an event-persistence failure rejects the active prompt rather than reporting false success.
- `unknown` is a distinct outcome, not a synonym for `failed`: the side effect may already have happened. It is surfaced in the room, never retried automatically, and must be reconciled before resending. A failure that provably happened before dispatch is the only kind eligible for safe retry, and today that means the existing `-32010` rule.
- Prompt timeouts are idle-based and reset on every `session/update`, are paused while a decision is pending, and are bounded by an absolute cap. On timeout the Hub sends `session/cancel`, waits a short grace, then kills the process group, and records `unknown` because the turn may have run.
- A transport loss after dispatch records `unknown`; a failure proven to occur before dispatch records `failed`. Retry safety is unchanged and still requires `-32010`.
- Shutdown stops accepting work, marks queued runs `interrupted` and running or waiting runs `unknown`, resolves pending approvals, cancels active prompts, waits a bounded grace, kills process groups concurrently, and persists terminal state before exiting. SIGTERM has a hard deadline independent of that grace.
- A prompt that times out completes its cancellation and process cleanup before the per-agent queue releases, so a follow-up turn cannot overlap the timed-out native turn. A fatal client failure retires the client through one path instead of retaining or dropping it.

## Workspace and tool rules

A central path must never be passed blindly to a remote machine. Each remote agent has an explicit node-local workspace root. Execution-proof files record the node ID, hostname, process, session, and actual workspace. DSH acceptance checks exact native file content and unexpected task artifacts within its isolated acceptance root; this is not an OS-level sandbox.

Attachment transfer is deliberate: the Hub enforces type and size limits, stores bytes by random UUID with owner-only permissions, and verifies SHA-256 before execution and download. Text and images are sent as ACP content blocks rather than central paths. Binary attachments for custom-ACP agents are copied into the agent's own `received-attachments/` directory at turn start (inside the per-agent queue) after checking the real workspace path, rejecting symlinked directories/targets and traversal, and reusing only identical existing bytes; the prompt references that agent-visible path with size and hash. Fake local and remote nodes write exact received bytes under the selected agent workspace's `received-attachments/` directory. The agent-side copy outlives Hub/room deletion, consistent with fake/remote behavior; on the next delivery only names matching the delivery temporary pattern (`<uuid>.<pid>.<uuid>.tmp`) older than one hour are removed, and there is no separate workspace-copy GC. Future remote tools require explicit execution-location and authorization tests; central browser or computer-use tools must never be presented as remote-machine tools.

## Security and deployment

- The web server listens on `127.0.0.1` by default and accepts only loopback Host headers.
- Browser JSON mutations require a same-origin `Origin` when supplied, reject cross-site fetch metadata, and require `application/json` for request bodies. Raw attachment upload instead uses `application/octet-stream` on its dedicated route with the same origin protections and explicit filename/media-type/receipt headers. Non-browser CLI requests without an Origin remain supported on loopback.
- `GET /api/fs/dirs?path=` is the read-only local directory listing used by the agent path picker. Relative paths resolve against the repository root, `~` expands to the home directory, and absolute paths are allowed. It realpaths the target, requires an existing directory, returns directories only (case-insensitive sorted, 500-entry limit with `truncated`), plus the real path and parent, and rejects NUL/malformed paths (400), missing targets (404), unreadable directories (403), and non-directories (400). It never reads file contents or writes. The boundary is the default loopback binding plus the Host allowlist, same-origin `Origin`, cross-site fetch-metadata, and GET-only constraints; no CORS is enabled. On some SMB/NFS/FUSE mounts that report `DT_UNKNOWN` for entries, directories can be silently omitted because listing filters `readdir` entry types without a bounded follow-up stat.
- Connector credentials are generated locally, stored with owner-only permissions, and excluded from Git.
- Tailscale provides reachability, not application authorization. Secure phone access still needs an authenticated access design before binding the web server to a non-loopback interface.
- No vendor hosted server is required.
- Payment, billing, user reporting, product analytics, and telemetry are outside the product.

## Implementation status

Implemented and tested:

- Account-free responsive Army and project rooms, including complete project-room lifecycle controls.
- Persistent agent lifecycle management with history-preserving removal.
- Editable agent path fields with a loopback-bound-by-default local folder picker for workspace, session-state, and ACP workspace; the picker stacks over the agent dialog and fits desktop and 390 px.
- Local and remote-ACP fake agents plus DeepSeek Harness as the reference real adapter through the generic custom-ACP transport.
- Durable native/demo sessions and state.
- Node-tagged replies and execution evidence.
- Durable coalesced tool/plan progress with operation input/output, failure display, and execution-node labels on desktop and at 390 px.
- Room-scoped `@everyone`, duplicate-post suppression, supervision, and restart recovery.
- Reusable teams with a lead and explicit members, persistent state (introduced in v9; the current state version is 10), team CRUD and collision validation, and longest-name team mentions that expand only to enabled members of the current room.
- A node registry in state v10: one top-level `nodes[]` collection with immutable `nodeId` and an editable display name, a v9→v10 migration that writes an exclusive `.v9-pre-v10` backup, agents that must reference a registered node, unregistered nodes that fail closed, `GET/POST /api/nodes` and `PATCH/DELETE /api/nodes/:nodeId` with in-use deletion blocking, and a NODES inspector section with add/edit/remove dialogs at desktop and 390 px.
- Self-service agent registration on an enrolled node: node policy and `0700` registration root with tombstones and quarantine, identity-only `0600` records published with `link()` under an inode-checked lock, startup refusals, `agent-registration/1` control methods, Hub list/register/remove with identity-only generated configs, ordered rollback, unknown-outcome reconciliation, and a name-only dialog on the node row.
- Persistent team tasks with one owner, status derived from all task executions, exactly one Hub-composed synthesis in the originating room (reply links or redacted failure text), restart recovery and idempotent startup synthesis, active-team deletion blocking, room-deletion cleanup, and a task card at desktop and 390 px.
- Controlled delegation: line-start `@delegate @Agent: instruction` parsing with accepted-line stripping; queued children with parent/root/depth/delegatedBy/task/team provenance and instruction-only prompts (no root attachment re-delivery); depth/fan-out/retarget/room-target policy with prompt-free rejection and one bounded warning per reply; nested child execution cards and indented task rows.
- Persisted per-task turn budget (`turnsUsed`/`maxTurns: 6`) additive to state v9: roots charge at task creation, accepted children charge synchronously before the settle save and dispatch, over-budget directives reject with one bounded path-free warning and no model call or charged turn, restart and migration preserve the charge without duplicating executions, retry is not a new turn, and the task card shows `n/6 TURNS` plus an exhausted warning at 6/6. The top-level six-recipient `409` remains separate.
- Deliberate attachment upload, integrity checks, retry-safe receipts, ACP delivery, verified downloads, mobile composition, and room-deletion cleanup.
- DSH native file, text and model-confirmed image attachment, PDF workspace delivery with a hidden-marker read proof, completed tool-progress, replay-suppression, and post-restart session-recall acceptance (`npm run test:dsh`).
- DSH native permission with enriched operation details, native `ask_user_question` form, active stop, `unknown` provider crash with reparented-descendant cleanup, and post-failure recovery acceptance (`npm run test:dsh-supervision`).
- Room-bound approval/rejection and native question accept/decline/cancel controls on desktop and at 390 px.
- Desktop and 390 px mobile chat, drawer, attachment, management-form, and custom-ACP/DSH-preset acceptance.
- Configurable idle and absolute prompt timeouts, `session/cancel` with bounded grace and process-group kill, dispatch-aware `unknown` versus `failed` classification, approval-paused timers with a visible deadline and room badge, and bounded SIGTERM shutdown, covered by `tests/lifecycle.test.mjs`.
- Deletion of unsent attachments, 24-hour expiry swept hourly and at boot, temporary-file and orphan-byte cleanup, 16px form controls, SSE change delivery, and bounded ACP notification retention.

Known gaps (open):

- A remote agent's `session/new` and `session/load` receive the Hub-side workspace path as `cwd`; the connector passes it through unchanged, so the first real remote harness would be handed a Mac mini path.
- Descendant cleanup needs a compatible `ps`; on a stripped host (for example BusyBox) `/api/health` reports `descendantCleanup: unavailable` and reparented children may survive a hard crash.
- FILE-02 Phase 2A remote pull and Phase 2B failure/race/restart hardening are implemented at `792e6bc`, and the independent Phase 2C sweep at `98c7f51` accepted every gate (REAL-SUP via the recorded harness-only `xdf` prompt accommodation), so FILE-02 is Done. A Phase 1 stop landing inside source cleanup can remove outbox copies before the final no-publish guard, so the generated copies can be lost; this documented limitation is unchanged.

Not yet implemented:

- MacBook enrollment and a future-node configuration (the physical Dell is enrolled as node `dell` with a recorded authenticated handshake; failover acceptance across its three connector paths is not recorded).
- Qoder as an optional second adapter (undocumented `--acp` flag, version-pinned CLI path); Hermes and Grok adapters.
- Network user authentication and production hardening.
