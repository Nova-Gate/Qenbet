import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir, hostname as systemHostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hub, localNodeIdentity } from "../server/hub.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverScript = resolve(root, "server/server.mjs");
const realLocalId = localNodeIdentity(systemHostname()).nodeId;

const delay = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

async function newDirectory(t, prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return directory;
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
  await withTimeout(exited, 5_000, "Process shutdown timed out").catch(() => {});
}

async function startApp(directory, agents) {
  await writeFile(join(directory, "agents.json"), JSON.stringify(agents));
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

const definition = (id, nodeId, overrides = {}) => ({
  id,
  name: overrides.name ?? id,
  nodeId,
  transport: "local-fake",
  workspace: `runtime/${id}-workspace`,
  state: `runtime/${id}-state`,
  centralWorkspace: `runtime/${id}-central`,
  color: "yellow",
  enabled: true,
  ...overrides,
});

const storedAgent = (id, health = { status: "unknown", checkedAt: null, error: null }) => ({ id, sessionId: null, health });

async function writeState(directory, value) {
  const statePath = join(directory, "hub-state.json");
  await writeFile(statePath, `${JSON.stringify(value, null, 2)}\n`);
  return statePath;
}

function baseState(overrides = {}) {
  return {
    version: 9,
    rooms: [{ id: "army", name: "Army", purpose: "", global: true, agentIds: [] }],
    teams: [],
    tasks: [],
    messages: [],
    executions: [],
    approvals: [],
    attachments: [],
    attachmentReceipts: {},
    receipts: {},
    ...overrides,
  };
}

async function loadHub(t, directory, options = {}) {
  const statePath = join(directory, "hub-state.json");
  const hub = new Hub({
    root,
    statePath,
    agents: options.agents === undefined ? [] : options.agents,
    hostname: options.hostname ?? "test-hub",
    attachmentGcIntervalMs: 0,
  });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });
  return hub;
}

const LOCAL_NAME = "This machine (test-hub)";

test("v9 migration derives one node per unique valid label without inventing records", async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-migrate-");
  const definitions = [
    definition("mini", "mac-mini"),
    definition("mini-two", "mac-mini"),
    definition("dell", "demo-dell"),
    definition("mbp", "mbp"),
    definition("empty", ""),
    definition("blank", "   "),
    definition("long", "x".repeat(61)),
    definition("control", "bad\rnode"),
    definition("trailing", "mac-mini "),
  ];
  const statePath = await writeState(directory, baseState({
    agentDefinitions: definitions,
    agents: [storedAgent("mini", { status: "available", checkedAt: "2026-12-01T00:00:00.000Z", error: null })],
  }));
  const original = await readFile(statePath, "utf8");
  const hub = await loadHub(t, directory);

  assert.equal(hub.state.version, 10);
  assert.deepEqual(hub.state.nodes.map((node) => node.nodeId), ["mac-mini", "demo-dell", "mbp", "test-hub"]);
  assert.deepEqual(hub.state.nodes.map((node) => node.name), ["mac-mini", "demo-dell", "mbp", LOCAL_NAME]);
  for (const node of hub.state.nodes) {
    assert.deepEqual(Object.keys(node).sort(), ["createdAt", "lastVerifiedAt", "lastVerifiedHostname", "name", "nodeId", "updatedAt"]);
    assert.equal(node.lastVerifiedAt, null, "health must never be copied into a node observation");
    assert.equal(node.lastVerifiedHostname, null);
    assert.ok(!Number.isNaN(Date.parse(node.createdAt)));
    assert.equal(node.createdAt, node.updatedAt);
  }
  // Invalid labels stay on the agents exactly as loaded; the registry is not
  // allowed to invent a node or rewrite an execution label.
  assert.deepEqual(hub.state.agentDefinitions.map((agent) => agent.nodeId), definitions.map((agent) => agent.nodeId));
  const snapshot = hub.snapshot();
  assert.equal(snapshot.agents.find((agent) => agent.id === "empty").nodeRegistered, false);
  assert.equal(snapshot.agents.find((agent) => agent.id === "control").nodeRegistered, false);
  assert.equal(snapshot.agents.find((agent) => agent.id === "mini-two").nodeRegistered, true);
  assert.equal(snapshot.nodes.length, 4);
  assert.equal(snapshot.localNodeId, "test-hub");

  const backup = await readFile(`${statePath}.v9-pre-v10`, "utf8");
  assert.equal(backup, original, "the pre-upgrade file must be preserved byte for byte");
});

test("migration refuses dot-only labels without inventing a node", async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-dots-");
  const definitions = [
    definition("dot", "."),
    definition("dotdot", ".."),
    definition("dots", "..."),
    definition("hidden", ".hidden"),
    definition("dotted", "lab.mac"),
  ];
  await writeState(directory, baseState({ agentDefinitions: definitions }));
  const hub = await loadHub(t, directory);

  assert.equal(hub.state.version, 10);
  assert.deepEqual(hub.state.nodes.map((node) => node.nodeId), [".hidden", "lab.mac", "test-hub"]);
  assert.deepEqual(hub.state.agentDefinitions.map((agent) => agent.nodeId), definitions.map((agent) => agent.nodeId));
  const snapshot = hub.snapshot();
  for (const id of ["dot", "dotdot", "dots"]) {
    assert.equal(snapshot.agents.find((agent) => agent.id === id).nodeRegistered, false);
  }
  assert.equal(snapshot.agents.find((agent) => agent.id === "hidden").nodeRegistered, true);
  assert.equal(snapshot.agents.find((agent) => agent.id === "dotted").nodeRegistered, true);
});

test("migration is idempotent and a v10 reload preserves names, extra nodes, and verification", async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-idempotent-");
  await writeState(directory, baseState({
    agentDefinitions: [definition("mini", "mac-mini"), definition("dell", "demo-dell")],
    agents: [storedAgent("mini"), storedAgent("dell")],
  }));
  const first = await loadHub(t, directory);
  await first.updateNode("mac-mini", { name: "Mac mini (studio)" });
  await first.createNode({ nodeId: "unused-node", name: "Unused" });
  await first.recordNodeVerification("demo-dell", "dell-host.local");
  await first.stop();

  const second = await loadHub(t, directory);
  assert.equal(second.state.version, 10);
  assert.deepEqual(second.state.nodes.map((node) => node.nodeId), ["mac-mini", "demo-dell", "test-hub", "unused-node"]);
  assert.equal(second.state.nodes.find((node) => node.nodeId === "mac-mini").name, "Mac mini (studio)");
  assert.equal(second.state.nodes.find((node) => node.nodeId === "unused-node").name, "Unused");
  const verified = second.state.nodes.find((node) => node.nodeId === "demo-dell");
  assert.ok(verified.lastVerifiedAt);
  assert.equal(verified.lastVerifiedHostname, "dell-host.local");
});

test("the durable pre-upgrade backup is created exclusively and never overwritten", async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-backup-");
  const statePath = await writeState(directory, baseState({ agentDefinitions: [definition("mini", "mac-mini")] }));
  await writeFile(`${statePath}.v9-pre-v10`, "operator sentinel\n");
  await loadHub(t, directory);
  assert.equal(await readFile(`${statePath}.v9-pre-v10`, "utf8"), "operator sentinel\n");
});

test("display-name case collisions are repaired without changing node IDs", async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-case-");
  await writeState(directory, baseState({
    agentDefinitions: [definition("upper", "Dell"), definition("lower", "dell")],
  }));
  const hub = await loadHub(t, directory);
  assert.deepEqual(hub.state.nodes.map((node) => node.nodeId), ["Dell", "dell", "test-hub"]);
  assert.deepEqual(hub.state.nodes.map((node) => node.name), ["Dell", "dell (2)", LOCAL_NAME]);
});

test("a fresh install seeds the default node records", async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-fresh-");
  const hub = await loadHub(t, directory, { agents: null });
  assert.deepEqual(hub.state.nodes.map((node) => node.nodeId), ["mac-mini", "demo-dell", "test-hub"]);
  assert.deepEqual(hub.state.nodes.map((node) => node.name), ["mac-mini", "demo-dell", LOCAL_NAME]);
});

test("a v10 state without a valid nodes array fails to load and leaves the file unchanged", async (t) => {
  const cases = [
    { name: "missing nodes", value: baseState({ version: 10, agentDefinitions: [definition("mini", "mac-mini")] }), pattern: /requires a nodes array/ },
    { name: "non-array nodes", value: baseState({ version: 10, nodes: { nodeId: "mac-mini" } }), pattern: /requires a nodes array/ },
    { name: "duplicate node name", value: baseState({ version: 10, nodes: [
      { nodeId: "one", name: "Dell", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", lastVerifiedAt: null, lastVerifiedHostname: null },
      { nodeId: "two", name: "dell", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", lastVerifiedAt: null, lastVerifiedHostname: null },
    ] }), pattern: /duplicate node name/i },
    { name: "half verification", value: baseState({ version: 10, nodes: [
      { nodeId: "one", name: "One", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z", lastVerifiedAt: "2026-12-01T00:00:00.000Z", lastVerifiedHostname: null },
    ] }), pattern: /both lastVerifiedAt and lastVerifiedHostname/ },
  ];
  for (const entry of cases) {
    const directory = await newDirectory(t, "qenbet-nodes-bad-");
    const statePath = await writeState(directory, entry.value);
    const original = await readFile(statePath, "utf8");
    const hub = new Hub({ root, statePath, agents: [], attachmentGcIntervalMs: 0 });
    await assert.rejects(hub.load(), entry.pattern, entry.name);
    assert.equal(await readFile(statePath, "utf8"), original, `${entry.name}: the original file must be untouched`);
  }
});

test("a state newer than this build is refused instead of downgraded", async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-newer-");
  const statePath = await writeState(directory, baseState({ version: 11, nodes: [] }));
  const original = await readFile(statePath, "utf8");
  const hub = new Hub({ root, statePath, agents: [], attachmentGcIntervalMs: 0 });
  await assert.rejects(hub.load(), /newer than this build supports/);
  assert.equal(await readFile(statePath, "utf8"), original);
  assert.equal(existsSync(`${statePath}.v9-pre-v10`), false);
});

test("node routes enforce CRUD, validation, conflicts, guards, and in-use deletion", { timeout: 30_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-routes-");
  const app = await startApp(directory, [definition("mini-fake", "mac-mini", {
    name: "Mini Fake",
    workspace: join(directory, "mini-workspace"),
    state: join(directory, "mini-state"),
    centralWorkspace: join(directory, "mini-central"),
  })]);
  t.after(async () => { await stopProcess(app.child); });

  const initial = await request(app, "/api/nodes");
  assert.deepEqual(initial.nodes.map((node) => node.nodeId), ["mac-mini", realLocalId]);
  const seeded = initial.nodes[0];
  assert.deepEqual(Object.keys(seeded).sort(), ["createdAt", "lastVerifiedAt", "lastVerifiedHostname", "name", "nodeId", "updatedAt"]);
  assert.equal(seeded.name, "mac-mini");
  assert.equal(seeded.lastVerifiedAt, null);
  assert.equal(seeded.lastVerifiedHostname, null);
  const local = initial.nodes.find((node) => node.nodeId === realLocalId);
  assert.ok(local.name.startsWith("This machine ("), `the local node is labelled as this machine: ${local.name}`);
  assert.equal(local.lastVerifiedAt, null);
  assert.equal(local.lastVerifiedHostname, null);

  const state = await request(app, "/api/state");
  assert.deepEqual(state.nodes, initial.nodes);
  assert.equal(state.localNodeId, realLocalId, "the snapshot marks the machine this Hub runs on");
  assert.equal(state.agents.find((agent) => agent.id === "mini-fake").nodeRegistered, true);

  // The local machine has no remote connector to describe, so self-service
  // registration is refused with a plain reason instead of a broken action.
  const localListing = await request(app, `/api/nodes/${encodeURIComponent(realLocalId)}/agents`);
  assert.equal(localListing.supported, false);
  assert.equal(localListing.error.code, "BOOTSTRAP_UNAVAILABLE");
  assert.match(localListing.error.message, /has no remote ACP agent/);
  const localRegistration = await requestError(app, `/api/nodes/${encodeURIComponent(realLocalId)}/agents`, jsonOptions("POST", { name: "Local-Self" }), 409);
  assert.equal(localRegistration.code, "BOOTSTRAP_UNAVAILABLE");
  assert.match(localRegistration.error, /has no remote ACP agent/);

  const defaulted = await request(app, "/api/nodes", jsonOptions("POST", { nodeId: "macbook" }));
  assert.equal(defaulted.name, "macbook");
  const studio = await request(app, "/api/nodes", jsonOptions("POST", { nodeId: "studio", name: "Studio Mac" }));
  assert.equal(studio.name, "Studio Mac");

  const duplicateId = await requestError(app, "/api/nodes", jsonOptions("POST", { nodeId: "macbook", name: "Another" }), 409);
  assert.match(duplicateId.error, /ID already exists/);
  const duplicateName = await requestError(app, "/api/nodes", jsonOptions("POST", { nodeId: "other-node", name: "studio mac" }), 409);
  assert.match(duplicateName.error, /name already exists/);

  for (const nodeId of [undefined, "", "   ", "x".repeat(61), "bad\rnode", " padded", ".", "..", "..."]) {
    const body = nodeId === undefined ? { name: "No ID" } : { nodeId, name: "Bad" };
    const rejected = await requestError(app, "/api/nodes", jsonOptions("POST", body), 400);
    if (typeof nodeId === "string" && /^\.+$/.test(nodeId)) assert.match(rejected.error, /dot-only path segment/);
  }
  // Only dot-only segments are refused; ordinary dotted labels stay valid.
  const dotted = await request(app, "/api/nodes", jsonOptions("POST", { nodeId: "lab.mac", name: "Lab Mac" }));
  assert.equal(dotted.nodeId, "lab.mac");
  assert.deepEqual(await request(app, "/api/nodes/lab.mac", { method: "DELETE" }), { removed: "lab.mac" });
  for (const name of ["", "x".repeat(61), "two\nlines", " padded "]) {
    await requestError(app, "/api/nodes", jsonOptions("POST", { nodeId: "name-test", name }), 400);
  }

  await delay(5);
  const renamed = await request(app, "/api/nodes/studio", jsonOptions("PATCH", { name: "Studio" }));
  assert.equal(renamed.nodeId, "studio");
  assert.equal(renamed.name, "Studio");
  assert.equal(renamed.createdAt, studio.createdAt);
  assert.ok(renamed.updatedAt > studio.updatedAt, "renaming must advance updatedAt");
  await requestError(app, "/api/nodes/studio", jsonOptions("PATCH", { nodeId: "studio", name: "Studio" }), 400);
  await requestError(app, "/api/nodes/macbook", jsonOptions("PATCH", { name: "Studio" }), 409);
  await requestError(app, "/api/nodes/ghost", jsonOptions("PATCH", { name: "Ghost" }), 404);
  const injected = await request(app, "/api/nodes/studio", jsonOptions("PATCH", {
    name: "Studio",
    lastVerifiedAt: "2020-01-01T00:00:00.000Z",
    lastVerifiedHostname: "forged",
  }));
  assert.equal(injected.lastVerifiedAt, null, "verification is not writable through the API");

  const inUse = await requestError(app, "/api/nodes/mac-mini", { method: "DELETE" }, 409);
  assert.match(inUse.error, /Mini Fake \(mini-fake\)/);
  assert.ok((await request(app, "/api/nodes")).nodes.some((node) => node.nodeId === "mac-mini"));
  const removed = await request(app, "/api/nodes/studio", { method: "DELETE" });
  assert.deepEqual(removed, { removed: "studio" });
  assert.equal((await request(app, "/api/nodes")).nodes.some((node) => node.nodeId === "studio"), false);
  await requestError(app, "/api/nodes/studio", { method: "DELETE" }, 404);

  await requestError(app, "/api/nodes", jsonOptions("PUT", { nodeId: "nope" }), 404);
  await requestError(app, "/api/nodes/macbook", jsonOptions("POST", { nodeId: "nope" }), 404);

  const malformed = await fetch(new URL("/api/nodes/%E0", app.base), jsonOptions("PATCH", { name: "Broken" }));
  assert.equal(malformed.status, 400);
  assert.match((await malformed.json()).error, /encoding is invalid/);

  const wrongType = await fetch(new URL("/api/nodes", app.base), { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" });
  assert.equal(wrongType.status, 415);
  const malformedJson = await fetch(new URL("/api/nodes", app.base), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{bad",
  });
  assert.equal(malformedJson.status, 400);
  assert.match((await malformedJson.json()).error, /not valid JSON/);
  const tooLarge = await fetch(new URL("/api/nodes", app.base), jsonOptions("POST", { nodeId: "large", name: "a".repeat(32_768) }));
  assert.equal(tooLarge.status, 413);
  const foreignOrigin = await fetch(new URL("/api/nodes", app.base), {
    ...jsonOptions("POST", { nodeId: "origin-node" }),
    headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
  });
  assert.equal(foreignOrigin.status, 403);
  const crossSite = await fetch(new URL("/api/nodes", app.base), {
    method: "POST",
    headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" },
    body: "{}",
  });
  assert.equal(crossSite.status, 403);
  const foreignHost = await new Promise((resolveStatus, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: app.base.port,
      path: "/api/nodes",
      method: "GET",
      headers: { Host: "evil.example" },
    }, (response) => {
      response.resume();
      response.on("end", () => resolveStatus(response.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(foreignHost, 403);
});

test("agents require a registered node and changing nodes resets the session", { timeout: 30_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-fk-");
  const app = await startApp(directory, [definition("mini-fake", "mac-mini", {
    name: "Mini Fake",
    workspace: join(directory, "mini-workspace"),
    state: join(directory, "mini-state"),
    centralWorkspace: join(directory, "mini-central"),
  })]);
  t.after(async () => { await stopProcess(app.child); });

  const unknown = await requestError(app, "/api/agents", jsonOptions("POST", {
    name: "Unknown-Node",
    nodeId: "ghost-node",
    transport: "local-fake",
    workspace: join(directory, "ghost-workspace"),
    state: join(directory, "ghost-state"),
  }), 400);
  assert.match(unknown.error, /not registered/);

  await request(app, "/api/nodes", jsonOptions("POST", { nodeId: "second-node", name: "Second Node" }));
  const message = await request(app, "/api/messages", jsonOptions("POST", {
    text: "@Mini Fake hello",
    clientMessageId: "fk-session-1",
    roomId: "army",
  }));
  const readyState = await withTimeout((async () => {
    for (;;) {
      const current = await request(app, "/api/state");
      const execution = current.executions.find((candidate) => candidate.id === message.executions[0].id);
      const sessionReady = current.agents.find((agent) => agent.id === "mini-fake").sessionReady;
      if (sessionReady && execution && !["queued", "running", "waiting"].includes(execution.status)) return current;
      await delay(40);
    }
  })(), 8_000, "agent did not establish and finish a session");
  assert.equal(readyState.agents.find((agent) => agent.id === "mini-fake").nodeRegistered, true);

  const rejectedUpdate = await requestError(app, "/api/agents/mini-fake", jsonOptions("PATCH", { nodeId: "ghost-node" }), 400);
  assert.match(rejectedUpdate.error, /not registered/);

  const updated = await request(app, "/api/agents/mini-fake", jsonOptions("PATCH", { nodeId: "second-node" }));
  assert.equal(updated.nodeId, "second-node");
  const after = await request(app, "/api/state");
  assert.equal(after.agents.find((agent) => agent.id === "mini-fake").sessionReady, false, "a node change is an execution-field change");
});

test("an agent on an unregistered node fails closed and reports a configuration health problem", async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-ghost-");
  await writeState(directory, baseState({
    version: 10,
    nodes: [],
    agentDefinitions: [definition("ghost", "ghost-node", {
      name: "Ghost",
      workspace: join(directory, "ghost-workspace"),
      state: join(directory, "ghost-state"),
      centralWorkspace: join(directory, "ghost-central"),
    })],
    agents: [storedAgent("ghost")],
  }));
  const hub = await loadHub(t, directory);
  assert.equal(hub.snapshot().agents[0].nodeRegistered, false);

  const health = await hub.testAgent("ghost");
  assert.equal(health.status, "misconfigured");
  assert.match(health.error, /not registered/);

  const posted = await hub.post({ text: "@Ghost please run", clientMessageId: "ghost-request", roomId: "army" });
  const execution = await withTimeout((async () => {
    for (;;) {
      const current = hub.state.executions.find((candidate) => candidate.id === posted.executions[0].id);
      if (["failed", "unknown", "interrupted", "completed"].includes(current.status)) return current;
      await delay(25);
    }
  })(), 8_000, "ghost execution did not settle");
  assert.equal(execution.status, "failed");
  assert.equal(execution.resultMessageId !== null, true);
  const reply = hub.state.messages.find((message) => message.id === execution.resultMessageId);
  assert.match(reply.text, /not registered/);
  assert.equal(existsSync(join(directory, "ghost-workspace")), false, "an unregistered node must not start a harness");

  const at = new Date().toISOString();
  hub.state.executions.push({
    id: "retry-ghost",
    roomId: "army",
    originId: posted.message.id,
    rootOriginId: posted.message.id,
    parentExecutionId: null,
    depth: 0,
    delegatedBy: null,
    taskId: null,
    teamId: null,
    promptText: null,
    agentId: "ghost",
    status: "failed",
    createdAt: at,
    updatedAt: at,
    startedAt: null,
    endedAt: at,
    attempt: 1,
    retryOf: null,
    retrySafe: true,
    dispatched: false,
    error: "synthetic",
    resultMessageId: null,
    events: [],
    history: [],
  });
  await assert.rejects(hub.retryExecution("retry-ghost"), /not registered/);
});

test("the agent test API reports a malformed endpoint list without dialing", { timeout: 20_000 }, async (t) => {
  const directory = await newDirectory(t, "qenbet-nodes-endpoints-");
  await writeFile(join(directory, "token"), "a".repeat(64), { mode: 0o600 });
  const configPath = join(directory, "agent.json");
  await writeFile(configPath, JSON.stringify({
    agentId: "dell-fake",
    endpoints: [{ host: "127.0.0.1", port: "43118" }],
    tokenFile: join(directory, "token"),
  }));
  const app = await startApp(directory, [{
    id: "dell-fake",
    name: "Dell Fake",
    nodeId: "test-dell",
    transport: "remote-acp",
    config: configPath,
    centralWorkspace: join(directory, "central"),
    color: "pink",
    enabled: true,
  }]);
  t.after(async () => stopProcess(app.child));
  const health = await request(app, "/api/agents/dell-fake/test", { method: "POST" });
  assert.equal(health.status, "misconfigured");
  assert.match(health.error, /Invalid agent configuration/i);
  assert.match(health.error, /integer between 1 and 65535/i);
  assert.equal(health.error.includes(directory), false, "the API must not echo Hub paths");
});
