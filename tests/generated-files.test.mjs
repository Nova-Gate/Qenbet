import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AttachmentStore } from "../server/attachments.mjs";
import { collectGeneratedFiles } from "../server/generated-files.mjs";
import { Hub } from "../server/hub.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverScript = resolve(root, "server/server.mjs");
const fakeHarness = resolve(root, "connectors/remote-acp/fake-harness.mjs");
const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const delay = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

function waitForEvent(child, type, stderr) {
  return withTimeout(new Promise((resolveEvent, reject) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === type) {
          child.stdout.off("data", onData);
          resolveEvent(event);
          return;
        }
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code) => reject(new Error(`Process exited with ${code}: ${stderr()}`)));
  }), 5_000, `${type} startup timed out: ${stderr()}`);
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await withTimeout(exited, 5_000, "Process shutdown timed out");
}

async function startApp(directory) {
  const child = spawn(process.execPath, [
    serverScript,
    "--host", "127.0.0.1",
    "--port", "0",
    "--state", join(directory, "hub-state.json"),
    "--agents", join(directory, "agents.json"),
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const ready = await waitForEvent(child, "qenbet.ready", () => stderr);
  return { child, base: new URL(ready.url) };
}

async function request(app, path, options) {
  const response = await fetch(new URL(path, app.base), options);
  const value = await response.json();
  assert.ok(response.ok, `${path} returned ${response.status}: ${JSON.stringify(value)}`);
  return value;
}

const jsonOptions = (method, value) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(value),
});

const post = (app, value) => request(app, "/api/messages", jsonOptions("POST", { roomId: "army", ...value }));

async function waitForExecution(app, executionId, expected = "completed", timeout = 30_000) {
  const statuses = Array.isArray(expected) ? expected : [expected];
  return withTimeout((async () => {
    for (;;) {
      const state = await request(app, "/api/state");
      const execution = state.executions.find((candidate) => candidate.id === executionId);
      if (statuses.includes(execution.status)) return { execution, state };
      if (["completed", "failed", "interrupted", "unknown"].includes(execution.status)) {
        throw new Error(`Execution reached ${execution.status}: ${execution.error}`);
      }
      await delay(40);
    }
  })(), timeout, `Execution ${executionId} did not reach ${statuses.join("/")}`);
}

const replyOf = (state, execution) => state.messages.find((message) => message.id === execution.resultMessageId);
const warningMessage = (state) => state.messages.find((message) => message.authorType === "system" && /Generated files not returned/.test(message.text));

const HARNESS = [
  'import { execFileSync } from "node:child_process";',
  'import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";',  'import { dirname, join } from "node:path";',
  'import { createInterface } from "node:readline";',
  "const specPath = process.argv[2];",
  'const outbox = join(process.cwd(), "outbox");',
  'const within = (path) => join(outbox, path);',
  'const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\\n`);',
  'createInterface({ input: process.stdin }).on("line", (line) => {',
  "  const message = JSON.parse(line);",
  '  if (message.method === "initialize") write({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });',
  '  else if (message.method === "session/new") write({ id: message.id, result: { sessionId: "generated-session" } });',
  '  else if (message.method === "session/load") write({ id: message.id, result: {} });',
  '  else if (message.method === "session/prompt") {',
  '    const spec = JSON.parse(readFileSync(specPath, "utf8"));',
  "    mkdirSync(outbox, { recursive: true });",
  "    for (const file of spec.files ?? []) {",
  "      const full = within(file.path);",
  "      mkdirSync(dirname(full), { recursive: true });",
  '      writeFileSync(full, file.size ? Buffer.alloc(file.size, 65) : file.content ?? "");',
  "    }",
  "    for (const link of spec.symlinks ?? []) {",
  "      const full = within(link.path);",
  "      mkdirSync(dirname(full), { recursive: true });",
  "      symlinkSync(link.target, full);",
  "    }",
  "    for (const directory of spec.directories ?? []) mkdirSync(within(directory), { recursive: true });",
  '    for (const fifo of spec.fifos ?? []) execFileSync("mkfifo", [within(fifo)]);',
  '    if (spec.manifest) writeFileSync(within("manifest.json"), JSON.stringify(spec.manifest));',
  "    if (spec.fail) process.exit(1);",
  '    write({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: spec.reply ?? "generated done" } } } });',
  '    write({ id: message.id, result: { stopReason: "end_turn" } });',
  "  }",
  "});",
].join("\n") + "\n";

const RACE_HARNESS = [
  'import { mkdirSync, writeFileSync } from "node:fs";',
  'import { join } from "node:path";',
  'import { createInterface } from "node:readline";',
  'const outbox = join(process.cwd(), "outbox");',
  'const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\\n`);',
  'createInterface({ input: process.stdin }).on("line", (line) => {',
  "  const message = JSON.parse(line);",
  '  if (message.method === "initialize") write({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });',
  '  else if (message.method === "session/new") write({ id: message.id, result: { sessionId: "race-session" } });',
  '  else if (message.method === "session/load") write({ id: message.id, result: {} });',
  '  else if (message.method === "session/prompt") {',
  '    const prompt = JSON.stringify(message.params.prompt ?? "");',
  "    if (prompt.includes('write-large')) {",
  "      mkdirSync(outbox, { recursive: true });",
  "      for (const name of ['large-1.txt', 'large-2.txt']) writeFileSync(join(outbox, name), Buffer.alloc(7 * 1024 * 1024, 65));",
  "      const start = Date.now();",
  "      while (Date.now() - start < 300) {}",
  "    }",
  '    write({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: prompt.includes("write-large") ? "race-A" : "race-B" } } } });',
  '    write({ id: message.id, result: { stopReason: "end_turn" } });',
  "  }",
  "});",
].join("\n") + "\n";

async function setupGenerated(t, spec, agent = {}, harness = HARNESS) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-"));
  const workspace = join(directory, "workspace");
  const specPath = join(directory, "spec.json");
  const harnessPath = join(directory, "generated-harness.mjs");
  await writeFile(harnessPath, harness, { mode: 0o755 });
  await writeFile(specPath, JSON.stringify(spec));
  const definition = {
    id: "gen-acp",
    name: "Generated ACP",
    nodeId: "mac-mini",
    transport: "local-acp",
    command: process.execPath,
    args: [harnessPath, specPath],
    env: {},
    centralWorkspace: workspace,
    color: "yellow",
    enabled: true,
    ...agent,
  };
  await writeFile(join(directory, "agents.json"), JSON.stringify([definition]));
  const app = await startApp(directory);
  t.after(async () => { await stopProcess(app.child); await rm(directory, { recursive: true, force: true }); });
  return { app, directory, workspace, specPath, definition };
}

async function exists(path) {
  return lstat(path).then(() => true).catch(() => false);
}

test("a local outbox file becomes a hash-verified generated attachment with preview", { timeout: 30_000 }, async (t) => {
  const content = "# Report\n\nHello generated.\n";
  const { app, directory, workspace } = await setupGenerated(t, {
    files: [{ path: "report.md", content }],
    manifest: { files: [{ path: "report.md", name: "Report.md", mediaType: "text/markdown" }] },
    reply: "generated done",
  });
  const posted = await post(app, { text: "@Generated ACP write it", clientMessageId: "generated-1" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const message = replyOf(state, execution);
  assert.equal(message.text, "generated done");
  assert.equal(message.attachments.length, 1);
  const attachment = message.attachments[0];
  assert.equal(attachment.origin, "generated");
  assert.equal(attachment.agentId, "gen-acp");
  assert.equal(attachment.executionId, execution.id);
  assert.equal(attachment.messageId, message.id);
  assert.equal(attachment.name, "Report.md");
  assert.equal(attachment.mediaType, "text/markdown");
  assert.equal(attachment.size, Buffer.byteLength(content));
  assert.equal(attachment.sha256, sha256(content));
  const download = await fetch(new URL(`/api/attachments/${attachment.id}/content`, app.base));
  assert.equal(download.status, 200);
  assert.equal(await download.text(), content);
  const preview = await fetch(new URL(`/api/attachments/${attachment.id}/preview`, app.base));
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(preview.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await preview.text(), content);
  const stored = state.attachments.find((candidate) => candidate.id === attachment.id);
  assert.equal(stored.origin, "generated");
  const persisted = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
  assert.equal(persisted.version, 10);
  assert.equal(persisted.attachments.find((candidate) => candidate.id === attachment.id).origin, "generated");
  assert.equal(await exists(join(workspace, "outbox", "report.md")), false);
  assert.equal(await exists(join(workspace, "outbox", "manifest.json")), false);
});

test("an empty outbox leaves an ordinary text reply", { timeout: 20_000 }, async (t) => {
  const { app } = await setupGenerated(t, { files: [], reply: "plain reply" });
  const posted = await post(app, { text: "@Generated ACP nothing", clientMessageId: "generated-empty" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const message = replyOf(state, execution);
  assert.equal(message.text, "plain reply");
  assert.equal(message.attachments, undefined);
});

test("invalid outbox entries are warned and valid files still deliver", { timeout: 30_000 }, async (t) => {
  const { app, workspace } = await setupGenerated(t, {
    files: [
      { path: "good.md", content: "# Good\n" },
      { path: "sub/nested.txt", content: "nested\n" },
      { path: ".hidden.md", content: "hidden\n" },
      { path: "unsupported.bin", content: "bin\n" },
      { path: "deep/a/b/c/d/e.md", content: "deep\n" },
    ],
    symlinks: [{ path: "link.md", target: "/etc/hosts" }],
    fifos: ["pipe.md"],
    directories: ["empty-dir"],
    manifest: {
      files: [
        { path: "../escape.md", name: "escape" },
        { path: "/etc/hosts", name: "absolute" },
        { path: "good.md", name: "Good file.md", mediaType: "text/markdown" },
      ],
    },
    reply: "warned",
  });
  const posted = await post(app, { text: "@Generated ACP warn", clientMessageId: "generated-warn" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const message = replyOf(state, execution);
  assert.equal(message.text, "warned");
  assert.deepEqual(message.attachments.map((attachment) => attachment.name).sort(), ["Good file.md", "nested.txt"]);
  const warning = execution.events.find((event) => event.kind === "warning");
  assert.ok(warning, "a warning event must be recorded");
  const warningText = warning.entries.join("\n");
  for (const expected of ["link.md", "pipe.md", ".hidden.md", "unsupported.bin", "depth", "escape.md", "/etc/hosts"]) {
    assert.ok(warningText.includes(expected), `warning omits ${expected}: ${warningText}`);
  }
  const system = warningMessage(state);
  assert.ok(system, "a room warning message must be recorded");
  assert.match(system.text, /link\.md/);
  assert.equal(await exists(join(workspace, "outbox", ".hidden.md")), true);
  assert.equal(await exists(join(workspace, "outbox", "unsupported.bin")), true);
  assert.equal(await exists(join(workspace, "outbox", "link.md")), true);
  assert.equal(await exists(join(workspace, "outbox", "pipe.md")), true);
  assert.equal(await exists(join(workspace, "outbox", "good.md")), false);
  assert.equal(await exists(join(workspace, "outbox", "sub", "nested.txt")), false);
});

test("oversize and too-many files are rejected while valid files deliver", { timeout: 30_000 }, async (t) => {
  const files = [{ path: "aaa-huge.txt", size: 8 * 1024 * 1024 + 1 }];
  for (let index = 0; index < 7; index += 1) files.push({ path: `file-${index}.txt`, content: `f${index}\n` });
  const { app } = await setupGenerated(t, { files, reply: "limits" });
  const posted = await post(app, { text: "@Generated ACP limits", clientMessageId: "generated-limits" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const message = replyOf(state, execution);
  assert.equal(message.attachments.length, 4);
  const warning = state.messages.find((candidate) => candidate.authorType === "system" && /Generated files not returned/.test(candidate.text));
  assert.ok(warning);
  assert.match(warning.text, /exceeds 8 MiB/);
  assert.match(warning.text, /more than 4 generated files/);
});

test("the total generated size cap rejects the overflowing file", { timeout: 30_000 }, async (t) => {
  const six = 6 * 1024 * 1024;
  const { app } = await setupGenerated(t, {
    files: [
      { path: "a-big.txt", size: six },
      { path: "b-big.txt", size: six },
      { path: "c-big.txt", size: six },
      { path: "d-small.txt", content: "x" },
    ],
    reply: "total",
  });
  const posted = await post(app, { text: "@Generated ACP total", clientMessageId: "generated-total" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const message = replyOf(state, execution);
  assert.equal(message.attachments.length, 3);
  const warning = state.messages.find((candidate) => candidate.authorType === "system" && /Generated files not returned/.test(candidate.text));
  assert.ok(warning);
  assert.match(warning.text, /total exceeds 16 MiB/);
});

test("duplicate generated display names are suffixed", { timeout: 20_000 }, async (t) => {
  const { app } = await setupGenerated(t, {
    files: [{ path: "a.md", content: "a\n" }, { path: "b.md", content: "b\n" }],
    manifest: { files: [{ path: "a.md", name: "report.md" }, { path: "b.md", name: "report.md" }] },
    reply: "duplicates",
  });
  const posted = await post(app, { text: "@Generated ACP duplicates", clientMessageId: "generated-duplicates" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const message = replyOf(state, execution);
  assert.deepEqual(message.attachments.map((attachment) => attachment.name).sort(), ["report-2.md", "report.md"]);
});

test("a cleanup failure is labeled separately and never exposes the workspace path", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-cleanup-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  const outbox = join(workspace, "outbox");
  await mkdir(outbox, { recursive: true });
  // rm without recursive fails on a directory even as root, forcing the
  // cleanup branch deterministically on macOS and in the Linux container.
  const blocked = join(outbox, "blocked.md");
  await mkdir(blocked);
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  hub.state = { messages: [] };
  const execution = { events: [] };
  const agent = { id: "gen-acp", nodeId: "mac-mini", transport: "local-acp", centralWorkspace: workspace };
  await hub.removeGeneratedSources({ delivered: [{ path: blocked, rel: "blocked.md" }], manifestPath: null, outbox }, agent, execution, { roomId: "army" });
  const warning = execution.events.find((event) => event.kind === "warning");
  assert.ok(warning, "a cleanup warning event must be recorded");
  assert.equal(warning.title, "Generated file cleanup failed");
  const warningText = warning.entries.join("\n");
  assert.match(warningText, /blocked\.md/);
  assert.match(warningText, /cleanup failed/);
  assert.doesNotMatch(warningText, /not returned/i);
  const system = hub.state.messages.find((message) => message.authorType === "system" && /cleanup failed/.test(message.text));
  assert.ok(system, "a room cleanup message must be recorded");
  assert.match(system.text, /returned but their outbox copies could not be removed/);
  const surface = JSON.stringify({ events: execution.events, messages: hub.state.messages });
  assert.equal(surface.includes(workspace), false, "the workspace path must not appear in events or messages");
});

test("an unmanaged non-empty outbox fails without moving or returning operator files", { timeout: 30_000 }, async (t) => {
  const { app, directory, workspace } = await setupGenerated(t, { files: [], reply: "unused" });
  await mkdir(join(workspace, "outbox"), { recursive: true });
  await writeFile(join(workspace, "outbox", "operator-notes.md"), "keep me\n");
  const posted = await post(app, { text: "@Generated ACP unmanaged", clientMessageId: "generated-unmanaged" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, ["failed", "unknown", "interrupted"]);
  assert.equal(execution.status, "failed");
  const reply = replyOf(state, execution);
  assert.equal(reply.attachments, undefined);
  assert.match(reply.text, /not managed by Qenbet/);
  assert.equal(await exists(join(workspace, "outbox", "operator-notes.md")), true);
  assert.equal(await exists(join(workspace, "outbox", ".qenbet-outbox")), false);
  assert.equal(await exists(join(directory, "generated-stale", posted.executions[0].id)), false);
  const surface = JSON.stringify({ messages: state.messages, executions: state.executions });
  assert.equal(surface.includes(workspace), false, "the workspace path must not appear in messages or executions");
});

test("an oversized manifest is rejected before parsing and valid files still deliver", { timeout: 30_000 }, async (t) => {
  const { app } = await setupGenerated(t, {
    files: [{ path: "good.md", content: "# Good\n" }],
    manifest: { files: [{ path: "good.md", name: "Manifest name.md" }], padding: "x".repeat(70 * 1024) },
    reply: "manifest cap",
  });
  const posted = await post(app, { text: "@Generated ACP manifest cap", clientMessageId: "generated-manifest-cap" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const message = replyOf(state, execution);
  assert.deepEqual(message.attachments.map((attachment) => attachment.name), ["good.md"]);
  const warning = state.messages.find((candidate) => candidate.authorType === "system" && /Generated files not returned/.test(candidate.text));
  assert.ok(warning);
  assert.match(warning.text, /manifest exceeds 64 KiB/);
});

test("inferred display names are sanitized while duplicate suffixing still applies", { timeout: 30_000 }, async (t) => {
  const { app } = await setupGenerated(t, {
    files: [
      { path: "a\\b.txt", content: "backslash\n" },
      { path: "a\u0001b.txt", content: "control\n" },
    ],
    reply: "names",
  });
  const posted = await post(app, { text: "@Generated ACP names", clientMessageId: "generated-names" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const message = replyOf(state, execution);
  assert.equal(message.attachments.length, 2);
  assert.deepEqual(message.attachments.map((attachment) => attachment.name).sort(), ["a_b-2.txt", "a_b.txt"]);
});

test("many rejected entries produce bounded warnings and a bounded room message", { timeout: 30_000 }, async (t) => {
  const files = [];
  for (let index = 0; index < 80; index += 1) files.push({ path: `.hidden-${String(index).padStart(2, "0")}.md`, content: "x\n" });
  const { app } = await setupGenerated(t, { files, reply: "bounded" });
  const posted = await post(app, { text: "@Generated ACP bounded", clientMessageId: "generated-bounded" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const warning = execution.events.find((event) => event.kind === "warning");
  assert.ok(warning);
  assert.ok(warning.entries.length <= 21, `warning entries must be bounded: ${warning.entries.length}`);
  assert.match(warning.entries.at(-1), /more warnings omitted/);
  const system = state.messages.find((candidate) => candidate.authorType === "system" && /Generated files not returned/.test(candidate.text));
  assert.ok(system);
  assert.ok(system.text.length < 2_000, `room message must be bounded: ${system.text.length}`);
  assert.ok(system.text.includes("more warnings omitted"));
  assert.equal(system.text.includes(".hidden-79.md"), false);
});

test("a managed outbox inspection failure is actionable and path-free", { timeout: 30_000 }, async (t) => {
  const rootUser = typeof process.getuid === "function" && process.getuid() === 0;
  const longWorkspace = join(tmpdir(), `qenbet-long-${"x".repeat(300)}`);
  const { app, workspace } = await setupGenerated(
    t,
    { files: [{ path: "keep.md", content: "keep\n" }], reply: "unused" },
    rootUser ? { centralWorkspace: longWorkspace } : {},
  );
  const target = rootUser ? longWorkspace : workspace;
  if (!rootUser) {
    const first = await post(app, { text: "@Generated ACP first", clientMessageId: "generated-prepare-first" });
    await waitForExecution(app, first.executions[0].id, "completed");
    await chmod(join(workspace, "outbox"), 0o000);
  }
  try {
    const posted = await post(app, { text: "@Generated ACP second", clientMessageId: "generated-prepare-second" });
    const { execution, state } = await waitForExecution(app, posted.executions[0].id, ["failed", "unknown", "interrupted"]);
    assert.equal(execution.status, "failed");
    assert.match(execution.error, /could not be inspected \((EACCES|ENAMETOOLONG)\)/);
    assert.equal(execution.error.includes(target), false, "the execution error must not contain the workspace path");
    const reply = replyOf(state, execution);
    assert.equal(reply.text.includes(target), false, "the room reply must not contain the workspace path");
    assert.equal(JSON.stringify(execution.events ?? []).includes(target), false);
    assert.equal(JSON.stringify(state.messages).includes(target), false);
  } finally {
    if (!rootUser) await chmod(join(workspace, "outbox"), 0o700).catch(() => {});
  }
});

test("the outbox lifecycle is serialized so a later turn cannot move earlier files", { timeout: 40_000 }, async (t) => {
  const { app, directory, workspace } = await setupGenerated(t, {}, {}, RACE_HARNESS);
  const first = await post(app, { text: "@Generated ACP write-large A", clientMessageId: "generated-race-a" });
  const second = await post(app, { text: "@Generated ACP no-files B", clientMessageId: "generated-race-b" });
  const firstDone = await waitForExecution(app, first.executions[0].id, "completed", 40_000);
  const secondDone = await waitForExecution(app, second.executions[0].id, "completed", 40_000);
  const firstReply = replyOf(firstDone.state, firstDone.execution);
  const secondReply = replyOf(secondDone.state, secondDone.execution);
  assert.equal(firstReply.text, "race-A");
  assert.equal(secondReply.text, "race-B");
  assert.equal(firstReply.attachments.length, 2);
  assert.deepEqual(firstReply.attachments.map((attachment) => attachment.name).sort(), ["large-1.txt", "large-2.txt"]);
  for (const attachment of firstReply.attachments) assert.equal(attachment.size, 7 * 1024 * 1024);
  assert.equal(secondReply.attachments, undefined);
  assert.equal(await exists(join(directory, "generated-stale", second.executions[0].id)), false, "B must not quarantine A's files");
  assert.equal(await exists(join(workspace, "outbox", "large-1.txt")), false);
  assert.equal(await exists(join(workspace, "outbox", "large-2.txt")), false);
  assert.equal(await exists(join(workspace, "outbox", ".qenbet-outbox")), true);
});

test("generated-stale retention removes only old Qenbet directories", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-gc-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const staleRoot = join(directory, "generated-stale");
  const oldId = randomUUID();
  const freshId = randomUUID();
  const operator = "operator-project";
  for (const name of [oldId, freshId, operator]) {
    await mkdir(join(staleRoot, name), { recursive: true });
    await writeFile(join(staleRoot, name, "file.txt"), name);
  }
  const old = new Date(Date.now() - 10_000);
  await utimes(join(staleRoot, oldId), old, old);
  await utimes(join(staleRoot, operator), old, old);
  await hub.sweepGeneratedStale({ retentionMs: 5_000 });
  assert.equal(await exists(join(staleRoot, oldId)), false);
  assert.equal(await exists(join(staleRoot, freshId)), true);
  assert.equal(await exists(join(staleRoot, operator, "file.txt")), true, "non-Qenbet directories must never be touched");
  const ordered = [randomUUID(), randomUUID(), randomUUID()];
  for (const [index, id] of ordered.entries()) {
    await mkdir(join(staleRoot, id));
    const at = new Date(Date.now() - (30 - index * 10) * 1_000);
    await utimes(join(staleRoot, id), at, at);
  }
  await hub.sweepGeneratedStale({ retentionMs: 10_000_000, maxEntries: 3 });
  assert.equal(await exists(join(staleRoot, ordered[0])), false, "the oldest excess directory is removed");
  assert.equal(await exists(join(staleRoot, ordered[1])), true);
  assert.equal(await exists(join(staleRoot, ordered[2])), true);
});

test("a source swapped to a FIFO is rejected without blocking", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-fifo-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const store = new AttachmentStore(join(directory, "store"));
  await store.init();
  const source = join(directory, "swap.txt");
  await writeFile(source, "regular\n");
  const info = await lstat(source);
  await rm(source);
  execFileSync("mkfifo", [source]);
  await withTimeout(
    assert.rejects(
      store.saveFile({ name: "swap.txt", mediaType: "text/plain", sourcePath: source, expected: { dev: info.dev, ino: info.ino } }),
      (error) => error.status === 409 && /not a regular file/.test(error.message),
    ),
    3_000,
    "opening a FIFO source blocked the collector",
  );
});

test("collect errors redact the real workspace behind a symlink", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-symlink-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const real = join(directory, "real-workspace");
  const link = join(directory, "link-workspace");
  await mkdir(real, { recursive: true });
  await symlink(real, link);
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const execution = { id: "exec-symlink", status: "running", agentId: "agent-symlink", originId: "origin-symlink", roomId: "army", events: [], history: [], updatedAt: new Date().toISOString() };
  const origin = { id: "origin-symlink", roomId: "army" };
  const agent = { id: "agent-symlink", name: "Symlink Agent", nodeId: "mac-mini", transport: "local-acp", centralWorkspace: link };
  hub.state = { messages: [], attachments: [], executions: [execution] };
  hub.collectGeneratedReply = async () => {
    throw Object.assign(new Error(`EACCES: permission denied, readdir '${real}/outbox'`), { code: "EACCES" });
  };
  await hub.settleGeneratedReply(execution, origin, agent, { answer: "kept text" });
  assert.equal(execution.status, "failed");
  assert.match(execution.error, /Generated-file collection failed \(EACCES\)/);
  const reply = hub.state.messages.find((message) => message.authorType === "agent");
  assert.equal(reply.text, "kept text");
  const surface = JSON.stringify({ error: execution.error, messages: hub.state.messages, events: execution.events });
  assert.equal(surface.includes(real), false, "the real workspace path must not appear");
  assert.equal(surface.includes(link), false, "the configured workspace path must not appear");
});

test("a stop during post-bind cleanup publishes no reply or attachment", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-stop-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const storeRoot = join(directory, "attachments");
  await mkdir(storeRoot, { recursive: true });
  const attachment = {
    id: randomUUID(),
    roomId: "army",
    name: "late.md",
    mediaType: "text/markdown",
    size: 5,
    sha256: sha256(Buffer.from("late\n")),
    createdAt: new Date().toISOString(),
    messageId: null,
    origin: "generated",
    agentId: "agent-stop",
    executionId: "exec-stop",
    width: null,
    height: null,
  };
  await writeFile(join(storeRoot, attachment.id), "late\n");
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const execution = { id: "exec-stop", status: "running", agentId: "agent-stop", originId: "origin-stop", roomId: "army", events: [], history: [], updatedAt: new Date().toISOString() };
  const origin = { id: "origin-stop", roomId: "army" };
  const agent = { id: "agent-stop", name: "Stop Agent", nodeId: "mac-mini", transport: "local-acp", centralWorkspace: join(directory, "workspace") };
  hub.state = { messages: [], attachments: [], executions: [execution] };
  hub.collectGeneratedReply = async () => ({ attachments: [attachment], warnings: [], error: null, delivered: [], manifestPath: null, outbox: null });
  let releaseCleanup;
  let markStarted;
  const started = new Promise((resolveStarted) => { markStarted = resolveStarted; });
  const gate = new Promise((resolveGate) => { releaseCleanup = resolveGate; });
  hub.removeGeneratedSources = async () => { markStarted(); await gate; };
  const settling = hub.settleGeneratedReply(execution, origin, agent, { answer: "late answer" });
  await started;
  execution.status = "interrupted";
  releaseCleanup();
  await settling;
  assert.equal(execution.status, "interrupted");
  assert.equal(hub.state.messages.some((message) => message.authorType === "agent"), false);
  assert.equal(hub.state.attachments.length, 0);
  assert.equal(await exists(join(storeRoot, attachment.id)), false, "the copied attachment is removed on stop");
});

test("a symlinked generated-stale root is never pruned", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-stale-link-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const outside = join(directory, "outside");
  const victim = join(outside, randomUUID());
  await mkdir(victim, { recursive: true });
  await writeFile(join(victim, "keep.txt"), "keep\n");
  await symlink(outside, join(directory, "generated-stale"));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  await hub.sweepGeneratedStale({ retentionMs: 0, now: Date.now() + 60_000 });
  assert.equal(await exists(join(victim, "keep.txt")), true, "files outside the state tree must be untouched");
});

test("a failed execution delivers nothing and the next run quarantines the outbox", { timeout: 30_000 }, async (t) => {
  const { app, directory, workspace, specPath } = await setupGenerated(t, {
    files: [{ path: "stale.md", content: "stale\n" }],
    fail: true,
  });
  const first = await post(app, { text: "@Generated ACP fail", clientMessageId: "generated-fail" });
  const firstExecution = await waitForExecution(app, first.executions[0].id, ["unknown", "failed", "interrupted"]);
  assert.notEqual(firstExecution.execution.status, "completed");
  assert.equal(await exists(join(workspace, "outbox", "stale.md")), true);
  assert.equal(await exists(join(workspace, "outbox", ".qenbet-outbox")), true, "the outbox is marked as Hub-managed");
  await writeFile(specPath, JSON.stringify({ files: [], reply: "clean" }));
  const second = await post(app, { text: "@Generated ACP clean", clientMessageId: "generated-clean" });
  const secondExecution = await waitForExecution(app, second.executions[0].id, "completed");
  const message = replyOf(secondExecution.state, secondExecution.execution);
  assert.equal(message.text, "clean");
  assert.equal(message.attachments, undefined);
  assert.equal(await exists(join(workspace, "outbox", "stale.md")), false);
  assert.equal(await exists(join(workspace, "outbox", ".qenbet-outbox")), true, "the recreated outbox stays Hub-managed");
  assert.equal(await exists(join(directory, "generated-stale", second.executions[0].id, "stale.md")), true);
});

test("a generated attachment remains downloadable after restart", { timeout: 30_000 }, async (t) => {
  const content = "# Persisted report\n";
  const { app, directory } = await setupGenerated(t, {
    files: [{ path: "report.md", content }],
    reply: "persisted",
  });
  const posted = await post(app, { text: "@Generated ACP persist", clientMessageId: "generated-persist" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const attachmentId = replyOf(state, execution).attachments[0].id;
  await stopProcess(app.child);
  const restarted = await startApp(directory);
  try {
    const response = await fetch(new URL(`/api/attachments/${attachmentId}/content`, restarted.base));
    assert.equal(response.status, 200);
    assert.equal(await response.text(), content);
    const preview = await fetch(new URL(`/api/attachments/${attachmentId}/preview`, restarted.base));
    assert.equal(preview.status, 200);
    assert.equal(await preview.text(), content);
  } finally {
    await stopProcess(restarted.child);
  }
});

test("a version 7 state migrates attachments to upload origin", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-v7-generated-"));
  const attachmentId = randomUUID();
  const messageId = randomUUID();
  const createdAt = new Date().toISOString();
  const sha = sha256(Buffer.from("legacy\n"));
  const statePath = join(directory, "hub-state.json");
  const agent = { id: "mini", name: "Mini", nodeId: "mac-mini", transport: "local-fake", workspace: join(directory, "workspace"), state: join(directory, "state"), centralWorkspace: join(directory, "central"), color: "yellow", enabled: true };
  await writeFile(statePath, `${JSON.stringify({
    version: 7,
    rooms: [{ id: "army", name: "Army", purpose: "All agents", global: true, agentIds: [] }],
    agentDefinitions: [agent],
    agents: [{ id: "mini", sessionId: null, health: { status: "unknown", checkedAt: null, error: null } }],
    messages: [{
      id: messageId,
      roomId: "army",
      authorId: "mo",
      authorType: "user",
      authorName: "Mo",
      text: "legacy attachment",
      createdAt,
      attachments: [{ id: attachmentId, roomId: "army", name: "legacy.txt", mediaType: "text/plain", size: 7, sha256: sha, createdAt, messageId }],
    }],
    executions: [],
    approvals: [],
    attachments: [{ id: attachmentId, roomId: "army", name: "legacy.txt", mediaType: "text/plain", size: 7, sha256: sha, createdAt, messageId: null }],
    attachmentReceipts: {},
  })}\n`);
  const hub = new Hub({ root, statePath, agents: [agent] });
  await hub.load();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  assert.equal(hub.state.version, 10);
  const attachment = hub.state.attachments.find((candidate) => candidate.id === attachmentId);
  assert.equal(attachment.origin, "upload");
  assert.equal(attachment.agentId, null);
  assert.equal(attachment.executionId, null);
  assert.equal(attachment.width, null);
  assert.equal(attachment.height, null);
  const messageAttachment = hub.state.messages.find((candidate) => candidate.id === messageId).attachments[0];
  assert.equal(messageAttachment.origin, "upload");
  assert.equal(messageAttachment.agentId, null);
});

test("the collector re-checks the total after copy and removes the overflow", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-total-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const outbox = join(directory, "outbox");
  await mkdir(outbox, { recursive: true });
  for (const name of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(outbox, name), "x\n");
  const reportedSizes = { "a.txt": 6 * 1024 * 1024, "b.txt": 3 * 1024 * 1024, "c.txt": 8 * 1024 * 1024 };
  const removed = [];
  const saved = [];
  const store = {
    async saveFile({ name }) {
      const id = randomUUID();
      const size = reportedSizes[name];
      saved.push({ id, name, size });
      return { id, name, mediaType: "text/plain", size, sha256: "0".repeat(64), createdAt: new Date().toISOString(), path: join(directory, "store", id) };
    },
    async remove(id) { removed.push(id); },
  };
  const result = await collectGeneratedFiles({ outbox, store });
  assert.equal(saved.length, 3);
  assert.equal(result.attachments.length, 2);
  assert.deepEqual(removed, [saved[2].id]);
  assert.equal(result.delivered.length, 2);
  assert.ok(result.warnings.some((warning) => /total exceeds 16 MiB after copy/.test(warning.reason)));
});

test("the attachment store refuses symlinked and swapped generated sources", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-open-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const store = new AttachmentStore(join(directory, "store"));
  await store.init();
  const real = join(directory, "real.txt");
  await writeFile(real, "real\n");
  const link = join(directory, "link.txt");
  await symlink(real, link);
  await assert.rejects(
    store.saveFile({ name: "link.txt", mediaType: "text/plain", sourcePath: link }),
    (error) => error.code === "ELOOP" || error.status === 409,
  );
  const source = join(directory, "source.txt");
  await writeFile(source, "hello\n");
  const info = await lstat(source);
  await assert.rejects(
    store.saveFile({ name: "source.txt", mediaType: "text/plain", sourcePath: source, expected: { dev: info.dev, ino: info.ino + 1 } }),
    (error) => error.status === 409 && /changed before/.test(error.message),
  );
  const stored = await store.saveFile({ name: "source.txt", mediaType: "text/plain", sourcePath: source, expected: { dev: info.dev, ino: info.ino } });
  assert.equal(stored.size, 6);
  assert.equal(await readFile(stored.path, "utf8"), "hello\n");
});

test("a local-fake agent writes its outbox and the generated file returns", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-fake-"));
  await writeFile(join(directory, "agents.json"), JSON.stringify([{
    id: "mini-fake",
    name: "Mini Fake",
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: join(directory, "fake-workspace"),
    state: join(directory, "fake-state"),
    centralWorkspace: join(directory, "fake-central"),
    color: "yellow",
    enabled: true,
  }]));
  const app = await startApp(directory);
  t.after(async () => { await stopProcess(app.child); await rm(directory, { recursive: true, force: true }); });
  const posted = await post(app, { text: "@Mini Fake write-outbox", clientMessageId: "generated-fake" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const message = replyOf(state, execution);
  assert.equal(message.attachments.length, 2);
  const names = message.attachments.map((attachment) => attachment.name).sort();
  assert.deepEqual(names, ["Generated report.md", "pixel.png"]);
  for (const attachment of message.attachments) {
    assert.equal(attachment.origin, "generated");
    assert.equal(attachment.agentId, "mini-fake");
    assert.equal(attachment.executionId, execution.id);
    assert.equal(attachment.messageId, message.id);
  }
  const image = message.attachments.find((attachment) => attachment.mediaType === "image/png");
  const preview = await fetch(new URL(`/api/attachments/${image.id}/preview`, app.base));
  assert.equal(preview.status, 415);
});
