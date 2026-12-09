import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import { Hub } from "../server/hub.mjs";
import { normalizeAgentEndpoints } from "../connectors/remote-acp/lib.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverScript = resolve(root, "connectors/remote-acp/node-server.mjs");
const proxyScript = resolve(root, "connectors/remote-acp/proxy.mjs");
const harnessScript = resolve(root, "connectors/remote-acp/fake-harness.mjs");
const delay = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await withTimeout(exited, 5_000, "Process shutdown timed out").catch(() => {});
}

async function newDirectory(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  await writeFile(join(directory, "token"), `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  return directory;
}

const defaultAgents = () => [{ agentId: "dell-fake", title: "Dell Test Agent", command: harnessScript }];

async function writeNodeConfig(directory, {
  nodeId = "test-dell",
  listenHost = "127.0.0.1",
  listenPort = 0,
  workspaceRoot = join(directory, "remote-workspaces"),
  stateRoot = join(directory, "remote-state"),
  agents = defaultAgents(),
  includeListenHost = true,
  extra = {},
} = {}) {
  const configPath = join(directory, "node.json");
  const config = {
    nodeId,
    ...(includeListenHost ? { listenHost } : {}),
    listenPort,
    tokenFile: join(directory, "token"),
    workspaceRoot,
    stateRoot,
    ...extra,
    agents,
  };
  await writeFile(configPath, JSON.stringify(config));
  return configPath;
}

async function startNode(directory, options = {}) {
  const configPath = await writeNodeConfig(directory, options);
  const child = spawn(process.execPath, [serverScript, "--config", configPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const listening = await withTimeout(new Promise((resolveReady, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const event = JSON.parse(line);
        if (event.type === "qenbet.listening") resolveReady(event);
      }
    });
    child.once("exit", (code) => reject(new Error(`Node exited with ${code}: ${stderr}`)));
  }), 5_000, "Node startup timed out");
  return { child, port: listening.port, stderr: () => stderr };
}

async function startNodeExpectingRejection(directory, options, pattern) {
  const configPath = await writeNodeConfig(directory, options);
  const child = spawn(process.execPath, [serverScript, "--config", configPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const [code] = await withTimeout(once(child, "exit"), 5_000, "Node did not reject its configuration");
  assert.notEqual(code, 0, `Node unexpectedly accepted the configuration: ${stderr}`);
  assert.match(stderr, pattern);
}

async function writeAgentConfig(directory, port) {
  const configPath = join(directory, "agent.json");
  await writeFile(configPath, JSON.stringify({
    agentId: "dell-fake",
    host: "127.0.0.1",
    port,
    tokenFile: join(directory, "token"),
  }));
  return configPath;
}

class AcpClient {
  constructor(configPath, { expectNode = "test-dell" } = {}) {
    this.child = spawn(process.execPath, [proxyScript, "--config", configPath, "--expect-node", expectNode], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.buffer = "";
    this.stderr = "";
    this.child.stderr.on("data", (chunk) => { this.stderr += chunk.toString("utf8"); });
    this.child.stdout.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8");
      for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.id !== undefined) {
          const pending = this.pending.get(message.id);
          if (!pending) continue;
          this.pending.delete(message.id);
          if (message.error) pending.reject(new Error(`${message.error.code}: ${message.error.message}`));
          else pending.resolve(message.result);
        } else if (message.method) {
          this.notifications.push(message);
        }
      }
    });
    this.child.once("exit", (code) => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error(`Proxy exited with ${code}: ${this.stderr}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const promise = withTimeout(new Promise((resolveRequest, reject) => {
      this.pending.set(id, { resolve: resolveRequest, reject });
    }), 5_000, `${method} timed out: ${this.stderr}`);
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return promise;
  }

  answers() {
    return this.notifications
      .filter((message) => message.params?.update?.sessionUpdate === "agent_message_chunk")
      .map((message) => message.params.update.content?.text ?? "");
  }

  async stop() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = once(this.child, "exit");
    this.child.kill("SIGTERM");
    await exited;
  }
}

// A minimal TCP peer that speaks enough ACP for one prompt and enough of the
// control plane to answer `qenbet/node/describe`. It records the ACP methods
// the Hub actually sends so a test can prove nothing was executed.
async function startScriptedNode({
  nodeId = "test-dell",
  features = ["node-identity/1"],
  workspace = resolve(tmpdir(), `qenbet-scripted-${randomUUID()}`),
  answerDescription = true,
} = {}) {
  const received = [];
  const sockets = new Set();
  let connectionCount = 0;
  const server = net.createServer((socket) => {
    connectionCount += 1;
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
      const rest = buffer.slice(index + 1);
      buffer = "";
      socket.off("data", onHandshake);
      const handshake = JSON.parse(line);
      const lines = (handler) => {
        const feed = (text) => {
          let pending = text;
          for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
            const entry = pending.slice(0, at);
            pending = pending.slice(at + 1);
            if (entry.trim()) handler(JSON.parse(entry));
          }
          return pending;
        };
        let pending = feed(rest);
        socket.on("data", (next) => { pending = feed(pending + next); });
      };
      if (handshake.type === "qenbet.connect") {
        socket.write(`${JSON.stringify({ type: "qenbet.ready", nodeId, hostname: "scripted" })}\n`);
        lines((message) => {
          received.push(message.method);
          if (message.method === "initialize") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } })}\n`);
          else if (message.method === "session/new") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { sessionId: "scripted-session" } })}\n`);
          else if (message.method === "session/load") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`);
          else if (message.method === "session/prompt") {
            socket.write(`${JSON.stringify({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "scripted reply" } } } })}\n`);
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } })}\n`);
          }
        });
        return;
      }
      if (handshake.type === "qenbet.control" && handshake.version === 1) {
        socket.write(`${JSON.stringify({ type: "qenbet.control.ready", version: 1, nodeId, features })}\n`);
        lines((message) => {
          if (message.type !== "qenbet.control.request") return;
          if (message.method === "qenbet/node/describe" && answerDescription && features.includes("node-identity/1")) {
            socket.write(`${JSON.stringify({ type: "qenbet.control.result", id: message.id, result: { nodeId, hostname: "scripted", agentId: handshake.agentId, workspace } })}\n`);
            return;
          }
          if (message.method === "qenbet/generated/prepare") {
            socket.write(`${JSON.stringify({ type: "qenbet.control.result", id: message.id, result: { supported: false } })}\n`);
            return;
          }
          socket.write(`${JSON.stringify({ type: "qenbet.control.result", id: message.id, error: { code: "METHOD_NOT_FOUND", message: "unsupported" } })}\n`);
        });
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
    received,
    connections: () => connectionCount,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

function agentDefinition(directory, { nodeId = "test-dell", centralWorkspace = join(directory, "hub-central") } = {}) {
  return {
    id: "dell-fake",
    name: "Dell Lab",
    nodeId,
    transport: "remote-acp",
    config: join(directory, "agent.json"),
    centralWorkspace,
    color: "pink",
    enabled: true,
  };
}

async function waitForTerminal(hub, executionId, timeout = 15_000) {
  return withTimeout((async () => {
    for (;;) {
      const execution = hub.state.executions.find((candidate) => candidate.id === executionId);
      if (["completed", "failed", "interrupted", "unknown"].includes(execution.status)) return execution;
      await delay(20);
    }
  })(), timeout, `Execution ${executionId} did not finish`);
}

test("node identity match: the node supplies the ACP cwd and labels the reply", { timeout: 30_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-match-");
  const node = await startNode(directory);
  t.after(async () => stopProcess(node.child));
  const configPath = await writeAgentConfig(directory, node.port);
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [agentDefinition(directory)] });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });

  const posted = await hub.post({ text: "@Dell Lab hello identity", clientMessageId: `match-${randomUUID()}`, roomId: "army" });
  const execution = await waitForTerminal(hub, posted.executions[0].id);
  assert.equal(execution.status, "completed", execution.error);

  const nodeWorkspace = await realpath(join(directory, "remote-workspaces", "dell-fake"));
  const cwdRecord = JSON.parse(await readFile(join(directory, "remote-state", "dell-fake", "session-cwd.json"), "utf8"));
  assert.equal(cwdRecord.new, nodeWorkspace, "session/new must use the node-supplied workspace");
  const proof = JSON.parse(await readFile(join(nodeWorkspace, "execution-proof.json"), "utf8"));
  assert.equal(proof.nodeId, "test-dell");
  assert.equal(proof.workspace, nodeWorkspace);
  assert.equal(await readFile(join(nodeWorkspace, "last-prompt.txt"), "utf8"), "@Dell Lab hello identity\n");
  assert.equal(existsSync(join(directory, "hub-central")), false, "the Hub must not create a central workspace for a remote agent");

  const reply = hub.state.messages.find((message) => message.id === execution.resultMessageId);
  assert.equal(reply.nodeId, "test-dell");
  assert.match(reply.text, /Execution node: test-dell/);
  assert.match(reply.text, /Received: @Dell Lab hello identity/);
  assert.ok(execution.events.every((event) => !event.nodeId || event.nodeId === "test-dell"));

  const saved = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
  assert.equal(saved.version, 10);
  const verifiedNodes = saved.nodes.filter((node) => node.nodeId === "test-dell");
  assert.equal(verifiedNodes.length, 1, "the verified node is stored once");
  assert.ok(verifiedNodes[0].lastVerifiedAt, "a successful describe is a verified node observation");
  assert.ok(verifiedNodes[0].lastVerifiedHostname);
  const savedExecution = saved.executions.find((candidate) => candidate.id === execution.id);
  assert.equal("nodeId" in savedExecution, false, "executions must not gain an identity field");
  assert.equal(saved.agentDefinitions[0].centralWorkspace, join(directory, "hub-central"), "stored remote config stays loadable and ignored");
});

test("node identity mismatch fails closed before any prompt reaches the node", { timeout: 30_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-mismatch-");
  const node = await startNode(directory, { nodeId: "mac-mini" });
  t.after(async () => stopProcess(node.child));
  await writeAgentConfig(directory, node.port);
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [agentDefinition(directory, { nodeId: "dell-lab" })] });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });

  const health = await hub.testAgent("dell-fake");
  assert.equal(health.status, "misconfigured");
  assert.match(health.error, /identity mismatch/i);
  assert.match(health.error, /dell-lab/);
  assert.match(health.error, /mac-mini/);

  const posted = await hub.post({ text: "@Dell Lab should never run", clientMessageId: `mismatch-${randomUUID()}`, roomId: "army" });
  const execution = await waitForTerminal(hub, posted.executions[0].id);
  assert.equal(execution.status, "failed");
  assert.match(execution.error, /identity mismatch/i);
  assert.equal(hub.state.messages.some((message) => message.authorType === "agent"), false);

  const nodeWorkspace = await realpath(join(directory, "remote-workspaces", "dell-fake"));
  const stateRoot = await realpath(join(directory, "remote-state", "dell-fake"));
  for (const file of ["execution-proof.json", "last-prompt.txt", "events.jsonl"]) {
    assert.equal(existsSync(join(nodeWorkspace, file)), false, `${file} must not exist: no harness may start`);
  }
  assert.equal(existsSync(join(stateRoot, "session-cwd.json")), false);
  assert.equal(existsSync(join(directory, "hub-central")), false, "there is no central-workspace fallback");
});

test("a node without node-identity support fails explicitly and executes nothing", { timeout: 30_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-oldnode-");
  const scripted = await startScriptedNode({ features: ["generated-files/1"] });
  t.after(async () => scripted.close());
  await writeFile(join(directory, "agent.json"), JSON.stringify({
    agentId: "dell-fake",
    host: "127.0.0.1",
    port: scripted.port,
    tokenFile: join(directory, "token"),
  }));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [agentDefinition(directory)] });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });

  const posted = await hub.post({ text: "@Dell Lab legacy node", clientMessageId: `old-${randomUUID()}`, roomId: "army" });
  const execution = await waitForTerminal(hub, posted.executions[0].id);
  assert.equal(execution.status, "failed");
  assert.match(execution.error, /node-identity\/1/);
  assert.match(execution.error, /no fallback workspace is used/i);
  assert.equal(scripted.received.includes("session/new"), false);
  assert.equal(scripted.received.includes("session/prompt"), false);
  assert.equal(hub.state.messages.some((message) => message.authorType === "agent"), false);
});

test("a mismatched node fails the direct proxy before ACP initialize or prompt", { timeout: 15_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-direct-mismatch-");
  const node = await startNode(directory, { nodeId: "mac-mini" });
  t.after(async () => stopProcess(node.child));
  await writeAgentConfig(directory, node.port);
  const client = new AcpClient(join(directory, "agent.json"), { expectNode: "dell-lab" });
  t.after(async () => client.stop());
  await assert.rejects(client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }));
  assert.match(client.stderr, /identity mismatch/i);
  assert.match(client.stderr, /mac-mini/);
  const nodeWorkspace = await realpath(join(directory, "remote-workspaces", "dell-fake"));
  assert.equal(existsSync(join(nodeWorkspace, "execution-proof.json")), false);
  assert.equal(existsSync(join(nodeWorkspace, "last-prompt.txt")), false);
});

test("round trip, node cwd recording, and resume after proxy restart", { timeout: 30_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-resume-");
  const node = await startNode(directory);
  t.after(async () => stopProcess(node.child));
  const configPath = await writeAgentConfig(directory, node.port);
  const clients = [];
  t.after(async () => { for (const client of clients) await client.stop(); });

  const client = new AcpClient(configPath);
  clients.push(client);
  const initialized = await client.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(initialized.agentInfo.title, "Dell Test Agent");
  assert.equal(initialized.protocolVersion, 1);

  const nodeWorkspace = await realpath(join(directory, "remote-workspaces", "dell-fake"));
  const stateRoot = join(directory, "remote-state", "dell-fake");
  const created = await client.request("session/new", { cwd: nodeWorkspace, mcpServers: [] });
  assert.ok(created.sessionId);
  assert.equal(created.models.currentModelId, "offline-demo");
  const prompted = await client.request("session/prompt", {
    sessionId: created.sessionId,
    prompt: [{ type: "text", text: "hello remote agent" }],
  });
  assert.equal(prompted.stopReason, "end_turn");
  assert.equal(client.answers().length, 1);
  assert.match(client.answers()[0], /Execution node: test-dell/);
  assert.match(client.answers()[0], /Received: hello remote agent/);
  assert.match(client.answers()[0], /no model or paid API call/i);
  assert.equal(JSON.parse(await readFile(join(stateRoot, "session-cwd.json"), "utf8")).new, nodeWorkspace);

  const proof = JSON.parse(await readFile(join(nodeWorkspace, "execution-proof.json"), "utf8"));
  assert.equal(proof.nodeId, "test-dell");
  assert.equal(proof.sessionId, created.sessionId);
  assert.equal(proof.workspace, nodeWorkspace);
  assert.equal(await readFile(join(nodeWorkspace, "last-prompt.txt"), "utf8"), "hello remote agent\n");
  assert.equal(existsSync(join(directory, "central-workspace")), false, "the Hub path never becomes the ACP cwd");

  await client.stop();
  const resumed = new AcpClient(configPath);
  clients.push(resumed);
  await resumed.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const loaded = await resumed.request("session/load", {
    sessionId: created.sessionId,
    cwd: nodeWorkspace,
    mcpServers: [],
  });
  assert.equal(loaded.sessionId, created.sessionId);
  assert.ok(resumed.answers().some((answer) => answer.includes("hello remote agent")));
  await resumed.request("session/prompt", {
    sessionId: created.sessionId,
    prompt: [{ type: "text", text: "after restart" }],
  });
  assert.ok(resumed.answers().some((answer) => answer.includes("Received: after restart")));
  const events = (await readFile(join(nodeWorkspace, "events.jsonl"), "utf8")).trim().split("\n");
  assert.equal(events.length, 2, "Two prompts execute exactly once across the restart");
  const cwdRecord = JSON.parse(await readFile(join(stateRoot, "session-cwd.json"), "utf8"));
  assert.equal(cwdRecord.new, nodeWorkspace);
  assert.equal(cwdRecord.load, nodeWorkspace, "session/load must use the same node workspace");
});

test("two agents on one node receive distinct contained workspace and state directories", { timeout: 30_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-two-");
  const node = await startNode(directory, {
    agents: [
      { agentId: "dell-fake", title: "Dell One", command: harnessScript },
      { agentId: "dell-second", title: "Dell Two", command: harnessScript },
    ],
  });
  t.after(async () => stopProcess(node.child));
  const tokenFile = join(directory, "token");
  await writeFile(join(directory, "agent-one.json"), JSON.stringify({ agentId: "dell-fake", host: "127.0.0.1", port: node.port, tokenFile }));
  await writeFile(join(directory, "agent-two.json"), JSON.stringify({ agentId: "dell-second", host: "127.0.0.1", port: node.port, tokenFile }));
  const definitions = [
    { id: "dell-fake", name: "Dell One", nodeId: "test-dell", transport: "remote-acp", config: join(directory, "agent-one.json"), centralWorkspace: join(directory, "central-one"), color: "pink", enabled: true },
    { id: "dell-second", name: "Dell Two", nodeId: "test-dell", transport: "remote-acp", config: join(directory, "agent-two.json"), centralWorkspace: join(directory, "central-two"), color: "lavender", enabled: true },
  ];
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: definitions });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });

  for (const [index, definition] of definitions.entries()) {
    const posted = await hub.post({ text: `@${definition.name} task ${index}`, clientMessageId: `two-${index}-${randomUUID()}`, roomId: "army" });
    const execution = await waitForTerminal(hub, posted.executions[0].id);
    assert.equal(execution.status, "completed", execution.error);
  }
  const firstWorkspace = await realpath(join(directory, "remote-workspaces", "dell-fake"));
  const secondWorkspace = await realpath(join(directory, "remote-workspaces", "dell-second"));
  assert.notEqual(firstWorkspace, secondWorkspace);
  assert.equal(JSON.parse(await readFile(join(directory, "remote-state", "dell-fake", "session-cwd.json"), "utf8")).new, firstWorkspace);
  assert.equal(JSON.parse(await readFile(join(directory, "remote-state", "dell-second", "session-cwd.json"), "utf8")).new, secondWorkspace);
  assert.equal(existsSync(join(directory, "central-one")), false);
  assert.equal(existsSync(join(directory, "central-two")), false);
});

test("node configuration rejects traversal, wildcard binds, and unsafe roots before spawn", { timeout: 20_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-config-");
  await startNodeExpectingRejection(directory, {
    agents: [{ agentId: "../escape", title: "Escape", command: harnessScript }],
  }, /agentId must be a safe single path segment/);
  await startNodeExpectingRejection(directory, {
    agents: [{ agentId: "/absolute", title: "Absolute", command: harnessScript }],
  }, /agentId must be a safe single path segment/);
  await startNodeExpectingRejection(directory, { listenHost: "0.0.0.0" }, /listenHost must be explicit/);
  // Every textual spelling of the unspecified address must be rejected before
  // the listener opens; a string denylist misses these.
  for (const listenHost of ["::", "[::]", "*", "::0", "0:0:0:0:0:0:0:0", "::ffff:0.0.0.0", "0", "00", "::0.0.0.0"]) {
    await startNodeExpectingRejection(directory, { listenHost }, /listenHost must be explicit/);
  }
  await startNodeExpectingRejection(directory, { includeListenHost: false }, /listenHost is required/);
  await startNodeExpectingRejection(directory, { nodeId: "line\nbreak" }, /single line/);
  for (const nodeId of [".", "..", "..."]) {
    await startNodeExpectingRejection(directory, { nodeId }, /dot-only path segment/);
  }

  const realRoot = join(directory, "real-root");
  await mkdir(realRoot, { recursive: true });
  const linkedRoot = join(directory, "linked-root");
  await symlink(realRoot, linkedRoot);
  await startNodeExpectingRejection(directory, { workspaceRoot: linkedRoot }, /workspaceRoot must not be a symbolic link/);

  const fileRoot = join(directory, "file-root");
  await writeFile(fileRoot, "not a directory\n");
  await startNodeExpectingRejection(directory, { workspaceRoot: fileRoot }, /workspaceRoot must be a directory/);
});

test("a symlinked agent directory fails the connection, not the node process", { timeout: 20_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-linkagent-");
  const workspaceRoot = join(directory, "remote-workspaces");
  const outside = join(directory, "outside");
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(outside, { recursive: true });
  await symlink(outside, join(workspaceRoot, "dell-fake"));
  const node = await startNode(directory, { workspaceRoot });
  t.after(async () => stopProcess(node.child));
  await writeAgentConfig(directory, node.port);
  const client = new AcpClient(join(directory, "agent.json"));
  t.after(async () => client.stop());
  await assert.rejects(client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }));
  assert.match(client.stderr, /Agent workspace rejected/i);
  assert.match(client.stderr, /symbolic link/i);
  assert.equal(node.child.exitCode, null, "the node must survive a rejected agent workspace");
  assert.deepEqual(await readdir(outside), []);
});

test("a missing harness command fails the connection, not the node process", { timeout: 20_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-badcmd-");
  const node = await startNode(directory, {
    agents: [{ agentId: "dell-fake", title: "Broken", command: join(directory, "no-such-harness.mjs") }],
  });
  t.after(async () => stopProcess(node.child));
  await writeAgentConfig(directory, node.port);
  const client = new AcpClient(join(directory, "agent.json"));
  t.after(async () => client.stop());
  await assert.rejects(client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }), /Proxy exited|timed out/i);
  for (let index = 0; index < 50 && !/Cannot find module/i.test(node.stderr()); index += 1) await delay(20);
  assert.match(node.stderr(), /Cannot find module/i);
  assert.equal(node.child.exitCode, null, "a failed harness must not take down the node");
});

test("a mismatched credential is rejected before any harness starts", { timeout: 15_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1a-auth-");
  const node = await startNode(directory);
  t.after(async () => stopProcess(node.child));
  await writeFile(join(directory, "wrong-token"), `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
  const clientConfig = join(directory, "wrong-agent.json");
  await writeFile(clientConfig, JSON.stringify({
    agentId: "dell-fake",
    host: "127.0.0.1",
    port: node.port,
    tokenFile: join(directory, "wrong-token"),
  }));
  const client = new AcpClient(clientConfig);
  t.after(async () => client.stop());
  await assert.rejects(client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }));
  assert.match(client.stderr, /invalid credential/i);
  assert.equal(node.child.exitCode, null);
  const nodeWorkspace = join(directory, "remote-workspaces", "dell-fake");
  assert.equal(existsSync(nodeWorkspace), false, "no agent workspace may be created before the credential is accepted");
});

test("SIGTERM closes an idle connection and a late initialize cannot start a harness", { timeout: 20_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1b-shutdown-");
  const node = await startNode(directory);
  t.after(async () => stopProcess(node.child));
  const socket = net.connect(node.port, "127.0.0.1");
  socket.on("error", () => {});
  await once(socket, "connect");
  const token = (await readFile(join(directory, "token"), "utf8")).trim();
  socket.write(`${JSON.stringify({ type: "qenbet.connect", version: 2, agentId: "dell-fake", token })}\n`);
  socket.setEncoding("utf8");
  let buffer = "";
  const ready = await withTimeout(new Promise((resolveReady, reject) => {
    socket.on("data", function onData(chunk) {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      socket.off("data", onData);
      resolveReady(JSON.parse(buffer.slice(0, index)));
    });
    socket.once("error", reject);
  }), 5_000, "ready frame missing");
  assert.equal(ready.type, "qenbet.ready");

  const exited = once(node.child, "exit");
  node.child.kill("SIGTERM");
  await delay(50);
  socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } })}\n`);
  const [code] = await withTimeout(exited, 5_000, "node shutdown was held open by the idle connection");
  assert.equal(code, 0);
  socket.destroy();
  assert.equal(existsSync(join(directory, "remote-state", "dell-fake", "agent.pid")), false, "a late initialize must not spawn a harness");
});

test("SIGTERM escalates to SIGKILL for a harness that ignores it", { timeout: 30_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1b-stubborn-");
  const stubborn = join(directory, "stubborn-harness.mjs");
  await writeFile(stubborn, [
    `import { writeFileSync } from "node:fs";`,
    `import { join } from "node:path";`,
    `writeFileSync(join(process.env.QENBET_STATE_ROOT, "stubborn.pid"), String(process.pid));`,
    `process.on("SIGTERM", () => {});`,
    `setInterval(() => {}, 1000);`,
    ``,
  ].join("\n"));
  const node = await startNode(directory, { agents: [{ agentId: "dell-fake", title: "Stubborn", command: stubborn }] });
  t.after(async () => stopProcess(node.child));
  await writeAgentConfig(directory, node.port);
  const client = new AcpClient(join(directory, "agent.json"));
  t.after(async () => client.stop());
  const pending = client.request("initialize", { protocolVersion: 1, clientCapabilities: {} }).catch(() => null);
  const pidPath = join(directory, "remote-state", "dell-fake", "stubborn.pid");
  for (let index = 0; index < 200 && !existsSync(pidPath); index += 1) await delay(20);
  assert.equal(existsSync(pidPath), true, "the stubborn harness should have started");
  const pid = Number(await readFile(pidPath, "utf8"));

  const exited = once(node.child, "exit");
  const started = Date.now();
  node.child.kill("SIGTERM");
  const [code] = await withTimeout(exited, 10_000, "node did not finish bounded shutdown");
  assert.equal(code, 1, "a forced shutdown reports failure");
  assert.ok(Date.now() - started >= 2_500, "the node waits a bounded grace period before SIGKILL");
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, false, "the SIGTERM-ignoring harness must be SIGKILLed");
  await pending;
});

// ---------------------------------------------------------------------------
// M4.1b: ordered Hub-side endpoint lists with failover. The node side is
// unchanged: one agent config may name several host:port candidates for the
// same node identity, tried in order, each passing the full handshake.
// ---------------------------------------------------------------------------

async function closedPort() {
  const server = net.createServer();
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

async function writeEndpointAgentConfig(directory, endpoints, { agentId = "dell-fake" } = {}) {
  const configPath = join(directory, "agent-endpoints.json");
  await writeFile(configPath, JSON.stringify({ agentId, endpoints, tokenFile: join(directory, "token") }));
  return configPath;
}

test("M4.1b endpoint lists validate at load and legacy host/port stays unchanged", async () => {
  assert.deepEqual(normalizeAgentEndpoints({ host: "127.0.0.1", port: 43118 }), [{ host: "127.0.0.1", port: 43118 }]);
  const ordered = [{ host: "100.82.43.110", port: 43118 }, { host: "10.66.66.4", port: 43118 }];
  assert.deepEqual(normalizeAgentEndpoints({ endpoints: ordered }), ordered);

  const rejected = [
    [{}, /host and port are required/],
    [{ endpoints: [] }, /non-empty/],
    [{ endpoints: "127.0.0.1" }, /non-empty array/],
    [{ endpoints: [null] }, /must be an object/],
    [{ endpoints: [{ host: 5, port: 1 }] }, /host is required/],
    [{ endpoints: [{ host: "", port: 1 }] }, /host is required/],
    [{ endpoints: [{ host: " tail", port: 1 }] }, /whitespace/],
    [{ endpoints: [{ host: "line\nbreak", port: 1 }] }, /control characters/],
    [{ endpoints: [{ host: "a", port: "1" }] }, /integer between 1 and 65535/],
    [{ endpoints: [{ host: "a", port: 1.5 }] }, /integer between 1 and 65535/],
    [{ endpoints: [{ host: "a", port: 0 }] }, /integer between 1 and 65535/],
    [{ endpoints: [{ host: "a", port: 65_536 }] }, /integer between 1 and 65535/],
    [{ endpoints: [{ host: "a", port: 1 }, { host: "A", port: 1 }] }, /duplicates/],
    [{ endpoints: Array.from({ length: 9 }, (_value, index) => ({ host: `h${index}`, port: 1 })) }, /at most 8/],
    [{ host: "a", port: 1, endpoints: [{ host: "b", port: 2 }] }, /not both/],
  ];
  for (const [input, pattern] of rejected) {
    assert.throws(() => normalizeAgentEndpoints(input), pattern, JSON.stringify(input));
  }
});

test("M4.1b failover: a dead first endpoint falls through and executes on the next", { timeout: 30_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1b-endpoints-failover-");
  const node = await startNode(directory);
  t.after(async () => stopProcess(node.child));
  const deadPort = await closedPort();
  const configPath = await writeEndpointAgentConfig(directory, [
    { host: "127.0.0.1", port: deadPort },
    { host: "127.0.0.1", port: node.port },
  ]);
  const agent = { ...agentDefinition(directory), config: configPath };
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [agent] });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });

  const posted = await hub.post({ text: "@Dell Lab failover hello", clientMessageId: `failover-${randomUUID()}`, roomId: "army" });
  const execution = await waitForTerminal(hub, posted.executions[0].id);
  assert.equal(execution.status, "completed", execution.error);

  const nodeWorkspace = await realpath(join(directory, "remote-workspaces", "dell-fake"));
  const proof = JSON.parse(await readFile(join(nodeWorkspace, "execution-proof.json"), "utf8"));
  assert.equal(proof.nodeId, "test-dell");
  assert.equal(proof.workspace, nodeWorkspace);
  assert.equal(await readFile(join(nodeWorkspace, "last-prompt.txt"), "utf8"), "@Dell Lab failover hello\n");
  assert.equal(JSON.parse(await readFile(join(directory, "remote-state", "dell-fake", "session-cwd.json"), "utf8")).new, nodeWorkspace);
  const reply = hub.state.messages.find((message) => message.id === execution.resultMessageId);
  assert.equal(reply.nodeId, "test-dell");
  const saved = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
  assert.ok(saved.nodes[0].lastVerifiedAt, "the selected endpoint supplies the verified describe");
  assert.ok(saved.nodes[0].lastVerifiedHostname, "the node reports its own hostname");
});

test("M4.1b failover: every endpoint down yields one error naming each host:port and closes sockets", { timeout: 20_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1b-endpoints-down-");
  const silentSockets = new Set();
  const socketClosed = [];
  const silent = net.createServer((socket) => {
    socket.on("error", () => {});
    silentSockets.add(socket);
    // Drain the qenbet.connect frame so a peer FIN surfaces as end/close
    // instead of a paused CLOSE_WAIT socket.
    socket.resume();
    socketClosed.push(once(socket, "close"));
  });
  await new Promise((resolveListen) => silent.listen(0, "127.0.0.1", resolveListen));
  t.after(async () => {
    for (const socket of silentSockets) socket.destroy();
    await new Promise((resolveClose) => silent.close(resolveClose));
  });
  const silentPort = silent.address().port;
  const deadPort = await closedPort();
  const configPath = await writeEndpointAgentConfig(directory, [
    { host: "127.0.0.1", port: silentPort },
    { host: "127.0.0.1", port: deadPort },
  ]);
  const child = spawn(process.execPath, [proxyScript, "--config", configPath, "--expect-node", "test-dell"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, QENBET_ENDPOINT_TIMEOUT_MS: "150" },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const [code] = await withTimeout(once(child, "exit"), 10_000, "proxy did not give up on dead endpoints");
  assert.equal(code, 1);
  assert.match(stderr, /could not connect to node "test-dell"/);
  assert.match(stderr, new RegExp(`127\\.0\\.0\\.1:${silentPort}: no handshake response within 150 ms`));
  assert.match(stderr, new RegExp(`127\\.0\\.0\\.1:${deadPort}: .*ECONNREFUSED`));
  assert.match(stderr, /No local or different-node fallback is used/);
  assert.doesNotMatch(stderr, new RegExp(directory.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "no Hub paths may leak into the failure");
  await withTimeout(Promise.all(socketClosed), 2_000, "a failed endpoint socket was leaked");
  assert.deepEqual((await readdir(directory)).sort(), ["agent-endpoints.json", "token"], "a failed selection writes nothing");
});

test("M4.1b identity: an endpoint answering with the wrong nodeId aborts instead of switching", { timeout: 20_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1b-endpoints-identity-");
  const wrong = await startScriptedNode({ nodeId: "mac-mini" });
  t.after(async () => wrong.close());
  const correctWorkspace = resolve(tmpdir(), `qenbet-endpoints-correct-${randomUUID()}`);
  const correct = await startScriptedNode({ nodeId: "test-dell", workspace: correctWorkspace });
  t.after(async () => correct.close());
  const deadPort = await closedPort();
  const configPath = await writeEndpointAgentConfig(directory, [
    { host: "127.0.0.1", port: deadPort },
    { host: "127.0.0.1", port: wrong.port },
    { host: "127.0.0.1", port: correct.port },
  ]);
  const child = spawn(process.execPath, [proxyScript, "--config", configPath, "--expect-node", "test-dell"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const [code] = await withTimeout(once(child, "exit"), 10_000, "proxy accepted or ignored a wrong-node endpoint");
  assert.equal(code, 1);
  assert.match(stderr, /identity mismatch/i);
  assert.match(stderr, /expected node "test-dell"/);
  assert.match(stderr, /reported "mac-mini"/);
  assert.match(stderr, new RegExp(`127\\.0\\.0\\.1:${wrong.port}`));
  assert.match(stderr, /No fallback is allowed/);
  assert.deepEqual(wrong.received, [], "a wrong node receives no ACP method");
  assert.equal(correct.connections(), 0, "a wrong node aborts the attempt; the next endpoint is never dialed");
});

test("M4.1b control: qenbet/node/describe uses the endpoint that won the ACP handshake", { timeout: 20_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1b-endpoints-control-");
  const workspaceA = resolve(tmpdir(), `qenbet-endpoints-a-${randomUUID()}`);
  const workspaceB = resolve(tmpdir(), `qenbet-endpoints-b-${randomUUID()}`);
  const first = await startScriptedNode({ nodeId: "test-dell", workspace: workspaceA });
  t.after(async () => first.close());
  const second = await startScriptedNode({ nodeId: "test-dell", workspace: workspaceB });
  t.after(async () => second.close());
  const deadPort = await closedPort();
  const configPath = await writeEndpointAgentConfig(directory, [
    { host: "127.0.0.1", port: deadPort },
    { host: "127.0.0.1", port: first.port },
    { host: "127.0.0.1", port: second.port },
  ]);
  const child = spawn(process.execPath, [proxyScript, "--config", configPath, "--expect-node", "test-dell"], {
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  t.after(async () => stopProcess(child));
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  await withTimeout(new Promise((resolveConnected, rejectConnected) => {
    child.stderr.on("data", () => {
      if (/Qenbet connected:/.test(stderr)) resolveConnected();
    });
    child.once("exit", (exitCode) => rejectConnected(new Error(`proxy exited ${exitCode}: ${stderr}`)));
  }), 5_000, "proxy did not complete the ACP handshake");
  assert.match(stderr, new RegExp(`endpoint=127\\.0\\.0\\.1:${first.port}`));

  const sideband = child.stdio[3];
  sideband.setEncoding("utf8");
  const reply = await withTimeout(new Promise((resolveReply, rejectReply) => {
    let buffer = "";
    sideband.on("data", (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        if (message.id === 1) resolveReply(message);
      }
    });
    sideband.write(`${JSON.stringify({ id: 1, method: "qenbet/node/describe", params: {} })}\n`);
  }), 5_000, "describe reply missing");
  assert.equal(reply.result?.nodeId, "test-dell");
  assert.equal(reply.result?.workspace, workspaceA, "describe must be served by the endpoint that carried ACP");
  assert.equal(reply.result?.agentId, "dell-fake");
  assert.equal(second.connections(), 0, "the control channel must never dial a different endpoint");
});

test("M4.1b identity: an invalid endpoint list fails before any dial", { timeout: 15_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-m4-1b-endpoints-invalid-");
  const configPath = await writeEndpointAgentConfig(directory, []);
  const agent = { ...agentDefinition(directory), config: configPath };
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [agent] });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });
  const health = await hub.testAgent("dell-fake");
  assert.equal(health.status, "misconfigured");
  assert.match(health.error, /Invalid agent configuration/i);
  assert.match(health.error, /non-empty/i);
  assert.equal(health.error.includes(directory), false, "the validation error must not leak Hub paths");
});
