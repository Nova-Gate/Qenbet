import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hub } from "../server/hub.mjs";
import { validateRemotePull } from "../server/remote-generated.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverScript = resolve(root, "server/server.mjs");
const nodeScript = resolve(root, "connectors/remote-acp/node-server.mjs");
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

async function waitForEvent(child, type, stderr) {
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

async function waitForExecution(app, executionId, expected = "completed", timeout = 40_000) {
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

async function exists(path) {
  return lstat(path).then(() => true).catch(() => false);
}

async function startNode(directory, { control = true, command = fakeHarness } = {}) {
  const token = randomBytes(32).toString("hex");
  await writeFile(join(directory, "token"), `${token}\n`, { mode: 0o600 });
  const configPath = join(directory, "node.json");
  await writeFile(configPath, JSON.stringify({
    nodeId: "fake-dell",
    listenHost: "127.0.0.1",
    listenPort: 0,
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "node-workspaces"),
    stateRoot: join(directory, "node-state"),
    control,
    agents: [{ agentId: "dell-fake", title: "Fake Dell Agent", command }],
  }));
  const child = spawn(process.execPath, [nodeScript, "--config", configPath], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const listening = await waitForEvent(child, "qenbet.listening", () => stderr);
  await writeFile(join(directory, "agent.json"), JSON.stringify({
    agentId: "dell-fake",
    host: "127.0.0.1",
    port: listening.port,
    tokenFile: join(directory, "token"),
  }));
  return { child, port: listening.port, stderr: () => stderr };
}

async function setupRemote(t, nodeOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-gen-"));
  const node = await startNode(directory, nodeOptions);
  await writeFile(join(directory, "agents.json"), JSON.stringify([{
    id: "dell-fake",
    name: "Fake Dell",
    nodeId: "fake-dell",
    transport: "remote-acp",
    config: join(directory, "agent.json"),
    centralWorkspace: join(directory, "hub-central"),
    color: "pink",
    enabled: true,
  }]));
  const app = await startApp(directory);
  t.after(async () => {
    await stopProcess(app.child);
    await stopProcess(node.child);
    await rm(directory, { recursive: true, force: true });
  });
  return {
    app,
    node,
    directory,
    central: join(directory, "hub-central"),
    workspace: join(directory, "node-workspaces", "dell-fake"),
    stateRoot: join(directory, "node-state", "dell-fake"),
  };
}

test("a remote fake-Dell agent returns generated files without a shared filesystem", { timeout: 60_000 }, async (t) => {
  const { app, directory, central, workspace, stateRoot } = await setupRemote(t);
  const posted = await post(app, { text: "@Fake Dell write-outbox", clientMessageId: "remote-gen-1" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const reply = replyOf(state, execution);
  assert.match(reply.text, /is online/);
  assert.equal(reply.attachments.length, 2);
  const names = reply.attachments.map((attachment) => attachment.name).sort();
  assert.deepEqual(names, ["Generated report.md", "pixel.png"]);
  for (const attachment of reply.attachments) {
    assert.equal(attachment.origin, "generated");
    assert.equal(attachment.agentId, "dell-fake");
    assert.equal(attachment.executionId, execution.id);
    assert.equal(attachment.messageId, reply.id);
  }
  const report = reply.attachments.find((attachment) => attachment.name === "Generated report.md");
  const download = await fetch(new URL(`/api/attachments/${report.id}/content`, app.base));
  assert.equal(download.status, 200);
  const bytes = Buffer.from(await download.arrayBuffer());
  assert.equal(bytes.toString("utf8"), "# Generated report\n\nHello from the outbox.\n");
  assert.equal(report.sha256, sha256(bytes));
  assert.equal(report.size, bytes.length);
  const preview = await fetch(new URL(`/api/attachments/${report.id}/preview`, app.base));
  assert.equal(await preview.text(), "# Generated report\n\nHello from the outbox.\n");
  // The Hub central workspace is never used as a file source.
  assert.equal(await exists(join(central, "outbox")), false);
  assert.equal(await exists(join(workspace, "outbox", "report.md")), false);
  assert.equal(await exists(join(workspace, "outbox", "pixel.png")), false);
  assert.equal(await exists(join(workspace, "outbox", "manifest.json")), false);
  assert.equal(await exists(join(workspace, "outbox", ".qenbet-outbox")), true);
  assert.equal(await exists(join(stateRoot, "generated-stale")), false);
  assert.equal(await exists(join(directory, "incoming", execution.id)), false, "the incoming execution directory is deleted");
  const surface = JSON.stringify({
    system: state.messages.filter((message) => message.authorType === "system"),
    executions: state.executions,
    attachments: state.attachments,
  });
  for (const path of [workspace, stateRoot, central, join(directory, "incoming")]) {
    assert.equal(surface.includes(path), false, `state must not expose ${path}`);
  }
});

test("an older connector without the control handshake is a silent no-op", { timeout: 45_000 }, async (t) => {
  const { app, workspace } = await setupRemote(t, { control: false });
  const posted = await post(app, { text: "@Fake Dell plain", clientMessageId: "remote-old-node" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const reply = replyOf(state, execution);
  assert.match(reply.text, /is online/);
  assert.equal(reply.attachments, undefined);
  assert.equal(state.messages.some((message) => message.authorType === "system" && /Generated files not returned/.test(message.text)), false);
  assert.equal(await exists(join(workspace, "outbox")), false);
});

const LIMIT_HARNESS = [
  'import { mkdirSync, writeFileSync } from "node:fs";',
  'import { join } from "node:path";',
  'import { createInterface } from "node:readline";',
  'const outbox = join(process.env.QENBET_WORKSPACE, "outbox");',
  'const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\\n`);',
  'createInterface({ input: process.stdin }).on("line", (line) => {',
  "  const message = JSON.parse(line);",
  '  if (message.method === "initialize") write({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });',
  '  else if (message.method === "session/new") write({ id: message.id, result: { sessionId: "limit-session" } });',
  '  else if (message.method === "session/load") write({ id: message.id, result: {} });',
  '  else if (message.method === "session/prompt") {',
  '    const text = JSON.stringify(message.params.prompt ?? "");',
  "    mkdirSync(outbox, { recursive: true });",
  "    if (text.includes('oversize')) writeFileSync(join(outbox, 'aaa-huge.txt'), Buffer.alloc(8 * 1024 * 1024 + 1, 65));",
  "    if (text.includes('many')) for (let index = 0; index < 6; index += 1) writeFileSync(join(outbox, `file-${index}.txt`), `f${index}\\n`);",
  "    if (text.includes('unsupported')) writeFileSync(join(outbox, 'aab-blob.bin'), 'bin');",
  '    write({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "limit reply" } } } });',
  '    write({ id: message.id, result: { stopReason: "end_turn" } });',
  "  }",
  "});",
].join("\n") + "\n";

test("remote node inspection enforces oversize, count, and type limits", { timeout: 60_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-limits-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const harness = join(directory, "limit-harness.mjs");
  await writeFile(harness, LIMIT_HARNESS, { mode: 0o755 });
  const { app } = await setupRemote(t, { command: harness });
  const posted = await post(app, { text: "@Fake Dell oversize many unsupported", clientMessageId: "remote-limits" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const reply = replyOf(state, execution);
  assert.equal(reply.text, "limit reply");
  assert.equal(reply.attachments.length, 4);
  assert.deepEqual(reply.attachments.map((attachment) => attachment.name).sort(), ["file-0.txt", "file-1.txt", "file-2.txt", "file-3.txt"]);
  const warning = execution.events.find((event) => event.kind === "warning");
  assert.ok(warning);
  const text = warning.entries.join("\n");
  assert.match(text, /exceeds 8 MiB/);
  assert.match(text, /more than 4 generated files/);
  assert.match(text, /unsupported type/);
});

test("Hub validation rejects bad remote metadata and keeps temps inside incoming", () => {
  const incoming = join(tmpdir(), `qenbet-remote-validate-${randomUUID()}`);
  const base = { name: "ok.md", mediaType: "text/markdown", sha256: "a".repeat(64), size: 3 };
  const firstTemp = randomUUID();
  const result = validateRemotePull({
    incomingDir: incoming,
    warnings: [],
    files: [
      { ...base, tempId: firstTemp, rel: "ok.md" },
      { ...base, tempId: firstTemp, rel: "duplicate.md" },
      { ...base, tempId: randomUUID(), rel: "big.md", size: 8 * 1024 * 1024 + 1 },
      { ...base, tempId: randomUUID(), rel: "blob.bin", mediaType: "application/octet-stream" },
      { ...base, tempId: "../../escape", rel: "escape.md" },
      { ...base, tempId: randomUUID(), rel: "../escape.md" },
      { ...base, tempId: randomUUID(), rel: "one.md" },
      { ...base, tempId: randomUUID(), rel: "two.md" },
      { ...base, tempId: randomUUID(), rel: "three.md" },
      { ...base, tempId: randomUUID(), rel: "four.md" },
    ],
  });
  assert.equal(result.files.length, 4);
  const reasons = result.warnings.map((warning) => warning.reason).join("\n");
  assert.match(reasons, /exceeds 8 MiB/);
  assert.match(reasons, /unsupported media type/);
  assert.match(reasons, /invalid outbox path/);
  assert.match(reasons, /more than 4 generated files/);
  assert.match(reasons, /duplicate temporary identity/);
});

test("a rejected remote entry does not poison its tempId for a later entry", () => {
  const shared = randomUUID();
  const result = validateRemotePull({
    incomingDir: join(tmpdir(), `qenbet-remote-poison-${randomUUID()}`),
    warnings: [],
    files: [
      { tempId: shared, rel: "bad.bin", name: "bad.bin", mediaType: "application/octet-stream", sha256: "a".repeat(64), size: 3 },
      { tempId: shared, rel: "ok.md", name: "ok.md", mediaType: "text/markdown", sha256: "a".repeat(64), size: 3 },
    ],
  });
  assert.deepEqual(result.files.map((file) => file.rel), ["ok.md"]);
  assert.equal(result.warnings.some((warning) => /duplicate temporary identity/.test(warning.reason)), false);
});

test("a whole-pull transport failure keeps the reply, warns, and is not retry-safe", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-pullfail-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const execution = { id: randomUUID(), status: "running", agentId: "dell-fake", originId: "origin", roomId: "army", events: [], history: [], updatedAt: new Date().toISOString() };
  const origin = { id: "origin", roomId: "army" };
  const agent = { id: "dell-fake", name: "Fake Dell", nodeId: "fake-dell", transport: "remote-acp", centralWorkspace: join(directory, "central") };
  hub.state = { messages: [], attachments: [], executions: [execution] };
  hub.runtime = {
    controlRequest: async () => {
      throw Object.assign(new Error(`socket closed near ${join(directory, "central")}/nested`), { code: "EPIPE" });
    },
  };
  await hub.settleGeneratedReply(execution, origin, agent, { answer: "retained answer" });
  assert.equal(execution.status, "failed");
  assert.equal(execution.retrySafe, false);
  const reply = hub.state.messages.find((message) => message.authorType === "agent");
  assert.equal(reply.text, "retained answer");
  assert.equal(reply.attachments, undefined);
  const warning = execution.events.find((event) => event.kind === "warning");
  assert.ok(warning);
  assert.match(warning.entries.join("\n"), /pull failed \(EPIPE\): socket closed near <workspace>\/nested/);
  assert.match(execution.error, /pull failed \(EPIPE\): socket closed near <workspace>\/nested/);
  assert.equal(execution.error.includes(join(directory, "central")), false);
  assert.equal(warning.entries.join("\n").includes(join(directory, "central")), false);
});

test("a pull failure message containing the incoming path is redacted everywhere", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-incoming-redact-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const execution = { id: randomUUID(), status: "running", agentId: "dell-fake", originId: "origin", roomId: "army", events: [], history: [], updatedAt: new Date().toISOString() };
  const origin = { id: "origin", roomId: "army" };
  const agent = { id: "dell-fake", name: "Fake Dell", nodeId: "fake-dell", transport: "remote-acp", centralWorkspace: join(directory, "central") };
  const incoming = join(directory, "incoming", execution.id);
  hub.state = { messages: [], attachments: [], executions: [execution] };
  hub.runtime = {
    controlRequest: async () => {
      throw Object.assign(new Error(`The incoming directory could not be created (ENOTDIR): ${incoming}`), { code: "ENOTDIR" });
    },
  };
  await hub.settleGeneratedReply(execution, origin, agent, { answer: "retained answer" });
  assert.equal(execution.status, "failed");
  assert.equal(execution.retrySafe, false);
  assert.match(execution.error, /ENOTDIR/);
  assert.match(execution.error, /The incoming directory could not be created/);
  const warning = execution.events.find((event) => event.kind === "warning");
  assert.ok(warning);
  assert.match(warning.entries.join("\n"), /ENOTDIR/);
  assert.match(warning.entries.join("\n"), /The incoming directory could not be created/);
  assert.equal(hub.state.messages.find((message) => message.authorType === "agent").text, "retained answer");
  const surface = JSON.stringify({ error: execution.error, events: execution.events, messages: hub.state.messages });
  assert.equal(surface.includes(incoming), false, "the incoming path must not leak");
  assert.equal(surface.includes(directory), false, "the state root must not leak");
});

test("a remote unmanaged outbox fails with its actionable code and no path", { timeout: 45_000 }, async (t) => {
  const { app, workspace } = await setupRemote(t);
  await import("node:fs/promises").then((fs) => fs.mkdir(join(workspace, "outbox"), { recursive: true }));
  await import("node:fs/promises").then((fs) => fs.writeFile(join(workspace, "outbox", "operator.md"), "keep\n"));
  const posted = await post(app, { text: "@Fake Dell prepare", clientMessageId: "remote-unmanaged" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, ["failed", "unknown", "interrupted"]);
  assert.equal(execution.status, "failed");
  assert.match(execution.error, /OUTBOX_UNMANAGED/);
  assert.match(execution.error, /not managed by Qenbet/);
  assert.equal(execution.error.includes(workspace), false);
  const reply = replyOf(state, execution);
  assert.equal(reply.text.includes(workspace), false);
  assert.equal(await exists(join(workspace, "outbox", "operator.md")), true);
});

test("a pipelined control handshake remainder is processed (normal-path serialization)", { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-pipeline-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const node = await startNode(directory);
  t.after(async () => stopProcess(node.child));
  const token = (await import("node:fs/promises").then((fs) => fs.readFile(join(directory, "token"), "utf8"))).trim();
  const result = await withTimeout(new Promise((resolveResult, rejectResult) => {
    const socket = net.connect(node.port, "127.0.0.1");
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.type === "qenbet.control.result") {
          socket.destroy();
          resolveResult(message.result);
        }
      }
    });
    socket.once("error", rejectResult);
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ type: "qenbet.control", version: 1, agentId: "dell-fake", token })}\n${JSON.stringify({ type: "qenbet.control.request", id: 1, method: "qenbet/generated/prepare", params: { executionId: "pipelined" } })}\n`);
    });
  }), 5_000, "pipelined control request timed out");
  assert.equal(result.supported, true);
});
