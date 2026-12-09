import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hub } from "../server/hub.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const delay = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

const agent = (directory, id, name) => ({
  id,
  name,
  nodeId: "mac-mini",
  transport: "local-fake",
  workspace: join(directory, `ws-${id}`),
  state: join(directory, `st-${id}`),
  centralWorkspace: join(directory, `central-${id}`),
  color: "yellow",
  enabled: true,
});

async function makeHub(t, definitions) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-history-"));
  const statePath = join(directory, "hub-state.json");
  const hub = new Hub({ root, statePath, agents: definitions(directory) });
  await hub.load();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  return { hub, directory, statePath };
}

async function waitFor(predicate, message, timeout = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error(message);
}

test("a removed agent keeps a readable name on its historical execution", async (t) => {
  const { hub, directory, statePath } = await makeHub(t, (base) => [agent(base, "mini", "Mini")]);
  const helper = await hub.createAgent({
    name: "Browser-Helper-Pro",
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: join(directory, "helper-workspace"),
    state: join(directory, "helper-state"),
    centralWorkspace: join(directory, "helper-central"),
    color: "lavender",
    enabled: true,
  });
  const posted = await hub.post({ text: "@Browser-Helper-Pro browser history proof", clientMessageId: "history-turn" });
  const execution = hub.state.executions.find((candidate) => candidate.id === posted.executions[0].id);
  assert.equal(execution.agentName, "Browser-Helper-Pro");
  await waitFor(() => execution.status === "completed", "The history turn did not complete");
  const reply = hub.state.messages.find((message) => message.originId === posted.message.id && message.authorId === helper.id);
  assert.match(reply.text, /Browser-Helper-Pro is online\./);
  assert.equal(reply.authorName, "Browser-Helper-Pro");

  await hub.removeAgent(helper.id);
  assert.equal(hub.state.agentDefinitions.some((candidate) => candidate.id === helper.id), false);
  const kept = hub.state.executions.find((candidate) => candidate.id === execution.id);
  assert.equal(kept.agentName, "Browser-Helper-Pro", "removing the agent must not drop the execution's name snapshot");
  const snapshot = hub.snapshot().executions.find((candidate) => candidate.id === execution.id);
  assert.equal(snapshot.agentName, "Browser-Helper-Pro");

  await hub.stop();
  const reloaded = new Hub({ root, statePath, agents: [] });
  await reloaded.load();
  t.after(async () => { await reloaded.stop().catch(() => {}); });
  const reloadedExecution = reloaded.state.executions.find((candidate) => candidate.id === execution.id);
  assert.equal(reloadedExecution.agentName, "Browser-Helper-Pro");
  assert.equal(reloaded.state.agentDefinitions.some((candidate) => candidate.id === helper.id), false);
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).version, 10);
});

test("a safe retry keeps the agent name snapshot", async (t) => {
  const { hub, directory } = await makeHub(t, (base) => [agent(base, "mini", "Mini")]);
  const helper = await hub.createAgent({
    name: "Retry-Helper",
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: join(directory, "retry-workspace"),
    state: join(directory, "retry-state"),
    centralWorkspace: join(directory, "retry-central"),
    color: "lavender",
    enabled: true,
  });
  const posted = await hub.post({ text: "@Retry-Helper fail-once retry history", clientMessageId: "retry-history" });
  const failed = hub.state.executions.find((candidate) => candidate.id === posted.executions[0].id);
  await waitFor(() => failed.status === "failed", "The scripted safe failure did not arrive");
  assert.equal(failed.retrySafe, true);
  assert.equal(failed.agentName, "Retry-Helper");

  const retry = await hub.retryExecution(failed.id);
  assert.equal(retry.agentName, "Retry-Helper");
  await waitFor(() => hub.state.executions.find((candidate) => candidate.id === retry.id)?.status === "completed", "The retry did not complete");
  await hub.removeAgent(helper.id);
  assert.equal(hub.state.executions.find((candidate) => candidate.id === retry.id).agentName, "Retry-Helper");
  assert.equal(hub.state.executions.find((candidate) => candidate.id === failed.id).agentName, "Retry-Helper");
});

test("task ownership and delegated child names survive removals and reload", async (t) => {
  const { hub, statePath } = await makeHub(t, (base) => [
    agent(base, "mini-fake", "Mini Fake"),
    agent(base, "dell-fake", "Dell Fake"),
  ]);
  const team = await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const posted = await hub.post({
    text: "@Ops QENBET_DELEGATE: @Dell Fake: inspect history",
    clientMessageId: "history-delegation",
  });
  await waitFor(
    () => hub.state.tasks.find((candidate) => candidate.id === posted.task.id)?.status === "completed",
    "The delegated task did not complete",
  );

  const task = hub.state.tasks.find((candidate) => candidate.id === posted.task.id);
  assert.equal(task.teamId, team.id);
  assert.equal(task.ownerAgentId, "mini-fake");
  assert.equal(task.ownerAgentName, "Mini Fake");
  const rootExecution = hub.state.executions.find((candidate) => candidate.id === task.rootExecutionIds[0]);
  const child = hub.state.executions.find((candidate) => candidate.parentExecutionId === rootExecution.id);
  assert.equal(rootExecution.agentName, "Mini Fake");
  assert.equal(child.agentName, "Dell Fake");
  assert.equal(child.delegatedBy, "mini-fake");

  await hub.removeAgent("dell-fake");
  await hub.removeAgent("mini-fake");
  assert.equal(hub.state.agentDefinitions.length, 0);
  assert.equal(hub.state.tasks.find((candidate) => candidate.id === task.id).ownerAgentName, "Mini Fake");
  assert.equal(hub.state.executions.find((candidate) => candidate.id === child.id).agentName, "Dell Fake");
  assert.equal(hub.state.executions.find((candidate) => candidate.id === rootExecution.id).agentName, "Mini Fake");

  await hub.stop();
  const reloaded = new Hub({ root, statePath, agents: [] });
  await reloaded.load();
  t.after(async () => { await reloaded.stop().catch(() => {}); });
  const reloadedTask = reloaded.state.tasks.find((candidate) => candidate.id === task.id);
  assert.equal(reloadedTask.ownerAgentId, "mini-fake");
  assert.equal(reloadedTask.ownerAgentName, "Mini Fake");
  assert.equal(reloaded.state.executions.find((candidate) => candidate.id === child.id).agentName, "Dell Fake");
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).version, 10);
});

test("legacy records without name snapshots still load and render a plain label", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-history-legacy-"));
  const statePath = join(directory, "hub-state.json");
  const at = "2026-12-01T00:00:00.000Z";
  await writeFile(statePath, `${JSON.stringify({
    version: 10,
    nodes: [],
    rooms: [{ id: "army", name: "Army", purpose: "", global: true, agentIds: [] }],
    teams: [],
    tasks: [{
      id: "legacy-task",
      roomId: "army",
      originId: "legacy-origin",
      teamId: null,
      teamName: "Legacy",
      ownerAgentId: "ghost-agent",
      status: "completed",
      rootExecutionIds: ["legacy-execution"],
      synthesisMessageId: null,
      createdAt: at,
      updatedAt: at,
      completedAt: at,
    }],
    messages: [{
      id: "legacy-origin",
      roomId: "army",
      authorId: "mo",
      authorType: "user",
      authorName: "Mo",
      text: "legacy turn",
      createdAt: at,
      recipients: ["ghost-agent"],
    }],
    executions: [{
      id: "legacy-execution",
      roomId: "army",
      originId: "legacy-origin",
      rootOriginId: "legacy-origin",
      parentExecutionId: null,
      depth: 0,
      delegatedBy: null,
      taskId: "legacy-task",
      teamId: null,
      agentId: "ghost-agent",
      promptText: null,
      status: "completed",
      createdAt: at,
      updatedAt: at,
      startedAt: at,
      endedAt: at,
      attempt: 1,
      retryOf: null,
      retrySafe: false,
      dispatched: true,
      error: null,
      resultMessageId: null,
      events: [],
      history: [{ from: null, to: "completed", at }],
    }],
    approvals: [],
    attachments: [],
    attachmentReceipts: {},
    receipts: {},
  }, null, 2)}\n`);
  const hub = new Hub({ root, statePath, agents: [] });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); await rm(directory, { recursive: true, force: true }); });

  // Additive fields stay absent: the loader does not invent a name.
  const execution = hub.state.executions.find((candidate) => candidate.id === "legacy-execution");
  assert.equal(execution.agentName, undefined);
  assert.equal(execution.status, "completed");
  const task = hub.state.tasks.find((candidate) => candidate.id === "legacy-task");
  assert.equal(task.ownerAgentId, "ghost-agent");
  // Older records carry no owner name; the loader leaves them name-less rather
  // than inventing or rewriting one.
  assert.ok(task.ownerAgentName === null || task.ownerAgentName === undefined);
  assert.equal(hub.snapshot().executions.find((candidate) => candidate.id === "legacy-execution").agentName, undefined);
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).version, 10);
});
