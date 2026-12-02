import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
  'import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";',
  'import { dirname, join } from "node:path";',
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

async function setupGenerated(t, spec, agent = {}) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-generated-"));
  const workspace = join(directory, "workspace");
  const specPath = join(directory, "spec.json");
  const harnessPath = join(directory, "generated-harness.mjs");
  await writeFile(harnessPath, HARNESS, { mode: 0o755 });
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
  assert.equal(persisted.version, 8);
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

test("a failed execution delivers nothing and the next run quarantines the outbox", { timeout: 30_000 }, async (t) => {
  const { app, directory, workspace, specPath } = await setupGenerated(t, {
    files: [{ path: "stale.md", content: "stale\n" }],
    fail: true,
  });
  const first = await post(app, { text: "@Generated ACP fail", clientMessageId: "generated-fail" });
  const firstExecution = await waitForExecution(app, first.executions[0].id, ["unknown", "failed", "interrupted"]);
  assert.notEqual(firstExecution.execution.status, "completed");
  assert.equal(await exists(join(workspace, "outbox", "stale.md")), true);
  await writeFile(specPath, JSON.stringify({ files: [], reply: "clean" }));
  const second = await post(app, { text: "@Generated ACP clean", clientMessageId: "generated-clean" });
  const secondExecution = await waitForExecution(app, second.executions[0].id, "completed");
  const message = replyOf(secondExecution.state, secondExecution.execution);
  assert.equal(message.text, "clean");
  assert.equal(message.attachments, undefined);
  assert.equal(await exists(join(workspace, "outbox", "stale.md")), false);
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
  assert.equal(hub.state.version, 8);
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
