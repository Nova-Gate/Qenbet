# Qenbet delivery roadmap

This roadmap sequences the requirements in `docs/product-requirements.md`. Status and evidence live in `docs/requirements-matrix.md`.

## Operating rule

Work on one milestone at a time. Each implementation change references requirement IDs and updates the matrix. A milestone is complete only when its exit gate passes. Do not start later features merely because they are easier or more interesting; Mo may explicitly reprioritize by updating these documents.

Army Hub remains independent and untouched. Every milestone retains the account-free, single-application, no-telemetry boundaries.

## M0 — Local foundation

**Status: complete as a local proof of concept.**

Delivered:

- Account-free custom web application and persistent Mac LaunchAgent.
- Global Army room and project-room creation/selection.
- Persistent fake-agent registry and lifecycle controls.
- Local-fake and authenticated remote-ACP execution paths.
- Durable demo sessions, room-scoped mentions, idempotent posts, and live updates.
- Offline integration tests and repeatable desktop/phone-width browser acceptance.

Limits: fake agents only; the demo Dell node runs on the Mini; phone evidence is a 390 px browser viewport, not a physical phone.

## M1 — Supervision and room completion

**Status: re-closed on 2026-12-02 with CHECK, APP, ACP, SUP, LIFE, UI, and a green live DSH supervision gate.**

Requirements: ROOM-03, AGENT-03, EXEC-01, EXEC-02, EXEC-03, EXEC-04.

### Work

- Rename project rooms, edit purpose/membership, and delete non-global rooms with explicit history behavior.
- Add agent connectivity checks and accurate available/unavailable/misconfigured/disabled/session states.
- Prove per-agent queue ordering and concurrent idempotency behavior.
- Add queued, running, waiting, completed, failed, interrupted, and unknown execution records where applicable.
- Add stop controls for queued and active work with resource cleanup.
- Add safe retry only for known-safe failures; surface unknown outcomes without automatic resubmission.
- Extend the fake harness to script slow work, failure, interruption, and recovery deterministically.
- Preserve all M0 regression tests and add browser supervision flows.

### Exit gate

Mo can create/edit/delete a project room, test an agent, watch a slow turn progress, stop it, retry an eligible failure, and restart the app without losing state or duplicating execution. APP, ACP, SUP, CHECK, and UI evidence passes for the new behavior.

The live half passed on 2026-12-02 with `npm run test:dsh-supervision` on DSH 0.2.2-rc.5 + `@openma/deepseek-harness-acp` 0.4.40: a native permission approval with operation details, a native form question, active `session/cancel` with tool-descendant cleanup, a post-dispatch provider crash recorded as `unknown` and never retried, reparented bash-tool child cleanup, and recovery in the same native session. EXEC-03 and EXEC-04 close on that recorded evidence.

M1 does not require physical devices, approvals on every harness, or delegation.

## M2 — Real work and files

**Status: closed 2026-12-02.** DeepSeek Harness is the reference real adapter through the generic custom-ACP transport; the Test Engineer's independent rerun at `9fcf195` passes text delivery, image delivery with forced left/right color confirmation, native file evidence, session resume, and PDF workspace delivery with exact hash/size, and the independent supervision run is fully green: permission, question, active stop, `unknown` classification with reparented-descendant cleanup, and same-session recovery. Implementer verification at `452f195` additionally proves the agent read a hidden PDF marker, cancels a stop/shutdown during preparation without prompting, suppresses a shutdown during `onDispatch`, and treats legacy undispatched state conservatively.** The 2026-11-12 lifecycle change implements the EXEC-03 and EXEC-04 offline fixes (LIFE 21/21; the hardened branch runs 163/163), and the live gate closed both on 2026-12-02. AGENT-04, EXEC-02, EXEC-05, EXEC-06, EXEC-07, and FILE-01 are Done on the independent rerun. FILE-02 local generated-file return (Phase 1) is implemented and proven on the DSH live gate (`3137388`), hardened for ownership, redaction, caps, and descriptor reads (`41d96a5`), and serialized/restricted against prepare leaks and FIFO swaps (`bf30c95`). Phase 2A remote pull is implemented at `97e43ce` and review-hardened at `cc0b9ef`, `688a1cb`, and `07fa501`, and Phase 2B failure/race/restart hardening plus incoming containment is implemented at `792e6bc` (fd-3 proxy control, authenticated node control TCP, chunked verified transfer, declared-SHA storage, saved-only two-phase cleanup, idle/abort/frame/limit/symlink hardening, pre-open abort alignment with stray/duplicate/mismatched abort rejection, fd-3 pre-newline cap, exact-256-KiB acceptance, path-free incoming/storage failures with incoming/state-root redaction, redacted/bounded pull detail, prepare-failure retirement, older-connector no-op, fake-Dell end-to-end, 24-hour incoming sweep, corruption/disconnect fail-closed cases, stop/shutdown mid-pull rollback and incoming cleanup, restart persistence and mid-pull restart, node/Hub rejection and retention matrices, duplicate-name suffixing, containment-checked incoming cleanup); the independent Phase 2C sweep at `98c7f51` accepted every gate (with the recorded harness-only `xdf` REAL-SUP accommodation), so FILE-02 is Done and M2 is closed.

Requirements: AGENT-02, AGENT-04, EXEC-05, EXEC-06, EXEC-07, FILE-01, FILE-02.

### Work

- **Done:** Make DeepSeek Harness the reference real adapter through the generic `local-acp` transport with configurable non-secret command, arguments, environment, and a disposable workspace. Retire `local-opencode`; migrate persisted definitions on load or mark them misconfigured.
- **Done:** Verify DSH native file tools, execution identity, queued/running/completed history, provider-credential isolation, and durable native session resume through the shared runtime after a Hub restart.
- **Done:** Round-trip a native permission approval (details enriched from recorded tool progress) and a native `ask_user_question` form through `elicitation/create` with explicit pending/terminal states.
- **Done:** Verify DSH active stop, an induced post-dispatch provider crash recorded as `unknown`, reparented bash-tool child cleanup through a bounded descendant sweep, and subsequent execution in the same native session.
- **Done:** Render durable tool calls, plans, results, and failures with node attribution; prove coalescing, restart persistence, and replay suppression on DSH.
- **Done:** Add deliberate attachment upload with type/size limits, room-scoped retry receipts, UUID storage, hashes, verified downloads, mobile composition, and deletion cleanup. DSH receives inline text and images; image delivery is confirmed by a forced left/right color reply. Binary PDF is delivered into the agent's own `received-attachments/<uuid>` path at turn start with a path/size/SHA prompt reference, exact bytes, shell-verified hash/size, and a hidden-marker read proof; no inline binary resource is sent. A stop or shutdown during preparation cancels without prompting. FILE-01 is Done.
- **Done:** execution lifecycle — configurable idle and absolute prompt timeouts with `session/cancel`, bounded grace and process-group kill, dispatch-aware `unknown` versus `failed`, approval-paused timers with a visible deadline and room badge, reparented-descendant crash cleanup, and a validated bounded SIGTERM shutdown.
- **Done (local Phase 1):** generated-file return via a Hub-marked agent `outbox/` with manifest-optional names/types (64 KiB manifest cap), streamed hashes, per-file/total limits (total re-checked after copy), sanitized inferred names, containment and non-blocking `O_NOFOLLOW` identity-checked descriptor reads (hardlinks rejected via nlink), bounded warnings, path-free prepare/cleanup failures, delivered-source removal, managed-leftover quarantine with age/count retention, an unmanaged-directory refusal, state v8 provenance, bounded text preview, and generated reply cards (`docs/file-02-design.md`). The whole prepare → prompt → collect → cleanup lifecycle is serialized per agent. Proven offline and on the DSH live gate.
- **Done (remote Phase 2A):** pull generated files from remote connector nodes without a shared filesystem: fd-3 control JSON-RPC, authenticated node control TCP, 64 KiB chunk stream, declared size/SHA verification, 0700 incoming directory, saved-only two-phase cleanup, old-connector `supported:false`, bounded warnings, idle/abort/frame/limit hardening, and prepare-failure client retirement.
- **Done (Phase 2C):** final FILE-02 acceptance sweep across offline, fake-Dell, and local DSH evidence at `98c7f51` (REAL-SUP via the recorded harness-only `xdf` prompt accommodation).
- Keep provider credentials on the execution machine and out of logs, prompts, Git, and registry state.

The live `REAL` evidence is separate from offline tests: the DSH file/session gate declares four model calls (including the generated-file return step) and the supervision gate declares five; both reports also record measured prompt attempts. Both verify task artifacts within isolated acceptance roots; they do not claim an operating-system sandbox or restrict DSH's own profile/session storage. Qoder remains an optional future adapter via its undocumented `--acp` flag and version-pinned CLI path; it is not a gate dependency.

### Exit gate

A real harness completes a disposable task with native tool evidence, answers a question, receives an approval, exchanges text, model-confirmed image, and workspace-delivered PDF attachments (including a hidden-marker read proof), resumes its session, and passes failure/restart tests without exposing credentials; a stop or shutdown during preparation cancels without prompting, and a shutdown during `onDispatch` never prompts. On DSH 0.2.2-rc.5 + `@openma/deepseek-harness-acp` 0.4.40 the file/session gate passes, including a generated-file return with matching reply hash/size and preview, and the supervision gate is fully green, including reparented-descendant crash cleanup. FILE-01 and FILE-02 are Done; the Phase 2C sweep at `98c7f51` satisfies the M2 exit gate, and M2 is closed.

## M3 — Teams and controlled coordination

**Status: complete (Slices 1–4; offline, UI, and Linux evidence).** TEAM-01 is implemented at `1204b14` per `docs/m3-team-design.md`: state v9 adds teams/tasks and execution delegation/team provenance, team CRUD and collision validation, room-filtered/enabled-only/longest-name team mentions with dedupe and the existing six-recipient cap, team chips plus a management dialog at desktop and 390 px, and the review fixes for `@everyone`-prefixed/disabled-name consumption, retry provenance, control characters, and the team-row address. TEAM-03 is implemented at `eab2567`: one persisted task per team request, lead-or-first-member ownership, derived status, exactly one deterministic synthesis with reply links or redacted failure text, restart recovery/synthesis, active-team deletion blocking, room-deletion cleanup, and a task card at desktop and 390 px. TEAM-02 is implemented at `d76d50f`: line-start directive parsing/stripping, queued child executions with parent/root/depth/task links, instruction-only child prompts, depth/fan-out/retarget/room-target policy, one bounded warning per reply, prompt-free rejection, and nested parent/child UI. TEAM-04 is implemented at `bfd3722`: a persisted per-task `turnsUsed`/`maxTurns = 6` budget charges roots at task creation and accepted children before the settle save and dispatch, rejects over-budget directives with one bounded path-free warning and no model call or charged turn, keeps the top-level six-recipient `409` separate, preserves the budget across restart without duplicating executions, and shows `n/6` usage plus a 6/6 exhausted state on the task card. Offline is 194/194 (including 6 budget tests), check is 43 files, UI passes at desktop and 390 px with 2/6 and 6/6 budget states, and the Linux `node:22` container passes 3/3 at 194/194. No live M3 demo is claimed.

Requirements: TEAM-01, TEAM-02, TEAM-03, TEAM-04.

### Work

- **Done (Slice 1, TEAM-01):** add reusable team definitions with a lead, members, validation, CRUD, persistent state, and longest-name team mentions that expand only to enabled room members.
- **Done (Slice 2, TEAM-03):** persist one task per team request with a single owner, derived status, exactly-once deterministic synthesis, restart safety, active-team deletion blocking, and a task card.
- **Done (Slice 3, TEAM-02):** parse line-start delegation directives, run queued children with linked provenance and instruction-only prompts, enforce depth/fan-out/retarget/room-target policy with prompt-free rejection and one bounded warning, and show nested parent/child executions.
- **Done (Slice 4, TEAM-04):** persist a per-task six-turn budget, charge roots and accepted children before dispatch, reject over-budget directives with one bounded warning and no model call or charged turn, preserve the budget across restart, and show usage plus an exhausted state on the task card.

### Exit gate

A team containing at least two agents completes a scripted coordinated task with exactly one synthesis, delegation remains within depth/fan-out/target policy, restart preserves task state and the remaining budget, and a forced loop stops at the six-turn budget. Demonstrated offline and in the browser UI: the forced loop ends at exactly six turns with six fake-harness prompts, one bounded warning, and no seventh prompt; the task card shows 2/6 and 6/6 states at desktop and 390 px. No live multi-node M3 demo is claimed.

## M4 — Physical machines and phone

**Status: in progress.** M4.1 (node registry in state v10 and self-service agent registration, NODE-05) is merged into `v1` at `1a75b36`, and the physical Dell is enrolled as node `dell` with a recorded authenticated handshake and a real turn. Failover acceptance across the Dell's three connector paths, MacBook enrollment, and all phone work remain open.

Requirements: NODE-02, NODE-03, NODE-04, NODE-05, MOBILE-02, MOBILE-03, SEC-02.

### Work

- Enroll the physical Dell (done) and MacBook (open) with node-specific identities, credentials, and isolated workspaces.
- Create agents on an enrolled node from the application by name, cloning only a launcher the node already approves (done; NODE-05).
- Prove traversal, symlink, and Mini-path fallback protections.
- Add application authentication/authorization before non-loopback web exposure.
- Connect Mo's physical phone through Tailscale or an equivalent private route.
- Add an installable phone shell if it improves daily use without creating a second product.
- Test background/foreground behavior, Wi-Fi/cellular transitions, queued sends, and reconnect reconciliation.

### Exit gate

From the physical phone, Mo addresses real Mini, Dell, and MacBook agents in one room, receives correct host/workspace evidence, changes networks, and resumes without duplicate messages or execution. No unauthenticated listener or second chat application is present.

## M5 — Production readiness and V1 acceptance

**Status: planned.**

Requirements: CORE-03, SEC-01, SEC-03, OPS-02, OPS-03, OPS-04, plus final verification of all P0/P1 requirements.

### Work

- Test state migrations and interrupted-execution recovery across all supported adapters.
- Demonstrate backup and restore into an isolated acceptance instance.
- Rotate/revoke credentials and safely remove nodes.
- Audit permissions, secret handling, request limits, and network egress.
- Verify no analytics, billing, reporting, or unwanted hosted-service traffic.
- Run the complete V1 release scenario from the requirements sheet.

### Exit gate

Every P0/P1 requirement is Done in the matrix, the phone-to-multi-machine release scenario passes, backup restoration succeeds, and no unknown outcome is blindly retried.

## Delivery order

```text
M0 Local foundation
  → M1 Supervision and room completion
  → M2 Real work and files
  → M3 Teams and controlled coordination
  → M4 Physical machines and phone
  → M5 Production readiness and V1 acceptance
```
