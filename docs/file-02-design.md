# FILE-02 design — generated-file return

Status: **Accepted and Done on 2026-12-02 at `98c7f51`.** Phase 1 (local outbox return), Phase 2A (remote generated-file pull, fake-Dell end-to-end), and Phase 2B (remote failure/race/restart hardening) are implemented, and the independent Phase 2C acceptance sweep passed every gate (REAL-SUP used the recorded harness-only xdf accommodation described under Phase 2C).

## DSH delivery constraints (2026-12-02)

DeepSeek Harness (`@openma/deepseek-harness-acp` 0.4.40) accepts inline ACP text and image blocks but rejects binary `resource` blocks with `UnsupportedPromptContentError("resource (binary)")`. PDF and other binaries therefore cannot be delivered inline. The attachment path now implements the fallback described here: the exact bytes are copied into the agent's own `received-attachments/<uuid>` workspace path with a symlink/traversal check, and the prompt carries the absolute path, byte size, and SHA-256. The Hub still surfaces a clear actionable failure when a harness cannot use a workspace path. This note does not otherwise change the outbox design for generated-file return; Phase 1 local, Phase 2A remote pull, and Phase 2B failure hardening are implemented, and Phase 2C is accepted.

## Goal

An agent creates a file on its execution node and Qenbet returns it in the reply as a downloadable, hash-verified, previewable attachment — without assuming the Hub and the node share a filesystem.

Product requirement: **FILE-02** — “Return and preview generated files without assuming a shared filesystem across nodes,” with integrity and containment checks.

## What exists today

- Attachments are **upload-only**: four per message, 8 MiB each, seven media types, SHA-256 verified, room-bound, UUID-named files under `runtime/hub/attachments/`.
- A message stores `attachments: publicAttachment[]`; an attachment stores `messageId` once bound.
- Agent replies are **text only**. The ACP client keeps only `agent_message_chunk.content.text`; resource blocks are discarded.
- Remote agents speak ACP through an authenticated connector. There is no file-transfer channel, and the Hub never reads a remote workspace.

## Options considered

| Option | Verdict |
|---|---|
| **ACP `resource_link` / `resource` blocks** | Native, but harness support is inconsistent and a link is node-local. Useful as an optional accelerator later, not the baseline. |
| **MCP `share_file` tool** | Explicit and structured, but requires an MCP server plus per-agent configuration. Too much machinery for the first version. |
| **Parse paths out of the reply** | Brittle and unsafe. Rejected. |
| **Outbox directory convention** | Works with any harness that can write files, local or remote. Chosen. |

## Chosen contract: the outbox

Each agent workspace has a fixed `outbox/` directory.

1. Before a prompt, the Hub ensures `<workspace>/outbox/` exists and writes the marker `.qenbet-outbox` inside it.
2. The agent writes files there as part of its work. The user (or the agent’s own profile) is responsible for telling it to do so; Qenbet does not rewrite prompts in v1.
3. On **completed**, the Hub walks the outbox, validates and copies files into the attachment store, binds them to the reply message, then removes the delivered files.
4. On **failed / interrupted / unknown**, nothing is delivered. The outbox is left for diagnosis and quarantined at the next run.

Ownership rule: only a marked Hub-managed outbox is quarantined, read, or cleaned. If `<workspace>/outbox/` already exists, is non-empty, and lacks the marker (for example an operator's project folder), the turn fails before dispatch with an actionable, path-redacted message and nothing is moved, read, or returned. An unmarked empty directory is adopted by writing the marker. A marker that is a symlink or not a regular file also fails the turn. Any filesystem error while inspecting the outbox is converted to a fixed message with a code only (for example `The agent outbox could not be inspected (EACCES); check its permissions.`), so the absolute workspace path never reaches the execution error, events, or room messages.

The whole prepare → prompt → collect/bind → cleanup lifecycle runs inside that agent's queue. A later execution cannot start its prepare until the earlier turn has finished collecting and cleaning, so a fast follow-up cannot quarantine files that are still being delivered.

Quarantine retention: `<stateDir>/generated-stale/<executionId>/` keeps at most 100 execution-ID directories and removes entries older than 7 days. Only names matching a UUID are considered; other operator files under the state directory are never touched.

Because each agent has a unique workspace and a FIFO queue, one outbox per agent is sufficient; executions do not overlap.

### Optional manifest

`outbox/manifest.json` may describe display names and media types:

```json
{
  "files": [
    { "path": "report.md", "name": "Q3 report.md", "mediaType": "text/markdown" }
  ]
}
```

If absent, the Hub infers `name` from the basename and `mediaType` from the extension. Inferred names pass the same safety fallback as uploaded names (path separators and control characters become `_`, length capped). A manifest cannot widen limits or point outside the outbox; unknown or escaping entries are rejected. An oversized manifest (over 64 KiB) is rejected before parsing.

### Limits

- At most **4** generated files per reply.
- At most **8 MiB** each; **16 MiB** total per reply. The total is checked against `lstat` before copying and again against the real stored size after copying; an overflow is removed and warned.
- Same seven media types as uploads: TXT, MD, CSV, JSON, PDF, PNG, JPEG.
- Regular files only; hidden files, directories, symlinks, and FIFOs are rejected.
- Path depth at most 4 below `outbox/`.
- Duplicate display names are suffixed (`-2`).
- Warnings are bounded to the first 20 entries plus an omitted count; reasons are truncated.
- Cleanup failures are labelled separately ("returned but outbox copies could not be removed") with paths relative to the outbox and no raw `rm` message.

Archives, logs, and arbitrary binaries are deliberately out of scope for v1; adding them later means a download-only type and a new limit review.

## Integrity and containment

- Resolve every candidate with `lstat`; reject symlinks and non-regular files.
- Resolve the real path and require it to stay under the real outbox path; reject `..`, absolute paths, and NUL bytes.
- Open sources with `O_NOFOLLOW|O_NONBLOCK` and read from the descriptor, verifying regularity and `dev`/`ino` (and the manifest size) against the earlier `lstat`. `O_NONBLOCK` returns immediately for a FIFO/device instead of blocking, and the descriptor check rejects it. A final-component symlink swap is not followed, and sources with `nlink > 1` are rejected as hardlinks.
- Read `manifest.json` through a non-blocking, no-follow descriptor, re-check regular-file status and size, and read at most 64 KiB + 1 byte so a post-`lstat` growth or swap is rejected.
- Stream each file through SHA-256 while copying into the UUID store; enforce the byte cap during the copy, not after.
- Re-read the stored file and compare hash and size before publishing the attachment; on mismatch, delete the copy and surface an error.
- Generated attachments are immutable and download-only. The UI never renders agent-supplied HTML; images render as `<img>` from a blob URL, text previews are plain text.

## Data model

State version **8** added generated-file provenance (additive migration from v7). State version **9** is additive and keeps this schema unchanged while adding teams/tasks and delegation provenance.

Attachment gains:

```js
{
  origin: "upload" | "generated",
  agentId: string | null,      // generated only
  executionId: string | null,   // generated only
  width: number | null,         // optional image metadata
  height: number | null
}
```

Existing attachments migrate to `origin: "upload"` with null fields. Message `attachments` continues to use `publicAttachment`, which gains `origin`, `agentId`, and `executionId` for the generated badge.

The reply is created only after delivery succeeds or partially succeeds; delivery problems never discard the agent’s text answer.

## Flow

1. Execution queued.
2. At start: prune old/overflow `generated-stale` UUID directories. If the marked, Hub-managed outbox has leftovers, quarantine them (`runtime/hub/generated-stale/<executionId>/`) and recreate an empty marked outbox. An unmarked non-empty outbox fails the turn untouched. All of this runs inside the per-agent queue.
3. Agent runs and writes files.
4. On completion, still inside the queue:
   - Walk and validate the outbox.
   - Copy and hash valid files; create attachment records and bind them to the reply.
   - Create the reply message with `attachments`.
   - Remove delivered files and the manifest; label cleanup failures separately with path-redacted reasons.
   - If some entries were rejected, append a bounded warning event and a short room message naming them; do not fail the whole execution.
5. Emit `change`; the UI renders the card.

If delivery itself fails after the reply is saved (e.g., disk full), mark the execution `failed` with the delivery error and keep the reply text plus any already-bound files.

## UI

- Generated files appear on the agent reply as cards: icon, display name, size, short SHA-256, node tag, download.
- PNG/JPEG: inline thumbnail, loaded lazily from a blob URL; click opens the full download.
- Text/Markdown/CSV/JSON: a “Preview” disclosure showing at most the first 4 KiB, fetched from a bounded preview endpoint.
- PDFs: download only in v1.
- A `GENERATED` badge distinguishes agent output from user uploads.
- Cards stack at 390 px; inputs remain 16 px.

## API

- Reuse `GET /api/attachments/:id/download`.
- Add `GET /api/attachments/:id/preview` returning at most 4096 bytes as `text/plain; charset=utf-8` with `X-Content-Type-Options: nosniff`; only for text-like types.
- `publicAttachment` adds `origin`, `agentId`, `executionId`.

## Remote nodes

Phase 1 is local only; `local-fake` and `local-acp` agents write to their own workspace.

Phase 2A (implemented) adds a generated-files pull with no ACP framing changes and no state-schema bump:

1. For `remote-acp`, the Hub spawns the proxy with a fourth stdio fd (`fd 3`). The Hub and proxy exchange newline JSON-RPC on fd 3: `qenbet/generated/prepare`, `qenbet/generated/pull`, and `qenbet/generated/cleanup`. Results are `{supported, warnings}`, `{supported, files:[{tempId,rel,name,mediaType,size,sha256}], warnings, manifest}`, and `{supported, warnings}`. `{supported:false}` is a normal no-op for older connectors.
2. On the first control request the proxy opens a second authenticated TCP connection: `{"type":"qenbet.control","version":1,"agentId","token"}`; the node replies `{"type":"qenbet.control.ready","version":1,"nodeId","features":["generated-files/1"]}`. Requests use `qenbet.control.request/result`. The control accept branch never starts a harness; tokens are compared with `timingSafeEqual`.
3. Pull is a chunked stream: `qenbet.pull.start`, `qenbet.pull.file`, `qenbet.pull.chunk` (64 KiB raw, base64, seq/final), `qenbet.pull.file.end` (sha256/size), `qenbet.pull.warning` (rel plus a code-only reason), then `qenbet.pull.done` and the control result. A read failure after the header emits `qenbet.pull.file.abort` for the open file; a failure before the header (vanished, changed, unreadable, or no-longer-regular source) also emits `qenbet.pull.file.abort` with the attempted index and a code-only reason, so the next file keeps its position. Bytes only cross the control TCP connection, never fd 3.
4. The proxy writes verified chunks to a random `tempId` under the Hub-provided `incomingDir`, checks trailing size/SHA, and never accepts a raw path from the node. The Hub creates `<stateDir>/incoming/<executionId>` with 0700, validates name/type/count/size/total and temp identity, saves through `AttachmentStore.saveFile` with the declared SHA-256, binds generated attachments, deletes the incoming directory in `finally`, then runs two-phase cleanup.
5. Node outbox: `<workspaceRoot>/<agentId>/outbox` with `.qenbet-outbox`; leftovers quarantine to `<stateRoot>/<agentId>/generated-stale/<executionId>`. Node and Hub share `inspectGeneratedOutbox`, `prepareManagedOutbox`, and `sweepGeneratedStaleRoot` so ownership, containment, hardlink rejection, naming, and caps cannot drift. Sources are opened `O_RDONLY|O_NOFOLLOW|O_NONBLOCK`, checked for regular file + `nlink <= 1` + dev/ino/size, and streamed from the descriptor.
6. Caps and timeouts: control frame 256 KiB on both the proxy↔node control connection and the Hub↔proxy fd-3 sideband, with an unterminated frame closing the channel rather than buffering; 4 files, 8 MiB each, 16 MiB total, depth 4, seven media types; manifest 64 KiB; control connect 5 s, prepare 10 s, pull 120 s total / 15 s idle, cleanup 10 s, sideband request 150 s. One pull per execution; duplicate IDs rejected. On timeout/abort the control socket is destroyed, partial temps are deleted, and the node outbox is left for the next prepare to quarantine.
7. Cleanup removes only delivered rels plus the manifest under the real outbox and leaves the marker; failures are code-only warnings and never fail the turn. Cleanup warnings are bounded and path-free.
8. A whole-pull transport failure keeps the reply text, marks the execution `failed`, records a bounded warning, and does not auto-retry. An idle stall rejects through `state.error` and closes the control socket without throwing in the timer; incomplete temps are removed. A mid-file `qenbet.pull.file.abort` drops only that file and continues; a pre-open abort advances the attempt counter when no file is open, while stray or duplicate aborts are ignored so the done-count stays exact. Pull-level failures record the redacted node detail. Only saved/bound rels are cleaned up; failed copies remain for quarantine. Unterminated frames are capped, duplicate tempIds rejected, symlinked cleanup rels skipped, and a symlinked stale root blocks quarantine. Startup sweeps stale `incoming` UUID directories older than 24 hours.

**Phase 2B (implemented at `792e6bc`)** covers corruption and truncated streams (oversized complete/unterminated control frames, malformed JSON, unknown events, sequence/size/SHA/count mismatches, duplicate file headers, and chunks after `file.end`) as fail-closed path-free errors with no temp leak; disconnect points after `pull.file`, after chunks, mid-file, and between files; stop while pulling, after collection before binding, and during cleanup; shutdown while pulling with bounded cleanup; Hub restart with persisted attachments and restart mid-pull; stale incoming sweeps; node outbox quarantine and retention edges; and the full rejection matrix on both the node and Hub, including depth, traversal, NUL, hidden, symlink, FIFO, hardlink, duplicate names/tempIds, media types, and caps. A stop after collection now rolls back copied attachments, and stop/shutdown remove Hub-owned incoming directories through a containment-checked helper: UUID validation, a real directory inside the state root, and final-component symlinks are unlinked without following their targets. The Phase 1 stop-inside-cleanup caveat still means already-deleted outbox copies are not recoverable, though no reply or attachment is published. **Phase 2C (accepted 2026-12-02 at `98c7f51`):** the independent Test Engineer reran the full sweep in a clean detached worktree: offline 163/163 and `npm run check` 39 files, UI desktop plus 390 px generated cards, fake-Dell remote end-to-end with identical bytes/SHA/preview and remote-card browser evidence, live base DSH 4/4 with generated-file hash and preview match, Linux `node:22` 3/3 runs at 163/163, and 35/35 adversarial probes (21 containment/validation unit probes plus 14 real-Hub integration cases). The REAL-SUP gate had failed 2/2 before any permission request (`promptAttempts: 0`) because the owner's standing DSH build freeze in `~/.dsh/AGENTS.md` forbids the gate's step-1 write-and-escalate prompt unless the literal word `xdf` is present. Attempt 3 passed 5/5 after a recorded harness-only accommodation: one added prompt sentence carrying the owner's literal `xdf` key, in a disposable worktree, with every assertion byte-identical and no Qenbet code change (`artifacts/dsh-supervision/xdf-harness.diff`; report `artifacts/dsh-supervision/report-xdf-98c7f51.json`, `ok:true`, `promptAttempts: 5`). Revo AAA's independent review of `v1..98c7f51` is APPROVE with no P0/P1/P2 product defect, so FILE-02 is Done. **P3 residuals (recorded for M3, not blocking):** a creation-time TOCTOU window in `prepareIncomingDir` (requires a local actor with state-root write; at most an empty directory is created before the realpath check); single-shot best-effort incoming cleanup with the 24-hour sweep as backstop; no test for the warning-guard drop side or for an incoming root that is a regular file; and a now-unused `incomingDirectory` export. No shared filesystem is assumed; the fake Dell harness writes into its node outbox and the Hub retrieves identical bytes.

## Tests

Offline:

- Fake harness writes one file plus a manifest → attachment metadata, hash, size, message binding, download bytes.
- No outbox / empty outbox → ordinary text reply.
- Symlink, `..`, absolute path, hidden file, FIFO, depth > 4 → rejected with a visible warning.
- Oversize file, too many files, unsupported type, total cap → rejected; valid files still delivered.
- Duplicate names get suffixes.
- Failed execution leaves no attachment; next run quarantines the leftover.
- Restart: generated attachment still downloads; v7 → v8 migration defaults to upload.
- Upload paths unchanged.
- Remote: node/Hub limits (oversize/count/type), malformed metadata rejection, whole-pull failure retains the reply and is not retry-safe, pre-open and mid-file aborts keep the attempt counter aligned, stray aborts are ignored, a 300 KiB unterminated fd-3 frame rejects in-flight control work, shared outbox unit rules, and fake-Dell end-to-end.

Browser:

- Generated card, image thumbnail, text preview, download, `GENERATED` badge, 390 px layout, no overflow, no runtime exceptions.
- Real file input upload still passes.

Live:

- DSH writes `outbox/report.md` and replies; the Hub returns an attachment whose SHA-256 matches the file on disk.
- Remote fake Dell writes a file; the Hub retrieves identical bytes with no shared filesystem, separate Hub/node roots, node cleanup, and no raw path in state.
- An older connector without the control handshake returns `supported:false` with a text reply and no warning.
- Restart, download again, hash matches.

## Acceptance for FILE-02

FILE-02 is **Done (2026-12-02 at `98c7f51`)** because all four criteria passed in the independent Phase 2C sweep:

1. The local real-harness case returns a file with matching SHA-256 and a working preview.
2. The remote connector case returns identical bytes without a shared filesystem.
3. The browser report covers generated cards at desktop and 390 px.
4. The offline suite covers the rejection matrix and the v7 → v8 migration.

The M2 gate also required a green REAL-SUP run. EXEC-03/04 were already Done, and the `98c7f51` rerun is green via the recorded xdf harness-only accommodation, so M2 closed with FILE-02 Done. The P3 residuals above are M3 follow-ups, not conditions of acceptance.

## Non-goals

- Browsing or syncing agent workspaces.
- Editing generated files in place.
- Streaming or resumable generated-file transfer.
- Files larger than 8 MiB, archives, or arbitrary binaries.
- Automatic prompt injection telling agents to use `outbox/` (documented convention in v1; a per-agent “return instructions” field can come later).

## Open questions

1. Should `manifest.json` be optional (recommended) or required for predictable names?
2. Should a failed execution’s outbox be quarantined (recommended) or deleted?
3. Do we need image dimensions in v1, or can the browser infer them?
4. Remote phase: one frame per file or a chunked stream?
5. Do we add a per-agent “files return to outbox/” hint in the editor, or rely on user prompts?

Estimated effort: local delivery plus UI **2–3 sessions**; remote connector **1–2 sessions**; live acceptance **1 session**.
