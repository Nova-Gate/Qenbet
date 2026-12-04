import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import net from "node:net";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hub } from "../server/hub.mjs";
import { validateRemotePull } from "../server/remote-generated.mjs";
import { inspectNodeOutbox, prepareNodeOutbox } from "../connectors/remote-acp/outbox.mjs";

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

function lineReader(socket, onLine) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) onLine(line);
    }
  });
}

const controlResult = (socket, id, result) => socket.write(`${JSON.stringify({ type: "qenbet.control.result", id, result })}\n`);
const pullEvent = (socket, value) => socket.write(`${JSON.stringify({ type: value.type, ...value })}\n`);

// A deterministic remote node for Hub/proxy integration cases: it speaks just
// enough ACP for one prompt and lets each test script the control plane.
async function startFakeRemoteNode({ onPrepare, onPull, onCleanup, reply = "remote reply" } = {}) {
  const calls = { prepares: 0, pulls: 0, cleanups: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let buffer = "";
    const onHandshake = (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      socket.off("data", onHandshake);
      let handshake;
      try { handshake = JSON.parse(line); } catch { socket.destroy(); return; }
      if (handshake.type === "qenbet.connect") {
        socket.write(`${JSON.stringify({ type: "qenbet.ready", nodeId: "gate-node", hostname: "gate" })}\n`);
        lineReader(socket, (entry) => {
          const message = JSON.parse(entry);
          if (message.method === "initialize") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } })}\n`);
          else if (message.method === "session/new") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { sessionId: "gate-session" } })}\n`);
          else if (message.method === "session/load") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`);
          else if (message.method === "session/prompt") {
            socket.write(`${JSON.stringify({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } })}\n`);
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } })}\n`);
          }
        });
        if (buffer) { const rest = buffer; buffer = ""; socket.emit("data", rest); }
        return;
      }
      if (handshake.type === "qenbet.control" && handshake.version === 1) {
        socket.write(`${JSON.stringify({ type: "qenbet.control.ready", version: 1, nodeId: "gate-node", features: ["generated-files/1", "node-identity/1"] })}\n`);
        lineReader(socket, (entry) => {
          const message = JSON.parse(entry);
          if (message.type !== "qenbet.control.request") return;
          if (message.method === "qenbet/node/describe") {
            controlResult(socket, message.id, { nodeId: "gate-node", hostname: "gate", agentId: handshake.agentId, workspace: join(tmpdir(), "qenbet-gate-node-workspace") });
            return;
          }
          if (message.method === "qenbet/generated/prepare") {
            calls.prepares += 1;
            if (onPrepare) onPrepare(message, socket);
            else controlResult(socket, message.id, { supported: true, warnings: [] });
            return;
          }
          if (message.method === "qenbet/generated/pull") {
            calls.pulls += 1;
            if (onPull) onPull(message, socket);
            else {
              pullEvent(socket, { type: "qenbet.pull.start", fileCount: 0 });
              pullEvent(socket, { type: "qenbet.pull.done" });
              controlResult(socket, message.id, { supported: true, warnings: [], manifest: false });
            }
            return;
          }
          if (message.method === "qenbet/generated/cleanup") {
            calls.cleanups += 1;
            if (onCleanup) onCleanup(message, socket);
            else controlResult(socket, message.id, { supported: true, warnings: [] });
            return;
          }
          controlResult(socket, message.id, { supported: false });
        });
        if (buffer) { const rest = buffer; buffer = ""; socket.emit("data", rest); }
        return;
      }
      socket.destroy();
    };
    socket.on("data", onHandshake);
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    port,
    calls,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

async function setupGuardedRemote(t, handlers = {}) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-fake-gate-"));
  const node = await startFakeRemoteNode(handlers);
  const token = randomBytes(32).toString("hex");
  await writeFile(join(directory, "token"), `${token}\n`, { mode: 0o600 });
  await writeFile(join(directory, "agent.json"), JSON.stringify({
    agentId: "gate",
    host: "127.0.0.1",
    port: node.port,
    tokenFile: join(directory, "token"),
  }));
  await writeFile(join(directory, "agents.json"), JSON.stringify([{
    id: "gate",
    name: "Gate",
    nodeId: "gate-node",
    transport: "remote-acp",
    config: join(directory, "agent.json"),
    centralWorkspace: join(directory, "central"),
    color: "pink",
    enabled: true,
  }]));
  const app = await startApp(directory);
  t.after(async () => {
    await stopProcess(app.child);
    await node.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { app, directory, node, incomingRoot: join(directory, "incoming") };
}

async function waitForAbsent(path, timeout = 5_000) {
  return withTimeout((async () => {
    while (await exists(path)) await delay(20);
  })(), timeout, `${path} was not removed`);
}

async function assertNoProxy(directory) {
  await delay(150);
  const commands = execFileSync("ps", ["-axo", "command="], { encoding: "utf8", timeout: 5_000 });
  assert.equal(commands.includes(join(directory, "agent.json")), false, "the proxy process must not be orphaned");
}

async function setupRemote(t, nodeOptions = {}) {  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-gen-"));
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

test("a remote control disconnect mid-file retains the reply and binds nothing", { timeout: 30_000 }, async (t) => {
  const { app, directory, node } = await setupGuardedRemote(t, {
    onPull(message, socket) {
      pullEvent(socket, { type: "qenbet.pull.start", fileCount: 1 });
      pullEvent(socket, { type: "qenbet.pull.file", index: 0, rel: "partial.txt", name: "partial.txt", mediaType: "text/plain", size: 12 });
      pullEvent(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("partial").toString("base64"), final: false });
      socket.destroy();
    },
  });
  const posted = await post(app, { text: "@Gate disconnect", clientMessageId: "remote-disconnect" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "failed");
  const reply = replyOf(state, execution);
  assert.equal(reply.text, "remote reply");
  assert.equal(reply.attachments, undefined);
  assert.equal(execution.retrySafe, false);
  const warning = execution.events.find((event) => event.kind === "warning");
  assert.ok(warning);
  assert.match(warning.entries.join("\n"), /pull failed/i);
  assert.equal(JSON.stringify({ error: execution.error, events: execution.events, messages: state.messages }).includes(directory), false);
  await waitForAbsent(join(directory, "incoming", execution.id));
  assert.equal(node.calls.cleanups, 0, "the node outbox must be retained for quarantine");
  assert.equal(state.executions.length, 1, "no automatic retry may be created");
});

test("a stop during an active remote pull publishes nothing and cleans incoming", { timeout: 30_000 }, async (t) => {
  let markStarted;
  const started = new Promise((resolveStarted) => { markStarted = resolveStarted; });
  const { app, directory, node } = await setupGuardedRemote(t, {
    onPull(message, socket) {
      pullEvent(socket, { type: "qenbet.pull.start", fileCount: 1 });
      pullEvent(socket, { type: "qenbet.pull.file", index: 0, rel: "stop.txt", name: "stop.txt", mediaType: "text/plain", size: 20 });
      markStarted();
    },
  });
  const posted = await post(app, { text: "@Gate stop-pull", clientMessageId: "remote-stop-pull" });
  await withTimeout(started, 5_000, "the pull did not start");
  await request(app, `/api/executions/${posted.executions[0].id}/stop`, { method: "POST" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "interrupted");
  assert.equal(execution.resultMessageId, null);
  assert.equal(execution.error, "Stopped by Mo.");
  assert.equal(state.messages.some((message) => message.authorType === "agent"), false);
  assert.deepEqual(state.attachments, []);
  await waitForAbsent(join(directory, "incoming", execution.id));
  assert.equal(node.calls.cleanups, 0, "the node outbox must be retained");
  await assertNoProxy(directory);
});

test("a stop after collection during remote cleanup removes the copied attachment", { timeout: 30_000 }, async (t) => {
  let markCleanup;
  const cleanupStarted = new Promise((resolveStarted) => { markCleanup = resolveStarted; });
  const content = "cleanup-race";
  const { app, directory, node } = await setupGuardedRemote(t, {
    onPull(message, socket) {
      pullEvent(socket, { type: "qenbet.pull.start", fileCount: 1 });
      pullEvent(socket, { type: "qenbet.pull.file", index: 0, rel: "cleanup.md", name: "cleanup.md", mediaType: "text/markdown", size: content.length });
      pullEvent(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from(content).toString("base64"), final: true });
      pullEvent(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256(content), size: content.length });
      pullEvent(socket, { type: "qenbet.pull.done" });
      controlResult(socket, message.id, { supported: true, warnings: [], manifest: false });
    },
    onCleanup() {
      markCleanup();
    },
  });
  const posted = await post(app, { text: "@Gate stop-cleanup", clientMessageId: "remote-stop-cleanup" });
  await withTimeout(cleanupStarted, 5_000, "remote cleanup did not start");
  await request(app, `/api/executions/${posted.executions[0].id}/stop`, { method: "POST" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "interrupted");
  assert.equal(execution.resultMessageId, null);
  assert.equal(state.messages.some((message) => message.authorType === "agent"), false);
  assert.deepEqual(state.attachments, []);
  assert.deepEqual(await readdir(join(directory, "attachments")).catch(() => []), []);
  await waitForAbsent(join(directory, "incoming", execution.id));
  assert.equal(node.calls.cleanups, 1);
  await assertNoProxy(directory);
});

test("shutdown during an active remote pull is bounded and leaves no published attachment", { timeout: 30_000 }, async (t) => {
  let markStarted;
  const started = new Promise((resolveStarted) => { markStarted = resolveStarted; });
  const { app, directory, node } = await setupGuardedRemote(t, {
    onPull(message, socket) {
      pullEvent(socket, { type: "qenbet.pull.start", fileCount: 1 });
      pullEvent(socket, { type: "qenbet.pull.file", index: 0, rel: "shutdown.txt", name: "shutdown.txt", mediaType: "text/plain", size: 20 });
      markStarted();
    },
  });
  const posted = await post(app, { text: "@Gate shutdown-pull", clientMessageId: "remote-shutdown-pull" });
  await withTimeout(started, 5_000, "the pull did not start");
  const exited = once(app.child, "exit");
  app.child.kill("SIGTERM");
  const [code] = await withTimeout(exited, 15_000, "shutdown did not finish");
  assert.equal(code, 0);
  const saved = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
  const execution = saved.executions.find((candidate) => candidate.id === posted.executions[0].id);
  assert.equal(execution.status, "unknown");
  assert.equal(execution.resultMessageId, null);
  assert.equal(saved.messages.some((message) => message.authorType === "agent" && message.text === "remote reply"), false);
  assert.deepEqual(saved.attachments, []);
  await waitForAbsent(join(directory, "incoming", execution.id));
  assert.equal(node.calls.cleanups, 0);
  await assertNoProxy(directory);
});

test("remote generated attachments survive a Hub restart with matching bytes and state v8", { timeout: 60_000 }, async (t) => {
  const { app, directory } = await setupRemote(t);
  const posted = await post(app, { text: "@Fake Dell write-outbox", clientMessageId: "remote-restart" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "completed");
  const report = replyOf(state, execution).attachments.find((attachment) => attachment.name === "Generated report.md");
  const content = "# Generated report\n\nHello from the outbox.\n";
  await stopProcess(app.child);
  const restarted = await startApp(directory);
  try {
    const response = await fetch(new URL(`/api/attachments/${report.id}/content`, restarted.base));
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.toString("utf8"), content);
    assert.equal(report.sha256, sha256(bytes));
    const preview = await fetch(new URL(`/api/attachments/${report.id}/preview`, restarted.base));
    assert.equal(await preview.text(), content);
    const saved = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
    assert.equal(saved.version, 10);
  } finally {
    await stopProcess(restarted.child);
  }
});

test("a restart during a pull leaves only an empty incoming directory and no attachment", { timeout: 30_000 }, async (t) => {
  let markStarted;
  const started = new Promise((resolveStarted) => { markStarted = resolveStarted; });
  const { app, directory } = await setupGuardedRemote(t, {
    onPull(message, socket) {
      pullEvent(socket, { type: "qenbet.pull.start", fileCount: 1 });
      pullEvent(socket, { type: "qenbet.pull.file", index: 0, rel: "restart.txt", name: "restart.txt", mediaType: "text/plain", size: 20 });
      markStarted();
    },
  });
  const posted = await post(app, { text: "@Gate restart-pull", clientMessageId: "remote-restart-pull" });
  await withTimeout(started, 5_000, "the pull did not start");
  const exited = once(app.child, "exit");
  app.child.kill("SIGKILL");
  await withTimeout(exited, 10_000, "the crashed Hub did not exit");
  const restarted = await startApp(directory);
  try {
    const state = await request(restarted, "/api/state");
    const execution = state.executions.find((candidate) => candidate.id === posted.executions[0].id);
    assert.equal(execution.status, "unknown");
    assert.equal(execution.resultMessageId, null);
    assert.equal(state.messages.some((message) => message.authorType === "agent"), false);
    assert.deepEqual(state.attachments, []);
    assert.deepEqual(await readdir(join(directory, "incoming", execution.id)).catch(() => []), []);
    const saved = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
    assert.equal(saved.version, 10);
  } finally {
    await stopProcess(restarted.child);
  }
  await assertNoProxy(directory);
});

test("an older connector without node identity fails workspace negotiation explicitly", { timeout: 45_000 }, async (t) => {
  const { app, workspace, central } = await setupRemote(t, { control: false });
  const posted = await post(app, { text: "@Fake Dell plain", clientMessageId: "remote-old-node" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "failed");
  assert.match(execution.error, /CAPABILITY_UNAVAILABLE/);
  assert.match(execution.error, /workspace negotiation/i);
  const failure = state.messages.find((message) => message.id === execution.resultMessageId);
  assert.equal(failure?.authorType, "error");
  assert.match(failure.text, /workspace negotiation/i);
  assert.equal(state.messages.some((message) => message.originId === posted.message.id && message.authorType === "agent"), false);
  assert.equal(await exists(join(workspace, "execution-proof.json")), false, "no prompt may reach the node");
  assert.equal(await exists(join(workspace, "last-prompt.txt")), false);
  assert.equal(await exists(join(central, "last-prompt.txt")), false);
  assert.equal(await exists(central), false, "the Hub central workspace is never created for a remote agent");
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

test("Hub remote validation rejects depth, path, metadata, and cap violations while valid files survive", () => {
  const incoming = join(tmpdir(), `qenbet-remote-validate-matrix-${randomUUID()}`);
  const base = { name: "ok.md", mediaType: "text/markdown", sha256: "a".repeat(64), size: 3 };
  const file = (overrides) => ({ ...base, tempId: randomUUID(), rel: "ok.md", ...overrides });
  const result = validateRemotePull({
    incomingDir: incoming,
    warnings: [],
    files: [
      file({ rel: "level/one/two/three.md" }),
      file({ rel: "level/one/two/three/four.md" }),
      file({ rel: "/absolute.md" }),
      file({ rel: ".hidden.md" }),
      file({ rel: "a\\b.md" }),
      file({ rel: "a//b.md" }),
      file({ rel: "nul\u0000.md" }),
      file({ rel: "badname.md", name: "" }),
      file({ rel: "badtype.md", mediaType: "application/octet-stream" }),
      file({ rel: "badsize.md", size: -1 }),
      file({ rel: "badsha.md", sha256: "not-a-sha" }),
      file({ rel: "big.md", size: 8 * 1024 * 1024 + 1 }),
    ],
  });
  assert.deepEqual(result.files.map((entry) => entry.rel), ["level/one/two/three.md"]);
  const reasons = result.warnings.map((warning) => warning.reason).join("\n");
  for (const expected of ["invalid outbox path", "invalid display name", "unsupported media type", "exceeds 8 MiB", "invalid SHA-256"]) {
    assert.match(reasons, new RegExp(expected));
  }
});

test("Hub remote validation enforces the total cap after valid files", () => {
  const incoming = join(tmpdir(), `qenbet-remote-validate-total-${randomUUID()}`);
  const eight = 8 * 1024 * 1024;
  const base = { name: "ok.txt", mediaType: "text/plain", sha256: "a".repeat(64), size: eight };
  const result = validateRemotePull({
    incomingDir: incoming,
    warnings: [],
    files: [
      { ...base, tempId: randomUUID(), rel: "a.txt" },
      { ...base, tempId: randomUUID(), rel: "b.txt" },
      { ...base, tempId: randomUUID(), rel: "c.txt" },
    ],
  });
  assert.equal(result.files.length, 2);
  assert.match(result.warnings.map((warning) => warning.reason).join("\n"), /total exceeds 16 MiB/);
});

test("node outbox inspection rejects hardlinks, FIFOs, hidden entries, depth, and manifests", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-node-matrix-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  const outbox = join(workspace, "outbox");
  await mkdir(join(outbox, "sub"), { recursive: true });
  await writeFile(join(outbox, ".qenbet-outbox"), "managed by Qenbet\n");
  await writeFile(join(outbox, "good.md"), "# Good\n");
  await writeFile(join(outbox, "sub", "nested.txt"), "nested\n");
  await writeFile(join(outbox, ".hidden.md"), "hidden\n");
  await mkdir(join(outbox, "deep", "a", "b", "c", "d", "e"), { recursive: true });
  await writeFile(join(outbox, "deep", "a", "b", "c", "d", "e", "deep.md"), "deep\n");
  await symlink("/etc/hosts", join(outbox, "link.md"));
  execFileSync("mkfifo", [join(outbox, "pipe.md")]);
  const target = join(outbox, "target.md");
  await writeFile(target, "target\n");
  await link(target, join(outbox, "hard.md"));
  for (const name of ["a", "b"]) {
    await mkdir(join(outbox, name));
    await writeFile(join(outbox, name, "report.md"), `${name}\n`);
  }
  await writeFile(join(outbox, "manifest.json"), JSON.stringify({ files: [], padding: "x".repeat(70 * 1024) }));

  const oversized = await inspectNodeOutbox({ workspace });
  assert.deepEqual(oversized.candidates.map((candidate) => candidate.name).sort(), ["good.md", "nested.txt", "report-2.md", "report.md"]);
  const warningText = oversized.warnings.map((warning) => warning.reason).join("\n");
  for (const expected of ["hardlinks are not returned", "symlink", "not a regular file", "hidden file", "path depth exceeds 4", "manifest exceeds 64 KiB"]) {
    assert.match(warningText, new RegExp(expected));
  }

  await writeFile(join(outbox, "manifest.json"), JSON.stringify({
    files: [
      { path: "/absolute.md" },
      { path: "../escape.md" },
      { path: "bad\u0000.md" },
      { path: "good.md", name: "Good.md" },
    ],
  }));
  const inspected = await inspectNodeOutbox({ workspace });
  assert.ok(inspected.candidates.some((candidate) => candidate.rel === "good.md" && candidate.name === "Good.md"));
  const manifestWarnings = inspected.warnings.map((warning) => warning.reason).join("\n");
  assert.match(manifestWarnings, /path must be a relative non-hidden outbox path/);
});

test("node prepare quarantines leftovers and applies stale retention", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-node-retention-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  const stateRoot = join(directory, "state");
  await prepareNodeOutbox({ workspace, stateRoot, executionId: randomUUID() });
  await writeFile(join(workspace, "outbox", "leftover.md"), "leftover\n");
  const second = randomUUID();
  await prepareNodeOutbox({ workspace, stateRoot, executionId: second });
  assert.equal(await exists(join(stateRoot, "generated-stale", second, "leftover.md")), true);
  assert.equal(await exists(join(workspace, "outbox", "leftover.md")), false);
  assert.equal(await exists(join(workspace, "outbox", ".qenbet-outbox")), true);

  const staleRoot = join(stateRoot, "generated-stale");
  const oldId = randomUUID();
  const freshId = randomUUID();
  const operator = "operator-project";
  for (const name of [oldId, freshId, operator]) {
    await mkdir(join(staleRoot, name), { recursive: true });
    await writeFile(join(staleRoot, name, "keep.txt"), name);
  }
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  await utimes(join(staleRoot, oldId), old, old);
  await utimes(join(staleRoot, operator), old, old);
  await prepareNodeOutbox({ workspace, stateRoot, executionId: randomUUID() });
  assert.equal(await exists(join(staleRoot, oldId)), false);
  assert.equal(await exists(join(staleRoot, freshId, "keep.txt")), true);
  assert.equal(await exists(join(staleRoot, operator, "keep.txt")), true);
});

test("Hub startup sweeps only stale UUID incoming directories and preserves state v8", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-incoming-sweep-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const incomingRoot = join(directory, "incoming");
  const oldId = randomUUID();
  const freshId = randomUUID();
  const operator = "operator-incoming";
  for (const name of [oldId, freshId, operator]) {
    await mkdir(join(incomingRoot, name), { recursive: true });
    await writeFile(join(incomingRoot, name, "keep.txt"), name);
  }
  const outside = join(directory, "outside");
  const symlinkedId = randomUUID();
  await mkdir(join(outside, symlinkedId), { recursive: true });
  await writeFile(join(outside, symlinkedId, "keep.txt"), "outside\n");
  await symlink(join(outside, symlinkedId), join(incomingRoot, symlinkedId));
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  await utimes(join(incomingRoot, oldId), old, old);
  await utimes(join(incomingRoot, operator), old, old);
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  await hub.load();
  assert.equal(await exists(join(incomingRoot, oldId)), false);
  assert.equal(await exists(join(incomingRoot, freshId, "keep.txt")), true);
  assert.equal(await exists(join(incomingRoot, operator, "keep.txt")), true, "non-Qenbet entries must be untouched");
  assert.equal(await exists(join(outside, symlinkedId, "keep.txt")), true);
  const saved = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
  assert.equal(saved.version, 10);
});

test("a symlinked incoming root is never pruned", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-incoming-link-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const outside = join(directory, "outside");
  const victim = randomUUID();
  await mkdir(join(outside, victim), { recursive: true });
  await writeFile(join(outside, victim, "keep.txt"), "keep\n");
  await symlink(outside, join(directory, "incoming"));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  await hub.load();
  assert.equal(await exists(join(outside, victim, "keep.txt")), true);
});

test("Hub remote validation accepts the seven media types and rejects another", () => {
  const incoming = join(tmpdir(), `qenbet-remote-media-${randomUUID()}`);
  const cases = [
    ["a.txt", "text/plain"],
    ["a.md", "text/markdown"],
    ["a.csv", "text/csv"],
    ["a.json", "application/json"],
    ["a.pdf", "application/pdf"],
    ["a.png", "image/png"],
    ["a.jpg", "image/jpeg"],
  ];
  const file = ([rel, mediaType]) => ({
    tempId: randomUUID(), rel, name: rel, mediaType, sha256: "a".repeat(64), size: 3,
  });
  const first = validateRemotePull({ incomingDir: incoming, warnings: [], files: cases.slice(0, 4).map(file) });
  assert.deepEqual(first.files.map((entry) => entry.rel), cases.slice(0, 4).map(([rel]) => rel));
  const secondFiles = cases.slice(4).map(file);
  secondFiles.push({ tempId: randomUUID(), rel: "a.bin", name: "a.bin", mediaType: "application/octet-stream", sha256: "a".repeat(64), size: 3 });
  const second = validateRemotePull({ incomingDir: incoming, warnings: [], files: secondFiles });
  assert.deepEqual(second.files.map((entry) => entry.rel), cases.slice(4).map(([rel]) => rel));
  assert.match(second.warnings.map((warning) => warning.reason).join("\n"), /unsupported media type/);
});

const DISCONNECT_POINTS = [
  ["after pull.file before chunks", (socket) => {
    pullEvent(socket, { type: "qenbet.pull.start", fileCount: 1 });
    pullEvent(socket, { type: "qenbet.pull.file", index: 0, rel: "partial.txt", name: "partial.txt", mediaType: "text/plain", size: 5 });
    socket.destroy();
  }],
  ["after chunks before file.end", (socket) => {
    pullEvent(socket, { type: "qenbet.pull.start", fileCount: 1 });
    pullEvent(socket, { type: "qenbet.pull.file", index: 0, rel: "partial.txt", name: "partial.txt", mediaType: "text/plain", size: 5 });
    pullEvent(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("part").toString("base64"), final: false });
    socket.destroy();
  }],
  ["between files", (socket) => {
    pullEvent(socket, { type: "qenbet.pull.start", fileCount: 2 });
    pullEvent(socket, { type: "qenbet.pull.file", index: 0, rel: "done.txt", name: "done.txt", mediaType: "text/plain", size: 3 });
    pullEvent(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("abc").toString("base64"), final: true });
    pullEvent(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256("abc"), size: 3 });
    socket.destroy();
  }],
];

for (const [label, stream] of DISCONNECT_POINTS) {
  test(`a remote disconnect (${label}) retains the reply and binds nothing`, { timeout: 30_000 }, async (t) => {
    const { app, directory, node } = await setupGuardedRemote(t, { onPull(message, socket) { stream(socket); } });
    const posted = await post(app, { text: `@Gate disconnect ${label}`, clientMessageId: `remote-disconnect-${label}` });
    const { execution, state } = await waitForExecution(app, posted.executions[0].id, "failed");
    const reply = replyOf(state, execution);
    assert.equal(reply.text, "remote reply");
    assert.equal(reply.attachments, undefined);
    assert.equal(execution.retrySafe, false);
    const warning = execution.events.find((event) => event.kind === "warning");
    assert.ok(warning);
    assert.match(warning.entries.join("\n"), /pull failed/i);
    assert.equal(JSON.stringify({ error: execution.error, events: execution.events, messages: state.messages }).includes(directory), false);
    await waitForAbsent(join(directory, "incoming", execution.id));
    assert.equal(node.calls.cleanups, 0);
    assert.equal(state.executions.length, 1);
  });
}

test("node prepare refuses a non-directory generated-stale root", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-node-stale-file-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  const stateRoot = join(directory, "state");
  await mkdir(join(workspace, "outbox"), { recursive: true });
  await writeFile(join(workspace, "outbox", ".qenbet-outbox"), "managed by Qenbet\n");
  await writeFile(join(workspace, "outbox", "leftover.md"), "leftover\n");
  await mkdir(stateRoot, { recursive: true });
  await writeFile(join(stateRoot, "generated-stale"), "not a directory\n");
  await assert.rejects(
    prepareNodeOutbox({ workspace, stateRoot, executionId: randomUUID() }),
    (error) => error.code === "OUTBOX_STALE_UNSAFE" && !error.message.includes(directory),
  );
  assert.equal(await exists(join(workspace, "outbox", ".qenbet-outbox")), true);
});

test("a corrupt remote stream fails the turn but retains the reply and binds nothing", { timeout: 30_000 }, async (t) => {
  const { app, directory, node } = await setupGuardedRemote(t, {
    onPull(message, socket) {
      pullEvent(socket, { type: "qenbet.pull.start", fileCount: 1 });
      pullEvent(socket, { type: "qenbet.pull.file", index: 0, rel: "corrupt.txt", name: "corrupt.txt", mediaType: "text/plain", size: 3 });
      pullEvent(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("abc").toString("base64"), final: true });
      pullEvent(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256("abd"), size: 3 });
    },
  });
  const posted = await post(app, { text: "@Gate corrupt", clientMessageId: "remote-corrupt-hub" });
  const { execution, state } = await waitForExecution(app, posted.executions[0].id, "failed");
  const reply = replyOf(state, execution);
  assert.equal(reply.text, "remote reply");
  assert.equal(reply.attachments, undefined);
  assert.equal(execution.retrySafe, false);
  const warning = execution.events.find((event) => event.kind === "warning");
  assert.ok(warning);
  assert.match(warning.entries.join("\n"), /pull failed/i);
  assert.equal(JSON.stringify({ error: execution.error, events: execution.events, messages: state.messages }).includes(directory), false);
  await waitForAbsent(join(directory, "incoming", execution.id));
  assert.equal(node.calls.cleanups, 0);
  assert.equal(state.executions.length, 1);
});

test("a stop after collection and before binding removes copied attachments", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-stop-before-bind-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const storeRoot = join(directory, "attachments");
  await mkdir(storeRoot, { recursive: true });
  const content = "late\n";
  const attachment = {
    id: randomUUID(),
    roomId: "army",
    name: "late.md",
    mediaType: "text/markdown",
    size: content.length,
    sha256: sha256(content),
    createdAt: new Date().toISOString(),
    messageId: null,
    origin: "generated",
    agentId: "gate",
    executionId: "exec-late",
    width: null,
    height: null,
  };
  await writeFile(join(storeRoot, attachment.id), content);
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const execution = { id: "exec-late", status: "running", agentId: "gate", originId: "origin", roomId: "army", events: [], history: [], updatedAt: new Date().toISOString() };
  const origin = { id: "origin", roomId: "army" };
  const agent = { id: "gate", name: "Gate", nodeId: "gate-node", transport: "remote-acp", centralWorkspace: join(directory, "central") };
  hub.state = { messages: [], attachments: [], executions: [execution] };
  let releaseCollection;
  let markCollected;
  const collected = new Promise((resolveCollected) => { markCollected = resolveCollected; });
  const gate = new Promise((resolveGate) => { releaseCollection = resolveGate; });
  let cleanupCalls = 0;
  hub.collectRemoteGeneratedReply = async () => {
    markCollected();
    await gate;
    return { attachments: [attachment], warnings: [], error: null, delivered: [], manifestPath: null, outbox: null, remote: null };
  };
  hub.removeGeneratedSources = async () => { cleanupCalls += 1; };
  const settling = hub.settleGeneratedReply(execution, origin, agent, { answer: "late answer" });
  await collected;
  execution.status = "interrupted";
  releaseCollection();
  await settling;
  assert.equal(cleanupCalls, 0);
  assert.equal(execution.status, "interrupted");
  assert.equal(hub.state.messages.some((message) => message.authorType === "agent"), false);
  assert.equal(hub.state.attachments.length, 0);
  assert.equal(await exists(join(storeRoot, attachment.id)), false, "the copied attachment is removed on stop");
});

test("a long pull failure detail stays bounded and path-free", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-detail-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const execution = { id: randomUUID(), status: "running", agentId: "gate", originId: "origin", roomId: "army", events: [], history: [], updatedAt: new Date().toISOString() };
  const origin = { id: "origin", roomId: "army" };
  const agent = { id: "gate", name: "Gate", nodeId: "gate-node", transport: "remote-acp", centralWorkspace: join(directory, "central") };
  const incoming = join(directory, "incoming", execution.id);
  hub.state = { messages: [], attachments: [], executions: [execution] };
  hub.runtime = {
    controlRequest: async () => {
      throw Object.assign(new Error(`${"x".repeat(1_000)} ${incoming}`), { code: "EIO" });
    },
  };
  const generated = await hub.collectRemoteGeneratedReply(agent, execution, origin);
  assert.match(generated.error, /pull failed \(EIO\)/);
  assert.ok(generated.error.length <= 300, `execution detail is too long: ${generated.error.length}`);
  assert.ok(generated.warnings[0].reason.length <= 200, `warning is too long: ${generated.warnings[0].reason.length}`);
  assert.equal(generated.error.includes(directory), false);
  assert.equal(generated.warnings[0].reason.includes(directory), false);
});

test("Hub remote validation suffixes duplicate display names", () => {
  const incoming = join(tmpdir(), `qenbet-remote-dupe-names-${randomUUID()}`);
  const base = { name: "duplicate.md", mediaType: "text/markdown", sha256: "a".repeat(64), size: 3 };
  const result = validateRemotePull({
    incomingDir: incoming,
    warnings: [],
    files: [
      { ...base, tempId: randomUUID(), rel: "one.md" },
      { ...base, tempId: randomUUID(), rel: "two.md" },
    ],
  });
  assert.deepEqual(result.files.map((file) => file.name), ["duplicate.md", "duplicate-2.md"]);
  assert.deepEqual(result.warnings, []);

  const rejected = validateRemotePull({
    incomingDir: incoming,
    warnings: [],
    files: [
      { tempId: randomUUID(), rel: "bad.md", name: "same.md", mediaType: "application/octet-stream", sha256: "a".repeat(64), size: 3 },
      { tempId: randomUUID(), rel: "ok.md", name: "same.md", mediaType: "text/markdown", sha256: "a".repeat(64), size: 3 },
    ],
  });
  assert.deepEqual(rejected.files.map((file) => file.name), ["same.md"]);
});

function incomingTestHub(directory, executionId, status = "running") {
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const execution = { id: executionId, status, agentId: "gate", originId: "origin", roomId: "army", events: [], history: [], updatedAt: new Date().toISOString() };
  hub.state = { approvals: [], messages: [], attachments: [], executions: [execution] };
  hub.runtime = {
    cancel() {},
    interrupt: async () => {},
    shutdown: async () => {},
    controlRequest: async () => { throw Object.assign(new Error("collect failed"), { code: "EIO" }); },
  };
  return { hub, execution };
}

test("stop and shutdown refuse a symlinked incoming root and preserve the outside victim", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-incoming-root-link-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const outside = join(directory, "outside");
  const stopId = randomUUID();
  const shutdownId = randomUUID();
  for (const id of [stopId, shutdownId]) {
    await mkdir(join(outside, id), { recursive: true });
    await writeFile(join(outside, id, "victim.txt"), "keep\n");
  }
  await symlink(outside, join(directory, "incoming"));

  const stopped = incomingTestHub(directory, stopId);
  await stopped.hub.stopExecution(stopId);
  assert.equal(await exists(join(outside, stopId, "victim.txt")), true);
  assert.equal((await lstat(join(directory, "incoming"))).isSymbolicLink(), true);

  const shutdown = incomingTestHub(directory, shutdownId);
  await shutdown.hub.stop();
  assert.equal(await exists(join(outside, shutdownId, "victim.txt")), true);
  assert.equal((await lstat(join(directory, "incoming"))).isSymbolicLink(), true);
});

test("stop and shutdown remove a normal incoming directory without the collect finally", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-incoming-normal-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const stopId = randomUUID();
  const shutdownId = randomUUID();
  for (const id of [stopId, shutdownId]) {
    await mkdir(join(directory, "incoming", id), { recursive: true });
    await writeFile(join(directory, "incoming", id, "partial.tmp"), "partial\n");
  }

  const stopped = incomingTestHub(directory, stopId);
  await stopped.hub.stopExecution(stopId);
  assert.equal(await exists(join(directory, "incoming", stopId)), false);

  const shutdown = incomingTestHub(directory, shutdownId);
  await shutdown.hub.stop();
  assert.equal(await exists(join(directory, "incoming", shutdownId)), false);
});

test("a final-component incoming symlink removes only the link", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-incoming-final-link-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const executionId = randomUUID();
  const outside = join(directory, "outside");
  await mkdir(join(directory, "incoming"), { recursive: true });
  await mkdir(join(outside, executionId), { recursive: true });
  await writeFile(join(outside, executionId, "victim.txt"), "keep\n");
  await symlink(join(outside, executionId), join(directory, "incoming", executionId));

  const { hub } = incomingTestHub(directory, executionId);
  await hub.stopExecution(executionId);
  assert.equal(await exists(join(directory, "incoming", executionId)), false);
  assert.equal(await exists(join(outside, executionId, "victim.txt")), true);
});

test("remote collect cleanup removes its incoming directory", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-incoming-collect-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const executionId = randomUUID();
  const incoming = join(directory, "incoming", executionId);
  await mkdir(incoming, { recursive: true });
  await writeFile(join(incoming, "partial.tmp"), "partial\n");
  const { hub, execution } = incomingTestHub(directory, executionId);
  const agent = { id: "gate", name: "Gate", nodeId: "gate-node", transport: "remote-acp", centralWorkspace: join(directory, "central") };
  await hub.collectRemoteGeneratedReply(agent, execution, { id: "origin", roomId: "army" });
  assert.equal(await exists(incoming), false);
});

test("remote collect refuses a symlinked incoming root and writes nothing outside", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-incoming-collect-link-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const executionId = randomUUID();
  const outside = join(directory, "outside");
  await mkdir(join(outside, executionId), { recursive: true });
  await symlink(outside, join(directory, "incoming"));
  const { hub, execution } = incomingTestHub(directory, executionId);
  const agent = { id: "gate", name: "Gate", nodeId: "gate-node", transport: "remote-acp", centralWorkspace: join(directory, "central") };
  await assert.rejects(
    hub.collectRemoteGeneratedReply(agent, execution, { id: "origin", roomId: "army" }),
    (error) => error.code === "INCOMING_UNSAFE" && !error.message.includes(directory),
  );
  assert.equal(await exists(join(outside, executionId)), true);
  assert.deepEqual(await readdir(join(outside, executionId)), []);
});
