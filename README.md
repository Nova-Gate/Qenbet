# Qenbet

A private, account-free coordination app for Mo's agents across machines and harnesses.

## What this is

Qenbet is a custom local web application for coordinating agents over ACP. It does not require email verification, a vendor account, hosted services, payment, billing, analytics, or telemetry.

One responsive application provides the global **Army** room plus focused project rooms. Agents keep their execution identity and run on their assigned machine: local agents connect directly, while remote agents use an authenticated ACP execution-node connector. The same interface works in desktop and phone browsers.

## Run the working proof of concept

Requirements: Node.js 22 or newer. There are no package dependencies or API keys to install.

```sh
cd "$(git rev-parse --show-toplevel)"
npm run dev
```

Open `http://127.0.0.1:7100/`.

The launcher starts the web application and a demo execution node. The initial registry includes:

- **Mini Fake** — a local deterministic agent tagged `mac-mini`.
- **Dell Fake** — an agent reached through the authenticated remote-ACP connector and tagged `demo-dell`.

Send `@Mini Fake hello`, `@Dell Fake hello`, or `@everyone status`. Replies appear in the shared room with their execution-node tags. Messages, rooms, agent definitions, sessions, and execution evidence persist under the ignored `runtime/` directory.

The demo Dell node currently runs on this Mac. It proves connector and execution separation, **not physical Dell execution**.

## Persistent Mac service

Qenbet runs as the user LaunchAgent `com.molaoshi.qenbet`. It starts at login, restarts after failure, and serves `http://127.0.0.1:7100/` using `/opt/homebrew/bin/node`. The installed configuration lives at `~/Library/LaunchAgents/com.molaoshi.qenbet.plist`; [config/com.molaoshi.qenbet.plist.example](config/com.molaoshi.qenbet.plist.example) is the template, including a 25-second `ExitTimeOut` so shutdown cleanup is not cut short. Replace the placeholder paths before installing.

```sh
# Restart after code or configuration changes
launchctl kickstart -k "gui/$(id -u)/com.molaoshi.qenbet"

# Stop the service
launchctl bootout "gui/$(id -u)/com.molaoshi.qenbet"

# Start it again after stopping
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.molaoshi.qenbet.plist
```

Service logs are written to `runtime/qenbet.out.log` and `runtime/qenbet.error.log`.

## Manage agents, rooms, and execution

- Select **+ ADD** in the execution directory to register a local-fake, custom ACP (including DeepSeek Harness), or remote-ACP agent.
- Workspace, session-state, and ACP workspace fields have a **Browse…** folder picker alongside the editable path. It lists local directories only through a read-only endpoint that is loopback-bound by default and additionally guarded by Host, Origin, and Sec-Fetch-Site checks, opens at the current valid path or the repository root, and supports Repo/Home/Runtime shortcuts, navigation, and a 500-entry bound. On some SMB/NFS/FUSE mounts that report `DT_UNKNOWN`, directories can be omitted because the list filters `readdir` entry types without a follow-up stat. The connector config file is unchanged.
- For **Custom ACP · any harness**, provide the command (a name on `PATH` or an absolute path), shell-style arguments, a workspace, and optional non-secret environment variables. The Hub launches that command over ACP and runs **Check agent** to confirm it answers. **Use DeepSeek Harness (DSH) preset** prefills the verified DSH command, arguments, and environment; every field stays editable. Credential screening is **best-effort, not a guarantee**: credential-like names (including `PAT`, `TOKEN`, `SECRET`, `AUTH`, `KEY` segments), common token shapes (GitHub, Slack, Google, GitLab, npm, Hugging Face, AWS, JWT, PEM), and secret-carrying flags are rejected, but a secret under an innocuous name or a positional/`--config` argument cannot be detected. Environment values and arguments are stored in plaintext in the local registry, so never put secrets there. Example for DeepSeek Harness Desktop without installing anything:
  - Command: `/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness`
  - Arguments: `"/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile acp`
  - Environment: `ELECTRON_RUN_AS_NODE=1`
- Use **TEST** to check connectivity and expose available, unavailable, misconfigured, disabled, or untested health.
- Use an agent's pencil control to edit its identity, connection, workspace, color, or enabled state. Execution changes invalidate the saved session reference.
- Disabled agents cannot execute. Removing an agent preserves its message history.
- Select **+ NEW** in the room panel to create a project room and choose its members.
- Use the header pencil to rename a project room, edit its purpose or membership, or delete its history with confirmation. Army permits purpose edits only.
- Execution cards show queued, running, waiting, completed, failed, interrupted, and unknown states. Stop queued/active work or retry only known-safe pre-execution failures.
- Harness questions and permission requests appear on their execution card. Approving or rejecting returns the decision to the same native session; expiry, stopping, and restart leave explicit terminal records rather than pending work.
- Execution cards show live plans and tool calls with pending/completed states, commands, paths, content, raw output, timestamps, and authoritative node labels. Tool updates coalesce into one durable operation and transcript replay is excluded.
- Use the paperclip to attach up to four TXT, MD, CSV, JSON, PDF, PNG, or JPEG files, at most 8 MiB each. Uploads are room-bound and SHA-256 verified; text and images travel as ACP content, while binary attachments for a custom-ACP agent are delivered into that agent's own `received-attachments/<uuid>` path and referenced by absolute path, size, and hash. Every attachment is downloadable from the message. Removing an unsent file deletes it; unsent uploads expire after 24 hours and are swept hourly and at boot. Room switching locks while attachments are selected and Send waits for every upload.
- Agents can return generated files by writing them under the Hub-managed `outbox/` in their own workspace. The Hub marks the directory with `.qenbet-outbox`; a non-empty unmarked outbox (for example an operator's project folder) fails the turn with an actionable message and its files are never moved, read, or returned. Prepare → prompt → collect → cleanup is serialized per agent, so a rapid follow-up cannot quarantine files that are still being delivered. On completion the Hub validates and copies them (optional manifest capped at 64 KiB, symlink/traversal/depth/type/8 MiB/4-file limits, 16 MiB total re-checked after copy), sanitizes inferred display names, attaches them to the reply with SHA-256 and size, removes delivered sources, and quarantines Hub-managed leftovers with 7-day/100-entry UUID-only retention. Manifest and sources are opened non-blocking with `O_NOFOLLOW` and read from the descriptor with size/identity checks; FIFO/device swaps are rejected without blocking, and hardlinks (`nlink > 1`) are rejected at inspection and descriptor read. Generated cards show a `GENERATED` badge, node tag, download, lazy image thumbnail, and a bounded plain-text preview (TXT/MD/CSV/JSON); PDFs download only. Rejected entries produce a bounded warning card (first 20 plus a count) and a short room message; prepare and cleanup failures use fixed path-free messages. Remote-node pull (Phase 2A) is implemented: for `remote-acp` the Hub uses an fd-3 control channel and a separate authenticated node control connection to prepare, stream, verify, and clean up generated files with no shared filesystem; an older connector is a silent `supported:false` no-op. Phase 2B failure/race/restart hardening is implemented at `792e6bc`: corruption and malformed/oversized frames fail closed with bounded path-free detail, disconnects retain the reply and bind nothing, stop/shutdown mid-pull remove incoming temps and roll back copied attachments, restart persistence and stale incoming sweeps are covered, and node/Hub rejection/retention matrices include depth, traversal, NUL, hidden, symlink, FIFO, hardlink, duplicate names/tempIds, media types, caps, and manifests; incoming cleanup is containment-checked so a symlinked incoming root or final component cannot delete outside the state tree. The independent Phase 2C sweep at `98c7f51` accepted every gate (REAL-SUP via the recorded harness-only `xdf` prompt accommodation), so FILE-02 is Done and M2 is closed.
- The Army room always includes every enabled agent. In project rooms, `@everyone` includes only enabled members. Typing a leading `@` opens composer suggestions filtered by prefix over enabled room agents, teams, and `@everyone`; click, Enter, or Tab inserts the full name, and the list never covers the input. Agent names are single tokens on create/edit and node self-service registration (whitespace is rejected), while existing spaced names remain valid and are addressed by their whole name. A message that begins with `@` but reaches no enabled room agent or team is refused with the typed name instead of being stored silently. Reusable teams have a lead and explicit members; `@TeamName` expands only to enabled members of the current room, deduplicates with explicit agent mentions, and respects the six-recipient cap. Teams persist in state v9 and are managed from the execution directory. A team request that reaches recipients creates one persisted task with a single owner, a status derived from all task executions, and exactly one Hub-composed synthesis in the originating room when every execution finishes; the task card shows the owner, execution status/reply links, and the synthesis. Agents can delegate with line-start `@delegate @Agent: instruction` directives (max 3 accepted); children run with linked provenance and instruction-only prompts under depth 2/fan-out 3/task-turn 6/no-retarget/room-target policy, rejected directives produce one bounded warning before any model call, and child executions render nested under the parent. Each task persists a six-turn budget (`turnsUsed`/`maxTurns`): roots are charged at task creation and accepted children before save/dispatch, an over-budget directive rejects without a model call or a charged turn, restart preserves the remaining budget, and the task card shows `n/6 TURNS` plus a `BUDGET EXHAUSTED` state.

Remote-ACP registration references a connector config file; connector tokens remain in separate owner-only files. DeepSeek Harness uses its own existing provider profile. Neither connector credentials nor provider credentials are entered into the agent registry, prompts, message history, or Git.

## Real DeepSeek Harness (DSH) acceptance

DeepSeek Harness is the reference real adapter through the generic **Custom ACP** transport; the retired `local-opencode` transport is migrated on load and no longer accepted for new agents. The live acceptance commands use the installed DSH application and its existing provider authentication. The base gate makes four declared real model calls, uploads a random marker as an embedded text resource and a two-color split PNG as an image block (both kept out of the instruction text), requires DSH to read the text attachment and create an exactly matching native file in a disposable workspace, checks completed real tool evidence and `mac-mini` attribution, restarts the Hub, verifies native session recall with zero replayed progress duplicates, delivers a small PDF containing a hidden `QENBET_PDF_` marker into the agent workspace, and has the agent write `outbox/report.md` and return it as a generated attachment whose SHA-256/size and preview match. Image delivery is proven, not assumed: the reply must name the image's left and right colors, and a rejected image or missing confirmation fails the gate (there is no text-only fallback). The report records `declaredModelCalls` and measured `promptAttempts`. The supervision gate makes five small calls and proves a native permission approval with operation details, a native `ask_user_question` form answered through `elicitation/create`, active stop with tool-descendant cleanup, an induced provider crash recorded as `unknown` (never retried), and successful recovery in the same durable native session. The independent acceptance rerun is the Test Engineer's `9fcf195` run; the hidden-marker, queue-ordering, and stop-preparation hardening verification is implementer-run at `452f195`, and the local FILE-02 outbox return is implementer-verified at `3137388`. The Test Engineer's independent supervision rerun at `fb3287a` is green on attempt 2 (5/5, `crashedDescendantCleanup:true`; preserved at `artifacts/dsh-supervision/report-fb3287a.json`). The Phase 2C independent rerun at `98c7f51` is green for both live gates: base DSH 4/4 with generated-file hash/preview match, and REAL-SUP 5/5 on attempt 3 after two pre-permission refusals under the owner's DSH build freeze and a recorded harness-only +1 prompt sentence carrying the literal `xdf` key (assertions unchanged; `artifacts/dsh-supervision/report-xdf-98c7f51.json`).

```sh
npm run test:dsh
npm run test:dsh-supervision
```

The scripts use `/Applications/DeepSeek Harness.app`, `$DSH_HOME/profiles/acp` (adapter `@openma/deepseek-harness-acp`), and the installed provider login. Live tests are intentionally separate from offline `npm test`; reports are written under `artifacts/dsh-acceptance/` and `artifacts/dsh-supervision/` and record the commit SHA, date, Node version, DSH application version, and adapter version. A forced crash of the DSH process is handled by a descendant sweep: Qenbet samples the agent's descendant tree while a turn is live and, on crash, timeout, stop, or shutdown, terminates recorded tool processes (and their own process groups) within a bounded grace, comparing process start times before every signal. The independent Test Engineer supervision rerun at `fb3287a` is green on attempt 2 (5/5, `crashedDescendantCleanup:true`; preserved at `artifacts/dsh-supervision/report-fb3287a.json`); the `07fa501` micro-fix rerun is green on attempt 2, and the `792e6bc` Phase 2B + containment rerun is green on attempt 2 after one pre-permission flake (5/5; `artifacts/dsh-supervision/report.json`). Earlier implementer attempts at `a62af55` also failed before permission (`promptAttempts: 0`), so that head is not claimed green. At `98c7f51`, the Phase 2C rerun passed on attempt 3 after two pre-permission refusals and the recorded harness-only `xdf` prompt sentence (`ok:true`, `promptAttempts: 5`).

## Verify

```sh
npm run check
npm test
npm run test:ui  # macOS + Google Chrome
npm run test:dsh  # real provider calls; separate live gate
npm run test:dsh-supervision  # five-call real supervision gate
```

The offline suite contains 271 tests, including a lifecycle gate for idle and absolute prompt timeouts, cancellation before a follow-up turn can start, dispatch-aware `unknown` versus `failed`, wedged-client retirement, shutdown that awaits an in-flight retirement, approval-paused timers, bounded SIGTERM shutdown, orphan cleanup, reparented-descendant crash cleanup with an unrelated-process safety check, zombie-aware liveness (verified on macOS and in a `node:22` Linux container without `--init`), process start-time matching, stop/shutdown during attachment preparation, shutdown during `onDispatch`, legacy undispatched classification, and the stop-endpoint path projection; the 271-test suite passes 3/3 in a `node:22` Linux container with `--init` and procps; reusable team CRUD, validation, room-filtered/enabled-only mention expansion, dedupe, six-recipient rejection, `@everyone`-prefixed team resolution, disabled/out-of-room name consumption without keyword fallback, retry provenance, control-character rejection, and restart persistence; persistent team tasks with one owner, derived status, exactly-once synthesis (including concurrent transitions and startup recovery), active-team deletion blocking, teamName snapshot retention, and room-deletion cleanup; delegation parsing/stripping, linked children with instruction-only prompts and no root attachment re-delivery, depth/fan-out/turn/retarget/target policy with prompt-count evidence, warnings, task-wide synthesis, and restart; the persisted task turn budget charging roots and accepted children before dispatch, rejecting over-budget directives with one warning and no prompt, preserving the remaining budget across restart, deriving v9 tasks once without charging retries, and stopping a forced loop at six turns with exactly six prompts and no seventh, plus the unchanged top-level six-recipient cap; read-only local directory browsing with sorted directories-only entries, navigation/parent/relative paths, a 500-entry bound, symlink marking, file/missing/NUL rejection, and Host/Origin/cross-site/GET-only guards; remote generated-file pull (fd-3 control, chunked transfer, declared SHA-256, saved-only two-phase cleanup, idle/abort/frame/limit hardening, pre-open abort alignment, abort-boundary coverage, fd-3 pre-newline cap, exact-256-KiB acceptance, path-free incoming/storage failures with incoming/state-root redaction, corruption/disconnect fail-closed cases, stop/shutdown mid-pull rollback and incoming cleanup, restart/retention/incoming sweeps, node/Hub rejection matrices, duplicate-name suffixing, bounded redacted detail, containment-checked incoming cleanup, old-connector no-op, fake-Dell end-to-end); local generated-file return with outbox ownership markers, unmanaged-directory refusal, validation, limits, bounded warnings, prepare/cleanup error redaction, 64 KiB manifest cap, post-copy total cap, sanitized inferred names, serialized collect/cleanup, non-blocking `O_NOFOLLOW` identity-checked reads, FIFO-swap rejection, bounded stale retention, failure quarantine, v7→v8 migration, preview, and browser generated cards; persisted `local-opencode` definitions migrating to the generic transport; a missing-`ps` availability check; toolCallId-only permission enrichment; local-acp binary workspace delivery with exact bytes/hash/size, absolute prompt path, 0600 mode, symlink/traversal rejection, different-byte conflict, identical-byte reuse, queued-turn ordering, unsent deletion cleanup, and the accurate inline-binary rejection message; a correctness gate for tokenized mentions, room-scoped idempotency, and post rollback; a mention-addressing gate for single-token agent names on create/edit/self-service registration, whole-name compatibility for existing spaced agents, and refusal of a leading `@` that reaches nobody, plus composer suggestion acceptance at desktop and 390 px; a hygiene gate for attachment deletion, hourly expiry sweeps, temporary-file cleanup, the sweep/upload race, SSE delivery, and notification trimming. They cover remote ACP execution, workspace proof, session resume, credential rejection, connectivity health, custom ACP registration validation, concurrent idempotency, per-agent queue order, queued/active stop, process-group cleanup, known-safe retry, unknown-outcome recovery, room lifecycle safeguards, and persistence across restart. Attachment coverage includes exact content and SHA-256 verification, retry deduplication/conflicts, type/size/path/content rejection, aborted transfer cleanup, room/message binding, identical Mini/Dell byte delivery, restart-safe downloads, delayed-upload/deletion race protection, and deletion cleanup, hourly expiry sweeps, temporary-file cleanup, the sweep/upload race, and orphan-receipt removal. Progress coverage includes tool/plan normalization, secret redaction, pending-to-completed coalescing, raw output, authoritative Mini/Dell node attribution, restart persistence, and legacy execution loading. Approval coverage includes native `elicitation/create` questions with structured accept/decline/cancel outcomes, enforced string patterns, decimal number submission, complete/redacted permission operation details, permission requests that carry only a tool-call ID (enriched from recorded tool progress), wrong-session rejection, invalid and repeated decisions, expiry, waiting stop, active-modification guards, restart recovery, and the persistence-decision race. Hardening regressions also cover nonexistent executables, foreign Origin/Host requests, non-JSON mutations, malformed-state preservation, unique workspaces, and provider-stderr redaction. GitHub Actions runs syntax and offline tests for every PR and push to `main`; browser and live provider acceptance remain local gates.

## Product plan

- [Product requirements](docs/product-requirements.md) — authoritative scope and V1 definition.
- [Delivery roadmap](docs/migration-plan.md) — milestone order and exit gates.
- [Requirements matrix](docs/requirements-matrix.md) — status and acceptance evidence for every requirement.
- [M3 team design](docs/m3-team-design.md) — teams, tasks, delegation, and budget design with slice status.
- [Testing instructions](docs/TESTING.md) — manual checks and current limitations.

**M1 re-closed and M2 closed on the recorded DSH gates; M3 complete on offline/UI/Linux evidence:** DeepSeek Harness is the reference real adapter through the generic custom-ACP transport. The DSH file/session gate passes text attachments, image attachments with forced color confirmation, native file evidence, session resume, and PDF workspace delivery with a hidden-marker read proof. The supervision gate passes native permission with operation details, a native `ask_user_question` form, active stop with descendant cleanup, an induced post-dispatch crash recorded as `unknown` with reparented-descendant cleanup, same-session recovery, a stop/shutdown during attachment preparation cancelling without prompting, and a shutdown during `onDispatch` never prompting. EXEC-03, EXEC-04, AGENT-04, EXEC-02, EXEC-05, EXEC-06, EXEC-07, and FILE-01 are Done on the independent Test Engineer rerun at `9fcf195` plus the implementer marker/queue/stop-preparation verification at `452f195`. FILE-02 local Phase 1 (outbox return, preview, generated cards) and remote Phase 2A/2B pull are implemented and live/fake-Dell-proven; the independent Phase 2C acceptance sweep at `98c7f51` is accepted (with the recorded harness-only `xdf` REAL-SUP accommodation), so FILE-02 is Done and M2 is closed. M3 is complete on offline/UI/Linux evidence: TEAM-01 adds state v9 teams, team CRUD and validation, and team mentions; TEAM-03 adds persistent tasks, one owner, derived status, exactly-once synthesis, restart safety, and the task card; TEAM-02 adds controlled delegation with linked children, policy warnings, task-wide synthesis, and nested parent/child UI; TEAM-04 adds a persisted six-turn task budget that charges roots and accepted children before dispatch, rejects over-budget directives without a prompt or charged turn, preserves the remaining budget across restart, and shows `n/6` usage plus a `BUDGET EXHAUSTED` state on the task card. The M3 exit gate includes a forced loop stopping at six turns with one warning and no seventh prompt; no live M3 demo is claimed. The next milestone is M4. Feature changes must reference requirement IDs and update the matrix.

## Source layout

```text
server/                  Account-free Hub, registry, rooms, web server, SSE, runtime
web/                     Responsive multi-room chat and management interface
connectors/remote-acp/   Authenticated remote execution connector and fake harness
config/                  Demo-only, non-secret agent and node configuration
scripts/                 Development launcher and live DeepSeek Harness acceptance
tests/                   Offline protocol and application integration tests
docs/                    Architecture and acceptance plans
```

## Licence

MIT. See [LICENSE](LICENSE).

## Boundaries

- Army Hub is a separate repository and is not modified by this project.
- The server listens on loopback by default. Do not expose it to a network without adding access control.
- DeepSeek Harness (DSH) is the reference real adapter through the generic custom-ACP transport; the retired `local-opencode` transport is migrated on load and refused for new agents. Qoder is a future optional adapter via its undocumented `--acp` flag and version-pinned CLI path; it is not implemented or required. Hermes and Grok adapters are not implemented.
- Binary attachments (for example PDF) are delivered into a custom-ACP agent's own workspace with a path/size/SHA reference instead of an inline ACP binary resource; the agent can read the exact bytes. The offline workspace-delivery test covers exact bytes, symlink/traversal rejection, and cleanup. Fake and remote connectors keep the existing inline byte behavior.
- The disposable acceptance checks task artifacts within its isolated test root; it is not an operating-system sandbox and does not restrict DSH's own session/profile storage.
- Qenbet samples the ACP agent's descendant tree during a turn and sweeps recorded tool processes (with process start-time and zombie checks) on crash, timeout, stop, and shutdown; the live DSH supervision gate passes this, including the reparented `sleep 60` child.
- Descendant cleanup uses `ps`. On a host without a compatible `ps` (for example stripped BusyBox), `/api/health` reports `descendantCleanup: "unavailable"` and cleanup never falls back to a broad kill.
- Physical Dell/MacBook enrollment and secure phone access remain deployment work.

GitHub remote: configured under the `Nova-Gate` account; run `git remote -v` for the exact URL. The repository-local credential helper uses a macOS Keychain entry; tokens and runtime files remain ignored.
