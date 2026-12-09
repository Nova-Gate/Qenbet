import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir, hostname as systemHostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localNodeIdentity } from "../server/hub.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverScript = resolve(root, "server/server.mjs");
const realLocal = localNodeIdentity(systemHostname());

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

async function newDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-v10-guard-"));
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

async function writeFixture(directory, value) {
  await writeFile(join(directory, "agents.json"), "[]\n");
  const statePath = join(directory, "hub-state.json");
  await writeFile(statePath, `${JSON.stringify(value, null, 2)}\n`);
  return statePath;
}

function spawnServer(directory) {
  return spawn(process.execPath, [
    serverScript,
    "--host", "127.0.0.1",
    "--port", "0",
    "--state", join(directory, "hub-state.json"),
    "--agents", join(directory, "agents.json"),
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
}

function collect(child) {
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  return { stdout: () => stdout, stderr: () => stderr };
}

function waitForReady(child, output) {
  return withTimeout(new Promise((resolveReady, reject) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "qenbet.ready") {
          child.stdout.off("data", onData);
          resolveReady(event);
          return;
        }
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code) => reject(new Error(`Process exited with ${code}: ${output.stderr()}`)));
  }), 5_000, `Startup timed out: ${output.stderr()}`);
}

test("the v10 loader refuses a v11 state without touching it or starting the Hub", { timeout: 15_000 }, async (t) => {
  const directory = await newDirectory(t);
  const statePath = await writeFixture(directory, baseState({
    version: 11,
    nodes: [{
      nodeId: "mac-mini",
      name: "Mac mini",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      lastVerifiedAt: null,
      lastVerifiedHostname: null,
    }],
  }));
  const beforeBytes = await readFile(statePath);
  const beforeStat = await stat(statePath, { bigint: true });

  const child = spawnServer(directory);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const output = collect(child);
  const [code] = await withTimeout(once(child, "exit"), 10_000, "The v10 process did not refuse the newer state");

  assert.notEqual(code, 0, "a refused state must terminate the process");
  assert.doesNotMatch(output.stdout(), /qenbet\.ready/, "the Hub must not start on a newer state");
  assert.match(output.stderr(), /version 11/);
  assert.match(output.stderr(), /supports \(10\)/);
  assert.match(output.stderr(), /left unchanged/);

  const afterBytes = await readFile(statePath);
  const afterStat = await stat(statePath, { bigint: true });
  assert.deepEqual(afterBytes, beforeBytes, "the state file bytes must be unchanged");
  assert.equal(afterStat.mtimeNs, beforeStat.mtimeNs, "the state file mtime must be unchanged");
  assert.equal(existsSync(`${statePath}.load-backup`), false, "a refused state must not write a backup");
  assert.equal(existsSync(`${statePath}.v9-pre-v10`), false, "a refused state must not write a migration backup");
});

test("a normal v10 state still loads and serves", { timeout: 15_000 }, async (t) => {
  const directory = await newDirectory(t);
  const statePath = await writeFixture(directory, baseState());
  const child = spawnServer(directory);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const output = collect(child);
  const ready = await waitForReady(child, output);
  assert.match(ready.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);

  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const [code] = await withTimeout(exited, 10_000, "v10 shutdown timed out");
  assert.equal(code, 0, output.stderr());

  const saved = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(saved.version, 10);
  // The machine running the Hub is always seeded as a node, even from an
  // otherwise empty registry; it starts unverified and additive.
  assert.equal(saved.nodes.length, 1);
  assert.equal(saved.nodes[0].nodeId, realLocal.nodeId);
  assert.equal(saved.nodes[0].name, `This machine (${realLocal.label})`);
  assert.equal(saved.nodes[0].lastVerifiedAt, null);
  assert.equal(saved.nodes[0].lastVerifiedHostname, null);
});
