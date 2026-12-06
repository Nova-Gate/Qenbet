import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import {
  parseRegistrationRecord,
  registrationTitleIssue,
  validateNodeConfig,
} from "../connectors/remote-acp/lib.mjs";
import { createRegistrationStore } from "../connectors/remote-acp/registration-store.mjs";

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

// Run a probe in a fresh process. Probes that must fail an fs operation patch
// node:fs before importing the module under test, which needs a clean module
// cache; the EMFILE probe also needs its own file-descriptor limit.
async function runProbe(command, args, timeout = 20_000) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const code = await withTimeout(once(child, "exit").then(([exitCode]) => exitCode), timeout, "Probe timed out");
  return { code, stdout, stderr };
}

async function newDirectory(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const token = randomBytes(32).toString("hex");
  await writeFile(join(directory, "token"), `${token}\n`, { mode: 0o600 });
  return { directory, token };
}

function baseNodeConfig(directory, extra = {}) {
  return {
    nodeId: "test-node",
    listenHost: "127.0.0.1",
    listenPort: 0,
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: harnessScript }],
    ...extra,
  };
}

// A harness that proves which command the node executed: it writes its own
// environment and cwd before delegating to the deterministic ACP fake.
async function writeSourceHarness(directory) {
  const path = join(directory, "source-harness.mjs");
  await writeFile(path, [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "writeFileSync(join(process.cwd(), \"source-proof.json\"), `${JSON.stringify({",
    "  argv: process.argv,",
    "  cwd: process.cwd(),",
    "  nodeId: process.env.QENBET_NODE_ID ?? null,",
    "  title: process.env.QENBET_AGENT_TITLE ?? null,",
    "  workspace: process.env.QENBET_WORKSPACE ?? null,",
    "  stateRoot: process.env.QENBET_STATE_ROOT ?? null,",
    "  pid: process.pid,",
    "}, null, 2)}\\n`);",
    `await import(${JSON.stringify(harnessScript)});`,
    "",
  ].join("\n"), { mode: 0o600 });
  return path;
}

async function writeNodeConfig(directory, options) {
  await mkdir(directory, { recursive: true });
  const configPath = join(directory, "node.json");
  await writeFile(configPath, JSON.stringify(options));
  return configPath;
}

async function startNode(directory, options) {
  const configPath = await writeNodeConfig(directory, { listenHost: "127.0.0.1", listenPort: 0, ...options });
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
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "qenbet.listening") resolveReady(event);
      }
    });
    child.once("exit", (code) => reject(new Error(`Node exited with ${code}: ${stderr}`)));
  }), 5_000, "Node startup timed out");
  return { child, port: listening.port, stderr: () => stderr };
}

class ControlClient {
  constructor(socket) {
    this.socket = socket;
    this.pending = new Map();
    this.nextId = 1;
    this.features = [];
    this.nodeId = null;
  }

  static async open(port, token, agentId = "dell-fake") {
    const socket = net.connect(port, "127.0.0.1");
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    const client = new ControlClient(socket);
    let buffer = "";
    const ready = new Promise((resolveReady, rejectReady) => {
      socket.on("data", function onData(chunk) {
        buffer += chunk;
        for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line.trim()) continue;
          let message;
          try { message = JSON.parse(line); } catch { socket.destroy(); rejectReady(new Error(`Bad node frame: ${line}`)); return; }
          if (message.type === "qenbet.control.ready") {
            socket.off("data", onData);
            client.features = Array.isArray(message.features) ? message.features : [];
            client.nodeId = message.nodeId;
            socket.on("data", (next) => client.feed(next));
            resolveReady(client);
            return;
          }
          if (message.type === "qenbet.error") {
            socket.destroy();
            rejectReady(Object.assign(new Error(message.message), { code: "NODE_ERROR" }));
            return;
          }
          rejectReady(new Error(`Unexpected node frame: ${JSON.stringify(message)}`));
          socket.destroy();
          return;
        }
      });
    });
    socket.write(`${JSON.stringify({ type: "qenbet.control", version: 1, agentId, token })}\n`);
    await withTimeout(ready, 5_000, "Control handshake timed out");
    return client;
  }

  feed(chunk) {
    this.buffer = (this.buffer ?? "") + chunk;
    for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.type !== "qenbet.control.result") continue;
      const entry = this.pending.get(message.id);
      if (!entry) continue;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      } else {
        entry.resolve(message.result);
      }
    }
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectRequest(Object.assign(new Error(`${method} timed out`), { code: "TEST_TIMEOUT" }));
      }, 10_000);
      this.pending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
      this.socket.write(`${JSON.stringify({ type: "qenbet.control.request", id, method, params })}\n`);
    });
  }

  close() {
    this.socket.destroy();
  }
}

class AcpClient {
  constructor(configPath, { expectNode = "test-node" } = {}) {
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
      for (const pending of this.pending.values()) pending.reject(new Error(`Proxy exited with ${code}: ${this.stderr}`));
      this.pending.clear();
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const promise = withTimeout(new Promise((resolveRequest, reject) => {
      this.pending.set(id, { resolve: resolveRequest, reject });
    }), 10_000, `${method} timed out: ${this.stderr}`);
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return promise;
  }

  async initialize() {
    return this.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
  }

  async prompt(sessionId, text) {
    const baseline = this.notifications.length;
    const result = await this.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });
    return {
      stopReason: result.stopReason,
      answer: this.notifications.slice(baseline)
        .filter((message) => message.params?.update?.sessionUpdate === "agent_message_chunk")
        .map((message) => message.params.update.content?.text ?? "")
        .join(""),
    };
  }

  async stop() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    const exited = once(this.child, "exit");
    this.child.kill("SIGTERM");
    await withTimeout(exited, 5_000, "Proxy shutdown timed out").catch(() => {});
  }
}

async function acpHandshake(port, { agentId, token }) {
  const socket = net.connect(port, "127.0.0.1");
  socket.setEncoding("utf8");
  socket.on("error", () => {});
  const message = withTimeout(new Promise((resolveMessage, reject) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      try { resolveMessage(JSON.parse(buffer.slice(0, index))); } catch (error) { reject(error); }
    });
  }), 5_000, "ACP handshake timed out");
  socket.write(`${JSON.stringify({ type: "qenbet.connect", version: 2, agentId, token })}\n`);
  const result = await message;
  socket.destroy();
  return result;
}

async function writeConnectorConfig(path, { agentId, port, tokenFile }) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ agentId, host: "127.0.0.1", port, tokenFile }));
}

test("node config validation accepts an optional registration block and rejects unsafe shapes", () => {
  const directory = "/tmp/qenbet-registration-validation";
  const config = baseNodeConfig(directory);
  assert.deepEqual(validateNodeConfig({ ...config }), config);
  const withRegistration = { ...config, registration: { root: "/tmp/regs", sources: ["dell-fake"] } };
  assert.deepEqual(validateNodeConfig({ ...withRegistration }), withRegistration);
  assert.equal(validateNodeConfig({ ...config, registration: { root: "/tmp/regs", sources: ["dell-fake"], maxAgents: 1 } }).registration.maxAgents, 1);
  assert.throws(() => validateNodeConfig({ ...config, registration: "yes" }), /registration must be an object/);
  assert.throws(() => validateNodeConfig({ ...config, registration: { root: "", sources: [] } }), /registration\.root/);
  assert.throws(() => validateNodeConfig({ ...config, registration: { root: "/tmp/regs", sources: "dell-fake" } }), /registration\.sources/);
  assert.throws(() => validateNodeConfig({ ...config, registration: { root: "/tmp/regs", sources: ["dell-fake", "dell-fake"] } }), /duplicates/);
  assert.throws(() => validateNodeConfig({ ...config, registration: { root: "/tmp/regs", sources: ["../evil"] } }), /safe static agent ID/);
  assert.throws(() => validateNodeConfig({ ...config, registration: { root: "/tmp/regs", sources: [], maxAgents: 0 } }), /maxAgents/);
  assert.throws(() => validateNodeConfig({ ...config, registration: { root: "/tmp/regs", sources: [], maxAgents: 33 } }), /maxAgents/);
});

test("registration records are identity-only and titles stay one bounded line", () => {
  const record = parseRegistrationRecord({
    version: 1,
    nodeId: "dell",
    agentId: "researcher",
    title: "Dell Research",
    sourceAgentId: "dell-fake",
    createdAt: "2026-12-06T00:00:00.000Z",
  }, { nodeId: "dell" });
  assert.deepEqual(Object.keys(record).sort(), ["agentId", "createdAt", "nodeId", "sourceAgentId", "title", "version"]);
  assert.throws(() => parseRegistrationRecord({ version: 2 }, { nodeId: "dell" }), /version/);
  assert.throws(() => parseRegistrationRecord({ ...record, version: 1, nodeId: "other" }, { nodeId: "dell" }), /another node/);
  assert.throws(() => parseRegistrationRecord({ ...record, version: 1, agentId: "../escape" }, { nodeId: "dell" }), /agent ID/);
  assert.throws(() => parseRegistrationRecord({ ...record, version: 1, title: "two\nlines" }, { nodeId: "dell" }), /one line/);
  assert.throws(() => parseRegistrationRecord({ ...record, version: 1, sourceAgentId: "bad id" }, { nodeId: "dell" }), /source agent ID/);
  assert.throws(() => parseRegistrationRecord({ ...record, version: 1, createdAt: "not a date" }, { nodeId: "dell" }), /ISO timestamp/);
  assert.equal(registrationTitleIssue("x".repeat(120)), null);
  assert.match(registrationTitleIssue("x".repeat(121)), /at most 120/);
  assert.match(registrationTitleIssue("trailing "), /whitespace/);
  assert.match(registrationTitleIssue("line\u2028separator"), /one line/);
});

async function storeFixture(t, overrides = {}) {
  const { directory } = await newDirectory(t, "qenbet-registration-store-");
  await mkdir(join(directory, "workspaces"), { recursive: true });
  await mkdir(join(directory, "state"), { recursive: true });
  const root = join(directory, "registrations");
  const result = await createRegistrationStore({
    policy: { root, sources: ["dell-fake"], ...overrides.policy },
    fromRoot: (value) => value,
    nodeId: "dell",
    staticAgents: overrides.staticAgents ?? new Map([["dell-fake", { agentId: "dell-fake", title: "Dell Source", command: harnessScript }]]),
    workspaceRoot: overrides.workspaceRoot ?? join(directory, "workspaces"),
    stateRoot: overrides.stateRoot ?? join(directory, "state"),
    tokenFile: overrides.tokenFile ?? join(directory, "token"),
    log: () => {},
  });
  return { directory, root, ...result };
}

test("registration root policy rejects symlinks, overlap, token containment, and unknown sources", async (t) => {
  const base = await newDirectory(t, "qenbet-registration-policy-");
  await mkdir(join(base.directory, "workspaces"), { recursive: true });
  await mkdir(join(base.directory, "state"), { recursive: true });
  const staticAgents = () => new Map([["dell-fake", { agentId: "dell-fake", title: "Dell Source", command: harnessScript }]]);
  const attempt = (policy, overrides = {}) => createRegistrationStore({
    policy,
    fromRoot: (value) => value,
    nodeId: "dell",
    staticAgents: staticAgents(),
    workspaceRoot: join(base.directory, "workspaces"),
    stateRoot: join(base.directory, "state"),
    tokenFile: join(base.directory, "token"),
    log: () => {},
    ...overrides,
  });

  const good = await attempt({ root: join(base.directory, "registrations"), sources: ["dell-fake"] });
  assert.ok(good.store, good.reason);
  assert.equal((await stat(join(base.directory, "registrations"))).mode & 0o777, 0o700);
  assert.equal((await stat(join(base.directory, "registrations", "removed"))).mode & 0o777, 0o700);

  await mkdir(join(base.directory, "real"), { recursive: true });
  await symlink(join(base.directory, "real"), join(base.directory, "linked"));
  const viaSymlink = await attempt({ root: join(base.directory, "linked"), sources: ["dell-fake"] });
  assert.equal(viaSymlink.store, null);
  assert.match(viaSymlink.reason, /symbolic link/);
  assert.deepEqual(await readdir(join(base.directory, "real")), []);

  const insideWorkspace = await attempt({ root: join(base.directory, "workspaces", "regs"), sources: ["dell-fake"] });
  assert.equal(insideWorkspace.store, null);
  assert.match(insideWorkspace.reason, /overlaps workspaceRoot/);

  const containingWorkspace = await attempt({ root: base.directory, sources: ["dell-fake"] });
  assert.equal(containingWorkspace.store, null);
  assert.match(containingWorkspace.reason, /overlaps/);

  await mkdir(join(base.directory, "token-root"), { recursive: true });
  const tokenInside = join(base.directory, "token-root", "token");
  await writeFile(tokenInside, `${"x".repeat(64)}\n`);
  const containingToken = await attempt({ root: join(base.directory, "token-root"), sources: ["dell-fake"] }, { tokenFile: tokenInside });
  assert.equal(containingToken.store, null);
  assert.match(containingToken.reason, /contains the connector token file/);

  const unknownSource = await attempt({ root: join(base.directory, "registrations-2"), sources: ["not-static"] });
  assert.equal(unknownSource.store, null);
  assert.match(unknownSource.reason, /not a static agent/);
});

test("store lifecycle: idempotent registration, tombstones, and no default cap", async (t) => {
  const fixture = await storeFixture(t);
  const { store, root } = fixture;
  assert.ok(store);

  // Forty registrations with no maxAgents prove the default is unlimited.
  for (let index = 0; index < 40; index += 1) {
    const result = await store.register({ agentId: `agent-${index}`, title: `Agent ${index}`, sourceAgentId: "dell-fake" });
    assert.equal(result.created, true);
  }
  const listed = await store.list();
  assert.equal(listed.supported, true);
  assert.equal(listed.maxAgents, null);
  assert.equal(listed.agents.filter((agent) => agent.managed).length, 40);
  assert.equal(listed.agents.filter((agent) => !agent.managed).length, 1);
  assert.ok(listed.agents.filter((agent) => agent.managed).every((agent) => agent.available === true));

  const again = await store.register({ agentId: "agent-0", title: "Agent 0", sourceAgentId: "dell-fake" });
  assert.equal(again.created, false);
  assert.equal(again.agent.agentId, "agent-0");
  await assert.rejects(store.register({ agentId: "agent-0", title: "Different", sourceAgentId: "dell-fake" }), (error) => error.code === "AGENT_EXISTS");
  await assert.rejects(store.register({ agentId: "dell-fake", title: "Static", sourceAgentId: "dell-fake" }), (error) => error.code === "AGENT_STATIC");
  await assert.rejects(store.register({ agentId: "miss", title: "Missing", sourceAgentId: "other" }), (error) => error.code === "SOURCE_UNAVAILABLE");
  await assert.rejects(store.register({ agentId: "bad id", title: "Bad", sourceAgentId: "dell-fake" }), (error) => error.code === "REGISTRATION_INVALID");
  await assert.rejects(store.register({ agentId: "line", title: "two\nlines", sourceAgentId: "dell-fake" }), (error) => error.code === "REGISTRATION_INVALID");

  const recordPath = join(root, "agent-0.json");
  assert.equal((await stat(recordPath)).mode & 0o777, 0o600);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  assert.deepEqual(Object.keys(record).sort(), ["agentId", "createdAt", "nodeId", "sourceAgentId", "title", "version"]);
  assert.equal(record.version, 1);
  assert.equal(record.nodeId, "dell");
  for (const forbidden of ["command", "args", "env", "workspace", "state", "token"]) {
    assert.equal(Object.hasOwn(record, forbidden), false, `registration record must not carry ${forbidden}`);
  }

  assert.deepEqual(await store.unregister("agent-0"), { removed: true, agentId: "agent-0" });
  assert.equal((await store.resolve("agent-0")).reason, "removed");
  await assert.rejects(store.unregister("agent-0"), (error) => error.code === "AGENT_UNKNOWN");
  await assert.rejects(store.register({ agentId: "agent-0", title: "Agent 0", sourceAgentId: "dell-fake" }), (error) => error.code === "AGENT_REMOVED");
  await assert.rejects(store.unregister("dell-fake"), (error) => error.code === "AGENT_STATIC");
  assert.equal((await readdir(join(root, "removed"))).includes("agent-0.json"), true);

  // A second store over the same directory sees the first store's files with no
  // restart, and a concurrent create is decided by exactly one link() winner.
  const second = await createRegistrationStore({
    policy: { root, sources: ["dell-fake"] },
    fromRoot: (value) => value,
    nodeId: "dell",
    staticAgents: new Map([["dell-fake", { agentId: "dell-fake", command: harnessScript }]]),
    workspaceRoot: join(fixture.directory, "workspaces"),
    stateRoot: join(fixture.directory, "state"),
    tokenFile: join(fixture.directory, "token"),
    log: () => {},
  });
  const racer = `race-${randomBytes(4).toString("hex")}`;
  const [left, right] = await Promise.all([
    store.register({ agentId: racer, title: "Racer", sourceAgentId: "dell-fake" }),
    second.store.register({ agentId: racer, title: "Racer", sourceAgentId: "dell-fake" }),
  ]);
  assert.equal([left.created, right.created].filter(Boolean).length, 1);
  assert.equal((await second.store.resolve(racer)).agent.command, harnessScript);
});

test("store with a removed source refuses the clone and marks it unavailable", async (t) => {
  const directory = await newDirectory(t, "qenbet-registration-source-");
  await mkdir(join(directory.directory, "workspaces"), { recursive: true });
  await mkdir(join(directory.directory, "state"), { recursive: true });
  const root = join(directory.directory, "registrations");
  const sources = new Map([
    ["dell-fake", { agentId: "dell-fake", command: harnessScript }],
    ["other", { agentId: "other", command: harnessScript }],
  ]);
  const created = await createRegistrationStore({
    policy: { root, sources: ["dell-fake", "other"] },
    fromRoot: (value) => value,
    nodeId: "dell",
    staticAgents: sources,
    workspaceRoot: join(directory.directory, "workspaces"),
    stateRoot: join(directory.directory, "state"),
    tokenFile: join(directory.directory, "token"),
    log: () => {},
  });
  await created.store.register({ agentId: "clone", title: "Clone", sourceAgentId: "dell-fake" });

  const remaining = new Map([["other", { agentId: "other", command: harnessScript }]]);
  const shrunk = await createRegistrationStore({
    policy: { root, sources: ["other"] },
    fromRoot: (value) => value,
    nodeId: "dell",
    staticAgents: remaining,
    workspaceRoot: join(directory.directory, "workspaces"),
    stateRoot: join(directory.directory, "state"),
    tokenFile: join(directory.directory, "token"),
    log: () => {},
  });
  const resolved = await shrunk.store.resolve("clone");
  assert.equal(resolved.agent, null);
  assert.equal(resolved.reason, "source");
  assert.match(resolved.detail, /dell-fake/);
  const listed = await shrunk.store.list();
  assert.equal(listed.agents.find((agent) => agent.agentId === "clone").available, false);
});

test("malformed registration files are quarantined without stopping valid records", async (t) => {
  const fixture = await storeFixture(t);
  const { store, root } = fixture;
  await store.register({ agentId: "keeper", title: "Keeper", sourceAgentId: "dell-fake" });
  await writeFile(join(root, "broken.json"), "{not json\n");
  await writeFile(join(root, "mismatch.json"), `${JSON.stringify({
    version: 1, nodeId: "dell", agentId: "different", title: "Mismatch", sourceAgentId: "dell-fake", createdAt: "2026-12-06T00:00:00.000Z",
  })}\n`);
  await writeFile(join(root, "bad name.json"), "{}\n");
  await symlink(join(root, "keeper.json"), join(root, "linked.json"));

  const listed = await store.list();
  assert.deepEqual(listed.agents.filter((agent) => agent.managed).map((agent) => agent.agentId), ["keeper"]);
  const quarantined = await readdir(join(root, "quarantine"));
  assert.equal(quarantined.length, 4);
  assert.equal(quarantined.some((name) => name.startsWith("broken.json.")), true);
  assert.equal(quarantined.some((name) => name.startsWith("linked.json.")), true);
  assert.equal((await store.resolve("keeper")).agent.command, harnessScript);
  // The quarantined files are gone from the active namespace and do not come
  // back on a second scan.
  assert.equal((await store.list()).agents.filter((agent) => agent.managed).length, 1);
});

// A single node config with two listeners proves the store is shared: a
// registration written through listener A is resolved by listener B on its
// next handshake, and the child runs the source agent's approved command in the
// new agent's own workspace.
test("two node processes share registrations and run the source command", { timeout: 60_000 }, async (t) => {
  const { directory, token } = await newDirectory(t, "qenbet-selfserve-two-");
  const source = await writeSourceHarness(directory);
  const shared = {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    listeners: {
      a: { dir: join(directory, "a"), workspaceRoot: join(directory, "workspaces-a"), stateRoot: join(directory, "state-a") },
      b: { dir: join(directory, "b"), workspaceRoot: join(directory, "workspaces-b"), stateRoot: join(directory, "state-b") },
    },
    registration: { root: join(directory, "registrations"), sources: ["dell-fake"] },
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: source }],
  };
  const optionsFor = (listener) => ({
    nodeId: shared.nodeId,
    tokenFile: shared.tokenFile,
    workspaceRoot: listener.workspaceRoot,
    stateRoot: listener.stateRoot,
    registration: shared.registration,
    agents: shared.agents,
  });
  const nodeA = await startNode(shared.listeners.a.dir, optionsFor(shared.listeners.a));
  const nodeB = await startNode(shared.listeners.b.dir, optionsFor(shared.listeners.b));
  t.after(async () => { await stopProcess(nodeA.child); await stopProcess(nodeB.child); });

  const controlA = await ControlClient.open(nodeA.port, token);
  t.after(() => controlA.close());
  const controlB = await ControlClient.open(nodeB.port, token);
  t.after(() => controlB.close());
  assert.deepEqual(controlA.features.sort(), ["agent-registration/1", "generated-files/1", "node-identity/1"]);
  assert.deepEqual(controlB.features.sort(), ["agent-registration/1", "generated-files/1", "node-identity/1"]);

  const agentId = `a${randomBytes(16).toString("hex")}`;
  const registered = await controlA.request("qenbet/agents/register", {
    agentId,
    title: "Dell Research",
    sourceAgentId: "dell-fake",
  });
  assert.equal(registered.created, true);
  assert.equal(registered.agent.title, "Dell Research");
  assert.equal(registered.agent.sourceAgentId, "dell-fake");

  const listA = await controlA.request("qenbet/agents/list", {});
  const listB = await controlB.request("qenbet/agents/list", {});
  assert.deepEqual(listA, listB, "both listeners must report an identical shared store");
  assert.equal(listB.agents.find((agent) => agent.agentId === agentId)?.available, true);

  // The static ACP path is unchanged.
  const staticConfig = join(directory, "static-agent.json");
  await writeConnectorConfig(staticConfig, { agentId: "dell-fake", port: nodeB.port, tokenFile: shared.tokenFile });
  const staticClient = new AcpClient(staticConfig, { expectNode: "dell" });
  t.after(() => staticClient.stop());
  await staticClient.initialize();
  const staticSession = await staticClient.request("session/new", {});
  const staticReply = await staticClient.prompt(staticSession.sessionId, "static path");
  assert.match(staticReply.answer, /Dell Source/);

  const generatedConfig = join(directory, "generated-agent.json");
  await writeConnectorConfig(generatedConfig, { agentId, port: nodeB.port, tokenFile: shared.tokenFile });
  let clone = new AcpClient(generatedConfig, { expectNode: "dell" });
  const initialized = await clone.initialize();
  assert.equal(initialized.agentInfo.title, "Dell Research");
  const session = await clone.request("session/new", {});
  const reply = await clone.prompt(session.sessionId, "hello from listener B");
  assert.match(reply.answer, /Dell Research is online/);
  assert.match(reply.answer, /Execution node: dell/);
  const workspace = join(directory, "workspaces-b", agentId);
  const proof = JSON.parse(await readFile(join(workspace, "source-proof.json"), "utf8"));
  assert.equal(proof.cwd, workspace);
  assert.equal(proof.workspace, workspace);
  assert.equal(proof.stateRoot, join(directory, "state-b", agentId));
  assert.equal(proof.nodeId, "dell");
  assert.equal(proof.title, "Dell Research");
  assert.equal(resolve(proof.argv[1]), resolve(source), "the child must execute the source agent's command file");
  await clone.stop();

  // Restart listener B: the registration is durable and resolves without any
  // reload signal.
  await stopProcess(nodeB.child);
  const restartedB = await startNode(shared.listeners.b.dir, optionsFor(shared.listeners.b));
  t.after(async () => { await stopProcess(restartedB.child); });
  // The listener gets a new ephemeral port; the registration is what persists.
  await writeConnectorConfig(generatedConfig, { agentId, port: restartedB.port, tokenFile: shared.tokenFile });
  clone = new AcpClient(generatedConfig, { expectNode: "dell" });
  assert.equal((await clone.initialize()).agentInfo.title, "Dell Research");
  const restartedSession = await clone.request("session/new", {});
  assert.match((await clone.prompt(restartedSession.sessionId, "after restart")).answer, /Dell Research is online/);
  await clone.stop();

  // Unregistering through the other listener removes the identity everywhere;
  // the new handshake is refused with the removed explanation and the old
  // workspace is retained.
  await delay(100);
  assert.deepEqual(await controlA.request("qenbet/agents/unregister", { agentId }), { removed: true, agentId });
  const rejected = await acpHandshake(restartedB.port, { agentId, token });
  assert.equal(rejected.type, "qenbet.error");
  assert.match(rejected.message, /registration was removed/i);
  assert.equal((await readFile(join(workspace, "source-proof.json"), "utf8")).includes("Dell Research"), true);
  await assert.rejects(controlA.request("qenbet/agents/unregister", { agentId }), (error) => error.code === "AGENT_UNKNOWN");
  await assert.rejects(controlA.request("qenbet/agents/register", { agentId, title: "Dell Research", sourceAgentId: "dell-fake" }), (error) => error.code === "AGENT_REMOVED");
});

test("an active ACP connection blocks unregister until it closes", { timeout: 30_000 }, async (t) => {
  const { directory, token } = await newDirectory(t, "qenbet-selfserve-busy-");
  const source = await writeSourceHarness(directory);
  const node = await startNode(join(directory, "node"), {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    registration: { root: join(directory, "registrations"), sources: ["dell-fake"] },
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: source }],
  });
  t.after(async () => { await stopProcess(node.child); });
  const control = await ControlClient.open(node.port, token);
  t.after(() => control.close());
  const agentId = `a${randomBytes(16).toString("hex")}`;
  await control.request("qenbet/agents/register", { agentId, title: "Busy Agent", sourceAgentId: "dell-fake" });

  const config = join(directory, "busy-agent.json");
  await writeConnectorConfig(config, { agentId, port: node.port, tokenFile: join(directory, "token") });
  const client = new AcpClient(config, { expectNode: "dell" });
  await client.initialize();
  await assert.rejects(control.request("qenbet/agents/unregister", { agentId }), (error) => error.code === "AGENT_BUSY");
  await assert.rejects(control.request("qenbet/agents/unregister", { agentId: "dell-fake" }), (error) => error.code === "AGENT_STATIC");
  await client.stop();

  let removed = false;
  for (let attempt = 0; attempt < 40 && !removed; attempt += 1) {
    try {
      await control.request("qenbet/agents/unregister", { agentId });
      removed = true;
    } catch (error) {
      assert.equal(error.code, "AGENT_BUSY", error.message);
      await delay(50);
    }
  }
  assert.equal(removed, true, "unregister must succeed after the ACP connection closes");
});

test("an abandoned handshake never leaves the agent busy", { timeout: 30_000 }, async (t) => {
  const { directory, token } = await newDirectory(t, "qenbet-selfserve-abandon-");
  const source = await writeSourceHarness(directory);
  const node = await startNode(join(directory, "node"), {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    registration: { root: join(directory, "registrations"), sources: ["dell-fake"] },
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: source }],
  });
  t.after(async () => { await stopProcess(node.child); });
  const control = await ControlClient.open(node.port, token);
  t.after(() => control.close());
  const agentId = `a${randomBytes(16).toString("hex")}`;
  await control.request("qenbet/agents/register", { agentId, title: "Abandoned Agent", sourceAgentId: "dell-fake" });

  // A valid handshake that disconnects before reading qenbet.ready. The node is
  // still resolving the record and creating directories, so the close may land
  // before serveAcp attaches its close listener. An abandoned handshake must
  // never count as an active connection.
  const socket = net.connect(node.port, "127.0.0.1");
  socket.on("error", () => {});
  socket.end(`${JSON.stringify({ type: "qenbet.connect", version: 2, agentId, token })}\n`);
  await delay(250);

  const removed = await control.request("qenbet/agents/unregister", { agentId });
  assert.deepEqual(removed, { removed: true, agentId });
});

test("a non-EEXIST lock open failure leaves another listener's lock untouched", { timeout: 30_000 }, async (t) => {
  const { directory } = await newDirectory(t, "qenbet-selfserve-lock-");
  const rootDir = join(directory, "registrations");
  await mkdir(rootDir, { mode: 0o700 });
  const lockPath = join(rootDir, ".register.lock");
  const foreign = `${JSON.stringify({ pid: 424242, at: new Date().toISOString() })}\n`;
  await writeFile(lockPath, foreign, { mode: 0o600 });
  const probe = join(directory, "emfile-probe.mjs");
  const storeUrl = resolve(root, "connectors/remote-acp/registration-store.mjs");
  await writeFile(probe, [
    'import { open } from "node:fs/promises";',
    `import { RegistrationStore } from ${JSON.stringify(storeUrl)};`,
    `const store = new RegistrationStore({ root: ${JSON.stringify(rootDir)}, nodeId: "dell", sources: new Set(["dell-fake"]), staticAgents: new Map([["dell-fake", { agentId: "dell-fake", title: "Source", command: "x" }]]), log: () => {} });`,
    "const fds = [];",
    'try { for (;;) fds.push(await open("/dev/null", "r")); } catch {}',
    'try { await store.register({ agentId: "a1", title: "Lock Probe", sourceAgentId: "dell-fake" }); console.log("UNEXPECTED"); }',
    'catch (error) { console.log(error.code ?? "NO_CODE"); }',
    "",
  ].join("\n"));
  // A low descriptor limit makes open(lockPath, "wx") fail with EMFILE while
  // another listener's lock file exists; that error must never remove the lock.
  const result = await runProbe("/bin/sh", ["-c", `ulimit -n 64; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(probe)}`]);
  assert.equal(result.stdout.trim(), "REGISTRATION_IO", result.stderr);
  assert.equal(await readFile(lockPath, "utf8"), foreign, "a failed lock open must not unlink another listener's lock");
});

test("a failed record write leaves no temporary file behind", { timeout: 30_000 }, async (t) => {
  const { directory } = await newDirectory(t, "qenbet-selfserve-temp-");
  const rootDir = join(directory, "registrations");
  await mkdir(rootDir, { mode: 0o700 });
  const probe = join(directory, "write-failure-probe.mjs");
  const storeUrl = resolve(root, "connectors/remote-acp/registration-store.mjs");
  await writeFile(probe, [
    'import { createRequire } from "node:module";',
    "const require = createRequire(import.meta.url);",
    'const fs = require("node:fs");',
    "const realOpen = fs.promises.open;",
    "fs.promises.open = async (path, ...rest) => {",
    "  const handle = await realOpen(path, ...rest);",
    '  if (String(path).endsWith(".tmp")) {',
    '    handle.writeFile = async () => { throw Object.assign(new Error("injected write failure"), { code: "EIO" }); };',
    "  }",
    "  return handle;",
    "};",
    `const { RegistrationStore } = await import(${JSON.stringify(storeUrl)});`,
    `const store = new RegistrationStore({ root: ${JSON.stringify(rootDir)}, nodeId: "dell", sources: new Set(["dell-fake"]), staticAgents: new Map([["dell-fake", { agentId: "dell-fake", title: "Source", command: "x" }]]), log: () => {} });`,
    'try { await store.register({ agentId: "a1", title: "Temp Probe", sourceAgentId: "dell-fake" }); console.log("UNEXPECTED"); }',
    'catch (error) { console.log(error.code ?? "NO_CODE"); }',
    "",
  ].join("\n"));
  const result = await runProbe(process.execPath, [probe]);
  assert.equal(result.stdout.trim(), "REGISTRATION_IO", result.stderr);
  assert.deepEqual(await readdir(rootDir), [], "the temp identity file must be removed after a failed write");
});

test("an existing registration root is tightened to 0700", async (t) => {
  const { directory } = await newDirectory(t, "qenbet-selfserve-rootmode-");
  await mkdir(join(directory, "workspaces"), { recursive: true });
  await mkdir(join(directory, "state"), { recursive: true });
  const rootDir = join(directory, "registrations");
  await mkdir(rootDir, { mode: 0o755 });
  await chmod(rootDir, 0o755);
  const created = await createRegistrationStore({
    policy: { root: rootDir, sources: ["dell-fake"] },
    fromRoot: (value) => value,
    nodeId: "dell",
    staticAgents: new Map([["dell-fake", { agentId: "dell-fake", title: "Dell Source", command: harnessScript }]]),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    tokenFile: join(directory, "token"),
    log: () => {},
  });
  assert.equal(created.reason, null);
  assert.ok(created.store);
  assert.equal((await stat(rootDir)).mode & 0o777, 0o700);
});

test("maxAgents is optional and enforced only when configured", { timeout: 30_000 }, async (t) => {
  const { directory, token } = await newDirectory(t, "qenbet-selfserve-limit-");
  const source = await writeSourceHarness(directory);
  const node = await startNode(join(directory, "node"), {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    registration: { root: join(directory, "registrations"), sources: ["dell-fake"], maxAgents: 1 },
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: source }],
  });
  t.after(async () => { await stopProcess(node.child); });
  const control = await ControlClient.open(node.port, token);
  t.after(() => control.close());
  const first = `a${randomBytes(16).toString("hex")}`;
  assert.equal((await control.request("qenbet/agents/register", { agentId: first, title: "One", sourceAgentId: "dell-fake" })).created, true);
  await assert.rejects(
    control.request("qenbet/agents/register", { agentId: `a${randomBytes(16).toString("hex")}`, title: "Two", sourceAgentId: "dell-fake" }),
    (error) => error.code === "AGENT_LIMIT",
  );
  assert.equal((await control.request("qenbet/agents/list", {})).maxAgents, 1);
});

test("many registrations succeed through the protocol when no cap is configured", { timeout: 30_000 }, async (t) => {
  const { directory, token } = await newDirectory(t, "qenbet-selfserve-many-");
  const source = await writeSourceHarness(directory);
  const node = await startNode(join(directory, "node"), {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    registration: { root: join(directory, "registrations"), sources: ["dell-fake"] },
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: source }],
  });
  t.after(async () => { await stopProcess(node.child); });
  const control = await ControlClient.open(node.port, token);
  t.after(() => control.close());
  for (let index = 0; index < 40; index += 1) {
    const result = await control.request("qenbet/agents/register", {
      agentId: `a${index.toString(16).padStart(32, "0")}`,
      title: `Agent ${index}`,
      sourceAgentId: "dell-fake",
    });
    assert.equal(result.created, true);
  }
  const listed = await control.request("qenbet/agents/list", {});
  assert.equal(listed.maxAgents, null);
  assert.equal(listed.agents.filter((agent) => agent.managed).length, 40);
});

test("a registration block is a kill switch: absence advertises nothing and writes nothing", { timeout: 30_000 }, async (t) => {
  const { directory, token } = await newDirectory(t, "qenbet-selfserve-off-");
  const source = await writeSourceHarness(directory);
  const node = await startNode(join(directory, "node"), {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: source }],
  });
  t.after(async () => { await stopProcess(node.child); });
  const control = await ControlClient.open(node.port, token);
  t.after(() => control.close());
  assert.deepEqual(control.features.sort(), ["generated-files/1", "node-identity/1"]);
  await assert.rejects(control.request("qenbet/agents/list", {}), (error) => error.code === "REGISTRATION_DISABLED");
  await assert.rejects(
    control.request("qenbet/agents/register", { agentId: `a${randomBytes(16).toString("hex")}`, title: "Nope", sourceAgentId: "dell-fake" }),
    (error) => error.code === "REGISTRATION_DISABLED",
  );
  assert.equal((await readdir(directory)).includes("registrations"), false);

  const staticConfig = join(directory, "static.json");
  await writeConnectorConfig(staticConfig, { agentId: "dell-fake", port: node.port, tokenFile: join(directory, "token") });
  const staticClient = new AcpClient(staticConfig, { expectNode: "dell" });
  t.after(() => staticClient.stop());
  await staticClient.initialize();
  const session = await staticClient.request("session/new", {});
  assert.match((await staticClient.prompt(session.sessionId, "still here")).answer, /Dell Source/);
});

test("an unsafe registration root disables registration loudly but serves static agents", { timeout: 30_000 }, async (t) => {
  const { directory, token } = await newDirectory(t, "qenbet-selfserve-unsafe-");
  const source = await writeSourceHarness(directory);
  await mkdir(join(directory, "real-root"), { recursive: true });
  await symlink(join(directory, "real-root"), join(directory, "registrations"));
  const node = await startNode(join(directory, "node"), {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    registration: { root: join(directory, "registrations"), sources: ["dell-fake"] },
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: source }],
  });
  t.after(async () => { await stopProcess(node.child); });
  const control = await ControlClient.open(node.port, token);
  t.after(() => control.close());
  assert.deepEqual(control.features.sort(), ["generated-files/1", "node-identity/1"]);
  await assert.rejects(control.request("qenbet/agents/list", {}), (error) => error.code === "REGISTRATION_DISABLED");
  assert.match(node.stderr(), /agent registration disabled: .*symbolic link/);
  assert.deepEqual(await readdir(join(directory, "real-root")), []);

  const staticConfig = join(directory, "static.json");
  await writeConnectorConfig(staticConfig, { agentId: "dell-fake", port: node.port, tokenFile: join(directory, "token") });
  const staticClient = new AcpClient(staticConfig, { expectNode: "dell" });
  t.after(() => staticClient.stop());
  await staticClient.initialize();
  const session = await staticClient.request("session/new", {});
  assert.match((await staticClient.prompt(session.sessionId, "static")).answer, /Dell Source/);
});

test("removing the source agent disables its clones with a clear error", { timeout: 30_000 }, async (t) => {
  const { directory, token } = await newDirectory(t, "qenbet-selfserve-source-");
  const source = await writeSourceHarness(directory);
  const nodeDirectory = join(directory, "node");
  const registration = { root: join(directory, "registrations"), sources: ["dell-fake", "other"] };
  const first = await startNode(nodeDirectory, {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    registration,
    agents: [
      { agentId: "dell-fake", title: "Dell Source", command: source },
      { agentId: "other", title: "Other Source", command: source },
    ],
  });
  const control = await ControlClient.open(first.port, token);
  const agentId = `a${randomBytes(16).toString("hex")}`;
  await control.request("qenbet/agents/register", { agentId, title: "Clone", sourceAgentId: "dell-fake" });
  control.close();
  await stopProcess(first.child);

  const second = await startNode(nodeDirectory, {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "workspaces"),
    stateRoot: join(directory, "state"),
    registration: { root: join(directory, "registrations"), sources: ["other"] },
    agents: [{ agentId: "other", title: "Other Source", command: source }],
  });
  t.after(async () => { await stopProcess(second.child); });
  const shrunk = await ControlClient.open(second.port, token, "other");
  t.after(() => shrunk.close());
  const listed = await shrunk.request("qenbet/agents/list", {});
  assert.equal(listed.agents.find((agent) => agent.agentId === agentId).available, false);
  const rejected = await acpHandshake(second.port, { agentId, token });
  assert.equal(rejected.type, "qenbet.error");
  assert.match(rejected.message, /source agent "dell-fake" is not available/i);
});

// ---- Proxy gating for older nodes ------------------------------------------

async function startFeatureNode({ features, onControl }) {
  const received = [];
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
      const handshake = JSON.parse(line);
      if (handshake.type === "qenbet.connect") {
        socket.write(`${JSON.stringify({ type: "qenbet.ready", nodeId: "test-node", hostname: "scripted" })}\n`);
        return;
      }
      if (handshake.type !== "qenbet.control") {
        socket.destroy();
        return;
      }
      socket.write(`${JSON.stringify({ type: "qenbet.control.ready", version: 1, nodeId: "test-node", features })}\n`);
      let rest = buffer;
      const consume = (text) => {
        let pending = text;
        for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
          const entry = pending.slice(0, at);
          pending = pending.slice(at + 1);
          if (!entry.trim()) continue;
          const message = JSON.parse(entry);
          if (message.type !== "qenbet.control.request") continue;
          received.push({ method: message.method, params: message.params });
          onControl(message, socket);
        }
        return pending;
      };
      rest = consume(rest);
      socket.on("data", (next) => { rest = consume(rest + next); });
    };
    socket.on("data", onHandshake);
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    port,
    received,
    close: () => new Promise((resolveClose) => {
      for (const socket of sockets) socket.destroy();
      server.close(resolveClose);
    }),
  };
}

async function startDirectProxy(directory, port) {
  const token = randomBytes(32).toString("hex");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "token"), `${token}\n`, { mode: 0o600 });
  const configPath = join(directory, "agent.json");
  await writeFile(configPath, JSON.stringify({ agentId: "dell-fake", host: "127.0.0.1", port, tokenFile: join(directory, "token") }));
  const child = spawn(process.execPath, [proxyScript, "--config", configPath, "--expect-node", "test-node"], {
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  const sideband = child.stdio[3];
  const pending = new Map();
  let nextId = 1;
  let closed = false;
  let buffer = "";
  sideband.setEncoding("utf8");
  sideband.on("data", (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (message.error) entry.reject(Object.assign(new Error(message.error.message), { code: message.error.code }));
      else entry.resolve(message.result);
    }
  });
  sideband.once("close", () => {
    closed = true;
    for (const entry of pending.values()) entry.reject(new Error("sideband closed"));
    pending.clear();
  });
  const request = (method, params = {}) => {
    if (closed) return Promise.reject(new Error("sideband closed"));
    const id = nextId++;
    const promise = withTimeout(new Promise((resolveRequest, rejectRequest) => {
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
    }), 5_000, `${method} timed out`);
    sideband.write(`${JSON.stringify({ id, method, params })}\n`);
    return promise;
  };
  return { child, request };
}

test("proxy refuses registration methods locally on a node without the feature", { timeout: 20_000 }, async (t) => {
  const node = await startFeatureNode({
    features: ["generated-files/1", "node-identity/1"],
    onControl: () => {},
  });
  const directory = await mkdtemp(join(tmpdir(), "qenbet-registration-old-proxy-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); await node.close(); });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(() => stopProcess(proxy.child));
  const agentId = `a${randomBytes(16).toString("hex")}`;
  await assert.rejects(
    proxy.request("qenbet/agents/register", { agentId, title: "Old Node", sourceAgentId: "dell-fake" }),
    (error) => error.code === "NODE_FEATURE_UNSUPPORTED",
  );
  await assert.rejects(proxy.request("qenbet/agents/list", {}), (error) => error.code === "NODE_FEATURE_UNSUPPORTED");
  await assert.rejects(proxy.request("qenbet/agents/unregister", { agentId }), (error) => error.code === "NODE_FEATURE_UNSUPPORTED");
  assert.deepEqual(node.received, [], "no registration method may reach a node without the feature");
  assert.equal(proxy.child.exitCode, null, "the proxy must stay alive after a refused feature request");
});

test("proxy forwards registration methods and keeps the control channel open", { timeout: 20_000 }, async (t) => {
  const agentResult = { created: true, agent: { agentId: "pending", title: "Forwarded", sourceAgentId: "dell-fake", createdAt: "2026-12-06T00:00:00.000Z", managed: true, available: true } };
  const node = await startFeatureNode({
    features: ["generated-files/1", "node-identity/1", "agent-registration/1"],
    onControl(message, socket) {
      if (message.method === "qenbet/agents/list") {
        socket.write(`${JSON.stringify({ type: "qenbet.control.result", id: message.id, result: { supported: true, nodeId: "test-node", maxAgents: null, sources: ["dell-fake"], agents: [] } })}\n`);
      } else if (message.method === "qenbet/agents/register") {
        socket.write(`${JSON.stringify({ type: "qenbet.control.result", id: message.id, result: { ...agentResult, agent: { ...agentResult.agent, agentId: message.params.agentId, title: message.params.title } } })}\n`);
      } else if (message.method === "qenbet/agents/unregister") {
        socket.write(`${JSON.stringify({ type: "qenbet.control.result", id: message.id, result: { removed: true, agentId: message.params.agentId } })}\n`);
      } else {
        socket.write(`${JSON.stringify({ type: "qenbet.control.result", id: message.id, error: { code: "METHOD_NOT_FOUND", message: "no" } })}\n`);
      }
    },
  });
  const directory = await mkdtemp(join(tmpdir(), "qenbet-registration-proxy-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); await node.close(); });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(() => stopProcess(proxy.child));
  const agentId = `a${randomBytes(16).toString("hex")}`;
  const listed = await proxy.request("qenbet/agents/list", {});
  assert.equal(listed.supported, true);
  const registered = await proxy.request("qenbet/agents/register", { agentId, title: "Forwarded", sourceAgentId: "dell-fake" });
  assert.equal(registered.agent.agentId, agentId);
  assert.equal(registered.agent.title, "Forwarded");
  assert.deepEqual(await proxy.request("qenbet/agents/unregister", { agentId }), { removed: true, agentId });
  const forwarded = node.received.filter((entry) => entry.method.startsWith("qenbet/agents/"));
  assert.deepEqual(forwarded.map((entry) => entry.method), ["qenbet/agents/list", "qenbet/agents/register", "qenbet/agents/unregister"]);
  assert.deepEqual(forwarded[1].params, { agentId, title: "Forwarded", sourceAgentId: "dell-fake" });
  assert.equal(JSON.stringify(forwarded[1].params).includes("command"), false);
});
