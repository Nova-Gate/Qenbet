import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hub, localNodeIdentity } from "../server/hub.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RECORD_FIELDS = ["createdAt", "lastVerifiedAt", "lastVerifiedHostname", "name", "nodeId", "updatedAt"];

async function newDirectory(t, prefix = "qenbet-local-node-") {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  return directory;
}

function baseState(overrides = {}) {
  return {
    version: 10,
    nodes: [],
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

async function writeState(directory, value) {
  const statePath = join(directory, "hub-state.json");
  await writeFile(statePath, `${JSON.stringify(value, null, 2)}\n`);
  return statePath;
}

function makeHub(directory, hostname) {
  return new Hub({
    root,
    statePath: join(directory, "hub-state.json"),
    agents: [],
    hostname,
    attachmentGcIntervalMs: 0,
  });
}

async function loadHub(t, directory, hostname) {
  const hub = makeHub(directory, hostname);
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); });
  return hub;
}

test("the local node identity is derived and sanitized from the machine hostname", () => {
  assert.deepEqual(localNodeIdentity("Moatazs-Mac-mini.local"), { nodeId: "moatazs-mac-mini", label: "Moatazs-Mac-mini" });
  assert.deepEqual(localNodeIdentity("DELL.LOCAL"), { nodeId: "dell", label: "DELL" });
  assert.deepEqual(localNodeIdentity("My Mac!!"), { nodeId: "my-mac", label: "My Mac!!" });
  assert.deepEqual(localNodeIdentity("  lab.mac.local  "), { nodeId: "lab-mac", label: "lab.mac" });
  assert.deepEqual(localNodeIdentity("a---b"), { nodeId: "a-b", label: "a---b" });
  assert.deepEqual(localNodeIdentity("-edge-"), { nodeId: "edge", label: "-edge-" });
  assert.deepEqual(localNodeIdentity("mac_mini_2"), { nodeId: "mac_mini_2", label: "mac_mini_2" });
  assert.deepEqual(localNodeIdentity(".hidden"), { nodeId: "hidden", label: ".hidden" });
  assert.deepEqual(localNodeIdentity("München"), { nodeId: "m-nchen", label: "München" });
  assert.deepEqual(localNodeIdentity(`${"a".repeat(59)}-b`), { nodeId: "a".repeat(59), label: `${"a".repeat(59)}-b` });
  // Anything that cannot form a valid wire label falls back to "local".
  for (const hostname of ["", "   ", "!!!", "\u0001\u0002", null, undefined, 42]) {
    assert.equal(localNodeIdentity(hostname).nodeId, "local", JSON.stringify(hostname));
  }
  assert.deepEqual(localNodeIdentity("\u0007"), { nodeId: "local", label: "local" });
});

test("a fresh Hub seeds the machine it runs on as a node with no invented verification", async (t) => {
  const directory = await newDirectory(t);
  await writeState(directory, baseState());
  const hub = await loadHub(t, directory, "Moatazs-Mac-mini.local");

  assert.equal(hub.state.version, 10);
  assert.deepEqual(hub.state.nodes.map((node) => node.nodeId), ["moatazs-mac-mini"]);
  const local = hub.state.nodes[0];
  assert.equal(local.name, "This machine (Moatazs-Mac-mini)");
  assert.deepEqual(Object.keys(local).sort(), RECORD_FIELDS);
  assert.equal(local.lastVerifiedAt, null, "seeding must not fabricate a verification observation");
  assert.equal(local.lastVerifiedHostname, null);
  assert.ok(!Number.isNaN(Date.parse(local.createdAt)));
  assert.equal(local.createdAt, local.updatedAt);
  assert.equal(hub.snapshot().localNodeId, "moatazs-mac-mini");

  const saved = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
  assert.equal(saved.version, 10);
  assert.deepEqual(saved.nodes.map((node) => node.nodeId), ["moatazs-mac-mini"]);
  assert.equal(saved.nodes[0].lastVerifiedAt, null);
});

test("seeding is idempotent across reloads and preserves the existing record", async (t) => {
  const directory = await newDirectory(t);
  await writeState(directory, baseState());
  const first = await loadHub(t, directory, "test-hub");
  const createdAt = first.state.nodes[0].createdAt;
  await first.stop();

  const second = await loadHub(t, directory, "test-hub");
  assert.deepEqual(second.state.nodes.map((node) => node.nodeId), ["test-hub"]);
  assert.equal(second.state.nodes[0].createdAt, createdAt, "reloading must not re-create or re-derive the node");
  assert.equal(second.state.nodes[0].name, "This machine (test-hub)");
  assert.equal(second.snapshot().localNodeId, "test-hub");
});

test("an existing node with the derived ID is never renamed or re-verified", async (t) => {
  const directory = await newDirectory(t);
  await writeState(directory, baseState({
    nodes: [
      {
        nodeId: "test-hub",
        name: "Renamed by the owner",
        createdAt: "2026-11-01T00:00:00.000Z",
        updatedAt: "2026-11-02T00:00:00.000Z",
        lastVerifiedAt: "2026-11-03T00:00:00.000Z",
        lastVerifiedHostname: "test-hub",
      },
      {
        nodeId: "dell",
        name: "Dell",
        createdAt: "2026-11-04T00:00:00.000Z",
        updatedAt: "2026-11-04T00:00:00.000Z",
        lastVerifiedAt: null,
        lastVerifiedHostname: null,
      },
    ],
  }));
  const hub = await loadHub(t, directory, "test-hub.local");

  assert.deepEqual(hub.state.nodes.map((node) => node.nodeId), ["test-hub", "dell"]);
  assert.equal(hub.state.nodes[0].name, "Renamed by the owner");
  assert.equal(hub.state.nodes[0].lastVerifiedAt, "2026-11-03T00:00:00.000Z");
  assert.equal(hub.state.nodes[0].lastVerifiedHostname, "test-hub");
  assert.equal(hub.snapshot().localNodeId, "test-hub");

  const saved = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
  assert.deepEqual(saved.nodes.map((node) => node.nodeId), ["test-hub", "dell"]);
  assert.equal(saved.nodes[0].name, "Renamed by the owner");
});

test("an unusable hostname seeds the fallback local node", async (t) => {
  const directory = await newDirectory(t);
  await writeState(directory, baseState());
  const hub = await loadHub(t, directory, "\u0001\u0002");
  assert.deepEqual(hub.state.nodes.map((node) => node.nodeId), ["local"]);
  assert.equal(hub.state.nodes[0].name, "This machine (local)");
  assert.equal(hub.snapshot().localNodeId, "local");
});

test("a seeded display-name collision gets a suffix so reloads stay valid", async (t) => {
  const directory = await newDirectory(t);
  await writeState(directory, baseState({
    nodes: [{
      nodeId: "other-machine",
      name: "This machine (test-hub)",
      createdAt: "2026-11-01T00:00:00.000Z",
      updatedAt: "2026-11-01T00:00:00.000Z",
      lastVerifiedAt: null,
      lastVerifiedHostname: null,
    }],
  }));
  const hub = await loadHub(t, directory, "test-hub");
  assert.deepEqual(hub.state.nodes.map((node) => node.nodeId), ["other-machine", "test-hub"]);
  assert.equal(hub.state.nodes[1].name, "This machine (test-hub) (2)");
  await hub.stop();

  const reloaded = await loadHub(t, directory, "test-hub");
  assert.deepEqual(reloaded.state.nodes.map((node) => node.nodeId), ["other-machine", "test-hub"]);
  assert.equal(reloaded.state.nodes[1].name, "This machine (test-hub) (2)");
});

test("deleting the unreferenced local node is allowed and it reappears on the next start", async (t) => {
  const directory = await newDirectory(t);
  await writeState(directory, baseState());
  const hub = await loadHub(t, directory, "test-hub");
  assert.deepEqual(await hub.removeNode("test-hub"), { removed: "test-hub" });
  assert.deepEqual(hub.state.nodes, []);
  await hub.stop();

  const saved = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
  assert.deepEqual(saved.nodes, []);
  const restarted = await loadHub(t, directory, "test-hub");
  assert.deepEqual(restarted.state.nodes.map((node) => node.nodeId), ["test-hub"]);
  assert.equal(restarted.state.nodes[0].name, "This machine (test-hub)");
  assert.equal(restarted.snapshot().localNodeId, "test-hub");
});

test("the local node reports a plain self-service refusal instead of crashing", async (t) => {
  const directory = await newDirectory(t);
  await writeState(directory, baseState());
  const hub = await loadHub(t, directory, "test-hub");

  const listing = await hub.listNodeAgents("test-hub");
  assert.equal(listing.supported, false);
  assert.equal(listing.reachable, false);
  assert.equal(listing.error.code, "BOOTSTRAP_UNAVAILABLE");
  assert.match(listing.error.message, /has no remote ACP agent/);
});
