import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hub } from "../server/hub.mjs";
import { isZombieProcess, parseProcessSnapshot, recordedProcessGone, sameRecordedProcess } from "../server/acp-client.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const delay = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

const fakeAgent = (directory) => [{
  id: "fake",
  name: "Fake",
  nodeId: "mac-mini",
  transport: "local-fake",
  workspace: join(directory, "workspace"),
  state: join(directory, "state"),
  centralWorkspace: join(directory, "central"),
  color: "yellow",
  enabled: true,
}];

async function makeHub(agentFactory = fakeAgent, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-lifecycle-"));
  const hub = new Hub({
    root,
    statePath: join(directory, "hub-state.json"),
    agents: agentFactory(directory),
    promptIdleTimeoutMs: 400,
    promptAbsoluteTimeoutMs: 4_000,
    cancelGraceMs: 150,
    shutdownGraceMs: 800,
    approvalTimeoutMs: 5_000,
    ...options,
  });
  await hub.load();
  return { hub, directory };
}

async function waitForStatus(hub, executionId, expected, timeout = 15_000) {
  const statuses = Array.isArray(expected) ? expected : [expected];
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const execution = hub.state.executions.find((candidate) => candidate.id === executionId);
    if (statuses.includes(execution.status)) return execution;
    await delay(25);
  }
  const execution = hub.state.executions.find((candidate) => candidate.id === executionId);
  throw new Error(`Execution stayed ${execution?.status}; expected ${statuses.join("/")}`);
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
  try {
    const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 }).trim();
    return stat.length > 0 && !stat.startsWith("Z");
  } catch {
    return false;
  }
}

async function waitForPidFile(path, timeout = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    try {
      const pid = Number(await readFile(path, "utf8"));
      if (pid > 0) return pid;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(20);
  }
  throw new Error(`The fixture never wrote ${path}.`);
}

async function harnessPid(directory, stateDirectory = "state") {
  const path = join(directory, stateDirectory, "agent.pid");
  const started = Date.now();
  while (Date.now() - started < 5_000) {
    try {
      const pid = Number(await readFile(path, "utf8"));
      if (pid > 0) return pid;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(20);
  }
  throw new Error("The harness never wrote its PID file.");
}

async function waitUntilGone(pid, timeout = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (!processAlive(pid)) return;
    await delay(25);
  }
  throw new Error(`Process ${pid} survived cleanup.`);
}

test("an idle prompt becomes unknown, releases its process, and the next turn runs alone", { timeout: 30_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  const posted = await hub.post({ text: "@Fake hang", clientMessageId: "hang" });
  const executionId = posted.executions[0].id;
  const pid = await harnessPid(directory);
  const execution = await waitForStatus(hub, executionId, "unknown");
  assert.match(execution.error, /unknown/i);
  assert.equal(execution.retrySafe, false);
  const reply = hub.state.messages.find((message) => message.id === execution.resultMessageId);
  assert.match(reply.text, /outcome unknown/i);
  await waitUntilGone(pid);
  assert.ok(existsSync(join(directory, "workspace", "cancel-received.json")), "the prompt cancellation was never sent");
  const next = await hub.post({ text: "@Fake hello", clientMessageId: "after-timeout" });
  const completed = await waitForStatus(hub, next.executions[0].id, "completed");
  assert.equal(completed.status, "completed");
  assert.equal(existsSync(join(directory, "workspace", "overlap.txt")), false, "a new prompt overlapped the timed-out one");
});

test("a pre-dispatch failure is failed, not unknown", { timeout: 20_000 }, async (t) => {
  const { hub, directory } = await makeHub((directoryPath) => [{
    id: "broken",
    name: "Broken",
    nodeId: "mac-mini",
    transport: "local-acp",
    command: join(directoryPath, "missing-harness-binary"),
    args: [],
    centralWorkspace: join(directoryPath, "central"),
    color: "yellow",
    enabled: true,
  }]);
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  const posted = await hub.post({ text: "@Broken hello", clientMessageId: "pre-dispatch" });
  const execution = await waitForStatus(hub, posted.executions[0].id, "failed");
  assert.doesNotMatch(execution.error, /unknown/i);
  assert.equal(execution.retrySafe, false);
});

test("a transport drop after dispatch is unknown", { timeout: 20_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  const posted = await hub.post({ text: "@Fake exit-mid-turn", clientMessageId: "transport-drop" });
  const execution = await waitForStatus(hub, posted.executions[0].id, "unknown");
  assert.match(execution.error, /outcome unknown/i);
  assert.equal(execution.retrySafe, false);
});

test("an approval pauses the prompt idle timer", { timeout: 20_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  const posted = await hub.post({ text: "@Fake approval", clientMessageId: "approval-pause" });
  const executionId = posted.executions[0].id;
  await waitForStatus(hub, executionId, "waiting");
  await delay(900);
  const execution = hub.state.executions.find((candidate) => candidate.id === executionId);
  assert.equal(execution.status, "waiting", "the idle timer fired while a decision was pending");
  const approval = hub.state.approvals.find((candidate) => candidate.executionId === executionId && candidate.status === "pending");
  await hub.respondApproval(approval.id, { optionId: "allow_once" });
  await waitForStatus(hub, executionId, "completed");
});

test("shutdown interrupts queued work and marks running work unknown", { timeout: 30_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const first = await hub.post({ text: "@Fake slow:1500", clientMessageId: "shutdown-running" });
  const second = await hub.post({ text: "@Fake slow:1500", clientMessageId: "shutdown-queued" });
  await waitForStatus(hub, first.executions[0].id, "running");
  const pid = await harnessPid(directory);
  // Wait until the running turn has actually reached the agent prompt. The
  // harness pid is written before ensureSession/onDispatch, so stopping on the
  // pid alone can race the dispatched boundary and mark the turn interrupted.
  const promptPath = join(directory, "workspace", "last-prompt.txt");
  const promptDeadline = Date.now() + 5_000;
  while (!existsSync(promptPath)) {
    if (Date.now() > promptDeadline) throw new Error("The running turn never reached the agent prompt.");
    await delay(20);
  }
  assert.equal(hub.state.executions.find((candidate) => candidate.id === first.executions[0].id).dispatched, true);
  const messagesBefore = hub.state.messages.length;
  const started = Date.now();
  await hub.stop();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3_000, `shutdown took ${elapsed} ms`);
  const running = hub.state.executions.find((candidate) => candidate.id === first.executions[0].id);
  const queued = hub.state.executions.find((candidate) => candidate.id === second.executions[0].id);
  assert.equal(running.status, "unknown");
  assert.equal(queued.status, "interrupted");
  assert.equal(queued.startedAt, null);
  assert.equal(hub.state.messages.length, messagesBefore, "shutdown wrote a reply after stopping");
  await waitUntilGone(pid);
});

test("SIGTERM returns within the deadline with terminal states and no orphans", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-sigterm-"));
  const agentsPath = join(directory, "agents.json");
  await writeFile(agentsPath, `${JSON.stringify(fakeAgent(directory), null, 2)}\n`);
  const statePath = join(directory, "hub-state.json");
  const child = spawn(process.execPath, [
    join(root, "server/server.mjs"),
    "--host", "127.0.0.1",
    "--port", "0",
    "--state", statePath,
    "--agents", agentsPath,
    "--shutdown-grace-ms", "800",
    "--shutdown-deadline-ms", "12000",
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let errors = "";
  child.stdout.on("data", (chunk) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { errors += chunk.toString("utf8"); });
  let base;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
  });
  const startup = Date.now();
  while (!base) {
    const line = output.split("\n").find((value) => value.includes("qenbet.ready"));
    if (line) {
      base = new URL(JSON.parse(line).url);
      break;
    }
    if (child.exitCode !== null) throw new Error(`Server exited before it was ready: ${output}`);
    if (Date.now() - startup > 10_000) throw new Error(`Server did not become ready: ${output}`);
    await delay(25);
  }
  const post = async (text, clientMessageId) => {
    const response = await fetch(new URL("/api/messages", base), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, clientMessageId, roomId: "army" }),
    });
    assert.equal(response.status, 202);
    return response.json();
  };
  const first = await post("@Fake slow:5000", "sigterm-running");
  const second = await post("@Fake slow:5000", "sigterm-queued");
  const runningDeadline = Date.now() + 10_000;
  for (;;) {
    const snapshot = await (await fetch(new URL("/api/state", base))).json();
    const execution = snapshot.executions.find((candidate) => candidate.id === first.executions[0].id);
    if (execution.status === "running") break;
    if (Date.now() > runningDeadline) throw new Error("The first turn never started.");
    await delay(25);
  }
  const pid = await harnessPid(directory);
  const promptPath = join(directory, "workspace", "last-prompt.txt");
  const promptDeadline = Date.now() + 5_000;
  while (!existsSync(promptPath)) {
    if (Date.now() > promptDeadline) throw new Error("The running turn never reached the agent prompt.");
    await delay(20);
  }
  const exited = once(child, "exit");
  const started = Date.now();
  child.kill("SIGTERM");
  const [exitCode] = await exited;
  const elapsed = Date.now() - started;
  assert.equal(exitCode, 0, `SIGTERM exited ${exitCode}: ${errors}`);
  assert.doesNotMatch(errors, /shutdown exceeded/i);
  assert.ok(elapsed < 8_000, `SIGTERM shutdown took ${elapsed} ms`);
  const persisted = JSON.parse(await readFile(statePath, "utf8"));
  const running = persisted.executions.find((candidate) => candidate.id === first.executions[0].id);
  const queued = persisted.executions.find((candidate) => candidate.id === second.executions[0].id);
  assert.equal(running.status, "unknown");
  assert.equal(queued.status, "interrupted");
  await waitUntilGone(pid, 5_000);
});

test("a follow-up turn cannot start while the timed-out process is still alive", { timeout: 30_000 }, async (t) => {
  const { hub, directory } = await makeHub(fakeAgent, { promptIdleTimeoutMs: 300, cancelGraceMs: 1_500 });
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  const first = await hub.post({ text: "@Fake hang", clientMessageId: "overlap-first" });
  const pid = await harnessPid(directory);
  const second = await hub.post({ text: "@Fake hello", clientMessageId: "overlap-second" });
  await waitForStatus(hub, first.executions[0].id, "unknown");
  assert.equal(existsSync(join(directory, "workspace", "overlap.txt")), false, "the follow-up prompt ran while the cancelled process was alive");
  await waitForStatus(hub, second.executions[0].id, "completed");
  assert.equal(processAlive(pid), false);
});

test("the absolute prompt limit fires even without idle progress", { timeout: 30_000 }, async (t) => {
  const { hub, directory } = await makeHub(fakeAgent, { promptIdleTimeoutMs: 60_000, promptAbsoluteTimeoutMs: 300 });
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  const posted = await hub.post({ text: "@Fake slow:5000", clientMessageId: "absolute-limit" });
  const execution = await waitForStatus(hub, posted.executions[0].id, "unknown");
  assert.match(execution.error, /absolute time limit/i);
  assert.equal(execution.retrySafe, false);
});

test("a session-request timeout retires the wedged client", { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-session-timeout-"));
  const silent = join(directory, "silent-harness.sh");
  const pidPath = join(directory, "silent.pid");
  await writeFile(silent, `#!/bin/sh\nprintf '%s\\n' "$$" > "${pidPath}"\nexec sleep 30\n`, { mode: 0o755 });
  await chmod(silent, 0o755);
  const hub = new Hub({
    root,
    statePath: join(directory, "hub-state.json"),
    agents: [{
      id: "silent",
      name: "Silent",
      nodeId: "mac-mini",
      transport: "local-acp",
      command: silent,
      args: [],
      centralWorkspace: join(directory, "central"),
      color: "yellow",
      enabled: true,
    }],
    requestTimeoutMs: 5_000,
    shutdownGraceMs: 500,
  });
  await hub.load();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  const posted = await hub.post({ text: "@Silent hello", clientMessageId: "session-timeout" });
  const pid = await waitForPidFile(pidPath);
  const execution = await waitForStatus(hub, posted.executions[0].id, "failed");
  assert.match(execution.error, /timed out/i);
  assert.equal(hub.runtime.clients.size, 0, "the wedged client was retained");
  await waitUntilGone(pid);
});

test("a malformed stream retires the client and records unknown", { timeout: 20_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  const posted = await hub.post({ text: "@Fake garble", clientMessageId: "malformed-stream" });
  const execution = await waitForStatus(hub, posted.executions[0].id, "unknown");
  assert.match(execution.error, /malformed JSON/i);
  assert.equal(hub.runtime.clients.size, 0);
  await waitUntilGone(await harnessPid(directory));
});

test("shutdown while waiting resolves the approval and rejects new work", { timeout: 20_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const posted = await hub.post({ text: "@Fake approval", clientMessageId: "shutdown-waiting" });
  const executionId = posted.executions[0].id;
  await waitForStatus(hub, executionId, "waiting");
  const approval = hub.state.approvals.find((candidate) => candidate.executionId === executionId && candidate.status === "pending");
  assert.ok(approval, "no pending approval was recorded");
  const pid = await harnessPid(directory);
  await hub.stop();
  assert.equal(hub.state.executions.find((candidate) => candidate.id === executionId).status, "unknown");
  assert.equal(hub.state.approvals.find((candidate) => candidate.id === approval.id).status, "interrupted");
  await assert.rejects(hub.post({ text: "@Fake hello", clientMessageId: "after-stop" }), /shutting down/i);
  await waitUntilGone(pid);
});

test("shutdown stops several agents concurrently without orphans", { timeout: 30_000 }, async (t) => {
  const factory = (directory) => ["a", "b"].map((id) => ({
    id,
    name: id.toUpperCase(),
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: join(directory, `workspace-${id}`),
    state: join(directory, `state-${id}`),
    centralWorkspace: join(directory, `central-${id}`),
    color: "yellow",
    enabled: true,
  }));
  const { hub, directory } = await makeHub(factory, { shutdownGraceMs: 500 });
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const posted = await hub.post({ text: "@everyone slow:5000", clientMessageId: "multi-agent" });
  for (const execution of posted.executions) await waitForStatus(hub, execution.id, "running");
  const pids = [await harnessPid(directory, "state-a"), await harnessPid(directory, "state-b")];
  const promptDeadline = Date.now() + 5_000;
  for (const id of ["a", "b"]) {
    const promptPath = join(directory, `workspace-${id}`, "last-prompt.txt");
    while (!existsSync(promptPath)) {
      if (Date.now() > promptDeadline) throw new Error(`Agent ${id} never reached the agent prompt.`);
      await delay(20);
    }
  }
  for (const execution of posted.executions) {
    assert.equal(hub.state.executions.find((candidate) => candidate.id === execution.id).dispatched, true);
  }
  const started = Date.now();
  await hub.stop();
  assert.ok(Date.now() - started < 4_000, "shutdown was not concurrent");
  for (const execution of hub.state.executions) assert.equal(execution.status, "unknown");
  for (const pid of pids) await waitUntilGone(pid, 5_000);
});

test("shutdown awaits an in-flight client retirement and leaves no orphan", { timeout: 30_000 }, async (t) => {
  const { hub, directory } = await makeHub(fakeAgent, { shutdownGraceMs: 500 });
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  await hub.post({ text: "@Fake stubborn", clientMessageId: "retirement-race" });
  const pid = await harnessPid(directory);
  const deadline = Date.now() + 10_000;
  while (hub.runtime.retiring.size === 0) {
    if (Date.now() > deadline) throw new Error("The client retirement never started.");
    await delay(20);
  }
  const started = Date.now();
  await hub.stop();
  const waited = Date.now() - started;
  assert.equal(processAlive(pid), false, "shutdown returned while the retiring child was still alive");
  assert.ok(waited >= 1_000, `shutdown did not wait for the retirement (${waited} ms)`);
});

test("persisted OpenCode definitions migrate to local ACP or are marked misconfigured without crashing startup", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-migration-"));
  const harness = join(root, "connectors/remote-acp/fake-harness.mjs");
  const workspace = join(directory, "migrated-workspace");
  const agentState = join(directory, "migrated-state");
  const wrapper = join(directory, "migrated-harness.sh");
  await writeFile(wrapper, [
    "#!/bin/sh",
    "export QENBET_NODE_ID=mac-mini",
    "export QENBET_AGENT_TITLE=Migrated",
    `export QENBET_WORKSPACE=${JSON.stringify(workspace)}`,
    `export QENBET_STATE_ROOT=${JSON.stringify(agentState)}`,
    `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(harness)} "$@"`,
  ].join("\n") + "\n", { mode: 0o755 });
  const statePath = join(directory, "hub-state.json");
  await writeFile(statePath, `${JSON.stringify({
    version: 7,
    rooms: [{ id: "army", name: "Army", purpose: "Army", global: true, agentIds: [] }],
    agentDefinitions: [
      { id: "migrated", name: "Migrated", nodeId: "mac-mini", transport: "local-opencode", command: wrapper, centralWorkspace: join(directory, "central"), color: "yellow", enabled: true },
      { id: "orphaned", name: "Orphaned", nodeId: "mac-mini", transport: "local-opencode", color: "pink", enabled: true },
    ],
    messages: [],
    executions: [],
    approvals: [],
  })}\n`);
  const hub = new Hub({ root, statePath, agents: [], shutdownGraceMs: 500 });
  await hub.load();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });

  const migrated = hub.state.agentDefinitions.find((agent) => agent.id === "migrated");
  assert.equal(migrated.transport, "local-acp");
  assert.deepEqual(migrated.args, ["acp"]);
  assert.deepEqual(migrated.env, {});
  assert.equal(migrated.centralWorkspace, join(directory, "central"));
  assert.equal(hub.state.agents.find((agent) => agent.id === "migrated").health.status, "unknown");

  const orphaned = hub.state.agentDefinitions.find((agent) => agent.id === "orphaned");
  assert.equal(orphaned.transport, "local-acp");
  assert.equal(orphaned.command, "");
  const orphanedHealth = hub.state.agents.find((agent) => agent.id === "orphaned").health;
  assert.equal(orphanedHealth.status, "misconfigured");
  assert.match(orphanedHealth.error, /retired OpenCode/);

  const health = await hub.testAgent("migrated");
  assert.equal(health.status, "available", JSON.stringify(health));
  const posted = await hub.post({ text: "@Migrated hello", clientMessageId: "migrated-turn" });
  const execution = await waitForStatus(hub, posted.executions[0].id, "completed");
  assert.ok(execution.resultMessageId);
});

test("process snapshots only match a recorded process with the same start time and treat zombies as gone", () => {
  const output = [
    "  10     1    10    10 Ss   Wed Dec  2 11:33:55 2026  ",
    "  11    10    11    11 Z    Wed Dec  2 11:33:56 2026",
    "  12    10    12    12 Z+   Wed Dec  2 11:33:57 2026",
    "not a process line",
  ].join("\n");
  const snapshot = parseProcessSnapshot(output);
  assert.equal(snapshot.size, 3);
  assert.deepEqual(snapshot.get(10), { pid: 10, ppid: 1, pgid: 10, sid: 10, stat: "Ss", start: "Wed Dec  2 11:33:55 2026" });
  const running = snapshot.get(10);
  const zombie = snapshot.get(11);
  assert.equal(sameRecordedProcess(running, snapshot.get(10)), true);
  assert.equal(recordedProcessGone(running, snapshot.get(10)), false);
  assert.equal(isZombieProcess(zombie), true);
  assert.equal(recordedProcessGone(zombie, snapshot.get(11)), true);
  assert.equal(sameRecordedProcess(running, { ...snapshot.get(10), start: "Wed Dec  2 11:33:58 2026" }), false);
  assert.equal(sameRecordedProcess(running, undefined), false);
});

test("a stop during attachment preparation cancels without prompting", { timeout: 20_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  const agent = hub.state.agentDefinitions[0];
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  let entered;
  const prepared = new Promise((resolvePrepared) => { entered = resolvePrepared; });
  const executionId = "stop-during-prepare";
  const run = hub.runtime.run(agent.id, null, "@Fake hello", {
    executionId,
    onStart: async () => {},
    prepare: async () => { entered(); await gate; return []; },
  });
  await prepared;
  hub.runtime.cancel(executionId);
  await hub.runtime.interrupt(agent.id);
  release();
  assert.deepEqual(await run, { cancelled: true });
  assert.equal(existsSync(join(directory, "workspace", "last-prompt.txt")), false, "a stopped preparation still prompted the agent");
});

test("shutdown during preparation is terminal interrupted and never prompts", { timeout: 20_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await hub.stop().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const agent = hub.state.agentDefinitions[0];
  const at = new Date().toISOString();
  const executionId = "shutdown-during-prepare";
  hub.state.executions.push({
    id: executionId,
    roomId: "army",
    originId: "origin",
    agentId: agent.id,
    status: "running",
    dispatched: false,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    endedAt: null,
    attempt: 1,
    retryOf: null,
    retrySafe: false,
    error: null,
    resultMessageId: null,
    events: [],
    history: [{ from: "queued", to: "running", at }],
  });
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  let entered;
  const prepared = new Promise((resolvePrepared) => { entered = resolvePrepared; });
  const run = hub.runtime.run(agent.id, null, "@Fake hello", {
    executionId,
    onStart: async () => {},
    prepare: async () => { entered(); await gate; return []; },
  });
  await prepared;
  const stopping = hub.stop();
  const deadline = Date.now() + 5_000;
  while (!hub.runtime.stopping) {
    if (Date.now() > deadline) throw new Error("Runtime shutdown did not start");
    await delay(10);
  }
  release();
  assert.deepEqual(await run, { cancelled: true });
  await stopping;
  const execution = hub.state.executions.find((candidate) => candidate.id === executionId);
  assert.equal(execution.status, "interrupted");
  assert.equal(execution.dispatched, false);
  assert.equal(execution.retrySafe, false);
  assert.match(execution.error, /before this execution was dispatched/i);
  assert.equal(existsSync(join(directory, "workspace", "last-prompt.txt")), false, "a shutdown during preparation still prompted the agent");
});

test("shutdown during onDispatch never prompts and keeps the conservative unknown state", { timeout: 20_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await hub.stop().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const agent = hub.state.agentDefinitions[0];
  const at = new Date().toISOString();
  const executionId = "shutdown-during-dispatch";
  const execution = {
    id: executionId,
    roomId: "army",
    originId: "origin",
    agentId: agent.id,
    status: "running",
    dispatched: false,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    endedAt: null,
    attempt: 1,
    retryOf: null,
    retrySafe: false,
    error: null,
    resultMessageId: null,
    events: [],
    history: [{ from: "queued", to: "running", at }],
  };
  hub.state.executions.push(execution);
  let release;
  const gate = new Promise((resolveGate) => { release = resolveGate; });
  let entered;
  const dispatching = new Promise((resolveDispatch) => { entered = resolveDispatch; });
  const run = hub.runtime.run(agent.id, null, "@Fake hello", {
    executionId,
    onStart: async () => {},
    onDispatch: async () => {
      execution.dispatched = true;
      entered();
      await gate;
    },
  });
  await dispatching;
  const stopping = hub.stop();
  const deadline = Date.now() + 5_000;
  while (!hub.runtime.stopping) {
    if (Date.now() > deadline) throw new Error("Runtime shutdown did not start");
    await delay(10);
  }
  release();
  assert.deepEqual(await run, { cancelled: true });
  await stopping;
  assert.equal(execution.status, "unknown");
  assert.equal(execution.dispatched, true);
  assert.equal(existsSync(join(directory, "workspace", "last-prompt.txt")), false, "shutdown during onDispatch still prompted the agent");
});

test("a legacy running execution without a dispatched flag is unknown on shutdown", { timeout: 20_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const agent = hub.state.agentDefinitions[0];
  const at = new Date().toISOString();
  hub.state.executions.push({
    id: "legacy-running",
    roomId: "army",
    originId: "origin",
    agentId: agent.id,
    status: "running",
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    endedAt: null,
    attempt: 1,
    retryOf: null,
    retrySafe: false,
    error: null,
    resultMessageId: null,
    events: [],
    history: [{ from: "queued", to: "running", at }],
  });
  await hub.stop();
  const execution = hub.state.executions.find((candidate) => candidate.id === "legacy-running");
  assert.equal(execution.status, "unknown");
  assert.equal(execution.dispatched, undefined);
});

test("the stop endpoint hides the internal workspace path while the state keeps it", { timeout: 10_000 }, async (t) => {
  const { hub, directory } = await makeHub();
  t.after(async () => { await hub.stop().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const agent = hub.state.agentDefinitions[0];
  const at = new Date().toISOString();
  hub.state.executions.push({
    id: "stop-path",
    roomId: "army",
    originId: "origin",
    agentId: agent.id,
    status: "running",
    dispatched: true,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    endedAt: null,
    attempt: 1,
    retryOf: null,
    retrySafe: false,
    error: null,
    resultMessageId: null,
    events: [],
    attachmentDelivery: [{ id: "att", name: "report.pdf", mediaType: "application/pdf", mode: "workspace", path: "/tmp/agent/received-attachments/att" }],
    history: [{ from: "queued", to: "running", at }],
  });
  const stopped = await hub.stopExecution("stop-path");
  assert.equal(stopped.status, "interrupted");
  assert.equal(stopped.attachmentDelivery[0].mode, "workspace");
  assert.equal("path" in stopped.attachmentDelivery[0], false);
  assert.equal(hub.state.executions.find((candidate) => candidate.id === "stop-path").attachmentDelivery[0].path, "/tmp/agent/received-attachments/att");
});

test("a crashed harness has its reparented tool child swept without touching unrelated processes", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-descendant-"));
  const agentPidPath = join(directory, "crash-agent.pid");
  const childPidPath = join(directory, "crash-child.pid");
  const harness = join(directory, "crash-harness.mjs");
  await writeFile(harness, [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    `const agentPidPath = ${JSON.stringify(agentPidPath)};`,
    `const childPidPath = ${JSON.stringify(childPidPath)};`,
    "writeFileSync(agentPidPath, `${process.pid}\\n`);",
    'const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\\n`);',
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    "  const message = JSON.parse(line);",
    '  if (message.method === "initialize") write({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });',
    '  else if (message.method === "session/new") write({ id: message.id, result: { sessionId: "crash-session" } });',
    '  else if (message.method === "session/prompt") {',
    '    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });',
    "    child.unref();",
    "    writeFileSync(childPidPath, `${child.pid}\\n`);",
    "  }",
    "});",
  ].join("\n") + "\n", { mode: 0o755 });

  const agent = {
    id: "crash",
    name: "Crash",
    nodeId: "mac-mini",
    transport: "local-acp",
    command: process.execPath,
    args: [harness],
    env: {},
    centralWorkspace: join(directory, "central"),
    color: "yellow",
    enabled: true,
  };
  const hub = new Hub({
    root,
    statePath: join(directory, "hub-state.json"),
    agents: [agent],
    promptIdleTimeoutMs: 60_000,
    descendantPollMs: 100,
    descendantSweepGraceMs: 200,
    shutdownGraceMs: 500,
  });
  await hub.load();
  const sibling = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(async () => {
    try { process.kill(sibling.pid, "SIGKILL"); } catch {}
    await hub.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const posted = await hub.post({ text: "@Crash hello", clientMessageId: "crash-descendant" });
  const agentPid = await waitForPidFile(agentPidPath);
  const childPid = await waitForPidFile(childPidPath);
  const client = hub.runtime.clients.get(agent.id);
  const sampleDeadline = Date.now() + 5_000;
  while (!client?.descendants.has(childPid)) {
    if (Date.now() > sampleDeadline) throw new Error("The descendant sampler never recorded the reparented tool child.");
    await delay(25);
  }
  assert.equal(processAlive(sibling.pid), true);

  process.kill(agentPid, "SIGKILL");
  const execution = await waitForStatus(hub, posted.executions[0].id, "unknown");
  assert.equal(execution.retrySafe, false);
  assert.match(execution.error, /unknown/i);
  await waitUntilGone(childPid, 8_000);
  assert.equal(processAlive(sibling.pid), true, "the sweep signaled an unrelated process");
});
