import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { Hub } from "../server/hub.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverScript = resolve(root, "server/server.mjs");
const nodeServerScript = resolve(root, "connectors/remote-acp/node-server.mjs");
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
  await withTimeout(exited, 10_000, "Process shutdown timed out").catch(() => {});
}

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

async function freePort() {
  const server = net.createServer();
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

async function startNode(directory, options) {
  await mkdir(directory, { recursive: true });
  const configPath = join(directory, "node.json");
  await writeFile(configPath, JSON.stringify({ listenHost: "127.0.0.1", listenPort: 0, ...options }));
  const child = spawn(process.execPath, [nodeServerScript, "--config", configPath], {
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
  return { child, port: listening.port, stderr: () => stderr, configPath };
}

async function writeSourceHarness(directory) {
  const path = join(directory, "source-harness.mjs");
  await writeFile(path, [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "writeFileSync(join(process.cwd(), \"source-proof.json\"), `${JSON.stringify({ cwd: process.cwd(), title: process.env.QENBET_AGENT_TITLE ?? null, nodeId: process.env.QENBET_NODE_ID ?? null }, null, 2)}\\n`);",
    `await import(${JSON.stringify(harnessScript)});`,
    "",
  ].join("\n"), { mode: 0o600 });
  return path;
}

const timestamp = () => new Date().toISOString();

function baseState({ nodes, agentDefinitions }) {
  return {
    version: 10,
    nodes,
    rooms: [{ id: "army", name: "Army", purpose: "", global: true, agentIds: [] }],
    teams: [],
    tasks: [],
    messages: [],
    executions: [],
    approvals: [],
    attachments: [],
    attachmentReceipts: {},
    receipts: {},
    agentDefinitions,
    agents: [],
  };
}

function nodeRecord(nodeId, name = nodeId) {
  const at = timestamp();
  return { nodeId, name, createdAt: at, updatedAt: at, lastVerifiedAt: null, lastVerifiedHostname: null };
}

function bootstrapDefinition({ id, name, nodeId, config }) {
  return {
    id,
    name,
    nodeId,
    transport: "remote-acp",
    config,
    centralWorkspace: "runtime/hub/central",
    color: "pink",
    enabled: true,
  };
}

async function startHub(t, directory, state) {
  const statePath = join(directory, "hub-state.json");
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const agentsPath = join(directory, "seed-agents.json");
  await writeFile(agentsPath, "[]\n");
  const child = spawn(process.execPath, [
    serverScript,
    "--host", "127.0.0.1",
    "--port", "0",
    "--state", statePath,
    "--agents", agentsPath,
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const ready = await withTimeout(new Promise((resolveReady, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "qenbet.ready") resolveReady(event);
      }
    });
    child.once("exit", (code) => reject(new Error(`Hub exited with ${code}: ${stderr}`)));
  }), 10_000, "Hub startup timed out");
  t.after(() => stopProcess(child));
  return { child, base: new URL(ready.url), statePath, stderr: () => stderr };
}

async function request(app, path, options) {
  const response = await fetch(new URL(path, app.base), options);
  const value = await response.json();
  assert.ok(response.ok, `${path} returned ${response.status}: ${JSON.stringify(value)}`);
  return { value, status: response.status };
}

async function requestError(app, path, options, status) {
  const response = await fetch(new URL(path, app.base), options);
  const value = await response.json();
  assert.equal(response.status, status, JSON.stringify(value));
  return value;
}

const jsonOptions = (method, value) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(value),
});

// fetch() refuses to send a spoofed Host header, so exercise the loopback guard
// over a raw socket where the Host header is written exactly as a foreign
// client would.
function rawStatus(base, path, headers, method = "GET", body = null) {
  return new Promise((resolveStatus, reject) => {
    const request = http.request({
      host: base.hostname,
      port: base.port,
      path,
      method,
      headers,
    }, (response) => {
      response.resume();
      response.on("end", () => resolveStatus(response.statusCode));
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function readState(app) {
  return JSON.parse(await readFile(app.statePath, "utf8"));
}

const nodeListing = (extra = {}) => ({
  supported: true,
  nodeId: "dell",
  maxAgents: null,
  sources: ["dell-fake"],
  agents: [{ agentId: "dell-fake", title: "Dell Source", managed: false, available: true }],
  ...extra,
});

// In-process Hub with one valid bootstrap config and a scripted control
// channel, so dropped-reply and reconnect scenarios run without a live node.
async function scriptedRegistrationHub(t, prefix, controlRequest) {
  const { directory } = await newDirectory(t, prefix);
  await writeFile(join(directory, "token"), `${"z".repeat(64)}\n`);
  const hubDirectory = join(directory, "hub");
  await mkdir(hubDirectory, { recursive: true });
  const bootstrapPath = join(hubDirectory, "agent.json");
  await writeFile(bootstrapPath, JSON.stringify({ agentId: "dell-fake", host: "127.0.0.1", port: 9, tokenFile: "token" }));
  const hub = new Hub({
    root,
    statePath: join(directory, "hub-state.json"),
    agents: [bootstrapDefinition({ id: "bootstrap", name: "Dell Source", nodeId: "dell", config: bootstrapPath })],
    attachmentGcIntervalMs: 0,
  });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });
  hub.runtime.controlRequest = controlRequest;
  return { directory, hubDirectory, hub };
}

// A real node plus a Hub seeded with one node and one manually configured
// remote ACP bootstrap agent. The node is the only authority for the command:
// the Hub writes an identity-only connector config and names a source agent.
async function selfServeFixture(t, prefix = "qenbet-selfserve-hub-") {
  const { directory, token } = await newDirectory(t, prefix);
  const source = await writeSourceHarness(directory);
  const node = await startNode(join(directory, "node"), {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "node-workspaces"),
    stateRoot: join(directory, "node-state"),
    registration: { root: join(directory, "registrations"), sources: ["dell-fake"] },
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: source }],
  });
  t.after(() => stopProcess(node.child));
  const hubDirectory = join(directory, "hub");
  await mkdir(hubDirectory, { recursive: true });
  const bootstrapPath = join(hubDirectory, "agent.json");
  await writeFile(bootstrapPath, JSON.stringify({
    agentId: "dell-fake",
    host: "127.0.0.1",
    port: node.port,
    tokenFile: "token",
  }));
  const state = baseState({
    nodes: [nodeRecord("dell", "Dell")],
    agentDefinitions: [bootstrapDefinition({ id: "bootstrap", name: "Dell Source", nodeId: "dell", config: bootstrapPath })],
  });
  const app = await startHub(t, directory, state);
  return { directory, token, node, hubDirectory, bootstrapPath, app };
}

test("Hub lists capability, registers an agent, writes an identity-only config, and removes it", { timeout: 60_000 }, async (t) => {
  const fixture = await selfServeFixture(t);
  const { app, hubDirectory, token, node } = fixture;

  const listed = (await request(app, "/api/nodes/dell/agents")).value;
  assert.equal(listed.nodeId, "dell");
  assert.equal(listed.supported, true);
  assert.equal(listed.reachable, true);
  assert.deepEqual(listed.sources, ["dell-fake"]);
  assert.equal(listed.bootstrapAgentId, "dell-fake");
  assert.equal(listed.agents.length, 1);
  assert.equal(listed.agents[0].managed, false);
  assert.equal(listed.agents[0].agentId, "dell-fake");

  const created = await request(app, "/api/nodes/dell/agents", jsonOptions("POST", { name: "Dell-Research" }));
  assert.equal(created.status, 201);
  const { agent, nodeAgent, config } = created.value;
  assert.equal(agent.name, "Dell-Research");
  assert.equal(agent.nodeId, "dell");
  assert.equal(agent.transport, "remote-acp");
  assert.equal(agent.enabled, true);
  assert.match(nodeAgent.agentId, /^a[0-9a-f]{32}$/);
  assert.equal(nodeAgent.title, "Dell-Research");
  assert.equal(nodeAgent.sourceAgentId, "dell-fake");
  assert.equal(nodeAgent.created, true);

  const generated = join(hubDirectory, "generated");
  assert.equal((await stat(generated)).mode & 0o777, 0o700);
  const configPath = join(generated, `${nodeAgent.agentId}.json`);
  assert.equal(resolve(configPath).startsWith(`${resolve(generated)}/`), true);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  const generatedConfig = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(Object.keys(generatedConfig).sort(), ["agentId", "createdAt", "generatedBy", "host", "nodeId", "port", "tokenFile"]);
  assert.equal(generatedConfig.agentId, nodeAgent.agentId);
  assert.equal(generatedConfig.generatedBy, "qenbet-hub/1");
  assert.equal(generatedConfig.nodeId, "dell");
  assert.equal(generatedConfig.port, node.port);
  assert.equal(generatedConfig.tokenFile, join(fixture.directory, "token"));
  assert.equal(generatedConfig.tokenFile.startsWith("/"), true);
  assert.equal(resolve(generatedConfig.tokenFile), generatedConfig.tokenFile, "tokenFile must be absolute, not a relative path");
  const serialized = JSON.stringify(generatedConfig);
  assert.equal(serialized.includes(token), false, "the generated config must never contain the token value");
  for (const forbidden of ["command", "args", "env", "workspace", "state"]) {
    assert.equal(Object.hasOwn(generatedConfig, forbidden), false, `generated config must not carry ${forbidden}`);
  }
  assert.equal(node.stderr().includes(token), false, "node logs must never contain the token value");
  assert.equal(app.stderr().includes(token), false, "Hub logs must never contain the token value");

  const state = await readState(app);
  assert.equal(state.version, 10);
  assert.deepEqual(Object.keys(state.nodes[0]).sort(), ["createdAt", "lastVerifiedAt", "lastVerifiedHostname", "name", "nodeId", "updatedAt"]);
  assert.equal(state.agentDefinitions.length, 2);
  assert.equal(JSON.stringify(state).includes(token), false, "Hub state must never contain the token value");
  const stored = state.agentDefinitions.find((definition) => definition.id === agent.id);
  assert.equal(stored.config, config);
  assert.equal(stored.transport, "remote-acp");

  const after = (await request(app, "/api/nodes/dell/agents")).value;
  assert.equal(after.supported, true);
  assert.equal(after.agents.length, 2);
  const managed = after.agents.find((entry) => entry.agentId === nodeAgent.agentId);
  assert.equal(managed.managed, true);
  assert.equal(managed.available, true);
  assert.equal(managed.title, "Dell-Research");

  const duplicate = await requestError(app, "/api/nodes/dell/agents", jsonOptions("POST", { name: "Dell-Research" }), 409);
  assert.equal(duplicate.code, "AGENT_NAME_TAKEN");
  const badSource = await requestError(app, "/api/nodes/dell/agents", jsonOptions("POST", { name: "Wrong-Source", sourceAgentId: "not-static" }), 409);
  assert.equal(badSource.code, "SOURCE_UNAVAILABLE");
  assert.equal((await readState(app)).agentDefinitions.length, 2);

  const tested = (await request(app, `/api/agents/${agent.id}/test`, { method: "POST" })).value;
  assert.equal(tested.status, "available");

  const removed = (await request(app, `/api/agents/${agent.id}`, { method: "DELETE" })).value;
  assert.equal(removed.revocation, "confirmed");
  const afterDelete = (await request(app, "/api/nodes/dell/agents")).value;
  assert.deepEqual(afterDelete.agents.map((entry) => entry.agentId), ["dell-fake"]);
  await assert.rejects(readFile(configPath), (error) => error.code === "ENOENT");
  const finalState = await readState(app);
  assert.equal(finalState.agentDefinitions.length, 1);
  assert.equal(finalState.version, 10);
});

test("Hub refuses old, registration-disabled, and unreachable nodes without side effects", { timeout: 60_000 }, async (t) => {
  const { directory } = await newDirectory(t, "qenbet-selfserve-refuse-");
  const source = await writeSourceHarness(directory);

  // Old node: the software has no registration feature at all.
  const oldNode = await startNode(join(directory, "old-node"), {
    nodeId: "old",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "old-workspaces"),
    stateRoot: join(directory, "old-state"),
    agents: [{ agentId: "dell-fake", title: "Old Source", command: source }],
  });
  t.after(() => stopProcess(oldNode.child));

  // Disabled node: the config has a registration block but its root is unsafe,
  // so the node advertises no feature and writes nothing.
  await mkdir(join(directory, "real-root"), { recursive: true });
  await symlink(join(directory, "real-root"), join(directory, "registrations"));
  const disabledNode = await startNode(join(directory, "disabled-node"), {
    nodeId: "disabled",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "disabled-workspaces"),
    stateRoot: join(directory, "disabled-state"),
    registration: { root: join(directory, "registrations"), sources: ["dell-fake"] },
    agents: [{ agentId: "dell-fake", title: "Disabled Source", command: source }],
  });
  t.after(() => stopProcess(disabledNode.child));

  const downPort = await freePort();
  const hubDirectory = join(directory, "hub");
  await mkdir(hubDirectory, { recursive: true });
  const writeBootstrap = async (name, port) => {
    const path = join(hubDirectory, `${name}.json`);
    await writeFile(path, JSON.stringify({ agentId: "dell-fake", host: "127.0.0.1", port, tokenFile: "token" }));
    return path;
  };
  const oldConfig = await writeBootstrap("old", oldNode.port);
  const disabledConfig = await writeBootstrap("disabled", disabledNode.port);
  const downConfig = await writeBootstrap("down", downPort);
  const state = baseState({
    nodes: [nodeRecord("old"), nodeRecord("disabled"), nodeRecord("down")],
    agentDefinitions: [
      bootstrapDefinition({ id: "old-bootstrap", name: "Old Source", nodeId: "old", config: oldConfig }),
      bootstrapDefinition({ id: "disabled-bootstrap", name: "Disabled Source", nodeId: "disabled", config: disabledConfig }),
      bootstrapDefinition({ id: "down-bootstrap", name: "Down Source", nodeId: "down", config: downConfig }),
    ],
  });
  const app = await startHub(t, directory, state);
  const generated = join(hubDirectory, "generated");

  const oldListing = (await request(app, "/api/nodes/old/agents")).value;
  assert.equal(oldListing.supported, false);
  assert.equal(oldListing.reachable, true);
  assert.equal(oldListing.error.code, "NODE_FEATURE_UNSUPPORTED");
  const oldPost = await requestError(app, "/api/nodes/old/agents", jsonOptions("POST", { name: "Too-Old" }), 501);
  assert.equal(oldPost.code, "NODE_FEATURE_UNSUPPORTED");

  const disabledListing = (await request(app, "/api/nodes/disabled/agents")).value;
  assert.equal(disabledListing.supported, false);
  assert.equal(disabledListing.reachable, true);
  assert.equal(disabledListing.error.code, "NODE_FEATURE_UNSUPPORTED");
  const disabledPost = await requestError(app, "/api/nodes/disabled/agents", jsonOptions("POST", { name: "Disabled-Agent" }), 501);
  assert.equal(disabledPost.code, "NODE_FEATURE_UNSUPPORTED");
  assert.deepEqual(await readdir(join(directory, "real-root")), [], "an unsafe node root must stay empty");

  const downListing = (await request(app, "/api/nodes/down/agents")).value;
  assert.equal(downListing.supported, false);
  assert.equal(downListing.reachable, false);
  assert.equal(downListing.error.code, "NODE_UNREACHABLE");
  const downPost = await requestError(app, "/api/nodes/down/agents", jsonOptions("POST", { name: "Unreachable-Agent" }), 502);
  assert.equal(downPost.code, "NODE_UNREACHABLE");

  assert.deepEqual(await readdir(generated).catch(() => []), [], "a refused registration must leave no generated config");
  assert.equal((await readState(app)).agentDefinitions.length, 3);

  const foreignHost = await rawStatus(app.base, "/api/nodes/old/agents", { Host: "evil.example" });
  assert.equal(foreignHost, 403);
  const crossSite = await rawStatus(app.base, "/api/nodes/old/agents", { "Sec-Fetch-Site": "cross-site" });
  assert.equal(crossSite, 403);
  const foreignOrigin = await rawStatus(app.base, "/api/nodes/old/agents", {
    Host: `127.0.0.1:${app.base.port}`,
    Origin: "https://evil.example",
    "Content-Type": "application/json",
  }, "POST", JSON.stringify({ name: "Cross-Origin" }));
  assert.equal(foreignOrigin, 403);
  assert.equal((await readState(app)).agentDefinitions.length, 3, "a refused cross-origin POST must not register anything");
});

test("a Hub agent write failure rolls the node registration back in order", { timeout: 30_000 }, async (t) => {
  const { directory } = await newDirectory(t, "qenbet-selfserve-rollback-");
  const token = "x".repeat(64);
  await writeFile(join(directory, "token"), `${token}\n`);
  const hubDirectory = join(directory, "hub");
  await mkdir(hubDirectory, { recursive: true });
  const bootstrapPath = join(hubDirectory, "agent.json");
  await writeFile(bootstrapPath, JSON.stringify({ agentId: "dell-fake", host: "127.0.0.1", port: 9, tokenFile: "token" }));
  const statePath = join(directory, "hub-state.json");
  const hub = new Hub({ root, statePath, hostname: "test-hub", agents: [bootstrapDefinition({ id: "bootstrap", name: "Dell Source", nodeId: "dell", config: bootstrapPath })], attachmentGcIntervalMs: 0 });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });
  assert.deepEqual(hub.state.nodes.map((node) => node.nodeId), ["dell", "test-hub"]);

  const calls = [];
  hub.runtime.controlRequest = async (agentId, method, params = {}) => {
    calls.push({ method, params });
    if (method === "qenbet/agents/list") {
      return {
        supported: true,
        nodeId: "dell",
        maxAgents: null,
        sources: ["dell-fake"],
        agents: [{ agentId: "dell-fake", title: "Dell Source", managed: false, available: true }],
      };
    }
    if (method === "qenbet/agents/register") {
      return {
        created: true,
        agent: { agentId: params.agentId, title: params.title, sourceAgentId: params.sourceAgentId, createdAt: timestamp(), managed: true, available: true },
      };
    }
    if (method === "qenbet/agents/unregister") return { removed: true, agentId: params.agentId };
    throw Object.assign(new Error("unexpected control method"), { code: "METHOD_NOT_FOUND" });
  };
  // The Hub allocates the node-side ID itself; the test reads it from the
  // register call rather than assuming a value.
  let registeredNodeAgentId = null;
  const realCreateAgent = hub.createAgent.bind(hub);
  hub.createAgent = async () => {
    calls.push({ method: "createAgent" });
    throw Object.assign(new Error("Simulated Hub write failure."), { status: 500 });
  };
  try {
    await assert.rejects(
      hub.registerNodeAgent("dell", { name: "Rollback-Agent" }),
      (error) => error.code === "REGISTRATION_ROLLED_BACK"
        && /rolled back/.test(error.message)
        && /^a[0-9a-f]{32}$/.test(error.details?.nodeAgentId ?? ""),
    );
  } finally {
    hub.createAgent = realCreateAgent;
  }
  registeredNodeAgentId = calls[1].params.agentId;
  assert.deepEqual(calls.map((entry) => entry.method), ["qenbet/agents/list", "qenbet/agents/register", "createAgent", "qenbet/agents/unregister"]);
  assert.deepEqual(Object.keys(calls[1].params).sort(), ["agentId", "sourceAgentId", "title"]);
  assert.deepEqual(Object.keys(calls[3].params).sort(), ["agentId"]);
  assert.equal(calls[3].params.agentId, registeredNodeAgentId);
  assert.deepEqual(await readdir(join(hubDirectory, "generated")), []);
  assert.equal(hub.state.agentDefinitions.length, 1);
});

test("an incomplete rollback reports the node identity instead of hiding it", { timeout: 30_000 }, async (t) => {
  const { directory } = await newDirectory(t, "qenbet-selfserve-rollback-fail-");
  await writeFile(join(directory, "token"), `${"y".repeat(64)}\n`);
  const hubDirectory = join(directory, "hub");
  await mkdir(hubDirectory, { recursive: true });
  const bootstrapPath = join(hubDirectory, "agent.json");
  await writeFile(bootstrapPath, JSON.stringify({ agentId: "dell-fake", host: "127.0.0.1", port: 9, tokenFile: "token" }));
  const hub = new Hub({
    root,
    statePath: join(directory, "hub-state.json"),
    agents: [bootstrapDefinition({ id: "bootstrap", name: "Dell Source", nodeId: "dell", config: bootstrapPath })],
    attachmentGcIntervalMs: 0,
  });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });
  hub.runtime.controlRequest = async (agentId, method, params = {}) => {
    if (method === "qenbet/agents/list") {
      return {
        supported: true,
        nodeId: "dell",
        maxAgents: null,
        sources: ["dell-fake"],
        agents: [{ agentId: "dell-fake", title: "Dell Source", managed: false, available: true }],
      };
    }
    if (method === "qenbet/agents/register") {
      return {
        created: true,
        agent: { agentId: params.agentId, title: params.title, sourceAgentId: params.sourceAgentId, createdAt: timestamp(), managed: true, available: true },
      };
    }
    if (method === "qenbet/agents/unregister") throw Object.assign(new Error("The node store is unavailable."), { code: "AGENT_IO" });
    throw Object.assign(new Error("unexpected"), { code: "METHOD_NOT_FOUND" });
  };
  hub.createAgent = async () => { throw Object.assign(new Error("Hub refused the agent."), { status: 422 }); };
  await assert.rejects(
    hub.registerNodeAgent("dell", { name: "Stuck-Agent" }),
    (error) => error.code === "ROLLBACK_FAILED"
      && /may still be registered/.test(error.message)
      && /^a[0-9a-f]{32}$/.test(error.details?.nodeAgentId ?? ""),
  );
  const generated = await readdir(join(hubDirectory, "generated"));
  assert.equal(generated.length, 1, "the generated config stays for reconciliation when the node is not cleaned");
  assert.equal(hub.state.agentDefinitions.length, 1);
});

test("a path-like node ID never becomes a filesystem path", { timeout: 60_000 }, async (t) => {
  const { directory } = await newDirectory(t, "qenbet-selfserve-traversal-");
  const source = await writeSourceHarness(directory);
  const node = await startNode(join(directory, "node"), {
    nodeId: "dell",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "node-workspaces"),
    stateRoot: join(directory, "node-state"),
    registration: { root: join(directory, "registrations"), sources: ["dell-fake"] },
    agents: [{ agentId: "dell-fake", title: "Dell Source", command: source }],
  });
  t.after(() => stopProcess(node.child));
  // A second node advertises a path-like identity. The Hub must treat it as an
  // opaque label for routing and config naming, never as a filesystem path.
  const evilNode = await startNode(join(directory, "evil-node"), {
    nodeId: "../evil",
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "evil-workspaces"),
    stateRoot: join(directory, "evil-state"),
    registration: { root: join(directory, "evil-registrations"), sources: ["dell-fake"] },
    agents: [{ agentId: "dell-fake", title: "Evil Source", command: source }],
  });
  t.after(() => stopProcess(evilNode.child));
  const hubDirectory = join(directory, "hub");
  await mkdir(hubDirectory, { recursive: true });
  const bootstrapPath = join(hubDirectory, "agent.json");
  await writeFile(bootstrapPath, JSON.stringify({ agentId: "dell-fake", host: "127.0.0.1", port: node.port, tokenFile: "token" }));
  const evilBootstrapPath = join(hubDirectory, "evil-agent.json");
  await writeFile(evilBootstrapPath, JSON.stringify({ agentId: "dell-fake", host: "127.0.0.1", port: evilNode.port, tokenFile: "token" }));
  const state = baseState({
    nodes: [nodeRecord("dell"), nodeRecord("../evil", "Evil")],
    agentDefinitions: [
      bootstrapDefinition({ id: "bootstrap", name: "Dell Source", nodeId: "dell", config: bootstrapPath }),
      bootstrapDefinition({ id: "evil-bootstrap", name: "Evil Source", nodeId: "../evil", config: evilBootstrapPath }),
    ],
  });
  const app = await startHub(t, directory, state);
  const encoded = encodeURIComponent("../evil");
  const listed = (await request(app, `/api/nodes/${encoded}/agents`)).value;
  assert.equal(listed.supported, true, JSON.stringify(listed));
  const created = await request(app, `/api/nodes/${encoded}/agents`, jsonOptions("POST", { name: "Traversal-Agent" }));
  assert.equal(created.status, 201);
  const configPath = resolve(created.value.config);
  assert.equal(dirname(configPath), resolve(hubDirectory, "generated"));
  assert.equal(configPath.includes(`${join(hubDirectory, "generated")}${".."}`), false);
  assert.equal((await stat(configPath)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(directory, "evil-registrations")).then((names) => names.filter((name) => name.endsWith(".json"))), [`${created.value.nodeAgent.agentId}.json`]);
  assert.equal((await readdir(join(directory, "evil")).catch(() => [])).length, 0);
  const removed = (await request(app, `/api/agents/${created.value.agent.id}`, { method: "DELETE" })).value;
  assert.equal(removed.revocation, "confirmed");
  await assert.rejects(readFile(configPath), (error) => error.code === "ENOENT");
});

test("Hub deletion reports unconfirmed revocation and force keeps the node registration", { timeout: 60_000 }, async (t) => {
  const fixture = await selfServeFixture(t, "qenbet-selfserve-revoke-");
  const { app, node, hubDirectory } = fixture;
  const created = await request(app, "/api/nodes/dell/agents", jsonOptions("POST", { name: "Revoked-Agent" }));
  const { agent, nodeAgent } = created.value;
  const configPath = join(hubDirectory, "generated", `${nodeAgent.agentId}.json`);
  await stat(configPath);

  await stopProcess(node.child);
  const unconfirmed = await requestError(app, `/api/agents/${agent.id}`, { method: "DELETE" }, 502);
  assert.equal(unconfirmed.code, "REVOCATION_UNCONFIRMED");
  assert.equal(unconfirmed.nodeAgentId, nodeAgent.agentId);
  assert.match(unconfirmed.error, /could not unregister/);
  const stillThere = await readState(app);
  assert.equal(stillThere.agentDefinitions.some((definition) => definition.id === agent.id), true);
  await stat(configPath);

  const forced = (await request(app, `/api/agents/${agent.id}?force=1`, { method: "DELETE" })).value;
  assert.equal(forced.revocation, "unconfirmed");
  const afterForce = await readState(app);
  assert.equal(afterForce.agentDefinitions.some((definition) => definition.id === agent.id), false);
  await stat(configPath);
});

test("a failed generated-config write removes its temp file", { timeout: 30_000 }, async (t) => {
  const { directory } = await newDirectory(t, "qenbet-selfserve-hub-temp-");
  const generated = join(directory, "hub", "generated");
  await mkdir(generated, { recursive: true, mode: 0o700 });
  const probe = join(directory, "hub-write-probe.mjs");
  const hubUrl = resolve(root, "server/hub.mjs");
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
    `const { Hub } = await import(${JSON.stringify(hubUrl)});`,
    "const hub = Object.create(Hub.prototype);",
    `try { await hub.writeGeneratedConfig(${JSON.stringify(join(generated, "agent.json"))}, { hello: "world" }); console.log("UNEXPECTED"); }`,
    'catch (error) { console.log(error.code ?? "NO_CODE"); }',
    "",
  ].join("\n"));
  const result = await runProbe(process.execPath, [probe]);
  assert.equal(result.stdout.trim(), "GENERATED_CONFIG_IO", result.stderr);
  assert.deepEqual(await readdir(generated), [], "the temp generated config must be removed after a failed write");
});

test("deleting a node's last remote agent reports a distinct source-unavailable reason", { timeout: 30_000 }, async (t) => {
  const { directory } = await newDirectory(t, "qenbet-selfserve-last-");
  const hubDirectory = join(directory, "hub");
  const generated = join(hubDirectory, "generated");
  await mkdir(generated, { recursive: true, mode: 0o700 });
  const nodeAgentId = `a${"2".repeat(32)}`;
  const configPath = join(generated, `${nodeAgentId}.json`);
  await writeFile(configPath, JSON.stringify({ agentId: nodeAgentId, generatedBy: "qenbet-hub/1", nodeId: "dell" }), { mode: 0o600 });
  const state = baseState({
    nodes: [nodeRecord("dell")],
    agentDefinitions: [{
      id: "last-remote",
      name: "Last Remote",
      nodeId: "dell",
      transport: "remote-acp",
      config: configPath,
      centralWorkspace: "runtime/hub/central",
      color: "pink",
      enabled: true,
    }],
  });
  const statePath = join(directory, "hub-state.json");
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const hub = new Hub({ root, statePath, agents: [], attachmentGcIntervalMs: 0 });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });

  await assert.rejects(
    hub.removeAgent("last-remote"),
    (error) => error.code === "REVOCATION_UNCONFIRMED"
      && error.status === 409
      && /has no other remote ACP connection source/.test(error.message)
      && /Remove it on the node, or force removal/.test(error.message)
      && error.details?.nodeAgentId === nodeAgentId,
  );
  assert.equal(hub.state.agentDefinitions.some((definition) => definition.id === "last-remote"), true);
  await stat(configPath);
});

test("a dropped registration reply names the node identity when the node cannot be checked", { timeout: 30_000 }, async (t) => {
  let registeredId = null;
  let listCalls = 0;
  const { hub, hubDirectory } = await scriptedRegistrationHub(t, "qenbet-selfserve-dropped-", async (agentId, method, params = {}) => {
    if (method === "qenbet/agents/list") {
      listCalls += 1;
      if (listCalls === 1) return nodeListing();
      throw new Error("The control channel is closed.");
    }
    if (method === "qenbet/agents/register") {
      registeredId = params.agentId;
      throw Object.assign(new Error("The control connection closed."), { code: "CONTROL_FAILED" });
    }
    throw Object.assign(new Error("unexpected control method"), { code: "METHOD_NOT_FOUND" });
  });
  const failure = await hub.registerNodeAgent("dell", { name: "Dropped-Agent" }).then(() => null, (error) => error);
  assert.ok(failure, "a registration the node cannot confirm must fail");
  assert.match(registeredId, /^a[0-9a-f]{32}$/);
  assert.equal(failure.code, "REGISTRATION_UNCONFIRMED");
  assert.equal(failure.status, 502);
  assert.equal(failure.details?.nodeAgentId, registeredId);
  assert.match(failure.message, new RegExp(registeredId));
  assert.match(failure.message, /may hold a registration/);
  assert.match(failure.message, /check the node's registration store/);
  assert.match(failure.message, /No Hub agent was created/);
  assert.equal(listCalls, 2, "exactly one reconciliation list must be attempted");
  assert.deepEqual(await readdir(join(hubDirectory, "generated")), [], "the generated config must be removed");
  assert.equal(hub.state.agentDefinitions.length, 1);
  assert.equal(hub.state.version, 10);
});

test("a dropped registration reply is adopted when the node did create the agent", { timeout: 30_000 }, async (t) => {
  let registeredId = null;
  const methods = [];
  const { hub } = await scriptedRegistrationHub(t, "qenbet-selfserve-adopt-", async (agentId, method, params = {}) => {
    methods.push(method);
    if (method === "qenbet/agents/list") {
      return registeredId
        ? nodeListing({
          agents: [
            ...nodeListing().agents,
            { agentId: registeredId, title: "Recovered-Agent", sourceAgentId: "dell-fake", createdAt: timestamp(), managed: true, available: true },
          ],
        })
        : nodeListing();
    }
    if (method === "qenbet/agents/register") {
      registeredId = params.agentId;
      throw Object.assign(new Error("The control connection closed."), { code: "CONTROL_FAILED" });
    }
    throw Object.assign(new Error("unexpected control method"), { code: "METHOD_NOT_FOUND" });
  });
  const result = await hub.registerNodeAgent("dell", { name: "Recovered-Agent" });
  assert.match(registeredId, /^a[0-9a-f]{32}$/);
  assert.deepEqual(methods, ["qenbet/agents/list", "qenbet/agents/register", "qenbet/agents/list"]);
  assert.equal(result.nodeAgent.agentId, registeredId);
  assert.equal(result.nodeAgent.created, false, "the adopted identity must be reported as already created on the node");
  assert.equal(result.agent.name, "Recovered-Agent");
  assert.equal(result.agent.nodeId, "dell");
  assert.equal(hub.state.agentDefinitions.length, 2);
  assert.equal(hub.state.version, 10);
  const generated = JSON.parse(await readFile(result.config, "utf8"));
  assert.equal(generated.agentId, registeredId);
  assert.equal(generated.generatedBy, "qenbet-hub/1");
});

test("a dropped registration reply is reported as not created when the node has no record", { timeout: 30_000 }, async (t) => {
  let registeredId = null;
  const { hub, hubDirectory } = await scriptedRegistrationHub(t, "qenbet-selfserve-absent-", async (agentId, method, params = {}) => {
    if (method === "qenbet/agents/list") return nodeListing();
    if (method === "qenbet/agents/register") {
      registeredId = params.agentId;
      throw new Error("Control channel exited (1).");
    }
    throw Object.assign(new Error("unexpected control method"), { code: "METHOD_NOT_FOUND" });
  });
  const failure = await hub.registerNodeAgent("dell", { name: "Absent-Agent" }).then(() => null, (error) => error);
  assert.ok(failure, "a registration the node did not create must fail");
  assert.match(registeredId, /^a[0-9a-f]{32}$/);
  assert.equal(failure.code, "REGISTRATION_FAILED");
  assert.equal(failure.status, 502);
  assert.equal(failure.details?.nodeAgentId, registeredId);
  assert.match(failure.message, new RegExp(`did not create agent ${registeredId}`));
  assert.match(failure.message, /No Hub agent was created/);
  assert.deepEqual(await readdir(join(hubDirectory, "generated")), []);
  assert.equal(hub.state.agentDefinitions.length, 1);
  assert.equal(hub.state.version, 10);
});

test("a timed-out registration reply still reconciles and reports the timeout", { timeout: 30_000 }, async (t) => {
  let registeredId = null;
  let listCalls = 0;
  const { hub, hubDirectory } = await scriptedRegistrationHub(t, "qenbet-selfserve-timeout-", async (agentId, method, params = {}) => {
    if (method === "qenbet/agents/list") {
      listCalls += 1;
      if (listCalls === 1) return nodeListing();
      throw new Error("Control request qenbet/agents/list timed out.");
    }
    if (method === "qenbet/agents/register") {
      registeredId = params.agentId;
      throw new Error("Control request qenbet/agents/register timed out.");
    }
    throw Object.assign(new Error("unexpected control method"), { code: "METHOD_NOT_FOUND" });
  });
  const failure = await hub.registerNodeAgent("dell", { name: "Timeout-Agent" }).then(() => null, (error) => error);
  assert.ok(failure, "a registration the node cannot confirm must fail");
  assert.match(registeredId, /^a[0-9a-f]{32}$/);
  assert.equal(failure.code, "REGISTRATION_TIMEOUT");
  assert.equal(failure.status, 504);
  assert.equal(failure.details?.nodeAgentId, registeredId);
  assert.match(failure.message, new RegExp(registeredId));
  assert.match(failure.message, /after the timeout/);
  assert.match(failure.message, /No Hub agent was created/);
  assert.equal(listCalls, 2, "exactly one reconciliation list must be attempted");
  assert.deepEqual(await readdir(join(hubDirectory, "generated")), []);
  assert.equal(hub.state.agentDefinitions.length, 1);
  assert.equal(hub.state.version, 10);
});
