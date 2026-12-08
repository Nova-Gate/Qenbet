import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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

const agents = (directory) => [
  agent(directory, "mini-fake", "Mini Fake"),
  agent(directory, "dell-fake", "Dell Fake"),
  agent(directory, "dev", "Dev"),
];

async function makeHub(t, { state = null } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-tasks-"));
  const statePath = join(directory, "hub-state.json");
  if (state) await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const hub = new Hub({ root, statePath, agents: agents(directory) });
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

test("a two-agent team task completes with exactly one deterministic synthesis", async (t) => {
  const { hub, directory } = await makeHub(t);
  const team = await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake", "dell-fake"] });
  const posted = await hub.post({ text: "@Ops coordinate the release", clientMessageId: "task-complete" });

  assert.ok(posted.task);
  assert.equal(posted.task.teamId, team.id);
  assert.equal(posted.task.teamName, "Ops");
  assert.equal(posted.task.ownerAgentId, "mini-fake");
  assert.equal(posted.task.originId, posted.message.id);
  assert.equal(posted.task.roomId, "army");
  assert.deepEqual(posted.task.rootExecutionIds, posted.executions.map((execution) => execution.id));
  assert.equal(posted.task.synthesisMessageId, null);

  const task = posted.task;
  await waitFor(() => hub.state.tasks.find((candidate) => candidate.id === task.id)?.status === "completed", "Task did not complete");
  await waitFor(() => hub.state.messages.some((message) => message.taskId === task.id), "Synthesis missing");

  const stored = hub.state.tasks.find((candidate) => candidate.id === task.id);
  assert.equal(stored.status, "completed");
  assert.ok(stored.completedAt);
  assert.ok(stored.synthesisMessageId);
  const synthesis = hub.state.messages.filter((message) => message.taskId === task.id);
  assert.equal(synthesis.length, 1);
  assert.equal(synthesis[0].authorType, "system");
  assert.equal(synthesis[0].originId, posted.message.id);
  assert.equal(synthesis[0].roomId, "army");
  assert.match(synthesis[0].text, /Task synthesis — team Ops/);
  assert.match(synthesis[0].text, /Owner: Mini Fake/);
  assert.match(synthesis[0].text, /Mini Fake: completed/);
  assert.match(synthesis[0].text, /Dell Fake: completed/);
  for (const execution of hub.state.executions.filter((candidate) => candidate.originId === posted.message.id)) {
    assert.ok(synthesis[0].text.includes(execution.resultMessageId), "Synthesis must link each reply");
  }
  assert.equal(synthesis[0].text.includes(directory), false, "Synthesis must not contain a workspace path");

  await delay(120);
  assert.equal(hub.state.messages.filter((message) => message.taskId === task.id).length, 1);
});

test("owner falls back to the first expanded member when the lead is disabled or outside the room", async (t) => {
  const { hub } = await makeHub(t);
  const team = await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake", "dell-fake"] });

  await hub.updateAgent("mini-fake", { enabled: false });
  const disabledLead = await hub.post({ text: "@Ops no lead", clientMessageId: "task-owner-disabled" });
  assert.deepEqual(disabledLead.recipients, ["dell-fake"]);
  assert.equal(disabledLead.task.ownerAgentId, "dell-fake");
  await waitFor(() => hub.state.tasks.find((candidate) => candidate.id === disabledLead.task.id)?.status === "completed", "Disabled-lead task did not complete");
  await hub.updateAgent("mini-fake", { enabled: true });

  const project = await hub.createRoom({ name: "Dell only", purpose: "Owner fallback", agentIds: ["dell-fake"] });
  const roomScoped = await hub.post({ text: "@Ops room scoped", clientMessageId: "task-owner-room", roomId: project.id });
  assert.deepEqual(roomScoped.recipients, ["dell-fake"]);
  assert.equal(roomScoped.task.ownerAgentId, "dell-fake");
  assert.equal(roomScoped.task.teamId, team.id);
  await waitFor(() => hub.state.tasks.find((candidate) => candidate.id === roomScoped.task.id)?.status === "completed", "Room-scoped task did not complete");
});

test("a team mention with zero enabled room members is refused without a task", async (t) => {
  const { hub } = await makeHub(t);
  await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake", "dell-fake"] });
  const room = await hub.createRoom({ name: "Dev only", purpose: "No expansion", agentIds: ["dev"] });
  const before = hub.state.tasks.length;
  const messagesBefore = hub.state.messages.length;
  await assert.rejects(
    hub.post({ text: "@Ops nobody here", clientMessageId: "task-zero", roomId: room.id }),
    /does not address any enabled agent or team/,
  );
  assert.equal(hub.state.tasks.length, before);
  assert.equal(hub.state.messages.length, messagesBefore);
  // A message without a leading mention is still stored and creates no task.
  const plain = await hub.post({ text: "nobody here", clientMessageId: "task-zero-plain", roomId: room.id });
  assert.deepEqual(plain.recipients, []);
  assert.equal(plain.task, undefined);
  assert.equal(hub.state.tasks.length, before);
});

test("failed and interrupted roots derive failed and interrupted tasks", async (t) => {
  const { hub } = await makeHub(t);
  const failedTeam = await hub.createTeam({ name: "Fail crew", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const failed = await hub.post({ text: "@Fail crew fail-once task", clientMessageId: "task-failed" });
  await waitFor(() => hub.state.tasks.find((candidate) => candidate.id === failed.task.id)?.status === "failed", "Failed task was not derived");
  const failedSynthesis = hub.state.messages.find((message) => message.taskId === failed.task.id);
  assert.match(failedSynthesis.text, /Mini Fake: failed/);
  const failedExecution = hub.state.executions.find((execution) => execution.id === failed.task.rootExecutionIds[0]);
  assert.ok(failedSynthesis.text.includes(failedExecution.resultMessageId));

  const slowTeam = await hub.createTeam({ name: "Slow crew", leadAgentId: "dell-fake", memberIds: ["dell-fake"] });
  const slow = await hub.post({ text: "@Slow crew slow:5000 stop task", clientMessageId: "task-interrupted" });
  await waitFor(() => hub.state.executions.find((execution) => execution.id === slow.task.rootExecutionIds[0])?.status === "running", "Slow task did not start");
  await hub.stopExecution(slow.task.rootExecutionIds[0]);
  await waitFor(() => hub.state.tasks.find((candidate) => candidate.id === slow.task.id)?.status === "interrupted", "Interrupted task was not derived");
  const interruptedSynthesis = hub.state.messages.find((message) => message.taskId === slow.task.id);
  assert.match(interruptedSynthesis.text, /Dell Fake: interrupted/);
  assert.match(interruptedSynthesis.text, /Stopped by Mo/);
  assert.equal(failedTeam.id === slowTeam.id, false);
});

test("restart mid-task marks roots unknown and synthesizes exactly once across reloads", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-tasks-restart-"));
  const statePath = join(directory, "hub-state.json");
  const definitions = agents(directory);
  const originId = "origin-restart";
  const executionIds = ["exec-restart-1", "exec-restart-2"];
  const taskId = "task-restart";
  const at = "2026-12-02T12:00:00.000Z";
  const state = {
    version: 9,
    rooms: [{ id: "army", name: "Army", purpose: "x", global: true, agentIds: [] }],
    agentDefinitions: definitions,
    agents: definitions.map((entry) => ({ id: entry.id, sessionId: null, health: { status: "unknown", checkedAt: null, error: null } })),
    teams: [{ id: "team-restart", name: "Restart crew", purpose: "", leadAgentId: "mini-fake", memberIds: ["mini-fake", "dell-fake"], enabled: true }],
    messages: [{
      id: originId,
      roomId: "army",
      authorId: "mo",
      authorType: "user",
      authorName: "Mo",
      text: "@Restart crew coordinate",
      createdAt: at,
    }],
    executions: executionIds.map((id, index) => ({
      id,
      roomId: "army",
      originId,
      rootOriginId: originId,
      parentExecutionId: null,
      depth: 0,
      delegatedBy: null,
      taskId,
      teamId: "team-restart",
      agentId: definitions[index].id,
      status: "running",
      createdAt: at,
      updatedAt: at,
      startedAt: at,
      endedAt: null,
      attempt: 1,
      retryOf: null,
      retrySafe: false,
      dispatched: true,
      error: null,
      resultMessageId: null,
      events: [],
      history: [{ from: "queued", to: "running", at }],
    })),
    tasks: [{
      id: taskId,
      roomId: "army",
      originId,
      teamId: "team-restart",
      teamName: "Restart crew",
      ownerAgentId: "mini-fake",
      status: "running",
      rootExecutionIds: executionIds,
      synthesisMessageId: null,
      createdAt: at,
      updatedAt: at,
      completedAt: null,
    }],
    approvals: [],
    attachments: [],
    attachmentReceipts: {},
    receipts: {},
  };
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);

  let hub = new Hub({ root, statePath, agents: [] });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const recovered = hub.state.tasks.find((candidate) => candidate.id === taskId);
  assert.equal(recovered.status, "unknown");
  assert.ok(recovered.completedAt);
  assert.ok(recovered.synthesisMessageId);
  assert.ok(hub.state.executions.every((execution) => execution.status === "unknown"));
  const first = hub.state.messages.filter((message) => message.taskId === taskId);
  assert.equal(first.length, 1);
  assert.match(first[0].text, /Mini Fake: unknown/);

  await hub.stop();
  hub = new Hub({ root, statePath, agents: [] });
  await hub.load();
  const second = hub.state.messages.filter((message) => message.taskId === taskId);
  assert.equal(second.length, 1);
  assert.equal(second[0].id, first[0].id);
  assert.equal(hub.state.tasks.find((candidate) => candidate.id === taskId).synthesisMessageId, first[0].id);
});

test("simultaneous terminal transitions produce one synthesis", async (t) => {
  const { hub } = await makeHub(t);
  const at = new Date().toISOString();
  const origin = {
    id: randomUUID(),
    roomId: "army",
    authorId: "mo",
    authorType: "user",
    authorName: "Mo",
    text: "@Ops concurrent",
    createdAt: at,
  };
  hub.state.messages.push(origin);
  const execution = (agentId) => ({
    id: randomUUID(),
    roomId: "army",
    originId: origin.id,
    rootOriginId: origin.id,
    parentExecutionId: null,
    depth: 0,
    delegatedBy: null,
    taskId: "task-concurrent",
    teamId: "team-concurrent",
    agentId,
    status: "running",
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    endedAt: null,
    attempt: 1,
    retryOf: null,
    retrySafe: false,
    dispatched: true,
    error: null,
    resultMessageId: null,
    events: [],
    history: [{ from: "queued", to: "running", at }],
  });
  const first = execution("mini-fake");
  const second = execution("dell-fake");
  hub.state.executions.push(first, second);
  const task = {
    id: "task-concurrent",
    roomId: "army",
    originId: origin.id,
    teamId: "team-concurrent",
    teamName: "Concurrent crew",
    ownerAgentId: "mini-fake",
    status: "running",
    rootExecutionIds: [first.id, second.id],
    synthesisMessageId: null,
    createdAt: at,
    updatedAt: at,
    completedAt: null,
  };
  hub.state.tasks.push(task);

  hub.transitionExecution(first, "completed");
  hub.transitionExecution(second, "completed");
  await waitFor(() => hub.state.messages.some((message) => message.taskId === task.id), "Concurrent synthesis missing");
  await delay(80);
  assert.equal(hub.state.messages.filter((message) => message.taskId === task.id).length, 1);
  assert.equal(hub.state.tasks.find((candidate) => candidate.id === task.id).status, "completed");
});

test("active-team deletion is blocked; completed deletion keeps the task snapshot", async (t) => {
  const { hub } = await makeHub(t);
  const team = await hub.createTeam({ name: "Keep crew", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const posted = await hub.post({ text: "@Keep crew slow:5000 task", clientMessageId: "task-team-delete" });
  await assert.rejects(hub.removeTeam(team.id), /active/);

  await hub.stopExecution(posted.task.rootExecutionIds[0]);
  await waitFor(() => hub.state.tasks.find((candidate) => candidate.id === posted.task.id)?.status === "interrupted", "Task did not become interrupted");
  await waitFor(() => hub.state.messages.some((message) => message.taskId === posted.task.id), "Synthesis missing before team deletion");
  await hub.removeTeam(team.id);
  const task = hub.state.tasks.find((candidate) => candidate.id === posted.task.id);
  assert.ok(task);
  assert.equal(task.teamId, team.id);
  assert.equal(task.teamName, "Keep crew");
  assert.ok(task.synthesisMessageId);
  assert.equal(hub.state.teams.some((candidate) => candidate.id === team.id), false);
});

test("room deletion removes tasks and their synthesis messages", async (t) => {
  const { hub } = await makeHub(t);
  await hub.createTeam({ name: "Room crew", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const room = await hub.createRoom({ name: "Deletable task room", purpose: "Deletion", agentIds: ["mini-fake"] });
  const posted = await hub.post({ text: "@Room crew task", clientMessageId: "task-room-delete", roomId: room.id });
  await waitFor(() => hub.state.tasks.find((candidate) => candidate.id === posted.task.id)?.status === "completed", "Task did not complete");
  const synthesisId = hub.state.tasks.find((candidate) => candidate.id === posted.task.id).synthesisMessageId;
  const deletion = await hub.removeRoom(room.id, "delete-history");
  assert.equal(deletion.deletedTasks, 1);
  assert.equal(hub.state.tasks.some((candidate) => candidate.roomId === room.id), false);
  assert.equal(hub.state.messages.some((message) => message.id === synthesisId), false);
});
