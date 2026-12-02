# Requirements traceability matrix

This is the implementation and acceptance index for `docs/product-requirements.md`. Update it whenever requirement status or evidence changes.

Every evidence entry must cite the commit SHA it ran against, the run date, and the Node, harness, and adapter versions exercised. A report without provenance is a claim, not evidence.

## Evidence commands

- **CHECK:** `npm run check` — JavaScript syntax validation.
- **APP:** `node --test tests/hub-app.test.mjs` — registry, rooms, API routing, idempotency, restart integration, foreign request rejection, and malformed-state preservation.
- **PROG:** `node --test tests/execution-events.test.mjs` — tool/plan normalization and redaction, pending-to-completed coalescing, result/output preservation, authoritative Mini/Dell node attribution, restart persistence, and legacy execution loading.
- **ACP:** `node --test tests/remote-acp.test.mjs` — connector execution, workspace proof, resume, and credential rejection.
- **FILE:** `node --test tests/attachments.test.mjs` — binary upload, exact hashes, retry deduplication/conflicts, size/type/path/content rejection, aborted transfer cleanup, one-room/one-message rules, identical Mini/remote-Dell delivery, restart-safe downloads, delayed-upload/deletion race protection, aborted-upload guard release, legacy state, and room-deletion cleanup.
- **SUP:** `node --test tests/supervision.test.mjs` — connectivity, startup-failure containment, redaction, unique workspaces, concurrent idempotency, queue ordering, fake stop, safe retry, and active-deletion safeguards.
- **LIFE:** `node --test tests/lifecycle.test.mjs` — idle and absolute prompt timeouts with cancellation and process-group cleanup, pre-dispatch versus post-dispatch classification, approval-paused timers, shutdown terminal states, no reply after stop begins, orphan cleanup, non-overlapping recovery, and a real SIGTERM deadline.
- **CORR:** `node --test tests/correctness.test.mjs` — whole-name, longest-first, boundary-checked, consumed mentions; room-scoped idempotency receipts with a version 6→7 migration; v7→v8 attachment provenance defaults; and post rollback when persistence fails.
- **FILE2:** `node --test tests/generated-files.test.mjs` — local outbox return with manifest/inferred names, SHA-256/size/message binding, preview, no/empty outbox, the rejection matrix (symlink, traversal, absolute, NUL, hidden, FIFO, depth, unsupported, oversize, too many, total cap), duplicate names, failure quarantine, restart, v7→v8 migration, and local-fake outbox delivery.
- **HYG:** `node --test tests/hygiene.test.mjs` — unsent-attachment deletion, hourly expiry sweeps, temporary-file cleanup, grace-gated orphan collection, the sweep/upload race, orphan-receipt removal, SSE change delivery, and bounded ACP notification retention.
- **DEC:** `node --test tests/approvals.test.mjs tests/elicitation.test.mjs` — native `elicitation/create` questions, complete/redacted operation details, permission allow/reject, question accept/decline/cancel, session binding, invalid/repeated decisions, expiry, waiting stop, active-modification guards, restart recovery, the persistence-decision race, and ACP process-group cleanup.
- **CI:** `.github/workflows/test.yml` — runs CHECK and all offline tests for every PR and push to `main`; browser and live provider evidence remains local.
- **UI:** `npm run test:ui` — isolated Chrome desktop and 390 px phone acceptance, including real file-input upload, hash/status chips, room locking, message metadata, exact downloads and fake-agent bytes, pending/completed tool and plan progress, raw command/output, failure rendering, node labels, visible permission command/path/diff details, and native question accept/decline flows; artifacts are written under ignored `artifacts/ui-validation/`.
- **REAL:** `npm run test:dsh` — four declared live DeepSeek Harness calls through the generic `local-acp` transport: embedded text delivery, image delivery with forced left/right color confirmation, exact native file evidence, a completed real file tool with result evidence and `mac-mini` attribution, zero replay duplicates, identity, lifecycle, isolated task artifacts, credential-field isolation, native session resume after Hub restart, PDF workspace delivery where the agent reads a hidden `QENBET_PDF_` marker (kept out of the prompt and stored message) and reports the exact SHA-256, size, and marker, and local generated-file return where the agent writes `outbox/report.md` and the Hub returns it with matching SHA-256/size and a working preview. The gate asserts the PDF marker/shell evidence/no-inline-binary booleans and the generated reply hash, size, download hash, and preview, then records `pdfWorkspaceDelivery.agentReadProof`, `shellEvidence`, `noInlineBinaryResource`, and `generatedFileReturn.downloadHashMatched`/`previewMatched` in the report; report under ignored `artifacts/dsh-acceptance/`.
- **REAL-SUP:** `npm run test:dsh-supervision` — five small live DSH calls proving a native permission approval with operation details, a native `ask_user_question` form answered through `elicitation/create`, active stop with tool-descendant cleanup, an induced post-dispatch provider crash recorded as `unknown`, reparented bash-tool child cleanup through the bounded descendant sweep, and post-failure recovery in the same native session; report under ignored `artifacts/dsh-supervision/`. The gate first asserts `/api/health.descendantCleanup === "available"`.
- **Independent acceptance (2026-12-02):** the Test Engineer independently reran all gates at commit `9fcf195` on Node 25.6.1 with DSH 0.2.2-rc.5 + adapter 0.4.40 (check 33, 66/66 offline, UI pass, both live DSH gates ok, PDF workspace delivery pass, and the Linux no-init approvals pass). That rerun is the acceptance evidence for FILE-01 and the other promoted rows.
- **M1 implementer verification (not independent):** the hidden-marker read proof, queue-ordering hardening, and stop/shutdown-during-preparation cancellation are at `452f195` (base and supervision gates), on Node 25.6.1 with DSH 0.2.2-rc.5 + adapter 0.4.40. The base report proves a random `QENBET_PDF_` marker in the reply and completed shell output, with `agentReadProof`, `shellEvidence`, and `noInlineBinaryResource` all true; the supervision report is green with declared/measured 5 calls. Two lifecycle regressions prove a stop/shutdown during preparation never prompts; further regressions cover shutdown during `onDispatch`, legacy state without `dispatched`, and the stop-endpoint path projection. The M1 head suite was 74/74 (115/115 now with the FILE-02 tests).
- **FILE-02 local implementer verification (not independent):** at `3137388` on Node 25.6.1 with DSH 0.2.2-rc.5 + adapter 0.4.40, the base gate wrote `outbox/report.md` and the Hub returned it as a generated `text/markdown` attachment (59 bytes); the reply SHA-256/size matched the downloaded bytes and the preview contained the marker. Phase 1 review hardening at `41d96a5` added managed-outbox ownership with an unmanaged-directory refusal, workspace-path/raw-error redaction with separate cleanup labelling, 64 KiB manifest cap, post-copy 16 MiB re-check, inferred-name sanitization, bounded warnings, and `O_NOFOLLOW` identity-checked reads. A second review batch at `bf30c95` serialized prepare → prompt → collect → cleanup inside the per-agent queue, made prepare fs errors path-free and added realpath redaction in the generic failure path, opened manifest/sources with `O_NONBLOCK|O_NOFOLLOW` and descriptor checks, and bounded `generated-stale` retention (7 days or 100 execution directories, UUID names only). At that head, offline is 95/95 with 21 local generated-file tests, the browser generated-card gate passes, both live DSH gates are ok, and the Linux `node:22 --init` suite passes 3/3. Pre-fix reproductions: the chmod prepare path leaked the absolute outbox path, the two-message race delivered 1 of 2 attachments, and the FIFO-swap read exceeded a 45 s external timeout. Phase 2A at `97e43ce` then added the fd-3/control-TCP remote pull: shared node/Hub outbox rules, non-blocking descriptor reads, 64 KiB chunks, declared-SHA storage, two-phase cleanup, older-connector `supported:false`, whole-pull failure keeping the reply with a warning, fake-Dell end-to-end with separate roots, and 24-hour incoming sweep. At that head, offline is 103/103 with 29 generated-file tests, UI passes, both live DSH gates are ok (4 and 5 calls), and Linux passes 3/3. Phase 2A review hardening at `cc0b9ef` then rejected idle pulls without crashing the proxy, limited cleanup to saved rels, added `pull.file.abort`, preserved node codes/messages and retired the client on prepare failure, capped unterminated control frames, enforced the 4-file cap per header, skipped symlinked cleanup rels, rejected duplicate tempIds, guarded a symlinked stale root, and serialized the pipelined control remainder. At that head, offline is 115/115 with 41 generated-file/remote-control tests, UI passes, both live DSH gates are ok, and Linux passes 3/3. Phase 2B failure/race/restart cases and Phase 2C final acceptance remain; FILE-02 stays Partial.
- **SVC:** `launchctl print gui/$(id -u)/com.molaoshi.qenbet` plus health/state checks and an intentional `kickstart -k` restart.

`npm test` runs APP, PROG, ACP, FILE, SUP, DEC, LIFE, CORR, and HYG. UI requires macOS and Google Chrome. Future physical-phone, Dell, MacBook, security, and backup gates require their own recorded evidence; local simulation is not a substitute.

## Status summary

- **M0:** Local foundation; complete as a local proof of concept.
- **M1:** **Re-closed 2026-12-02** on the green live DSH supervision gate (EXEC-03/04 Done). The earlier offline fixes for shutdown/interrupt and prompt cancellation pass (LIFE 21/21); the live gate adds permission, question, active stop, `unknown` crash classification with reparented-descendant cleanup, and same-session recovery.
- **M2:** Active. DeepSeek Harness is the reference real adapter through the generic `local-acp` transport; the retired `local-opencode` transport is migrated on load and refused for new agents. The Test Engineer's independent rerun at `9fcf195` passes text delivery, image delivery with forced left/right color confirmation, PDF workspace delivery with exact hash/size, native files, and session resume; the independent supervision rerun is fully green. Implementer verification at `452f195` adds the hidden-marker read proof, queue ordering, and stop/shutdown-during-preparation cancellation, with 115/115 offline tests. FILE-02 Phase 1 is implemented/live-proven, and Phase 2A remote pull is implemented and fake-Dell-proven (managed ownership, path-free errors, caps, serialized lifecycle, non-blocking reads, bounded retention, fd-3/control-TCP transfer, saved-only two-phase cleanup, idle/abort/frame/limit hardening); Phase 2B failure/race/restart hardness and the Phase 2C acceptance sweep remain, so FILE-02 stays Partial. AGENT-04, EXEC-02, EXEC-05, EXEC-06, EXEC-07, and FILE-01 are Done on the independent rerun.
- **M3–M5:** Planned; see `docs/migration-plan.md`.
- **Lifecycle change:** implemented and offline-verified on 2026-11-12 (LIFE 21/21); the hardened branch now runs 115/115 offline with UI acceptance (the independent Test Engineer rerun at `9fcf195` was 66/66 before the hardening tests). EXEC-03/EXEC-04 re-closed on the 2026-12-02 live DSH supervision gate. FILE-02 local Phase 1 and Phase 2A remote pull are implemented; Phase 2B hardening and Phase 2C acceptance remain.
- No P0/P1 requirement may be called Done from implementation alone; the evidence column must actually pass. OpenCode-only claims are now Partial pending DSH re-proof.

## Core application and state

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| CORE-01 | M0 | Done | APP checks `accounts:false` and no external analytics flag; UI loads the complete app without sign-in or an upstream platform. |
| CORE-02 | M0 | Done | SVC verified running under launchd and automatically recovered after an intentional restart on 2026-11-02. |
| CORE-03 | M5 | Partial | APP proves JSON state, fake-session restart, persisted execution records, and unfinished-to-unknown recovery; CORR proves the version 6→7 receipt migration and the v7→v8 attachment-provenance defaults; backup/restore remains. |

## Rooms and conversation

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| ROOM-01 | M0 | Done | APP verifies the global Army room and both initial agents; UI addresses agents without host switching. |
| ROOM-02 | M0 | Done | APP creates a member-scoped room and persists it; UI creates, selects, and displays separate transcripts. |
| ROOM-03 | M1 | Done | APP and UI cover rename, purpose/membership editing, confirmed deletion with history/receipt cleanup, active-work deletion blocking, and Army protections. |
| ROOM-04 | M0 | Done | APP proves Army and project-room `@everyone` routing, disabled-agent exclusion, and origin room IDs. CORR proves whole-name, longest-first, boundary-checked mentions that consume the match (`@Mini` versus `@Mini Fake`, `@Devon`, `@everyoneX`), including trailing punctuation and comma-separated mentions. |

## Agent and harness management

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| AGENT-01 | M0 | Done | APP and UI cover add, rename, disable, re-enable, resume, removal, duplicate-name rejection, and history preservation. |
| AGENT-02 | M2 | Done | APP/ACP prove the shared runtime over local-fake and remote-ACP. The generic `local-acp` transport runs an operator-supplied command, arguments, and non-secret environment through the same queue, session, execution, and reply boundary, and DeepSeek Harness uses it as the reference real adapter. The same boundary is exercised by the Test Engineer's independent rerun at `9fcf195`, recorded under AGENT-04. |
| AGENT-03 | M1 | Done | SUP verifies available, unavailable, misconfigured, disabled, and session/unknown transitions; REAL's DSH connectivity check returns `available`; UI runs connectivity checks and displays health. |
| AGENT-04 | M2 | Done | DSH 0.2.2-rc.5 + `@openma/deepseek-harness-acp` 0.4.40 pass the Test Engineer's independent reruns at `9fcf195`: exact native file creation, isolated task artifacts, correct identity/lifecycle, no provider credential fields in registry state, text and image delivery with forced left/right color confirmation, PDF workspace delivery, the same native session recalling its token after Hub restart, and native permission/question/stop/crash/recovery. Implementer verification at `452f195` adds a hidden-marker read proof, queue-ordering evidence, stop/shutdown-during-preparation cancellation, shutdown-during-`onDispatch` suppression, legacy conservative classification, and the stop-endpoint path projection. |

## Execution supervision and reliability

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| EXEC-01 | M1 | Done | SUP proves concurrent duplicate-post suppression, per-agent queued/running order, and ordered replies; APP retains single-post idempotency coverage. CORR proves keys are room-scoped with a version 6→7 migration, and that a failed save rolls back so the retry can execute. |
| EXEC-02 | M1 | Done | APP/SUP/DEC verify persisted queued/running/waiting/completed/failed/interrupted/unknown histories and result links; UI exposes applicable states. The Test Engineer's independent supervision rerun at `9fcf195` records real `queued → running → waiting → running → completed` transitions for approval and question turns and `unknown` for the induced crash. |
| EXEC-03 | M1 | Done | SUP and UI stop queued/active fake turns; DEC proves process-group cleanup; LIFE proves configurable idle/absolute prompt timeouts with `session/cancel`, bounded grace and process-group kill, non-overlapping follow-ups, bounded shutdown, and no orphans. The DSH supervision gate passes active stop → `interrupted` with tool-descendant cleanup, and an induced crash → `unknown` with reparented bash-tool child cleanup through the bounded descendant sweep (start-time checked; unrelated-process safe). A deterministic offline crash test and a start-time matching test cover the sweep. |
| EXEC-04 | M1 | Done | APP/SUP prove unknown recovery without reruns, rejected unknown/interrupted retries, one known-safe fail-once retry, and completed attempt-two linking; UI exercises safe retry. LIFE proves post-dispatch loss → `unknown`, pre-dispatch → `failed`, and the `-32010` retry rule. The DSH supervision gate records an induced post-dispatch crash as `unknown`, not retry-safe, cleans up the reparented tool child, and recovers in the same native session. |
| EXEC-05 | M2 | Done | DEC's 9 tests pass native `elicitation/create` questions, structured accept/decline/cancel, backend string-pattern rejection, complete/redacted operation details, permission allow/reject, wrong-session rejection, invalid/repeated decisions, expiry, waiting stop, terminal persistence, restart recovery, and the persistence-decision race. UI passes detailed desktop/mobile approval, native question flows, and `0.5` decimal submission with `step="any"`. The Test Engineer's independent supervision rerun at `9fcf195` passes a native permission with details enriched from recorded tool progress and a native `ask_user_question` form in the same session; an offline test covers toolCallId-only enrichment. |
| EXEC-06 | M2 | Done | PROG passes tool/plan normalization and redaction, pending-to-completed coalescing, raw input/output preservation, authoritative `mac-mini`/`demo-dell` attribution, restart persistence, and legacy execution loading. UI passes pending/completed progress, command/output, plan, failure, node-label, and 390 px overflow checks. The Test Engineer's independent file/session rerun at `9fcf195` records a completed native tool with result evidence and `mac-mini` attribution, plus zero replay duplicates after restart. |
| EXEC-07 | M2 | Done | ACP proves fake node/workspace/hostname evidence. The Test Engineer's independent file/session rerun at `9fcf195` verifies `mac-mini` reply identity, origin linkage, exact workspace file content, and no unexpected task artifacts elsewhere in the isolated acceptance root. Physical-node evidence remains under M4. |

## Teams and coordination

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| TEAM-01 | M3 | Planned | Create/edit/delete a team and verify team mentions reach only enabled members. |
| TEAM-02 | M3 | Planned | Scripted cross-agent delegation must preserve origin, room, node, routing, and depth limits. |
| TEAM-03 | M3 | Planned | Shared task state with one accountable owner per task, plus synthesized results that survive restart and appear once in the originating room. |
| TEAM-04 | M3 | Planned | Force a cross-node delegation chain and prove the global budget stops it without transport-event consumption. Interim: the six-turn cap stands, and `@everyone` beyond it must fail with an actionable message. |

## Files

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| FILE-01 | M2 | Done | FILE passes exact content/SHA-256 checks, identical retry deduplication, receipt conflicts, type/size/path/content rejection, aborted-transfer cleanup, room/message binding, identical Mini/remote-Dell byte delivery, restart-safe downloads, delayed-upload deletion blocking, aborted-upload guard release, legacy defaults, and deletion cleanup without orphaned metadata or bytes. UI passes real file-input upload, status/hash chips, room locking, message metadata, exact downloads and agent bytes, and 390 px overflow checks. HYG proves unsent-attachment deletion, hourly expiry sweeps, temporary-file cleanup, grace-gated orphan collection, the sweep/upload race, and orphan-receipt removal. The Test Engineer's independent rerun at `9fcf195` passes text delivery, image delivery with forced left/right color confirmation, and PDF workspace delivery. Implementer verification at `452f195` proves the agent read a hidden `QENBET_PDF_` marker kept out of the prompt and stored message, reported the exact SHA-256/size, and produced a completed shell output containing the marker (`agentReadProof`, `shellEvidence`, `noInlineBinaryResource` all true). The offline workspace-delivery tests prove no inline binary resource, absolute prompt path (omitted from the state API and the stop endpoint), 0600 mode, symlink/traversal rejection, different-byte conflict, identical-byte reuse, queued-turn ordering, stop/shutdown during preparation cancelling without prompting, shutdown during `onDispatch` never prompting, legacy undispatched classification, delivery-failure history, narrowed stale-temp cleanup, unsent deletion cleanup, and the accurate inline-binary rejection message. |
| FILE-02 | M2 | Partial | Local Phase 1 is implemented and review-hardened; Phase 2A remote pull is implemented. Agents write under a Hub-marked `outbox/` (local) or `<workspaceRoot>/<agentId>/outbox` (node); unmarked non-empty directories are refused untouched. Prepare → prompt → collect → cleanup is serialized per agent. The Hub validates manifest/type/count/size/total/depth/containment and rejects hardlinks, opens sources non-blocking with `O_NOFOLLOW` and descriptor identity/size checks, returns hash-verified generated attachments with preview and UI cards, and emits bounded path-free warnings. Remote: fd-3 control JSON-RPC, a separate authenticated node control connection, 64 KiB chunk pull into a 0700 incoming directory, declared-SHA storage, saved-only two-phase cleanup, older-connector `supported:false`, whole-pull failure retaining the reply without retry, idle/abort/frame/limit/symlink hardening, prepare-failure client retirement, and 24-hour incoming sweep. State v8 provenance is unchanged. Offline generated-file/remote-control tests (41), browser generated-card gate, DSH local generated return, and fake-Dell remote end-to-end pass. **Remaining:** Phase 2B corruption/truncation/frame/disconnect/stop-mid-pull/restart/full-rejection/retention cases and the Phase 2C final acceptance sweep. |

## Execution nodes

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| NODE-01 | M0 | Done | ACP proves authenticated round trip and invalid-credential rejection before harness startup. |
| NODE-02 | M4 | Planned | Run host-specific sentinel and workspace tests on the physical Dell; no Mini execution fallback. |
| NODE-03 | M4 | Planned | Repeat identity, session, workspace, and reconnect acceptance on MacBook and one future-node configuration. |
| NODE-04 | M4 | Partial | ACP proves selected remote workspace and no central proof files; traversal, absolute-path, and symlink escapes remain. |

## Phone experience

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| MOBILE-01 | M0 | Done | UI passes 390 px chat, room/agent drawers, mentions, attachment upload/status/download, management forms, and horizontal-overflow checks. |
| MOBILE-02 | M4 | Planned | Physical phone opens the same room over authenticated private connectivity; no vendor account or second chat app. |
| MOBILE-03 | M4 | Planned | Install, background/foreground, switch Wi-Fi/cellular, and reconnect without duplicate messages or turns. |

## Security and operations

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| SEC-01 | M5 | Partial | APP rejects foreign Origin/Host and non-JSON mutations before execution; server defaults to loopback and contains no commerce/analytics flows. Actual egress and permission review remain. |
| SEC-02 | M4 | Planned | Unauthenticated/wrong-identity requests fail before any non-loopback exposure; authorized phone access succeeds. Remote-ACP raw TCP must use protected Tailscale or TLS before physical deployment. |
| SEC-03 | M5 | Partial | SUP proves fake provider stderr is redacted from health, messages, execution errors, and persisted state; the DSH file/session smoke inspects the persisted registry for credential fields and token shapes. Demo tokens use owner-only Git-ignored files; complete storage, rotation, and log review remains. |
| OPS-01 | M0 | Done | SVC restart recovered health and preserved one room, two agents, six existing messages, zero executions, and zero attachments on 2026-11-04; attachment metadata and 8 MiB/four-file limits remained intact, and no test conversation was added. |
| OPS-02 | M5 | Planned | Back up and restore Hub, sessions, registry, and node configuration into an isolated acceptance instance. |
| OPS-03 | M5 | Planned | Rotate/revoke credentials and remove a node without unauthorized access or unrelated-agent disruption. |
| OPS-04 | M5 | Planned | Inventory egress and permissions; verify blocked optional destinations do not break accepted workflows. |

## Follow-on requirements

| ID | Milestone | Status | Acceptance evidence |
|---|---|---|---|
| EXP-01 | Post-V1 | Planned | Prioritize only after observed daily-use needs; define search/notification acceptance separately. |
| EXP-02 | Post-V1 | Planned | Schedule only after execution recovery and duplicate-prevention gates pass. |

## Explicitly excluded from V1

These platform-parity features are deliberately outside V1. They stay excluded unless Mo approves a scope change, and recording them prevents "full-feature V1" from being claimed through omission.

| ID | Status | Reason |
|---|---|---|
| EXCL-01 | Excluded | A dedicated selected-lead workflow beyond the per-task owner attribution in TEAM-03. |
| EXCL-02 | Excluded | Task revisions and versioned task history. |
| EXCL-03 | Excluded | Continue and Reassign controls. |
| EXCL-04 | Excluded | Archive and Restore of rooms and tasks. |

## Execution lifecycle change (2026-11-12)

Requirements: EXEC-02, EXEC-03, EXEC-04, EXEC-05 (approval-deadline visibility), CORE-02 and OPS-01 (shutdown evidence).

Implemented: configurable idle and absolute prompt timeouts with `session/cancel`, bounded grace and process-group kill; dispatch-aware `unknown` versus `failed`; approval-paused timers with a visible deadline and room badge; bounded SIGTERM shutdown that interrupts queued work and marks running work `unknown`.

Evidence:

- **LIFE:** 21/21 pass — idle and absolute timeouts become `unknown` with their process gone; a queued follow-up cannot start until the timed-out process has exited (no overlap file); a pre-dispatch failure is `failed` and a post-dispatch transport loss is `unknown`; approval timers pause; a session-request timeout and a malformed stream retire the wedged client; shutdown leaves `unknown` and `interrupted`, resolves a waiting approval, rejects new posts, writes no reply after stopping, stops several agents concurrently, awaits an in-flight retirement before returning, and a real SIGTERM exits with code 0 inside the asserted bound, with no deadline log and no orphan process. A crashed harness with a detached tool child cleans up the reparented child within the bound while an unrelated sibling survives; zombies count as gone; process snapshots only match a recorded start time. Stop/shutdown during preparation cancels without prompting, shutdown during `onDispatch` never prompts, legacy undispatched state is conservative `unknown`, and the stop endpoint applies the path projection.
- **Offline suite:** 115/115 pass on Node 25.6.1 (the independent Test Engineer rerun at `9fcf195` was 66/66 before the marker/queue/stop-during-prepare hardening tests). A separate process-snapshot test proves a missing `ps` reports descendant cleanup unavailable; an approvals test proves toolCallId-only permission enrichment; the workspace-delivery tests prove local-acp binary delivery, containment, absolute path, 0600 mode, different-byte conflict, identical reuse, queue ordering, stop/shutdown during preparation cancelling without prompting, shutdown during `onDispatch` never prompting, legacy undispatched classification, the stop-endpoint path projection, delivery-failure history, narrowed stale-temp cleanup, and cleanup; a fake-rejecting remote harness proves the accurate inline-binary message. The generated-file suites additionally prove managed-outbox ownership, unmanaged-directory refusal, path-free prepare failures, cleanup-failure labelling and path redaction, manifest/total caps after copy, inferred-name sanitization, bounded warnings, `O_NOFOLLOW` identity-checked reads, per-agent serialization of collect and cleanup, FIFO-swap non-blocking rejection, bounded `generated-stale` retention, symlinked-realpath redaction, stop-during-cleanup no-publish, symlinked stale-root safety, fd-3/control-TCP fake-Dell end-to-end with separate roots, node/Hub limit rejection, malformed/duplicate remote metadata, whole-pull failure, older-connector no-op, idle/abort rejection, pre-newline frame caps, saved-only cleanup, symlinked cleanup/stale-root safety, pipelined control, and prepare-failure client retirement. The 74-test lifecycle branch passed 5/5 in a `node:22` Linux container with `--init` and procps (Node v22.23.5); the 115-test FILE-02 suite passes 3/3 in the same setup, and the zombie-aware stop poll also passes without `--init`.
- **UI:** pass, including `.approval-countdown` and `.room-badge` assertions and the DSH preset form, with no runtime exceptions.

Resolved: the live REAL-SUP gate on DSH. Active stop, permission, question, `unknown` classification, reparented-descendant crash cleanup, and same-session recovery all pass. The 2026-12-02 run at commit `d94647d` is `ok:true` with `crashedDescendantCleanup:true`; the review-head reruns at `41d96a5`, `bf30c95`, and `cc0b9ef` are also green. The supervision gate needed one model-permission retry during the `41d96a5` and `cc0b9ef` runs.

Gate for M3: a green REAL-SUP run and the FILE-02 Phase 1/2A gates; Phase 2B hardening and Phase 2C acceptance remain. Re-run LIFE and the real file/session gate for regression.

## Current release conclusion

Qenbet is a verified local application with M2 active, not full-feature V1. The 2026-11-12 lifecycle change implements the EXEC-03 and EXEC-04 fixes, and the 2026-12-02 live DSH supervision gate re-closes both, including reparented-descendant crash cleanup. M1 is re-closed on that recorded evidence. The Test Engineer's independent rerun at `9fcf195` passes text delivery, image delivery with forced left/right color confirmation, PDF workspace delivery, native file output, identity, lifecycle, session resume, and completed real tool progress with no replay duplicates. The independent supervision rerun passes native permission with operation details, a native `ask_user_question` form, active stop with descendant cleanup, `unknown` classification, and same-session recovery. Implementer verification at `452f195` additionally proves the agent read a hidden PDF marker, produced shell output containing it, and cancels a stop/shutdown during preparation without prompting. AGENT-04, EXEC-02, EXEC-05, EXEC-06, EXEC-07, and FILE-01 are Done. FILE-02 Phase 1 is implemented/live-proven and Phase 2A remote pull is fake-Dell-proven (managed ownership, path-free errors, manifest/total caps, serialized lifecycle, non-blocking reads, bounded retention, fd-3/control-TCP chunks, declared-SHA storage, two-phase cleanup; 115/115 offline); Phase 2B failure/race/restart hardening, the Phase 2C acceptance sweep, and the complete M2 exit gate remain open. Physical devices, other real harnesses (including optional Qoder), and production readiness must not be inferred from this local adapter or phone-sized-browser evidence.
