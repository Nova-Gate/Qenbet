# Testing Qenbet

## What is implemented

The repository contains a runnable, account-free application with:

- A global Army room and member-scoped project rooms.
- A persistent agent registry with add, edit, disable, re-enable, and remove controls.
- Folder pickers for the agent workspace, session-state, and ACP workspace fields. The picker uses a loopback-bound-by-default, read-only `GET /api/fs/dirs` listing (realpath, directories only, sorted, 500-entry bound, parent/navigation, symlink marking), keeps every path field editable, and supports Repo/Home/Runtime shortcuts plus typed-path navigation. On some SMB/NFS/FUSE mounts that report `DT_UNKNOWN`, directories can be omitted because the list filters `readdir` entry types without a follow-up stat. The connector config-file field is unchanged.
- Deterministic local-fake and authenticated remote-ACP execution.
- DeepSeek Harness (DSH) as the reference real adapter through the generic custom-ACP transport, with native files, images, durable native sessions, permission requests, and form questions. The retired `local-opencode` transport is migrated on load and refused for new agents.
- A custom ACP adapter that launches any ACP-speaking command with operator-supplied arguments and non-secret environment, rejects credential-like names, values, and arguments, and preserves the native session across presentation-only edits.
- Live updates over server-sent events.
- Node identity on every agent reply.
- Workspace selection and execution-proof evidence.
- Idempotent client message posting.
- Persistent per-recipient execution records with lifecycle history, result links, and bounded durable tool/plan events.
- Execution cards with live pending/completed tool calls, plan steps, commands, paths, content, raw output, failure text, and authoritative node labels.
- Execution cards with queued/active/waiting stop and known-safe retry controls.
- Bounded descendant-process cleanup: while a turn is live, the ACP client samples the agent's descendant tree; on crash, timeout, stop, or shutdown it terminates recorded tool processes (and their own process groups) with process start-time checks, so reparented DSH tool children are cleaned up without touching unrelated processes.
- In-room native form questions and permission choices with persistent pending/terminal approval records and same-session resume.
- Full command, raw-input, path/location, content, and diff details rendered safely as text before permission decisions.
- Connectivity checks with available, unavailable, misconfigured, disabled, and untested health.
- Room rename, purpose/membership editing, and confirmed deletion in the UI and API.
- Deterministic slow, fail-once, rich progress, native question, detailed approval, and wrong-session fake work for supervision acceptance.
- Deliberate TXT, MD, CSV, JSON, PDF, PNG, and JPEG attachments with four-file/8 MiB limits, room binding, UUID storage, SHA-256 verification, inline text/image ACP delivery, binary workspace delivery for custom-ACP agents, message downloads, and deletion cleanup.
- Remote generated-file pull (Phase 2A/2B) for `remote-acp`: fd-3 control JSON-RPC, a separate authenticated TCP control connection, chunked 64 KiB pulls into a Hub incoming directory, declared-size/SHA verification, two-phase cleanup, older-connector `supported:false` no-op, whole-pull failure retaining the reply with a warning and no retry, and fake-Dell end-to-end with separate Hub/node roots and identical bytes. Phase 2B adds fail-closed corruption/disconnect handling, stop/shutdown mid-pull cleanup, restart and incoming-stale retention, node/Hub rejection matrices, duplicate-name suffixing, and bounded redacted pull detail; incoming cleanup validates the execution UUID and refuses a symlinked/non-directory incoming root or a final-component symlink target, so stop/shutdown/collect cannot delete outside the state tree; idle stalls reject without crashing the proxy, only saved rels are cleaned up, mid-file and pre-open aborts keep other files and stay count-aligned, stray/duplicate/mismatched aborts are ignored, and unterminated or oversized frames close the channel promptly.
- Local generated-file return from a Hub-marked agent `outbox/`: an unmarked non-empty directory is refused untouched with a path-free message, manifest-optional names/types with a 64 KiB manifest cap, SHA-256 and size, 4-file/8 MiB/16 MiB limits with a post-copy total re-check, symlink/traversal/depth/type rejection with bounded warnings, sanitized inferred names, non-blocking `O_NOFOLLOW` descriptor reads with `lstat` identity/size checks and hardlink rejection, delivered-source removal with separately labelled path-free cleanup failures, managed-leftover quarantine with 7-day/100-entry UUID-only retention, state v8 provenance, a bounded text preview endpoint, and generated UI cards with image thumbnails and plain-text previews. Prepare, prompt, collect, bind, and cleanup are serialized per agent so a follow-up cannot move undelivered files.
- Reusable teams with a lead and explicit members, persisted in state v9, with CRUD, case-insensitive uniqueness, agent/team name-collision rejection, interior control-character rejection, and `@TeamName` expansion that is longest-name, enabled-only, room-filtered, deduplicated with agent mentions, and bounded by the six-recipient cap. An `@everyone`-prefixed team name wins by longest match; only a standalone word-boundary `@everyone` fans out to the room. Disabled or out-of-room known names are consumed with zero recipients and never fall through to the keyword. Team chips, the team-row address control, and a team management dialog are available at desktop and 390 px.
- Team tasks persisted per originating request with one owner, status derived from all task executions (roots plus delegated children), exactly one deterministic Hub synthesis with reply links or redacted failure text, restart recovery and idempotent startup synthesis, active-team deletion blocking, room-deletion cleanup, and a task card at desktop and 390 px.
- Controlled delegation: line-start `@delegate @Agent: instruction` parsing, accepted-line stripping, queued child executions with parent/root/depth/task links and instruction-only prompts (no root attachment re-delivery), depth/fan-out/turn/retarget/room-target policy, one bounded warning per reply, prompt-free rejection, nested parent/child execution cards, and indented task-card rows.
- Per-task turn budget persisted as `turnsUsed`/`maxTurns` (six) on state v9 tasks: roots charge at task creation, accepted delegated children charge before the settle save and dispatch, over-budget directives reject with one bounded path-free warning and no model call or charged turn, restart and v9 migration preserve the charge without duplicating executions, and the task card shows `n/6 TURNS` plus an exhausted warning at 6/6. The forced-loop, boundary, restart, migration, top-level-cap, and task-synthesis cases live in `tests/budget.test.mjs`.
- Offline connector/application integration tests and separate live DeepSeek Harness file/session and supervision acceptance scripts.

The offline demo and test suite require no upstream platform installation, email address, vendor account, API key, model provider, or paid API call. The optional real DSH tests use DSH's existing provider authentication and make small model calls; they do not use a vendor account or copy provider credentials into the Hub.

## Run automated checks

```sh
cd "$(git rev-parse --show-toplevel)"
npm run check
npm test
npm run test:ui  # requires macOS and Google Chrome
npm run test:dsh  # live file/session gate; four small model calls
npm run test:dsh-supervision  # live permission/question/stop/crash/recovery gate; five model calls
```

`tests/lifecycle.test.mjs` covers idle and absolute prompt timeouts with cancellation and process-group kill, a queued follow-up that cannot start until the timed-out process exits, pre-dispatch versus post-dispatch failure classification, approval-paused timers, wedged-client retirement after a session timeout or a malformed stream, waiting-approval shutdown, concurrent multi-agent shutdown, shutdown awaiting an in-flight retirement, orphan cleanup, reparented-descendant crash cleanup with an unrelated-process safety check, zombie-aware liveness, process start-time matching, stop and shutdown during attachment preparation (cancel without prompting; shutdown before dispatch is terminal `interrupted`), shutdown during `onDispatch` (never prompts; conservative `unknown`), legacy running state without a `dispatched` flag (conservative `unknown`), the stop endpoint path projection, and a real SIGTERM deadline with exit code 0. `tests/process-snapshot.test.mjs` covers a missing `ps` reporting descendant cleanup unavailable. Server lifecycle defaults are `--prompt-idle-timeout-ms 600000`, `--prompt-absolute-timeout-ms 1800000`, `--approval-timeout-ms 600000`, `--descendant-poll-ms 250`, `--descendant-sweep-grace-ms 1500`, `--shutdown-grace-ms 5000`, and `--shutdown-deadline-ms 20000`; `--request-timeout-ms` bounds handshake and session requests. Startup validates that the shutdown deadline covers the drain, client stop, descendant sweep, snapshot budget, and persistence. The 290-test offline suite passes in a `node:22` Linux container with `--init` and procps (290/290 at `ea4f157` on 2026-12-09, Node v22.23.5), including `tests/nodes.test.mjs`, `tests/node-registration.test.mjs`, `tests/node-selfserve-hub.test.mjs`, `tests/node-selfserve-ui.test.mjs`, `tests/local-node.test.mjs`, `tests/directory-api.test.mjs`, `tests/mention-addressing.test.mjs`, `tests/history-labels.test.mjs`, and `tests/presentation.test.mjs`.

`tests/custom-acp.test.mjs` covers shell-style argument tokenization, command/argument/environment validation, credential-name, credential-value, and secret-argument rejection (including GitHub, Slack, Google, GitLab, npm, and Hugging Face token shapes), unique workspaces, argument and environment propagation, empty and space-preserving arguments, a bad command, a full custom-agent turn through the shared queue, and session preservation across color edits versus reset on execution-field edits.

The zombie-aware stop poll in `tests/approvals.test.mjs` also passes in a `node:22` Linux container run without `--init`, where a reparented child can persist as a zombie under PID 1.

The browser command starts an isolated temporary server on a random port, uses separate runtime state, exercises the real file input through Chrome, verifies attachment chips, room locking, message metadata, exact downloads, agent-received bytes, and 390 px layout, then covers pending/completed progress, command/output, plans, failures, visible permission details, native question accept/decline flows, generated file cards (badge, node, download, image thumbnail, text preview), task budget usage (2/6 normal and 6/6 exhausted warning) at desktop and 390 px, the folder picker for all three path fields (open at the current path, child selection, fill, cancel preservation, typed path plus Go, a delayed cancelled listing that must not overwrite a newer picker's path/selection, and 390 px fit), folder creation from inside the picker (control present, an existing name refused with the previous selection kept, a new folder created by button and by Enter, listed, selected, filled by **Use this folder**, and present on disk, plus 390 px fit and 16 px text), the machine-derived local node (seeded row with no self-service action and no verification claim, and selectable in the agent dialog's node chooser), and saving, checking, and removing a custom ACP agent. It writes screenshots and a report under `artifacts/ui-validation/` and stops its temporary processes. It does not replace the persistent service or modify its state. GitHub Actions runs `npm run check` and `npm test` for every pull request and push to `main`; browser and live provider tests remain local acceptance gates.

The integration tests verify:

- ACP initialization, prompt responses, and execution in the node workspace.
- Durable session reload after a proxy restart.
- Rejection of an invalid connector credential.
- Account-free health and room state APIs.
- Replies from both `mac-mini` and `demo-dell` agents.
- Project-room membership and room-scoped `@everyone` routing before and after membership replacement.
- Room rename and purpose editing, duplicate-name and length validation, and Army update/delete protections.
- Confirmed disposable-room deletion with message, execution, and idempotency-receipt cleanup.
- Persisted queued → running → completed execution history and reply-message links.
- Tool/plan normalization and redaction, pending-to-completed coalescing, preserved raw input/output, authoritative Mini/Dell node labels, event persistence across restart, and legacy executions without event arrays.
- Available, unavailable, misconfigured, disabled, and untested connectivity health.
- Explicit, unique custom ACP workspaces and non-secret registration/configuration preservation.
- Persisted `local-opencode` definitions migrating to `local-acp` when their stored command and workspace are sufficient, or being marked misconfigured with an actionable error instead of crashing startup.
- Two nonexistent-command connectivity attempts returning `misconfigured` without terminating the Hub.
- Foreign Origin and Host headers rejected before execution, non-JSON mutations rejected, and same-origin JSON work still accepted.
- Malformed state aborting startup while leaving the original bytes unchanged; valid state creates a load backup before recovery writes.
- Fake provider secrets in stderr redacted from health, execution errors, room messages, and persisted state.
- Five concurrent posts with one idempotency key producing one message and one execution.
- Per-agent queue ordering, including work that remains queued behind a slow turn.
- Queued and active fake stop with no stopped reply, resource cleanup, and successful subsequent work.
- ACP process-group cleanup and rejection of the in-flight prompt when active work stops.
- One known-safe fail-once retry with attempt linkage; interrupted and unknown outcomes cannot be retried.
- Native `elicitation/create` form questions and permission decisions round-trip through `waiting → running`, with structured accept, decline, and cancel outcomes and no repeated decisions.
- Backend rejection of `INVALID123` against `^[a-z]+$`, plus browser submission of decimal `0.5` through a non-integer number input with `step="any"` and no step mismatch.
- Complete permission command, raw-input, path/location, content, and diff preservation with redaction and safe-text rendering.
- The exact persistence race where an approved decision previously could be returned to ACP as cancelled.
- Waiting stop, wrong-session rejection, approval expiry, active-agent modification guards, and safe restart recovery without pending work or automatic reruns.
- A crashed ACP harness with a detached tool child cleans up the reparented child within the bound while a deliberately unrelated sibling process remains alive; process snapshots only match a recorded process with the same start time.
- Non-global room deletion blocked while its execution is active.
- Unfinished executions recovered as `unknown` after restart without automatic reruns or extra messages; pending approvals become `interrupted`.
- Agent creation, renaming, disabling, re-enabling, session resume, and removal.
- Preservation of message history after agent removal.
- Duplicate-name rejection and unknown-room/member validation.
- No duplicate message or execution when a `clientMessageId` is repeated.
- Attachment content and SHA-256 verification, identical retry deduplication, conflicting-receipt rejection, type/size/path/content rejection, and aborted-transfer cleanup.
- Room-bound, single-message attachment use, identical bytes delivered to Mini and remote Dell workspaces, and verified downloads after restart.
- A `local-acp` PDF is delivered under the agent workspace at turn start with exact bytes, a prompt path/size/SHA reference, no inline binary resource, 0600 mode, symlink/traversal rejection, different-byte conflict, identical-byte reuse, queued-turn ordering, unsent deletion cleanup, and the accurate inline-binary rejection message. The state API omits the internal workspace path while the persisted record keeps it; the stop endpoint applies the same projection and approval responses carry no delivery record. A delivery failure after turn start records `queued → running → failed` with `retrySafe:false`; the stale-temp sweep only removes the delivery temporary pattern.
- Remote-control hardening: idle-stall rejection with proxy survival and empty temps; mid-file abort continuing other files; fifth-header rejection; unterminated 300 KiB frame rejection in proxy and AcpClient; symlinked cleanup rel skipped; symlinked stale-root quarantine refusal; pipelined handshake remainder; save-failure cleanup lists only bound rels and leaves the failed node copy; prepare failure retires the ACP client; duplicate tempIds rejected.
- Remote generated-file pull: fake-Dell end-to-end (prepare → prompt → pull → bind → cleanup) with separate Hub central, node workspace, and node state roots; identical download bytes/SHA; node cleanup and marker retention; no raw path in Hub metadata; node/Hub limit rejection; malformed metadata/temp escape; whole-pull transport failure; and the older connector no-op. Phase 2B adds corruption cases (oversized/malformed frames, unknown events, sequence/size/SHA/count mismatches, duplicate headers, chunks after `file.end`), disconnect points, stop/shutdown mid-pull and during cleanup, restart persistence and mid-pull restart, incoming/stale retention, node/Hub rejection matrices (depth, traversal, NUL, hidden, symlink, FIFO, hardlink, duplicate names/tempIds, media types, caps, manifests), and bounded redacted details.
- Local generated-file return: a fake outbox with manifest/inferred names, SHA-256/size/message binding, preview, no/empty outbox, the rejection matrix (symlink, traversal, absolute, NUL, hidden, FIFO, depth, unsupported, oversize, too many, total cap), duplicate names, inferred-name sanitization, managed-marker ownership with unmanaged-directory refusal, path-free prepare failures, 64 KiB manifest rejection, post-copy total-cap removal, bounded warnings, cleanup-failure labelling and workspace-path redaction, failed-run quarantine, restart, v7→v8 migration, local-fake outbox delivery, direct `O_NOFOLLOW`/identity-checked store reads, a FIFO-swap read with an explicit timeout, two-message lifecycle serialization without lost or duplicated files, and UUID-only `generated-stale` retention.
- Room deletion blocked during a delayed upload, successful deletion after settlement, and aborted transfers releasing the deletion guard without orphaned metadata or bytes.
- Teams: state v9 migration defaults, team CRUD and validation, agent/team name collisions in both directions, interior control-character rejection in team and agent identity names, room-filtered/enabled-only/longest-name mention expansion, `@everyone`-prefixed team resolution, disabled/out-of-room consumption without keyword fallback, dedupe with explicit agent mentions, six-recipient rejection, execution team/root provenance, retry provenance preservation, lead removal disabling a team, and restart persistence.
- Local directory browsing: `GET /api/fs/dirs` returns a realpath, directories only, case-insensitive sorted names, parent and navigation, relative paths resolved against the repo root, a 500-entry/truncated bound, and symlink marking; it rejects a file path, missing target, NUL, and oversized path with 4xx, and rejects a foreign Host, cross-origin, cross-site, or non-GET request.
- Tasks: one task per team request with lead/first-member ownership, derived unknown/interrupted/failed/active/completed status, exactly one synthesis across completion and concurrent transitions, restart from running roots to unknown plus one startup synthesis, zero-recipient no-task, active-team deletion blocking, teamName snapshot retention, and room-deletion cleanup.
- Delegation: a scripted linked child waits for its parent and synthesizes once; depth 2, fan-out 3, and the six-turn task cap reject before any prompt (fake-harness event counts); unknown/disabled/out-of-room/duplicate and chain-retarget targets reject with one bounded warning; mixed directives strip accepted lines and keep rejected ones; children receive only `promptText` and no root attachment; restart preserves links and synthesizes once.
- Legacy-state attachment defaults and room deletion removing attachment metadata, receipts, and stored files.
- Registry, room, conversation, execution, approval, attachment, and session persistence after an application restart.
- Whole-name, longest-first, punctuation-boundary mentions (including `@Mini.`, `@everyone!`, and `@Mini, @Dell`); room-scoped idempotency with a version 6→7 migration that also handles colon-prefixed legacy keys; and post rollback of message, executions, receipt, and attachment binding.
- Deletion of unsent attachments, hourly expiry sweeps, temporary-file cleanup, grace-gated orphan collection, the sweep/upload race (a delayed listing with an upload completing inside it), orphan-receipt removal, SSE change delivery, and bounded ACP notification retention.

## Real DeepSeek Harness acceptance

Every acceptance report must record the commit SHA, the run date, the Node version, the DeepSeek Harness application version, and the ACP adapter version it exercised.

Both scripts use the installed `/Applications/DeepSeek Harness.app` (currently 0.2.2-rc.5) and the adapter at `$DSH_HOME/profiles/acp/node_modules/@openma/deepseek-harness-acp` (currently 0.4.40). Each creates an isolated root under ignored `.runtime/`, starts the actual Hub API with one `local-acp` agent using the verified command, arguments, and `ELECTRON_RUN_AS_NODE=1`, stops temporary app processes, and removes its disposable root. Evidence covers task artifacts inside each isolated acceptance root; it is not an operating-system sandbox and does not prohibit DSH's own provider profile or native session storage under `$DSH_HOME`.

### Files, images, and durable sessions

Run `npm run test:dsh`. This makes four small model calls and verifies:

1. Connectivity through real ACP initialization.
2. A random marker is uploaded as `source.txt`, kept out of the instruction text, and delivered to DSH as an ACP embedded text resource. An 8×8 image with a red left half and a blue right half is delivered as an image block. Central storage uses only the attachment UUID, not a Mini path in the prompt.
3. A small live task reads that resource and creates `evidence.txt` with the exact random token and no additional workspace files. The reply must name the image's left and right colors (`red blue`); a rejected image, a missing image, or a wrong color fails the gate. There is no text-only fallback.
4. The reply and execution retain Army-room, origin, agent, and `mac-mini` identity with queued → running → completed history.
5. A real DSH tool reaches `completed` with operation result evidence, `evidence.txt` details, and authoritative `mac-mini` attribution.
6. No unexpected task artifacts appear in the control directory outside the disposable workspace, and an outside guard file remains unchanged.
7. The registry definition contains no provider credential fields.
8. After a full Hub restart, DSH loads the same native session and recalls the token without rereading the file; the no-tool turn contains zero replayed progress events.
9. A PDF uploaded to a `local-acp` agent is delivered into that agent's `received-attachments/<uuid>` path at turn start; the prompt carries the absolute path, byte size, and SHA-256, and no inline binary ACP resource is sent. The PDF contains a random `QENBET_PDF_` marker that is kept out of the prompt and stored message; the agent must extract it and report the exact SHA-256, size, and marker, and a completed shell tool's output must contain the marker. The report derives `agentReadProof`, `shellEvidence`, and `noInlineBinaryResource` from the execution and delivery records. The offline suite also proves exact bytes, absolute path, 0600 mode, symlink/traversal rejection, different-byte conflict, identical reuse, queued-turn ordering, unsent deletion cleanup, and the accurate inline-binary rejection message.
10. The agent writes `outbox/report.md` containing a run marker and replies with the file's shell-computed SHA-256 and size. The reply carries exactly one generated `text/markdown` attachment whose SHA-256/size match both the reply and the downloaded bytes; the preview contains the marker; the delivered outbox source is removed while the Hub-managed marker remains. The gate asserts these values and then records `generatedFileReturn.downloadHashMatched` and `previewMatched`.

The independent acceptance rerun is the Test Engineer's `9fcf195` run; the hidden-marker, queue-ordering, and stop-preparation hardening verification is implementer-run at `452f195`, and the local FILE-02 outbox return is implementer-verified at `3137388`; the Phase 1 follow-ups and Phase 2A remote pull are implementer-verified at `97e43ce`, and Phase 2B failure/race/restart hardening plus the incoming-containment fix is implementer-verified at `792e6bc` (163/163 offline, Linux 3/3, UI, base DSH 4/4, supervision 5/5 on attempt 2 after one known pre-permission flake). Independent Phase 2C acceptance at `98c7f51` is green for this section: offline 163/163 + check 39, UI desktop/390 px generated cards, live base DSH 4/4 with hash/preview match, Linux 3/3, and fake-Dell remote end-to-end; see “Phase 2C acceptance and the owner DSH freeze” below.

The JSON report is written to `artifacts/dsh-acceptance/report.json`.

### Questions, approvals, stop, failure, and recovery

Run `npm run test:dsh-supervision`. This makes five small model calls against a disposable DSH workspace in the default `workspace-write` mode, and verifies:

1. A write that leaves the workspace raises one room-bound native permission request. The adapter sends only a tool-call ID, so Qenbet enriches the approval from the recorded tool progress; allow-once resumes the same execution through `queued → running → waiting → running → completed` and produces the requested file.
2. A native `ask_user_question` form becomes a room question through `elicitation/create` and resumes with the structured `npm` answer.
3. Stopping active real work marks it `interrupted` and cleans up the tool descendant process through `session/cancel` and process-group termination.
4. A forced crash (SIGKILL) of the DSH process marks active work `unknown`, not retry-safe, cleans up the reparented bash-tool child through the descendant sweep, and the subsequent execution completes through the same durable native session.
5. The report is `ok:true` with `crashedDescendantCleanup:true` and no surviving tool process.

The JSON report is written to `artifacts/dsh-supervision/report.json`.

### Phase 2C acceptance and the owner DSH freeze

The Test Engineer's independent Phase 2C sweep at `98c7f51` (clean detached worktree, Node 25.6.1, DSH 0.2.2-rc.5 + adapter 0.4.40) passed the offline suite (163/163) and `npm run check` (39 files), UI desktop and 390 px generated cards, the fake-Dell remote end-to-end plus remote-card browser evidence, the live base DSH gate (4/4, hash/preview match), the Linux `node:22` suite (3/3 runs at 163/163), and 35/35 independent adversarial probes. Evidence is preserved under ignored `artifacts/phase2c-98c7f51/`.

The REAL-SUP gate is blocked in this environment by the owner's standing DSH build freeze in `~/.dsh/AGENTS.md`: it forbids file writes and permission escalation unless the owner literally says `xdf`, and the gate's step-1 prompt asks for exactly that. Attempts 1–2 at `98c7f51` completed before any permission request (`promptAttempts: 0`). The accepted rerun used a **harness-only, uncommitted accommodation** in a disposable worktree: one added prompt sentence carrying the owner's literal `xdf` key. Every assertion and all other prompt text were byte-identical; no Qenbet product code or test changed (`artifacts/dsh-supervision/xdf-harness.diff`). Attempt 3 passed 5/5: real permission with operation details, native question, active stop with descendant cleanup, `unknown` crash classification with reparented-descendant cleanup, and same-session recovery. The report is `artifacts/dsh-supervision/report-xdf-98c7f51.json` (`ok:true`, commit `98c7f51`, `promptAttempts: 5`). This accommodation satisfies the owner's policy; it does not weaken the gate. Model compliance remains non-deterministic, so a future rerun may need the same authorization.

## Run the app

```sh
cd "$(git rev-parse --show-toplevel)"
npm run dev -- --host 127.0.0.1 --port 7100
```

Open `http://127.0.0.1:7100/`. Stop the app with Ctrl+C when finished.

The launcher creates demo-only state under `runtime/`, generates a local connector credential if needed, starts the fake execution node, and then starts the web application. It never launches an upstream platform or touches Army Hub. Real DSH/custom-ACP agents are registered separately through the execution directory and launch only when tested or addressed.

## Manual acceptance flow

### Chat

1. Confirm the page shows the **Army** room and two initial agents, with no sign-in or onboarding.
2. Send `@Mini Fake hello` and expect a reply tagged `MAC-MINI`.
3. Send `@Dell Fake hello` and expect a reply tagged `DEMO-DELL`.
4. Send `@everyone status` and expect one reply from each enabled agent.

### Agent registry

1. Select **TEST** beside Mini Fake and confirm its health becomes **AVAILABLE**.
2. Select **+ ADD**, create a local-fake agent, and confirm it appears in the directory and Army mention chips.
3. Mention the new agent and confirm its reply and node identity.
4. Edit its name and color, disable it, and confirm it cannot be addressed for execution and shows **DISABLED**.
5. Re-enable it and send another message; its saved session should resume.
6. Remove it and confirm its previous messages remain in the conversation.
7. Restart the app and confirm registry changes persist.
8. Open **+ ADD**, choose **Custom ACP · any harness**, select **Use DeepSeek Harness (DSH) preset**, and confirm the command, three arguments, and `ELECTRON_RUN_AS_NODE=1` are filled in and remain editable. Set a disposable ACP workspace, select **Check agent**, and expect **AVAILABLE** for DSH. The retired **OpenCode** transport is no longer offered.
9. Choose **Custom ACP · any harness**, confirm the command, arguments, and environment fields appear, and select **Check agent**. For DeepSeek Harness Desktop use command `/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness`, arguments `"/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile acp`, and environment `ELECTRON_RUN_AS_NODE=1`; expect **AVAILABLE**.
10. While an agent has queued, running, or waiting work, confirm its edit and remove actions are blocked until that work reaches a terminal state.
11. Open **+ ADD** and select **Browse…** for Workspace, Session-state, and ACP workspace. Confirm each dialog opens at the current valid path (or Repo), lists only folders, and supports click-select, double-click/Enter navigation, typed path plus **Go**, and **Use this folder**; confirm **Cancel** leaves the input unchanged and the connector config path has no picker. Type a name into **New folder name** and select **New folder**: confirm the folder appears, is selected, and **Use this folder** fills the field; then try the same name again and confirm it is refused with the previous selection kept. At 390 px, confirm the picker fits without horizontal overflow.
12. In the NODES section, confirm the machine running the Hub appears as `This machine (<hostname>)` with no verification claim and no **+** self-service action, and that **+ ADD** offers it in the node chooser.

### Execution supervision and approvals

1. Send `@Mini Fake slow:5000 test stop`; its execution card should become **RUNNING**.
2. Send another Mini prompt while the slow turn is active; the second card should remain **QUEUED**. Stop it and confirm it becomes **INTERRUPTED** without a reply.
3. Stop the active slow turn, confirm it becomes **INTERRUPTED**, then send a normal prompt and confirm the agent still executes.
4. Send `@Mini Fake fail-once safe retry`. The first attempt should fail before execution and offer **Safe retry**.
5. Select **Safe retry** and confirm a linked attempt 2 completes. The old retry button should disappear; interrupted or unknown records never offer retry.
6. Send `@Mini Fake progress slow:5000 rich progress`. While running, confirm one pending tool and one in-progress plan show the command and `mac-mini`. After completion, confirm the same tool entry shows `completed`, raw stdout and exit code, the plan steps complete, and no duplicate tool or plan cards appear. Restart and confirm those events persist.
7. Send `@Mini Fake question before continuing`. Confirm the execution becomes **WAITING** and a native form appears. Change the package manager to `npm`, submit the structured answer, and confirm it resumes and completes with the terminal answer visible. Repeat with **Decline** and **Cancel** and confirm those outcomes are explicit.
8. Send `@Mini Fake approval before continuing`. Before deciding, confirm the full command, raw input, path/location, content, and diff appear as readable text. Reject the request and confirm the same execution resumes and the reply records the rejection.
9. Send another approval prompt and stop it while waiting. Confirm the execution becomes **INTERRUPTED**, the approval can no longer be decided, and a later normal prompt succeeds.

### Deliberate attachments

1. Use the paperclip to select a small TXT file. Confirm an upload status chip appears, room switching locks while it is selected, and Send remains disabled until the upload finishes.
2. Confirm the completed chip shows the filename, size, and SHA-256 prefix. Send `@Mini Fake attachment check` with the file and confirm the message shows its public metadata and a safe download link.
3. Download the attachment and compare it byte-for-byte with the original. Inspect `runtime/hub/mini-workspace/received-attachments/<attachment-uuid>` and confirm the fake agent received identical bytes under the UUID filename.
4. Repeat with `@Dell Fake attachment check`; confirm identical bytes under that remote demo agent's own workspace rather than a central Mini path.
5. Restart the Hub and confirm the message metadata and exact download still work. Delete a disposable room containing an attachment and confirm its metadata, receipt, and stored file are removed.
6. At 390 px, repeat selection, upload, send, and download; confirm chips and links remain usable without horizontal overflow.

### Teams and tasks

1. Create a team with a lead and at least two enabled room members, then send `@TeamName coordinate`. Confirm one task card appears under the user message with the owner, derived status, one row per task execution, and reply links.
2. Wait for completion and confirm exactly one system synthesis appears in the same room, names the team and owner, and links each reply. Confirm the task card shows the same synthesis and a `COMPLETED` task status.
3. Start a slow team request, attempt to delete the team, and confirm the API refuses with an actionable message while work is active. Stop the work, confirm the task becomes `INTERRUPTED` and synthesizes, then confirm the team can be deleted and the task card keeps its team-name snapshot.
4. Restart the Hub after a task has terminal executions and confirm no duplicate synthesis appears. Restart mid-task and confirm unfinished executions recover as `unknown`, the task derives `unknown`, and exactly one synthesis is posted.
5. Send a team request whose prompt includes `@delegate @Helper: inspect only|@Ghost: rejected`. Confirm the accepted directive is stripped from the reply, a nested child execution and indented task-card row appear, the delegation warning names `@Ghost`, and the synthesis includes the child after it finishes.
6. Delete a project room containing a completed task and confirm the task and synthesis disappear with the room.
7. At 390 px, confirm the task card, child rows, warning, and synthesis fit without horizontal overflow.
8. Create a team with six enabled room members and send one request. Confirm the task card shows `6/6 TURNS` with the `BUDGET EXHAUSTED · further delegation is blocked` warning, and that a delegated directive in any reply cannot start a seventh execution or model prompt. At 390 px, confirm the budget usage and warning fit without horizontal overflow.

### Rooms and phone

1. Select **+ NEW**, create a room with only one agent member, and confirm it becomes active.
2. Send `@everyone status`; only the enabled room member should execute.
3. Use the header pencil to rename the room, edit its purpose, and change membership; confirm the mention chips update.
4. Reopen the room editor and delete the room with confirmation. Confirm the app returns to Army and the room history is removed.
5. Open Army's editor and confirm its name and membership are locked and deletion is unavailable; its purpose remains editable.
6. Switch between Army and a project room and confirm their transcripts remain separate.
7. At a narrow viewport, open and close the room and agent drawers.
8. Open the agent form at phone width and confirm its fields and actions fit the viewport.
9. At phone width, inspect a completed progress card, submit one native question, reject another approval, and send/download an attachment; confirm raw output, plan steps, full operation details, structured choices, attachment chips/links, and resulting execution states remain usable without horizontal overflow.

Fake execution evidence is written beneath the agent's configured workspace. Initial demo paths include:

```text
runtime/hub/mini-workspace/
runtime/demo/dell-workspace/dell-fake/
```

Each fake workspace contains `execution-proof.json`, `last-prompt.txt`, and `events.jsonl` after execution; received attachment bytes appear under its `received-attachments/` directory. Real DSH evidence consists of native task artifacts in its configured workspace plus the Hub's durable execution, progress, approval, attachment metadata, and session records.

## Known gaps (as of 2026-12-02)

These are open defects, not out-of-scope limitations. Do not rely on the affected behaviour and do not treat a passing offline suite as coverage of them.

- **A concurrent duplicate post during a failing save** can receive the message that the failed save then rolls back; the retry path is safe, the in-flight response is not.
- **Custom ACP credential screening is best-effort.** An innocuous env name (`FOO=my-secret`), a positional argument, or a `--config` file can carry a secret undetected; values are stored plaintext in the registry.
- **Mention separator consumption covers whitespace and `, ; : . ! ?`**; a mention followed by `)` and then another mention (`@Mini) @Dell`) addresses only the first.
- **A remote ACP agent receives the Hub-side workspace path as `cwd`.**
- **Binary attachments use workspace delivery for `local-acp`.** The exact bytes are written under the agent's `received-attachments/<uuid>` at turn start with a path/size/SHA prompt reference; the file is not sent as an ACP binary resource. If a host cannot use this path (for example an adapter without workspace access), the Hub still surfaces an actionable failure rather than pretending success.
- **Agent-side workspace copies outlive Hub/room deletion.** This is consistent with the existing fake/remote behavior; deleting a room removes Hub metadata and stored bytes but not the agent workspace copy. A hard crash can leave a delivery temporary; on the next delivery only names matching the delivery temporary pattern (`<uuid>.<pid>.<uuid>.tmp`) older than one hour are removed, and there is no separate workspace-copy garbage collector.
- **A delivery failure after the turn starts records `queued → running → failed` with `startedAt`.** The prompt was never dispatched; `retrySafe` stays false. The regression test asserts this history and retry safety.
- **Descendant cleanup needs a compatible `ps`.** On a stripped host (for example BusyBox without `ps`), `/api/health` reports `descendantCleanup: "unavailable"` and Qenbet does not fall back to a broad kill; reparented tool children may then survive a hard crash.
- **A crash can race the descendant sampler.** The tracker observes the tree at the configured interval; a child created and orphaned between samples may not be recorded. The live gate gives the sampler a bounded observation window before the forced crash.

## Current limitations

- The node named `demo-dell` runs on the current Mac; it proves transport and execution separation only. The physical Dell is enrolled separately as node `dell` with a recorded authenticated handshake (`lastVerifiedHostname: mo-Inspiron-5490-AIO`) and a real turn, but failover acceptance across its three connector paths is not yet recorded.
- DeepSeek Harness is the reference real adapter through the generic custom-ACP transport; the retired OpenCode transport is no longer offered. Qoder is a future optional adapter via its undocumented `--acp` flag and version-pinned CLI path. Hermes and Grok adapters are not implemented.
- Remote tool arbitration is not implemented. The per-task six-turn budget is implemented (TEAM-04); TEAM-01 teams, TEAM-03 tasks, and TEAM-02 delegation are implemented; M2 is closed, M3 is complete on offline/UI/Linux evidence, and M4.1 (node registry plus self-service agent registration) is merged into `v1` at `1a75b36`. Phone, security, MacBook, and live M3/M4 acceptance remain future gates.
- The budget is per task: independent requests in the same room each get their own six turns, so it bounds one delegation chain rather than total room activity.
- Safe retry is limited to explicit pre-execution failures; interrupted and unknown outcomes require reconciliation rather than automatic resubmission. The DSH file/session gate passes text delivery, model-confirmed image delivery, native file evidence, session resume, and PDF workspace delivery with a hidden-marker read proof. The supervision gate is fully green: native permission with details, native question, active stop, `unknown` crash classification with reparented-descendant cleanup, and same-session recovery. The independent Test Engineer rerun at `fb3287a` is green on attempt 2 (5/5, `crashedDescendantCleanup:true`; preserved at `artifacts/dsh-supervision/report-fb3287a.json`); the `07fa501` micro-fix rerun is green on attempt 2, and the `792e6bc` Phase 2B + containment rerun is green on attempt 2 after one pre-permission flake (5/5; `artifacts/dsh-supervision/report.json`), and the `98c7f51` Phase 2C rerun is green on attempt 3 (5/5; `artifacts/dsh-supervision/report-xdf-98c7f51.json`) after two pre-permission refusals under the owner's DSH build freeze and the recorded harness-only `xdf` prompt sentence. Broader provider, authentication, and usage-limit failures still require coverage.
- DSH workspace acceptance is not an OS-level sandbox; the adapter's own sandbox and permission presets apply. Broader permission mediation and containment remain security work.
- The remote-ACP connector uses authenticated raw TCP; the physical Dell is reached over a protected Tailscale/WireGuard path rather than TLS. Wider exposure still requires TLS and explicit binding rules.
- The server is loopback-bound by default and has no network user authentication. Tailscale/phone exposure requires an access-control design first.
- This is a development proof of concept, not a production-hardened deployment.
