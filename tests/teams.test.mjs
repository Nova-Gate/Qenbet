import test from "node:test";
import assert from "node:assert/strict";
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

const makeAgents = (directory, count = 4) => {
  const names = ["Mini", "Mini Fake", "Dell", "Dev", "Echo", "Foxtrot", "Golf"];
  return Array.from({ length: count }, (_, index) => agent(directory, names[index].toLowerCase().replaceAll(" ", "-"), names[index]));
};

async function makeHub(t, count = 4) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-teams-"));
  const agents = makeAgents(directory, count);
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents });
  await hub.load();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  return { hub, directory, agents };
}

async function waitForStatus(hub, executionId, expected, timeout = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const execution = hub.state.executions.find((candidate) => candidate.id === executionId);
    if (execution.status === expected) return execution;
    await delay(20);
  }
  throw new Error(`Execution did not reach ${expected}.`);
}

test("state v9 loads v8 with safe team, task, and execution defaults", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-teams-migrate-"));
  const agents = makeAgents(directory, 2);
  const statePath = join(directory, "hub-state.json");
  await writeFile(statePath, JSON.stringify({
    version: 8,
    rooms: [{ id: "army", name: "Army", purpose: "x", global: true, agentIds: [] }],
    agentDefinitions: agents,
    agents: agents.map((entry) => ({ id: entry.id, sessionId: null, health: { status: "unknown", checkedAt: null, error: null } })),
    messages: [],
    executions: [{
      id: "legacy-execution",
      roomId: "army",
      originId: "legacy-message",
      agentId: agents[0].id,
      status: "completed",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:01.000Z",
      history: [],
    }],
    approvals: [],
    attachments: [],
    attachmentReceipts: {},
    receipts: {},
  }, null, 2));
  const hub = new Hub({ root, statePath, agents: [] });
  await hub.load();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });

  assert.equal(hub.state.version, 10);
  assert.deepEqual(hub.state.teams, []);
  assert.deepEqual(hub.state.tasks, []);
  const execution = hub.state.executions.find((candidate) => candidate.id === "legacy-execution");
  assert.equal(execution.rootOriginId, "legacy-message");
  assert.equal(execution.parentExecutionId, null);
  assert.equal(execution.depth, 0);
  assert.equal(execution.delegatedBy, null);
  assert.equal(execution.taskId, null);
  assert.equal(execution.teamId, null);
  assert.equal(execution.status, "completed");
  const snapshot = hub.snapshot();
  assert.deepEqual(snapshot.teams, []);
  assert.deepEqual(snapshot.tasks, []);
  assert.equal(snapshot.limits.maxDelegationDepth, 2);
  assert.equal(snapshot.limits.maxDelegationFanout, 3);
  assert.equal(snapshot.limits.maxTaskTurns, 6);
});

test("team mentions are longest-name, enabled-only, room-filtered, and deduplicated", async (t) => {
  const { hub } = await makeHub(t, 4);
  const ops = await hub.createTeam({ name: "Ops", purpose: "Mini and Dell", leadAgentId: "mini", memberIds: ["mini", "dell"] });
  const miniTeam = await hub.createTeam({ name: "Mini Fake Team", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const disabled = await hub.createTeam({ name: "Dormant", leadAgentId: "dev", memberIds: ["dev"], enabled: false });
  const army = hub.state.rooms.find((room) => room.id === "army");

  assert.deepEqual(hub.resolveMentions("@Ops hello", army), { agentIds: ["mini", "dell"], teamIds: [ops.id] });
  assert.deepEqual(hub.resolveMentions("@ops hello", army), { agentIds: ["mini", "dell"], teamIds: [ops.id] });
  assert.deepEqual(hub.resolveMentions("@Mini Fake Team hello", army), { agentIds: ["mini-fake"], teamIds: [miniTeam.id] });
  assert.deepEqual(hub.resolveMentions("@Mini Fake hello", army), { agentIds: ["mini-fake"], teamIds: [] });
  assert.deepEqual(hub.resolveMentions("@Ops @Mini hello", army), { agentIds: ["mini", "dell"], teamIds: [ops.id] });
  assert.deepEqual(hub.resolveMentions("@Mini @Ops hello", army), { agentIds: ["mini", "dell"], teamIds: [ops.id] });
  assert.deepEqual(hub.resolveMentions("@Dormant hello", army), { agentIds: [], teamIds: [] });
  assert.deepEqual(hub.recipients("@Mini, @Ops hello", army), ["mini", "dell"]);

  const miniOnly = await hub.createRoom({ name: "Mini only", purpose: "Room filter", agentIds: ["mini"] });
  assert.deepEqual(hub.resolveMentions("@Ops project", miniOnly), { agentIds: ["mini"], teamIds: [ops.id] });
  const devOnly = await hub.createRoom({ name: "Dev only", purpose: "Zero expansion", agentIds: ["dev"] });
  assert.deepEqual(hub.resolveMentions("@Ops solo", devOnly), { agentIds: [], teamIds: [ops.id] });

  await hub.updateAgent("dell", { enabled: false });
  assert.deepEqual(hub.resolveMentions("@Ops disabled member", army).agentIds, ["mini"]);
  await hub.updateAgent("dell", { enabled: true });
  assert.deepEqual(hub.resolveMentions("@Ops restored member", army).agentIds, ["mini", "dell"]);
  assert.equal(disabled.enabled, false);
});

test("team posts record team provenance and the six-turn cap rejects expansion", async (t) => {
  const { hub } = await makeHub(t, 7);
  const two = await hub.createTeam({ name: "Two", leadAgentId: "mini", memberIds: ["mini", "mini-fake"] });
  const posted = await hub.post({ text: "@Two hello", clientMessageId: "team-two" });
  assert.deepEqual(posted.recipients, ["mini", "mini-fake"]);
  assert.equal(posted.executions.length, 2);
  for (const execution of posted.executions) {
    assert.equal(execution.teamId, two.id);
    assert.equal(execution.rootOriginId, posted.message.id);
    assert.equal(execution.parentExecutionId, null);
    assert.equal(execution.depth, 0);
  }
  await waitForStatus(hub, posted.executions[0].id, "completed");
  await waitForStatus(hub, posted.executions[1].id, "completed");

  const seven = await hub.createTeam({
    name: "Seven",
    leadAgentId: "mini",
    memberIds: ["mini", "mini-fake", "dell", "dev", "echo", "foxtrot", "golf"],
  });
  assert.ok(seven.id);
  const before = hub.state.messages.length;
  await assert.rejects(hub.post({ text: "@Seven too many", clientMessageId: "team-seven" }), /at most 6 agent turns/);
  assert.equal(hub.state.messages.length, before);
});

test("team validation and agent/team name collisions hold in both directions", async (t) => {
  const { hub } = await makeHub(t, 3);
  const team = await hub.createTeam({ name: "Ops", purpose: "Validate", leadAgentId: "mini", memberIds: ["mini", "dell"] });
  assert.equal(team.enabled, true);

  await assert.rejects(hub.createTeam({ name: "ops", leadAgentId: "mini", memberIds: ["mini"] }), /already exists/);
  await assert.rejects(hub.createTeam({ name: "Mini", leadAgentId: "mini", memberIds: ["mini"] }), /cannot use an agent's name/);
  await assert.rejects(hub.createTeam({ name: "everyone", leadAgentId: "mini", memberIds: ["mini"] }), /reserved/);
  await assert.rejects(hub.createTeam({ name: "No lead", memberIds: ["mini"] }), /lead is required/);
  await assert.rejects(hub.createTeam({ name: "Unknown lead", leadAgentId: "missing", memberIds: ["mini"] }), /not a known agent/);
  await assert.rejects(hub.createTeam({ name: "Lead out", leadAgentId: "dell", memberIds: ["mini"] }), /must be a member/);
  await assert.rejects(hub.createTeam({ name: "Empty", leadAgentId: "mini", memberIds: [] }), /at least one member/);
  await assert.rejects(hub.createTeam({ name: "Unknown member", leadAgentId: "mini", memberIds: ["missing"] }), /unknown agent/);
  await assert.rejects(hub.createTeam({ name: "x".repeat(61), leadAgentId: "mini", memberIds: ["mini"] }), /at most 60/);
  await assert.rejects(hub.createTeam({ name: "Long purpose", purpose: "x".repeat(241), leadAgentId: "mini", memberIds: ["mini"] }), /at most 240/);
  await assert.rejects(hub.createTeam({ name: "Bad\tTeam", leadAgentId: "mini", memberIds: ["mini"] }), /single line/);

  await assert.rejects(hub.createAgent({
    name: "Bad\tAgent",
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: "unused",
    state: "unused",
    centralWorkspace: "unused",
  }), /single line/);
  await assert.rejects(hub.createAgent({
    name: "Good Agent",
    nodeId: "bad\rnode",
    transport: "local-fake",
    workspace: "unused",
    state: "unused",
    centralWorkspace: "unused",
  }), /single line/);

  await assert.rejects(hub.createAgent({
    name: "Ops",
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: "unused",
    state: "unused",
    centralWorkspace: "unused",
  }), /cannot use a team's name/);
  await assert.rejects(hub.updateAgent("dell", { name: "Ops" }), /cannot use a team's name/);
  await assert.rejects(hub.updateTeam(team.id, { name: "Mini" }), /cannot use an agent's name/);

  const updated = await hub.updateTeam(team.id, { name: "Build crew", purpose: "Updated", leadAgentId: "dell", memberIds: ["dell", "mini"] });
  assert.equal(updated.name, "Build crew");
  assert.equal(updated.leadAgentId, "dell");
  assert.deepEqual(updated.memberIds, ["dell", "mini"]);

  await hub.removeAgent("dell");
  const afterLeadRemoval = hub.state.teams.find((candidate) => candidate.id === team.id);
  assert.equal(afterLeadRemoval.leadAgentId, null);
  assert.equal(afterLeadRemoval.enabled, false);
  assert.deepEqual(afterLeadRemoval.memberIds, ["mini"]);

  await hub.removeTeam(team.id);
  assert.equal(hub.state.teams.some((candidate) => candidate.id === team.id), false);
});

test("@everyone-prefixed team names resolve as teams instead of the keyword", async (t) => {
  const { hub } = await makeHub(t, 3);
  const team = await hub.createTeam({ name: "Everyone Crew", leadAgentId: "mini", memberIds: ["mini"] });
  const army = hub.state.rooms.find((room) => room.id === "army");
  assert.deepEqual(hub.resolveMentions("@Everyone Crew hello", army), { agentIds: ["mini"], teamIds: [team.id] });
  assert.deepEqual(hub.resolveMentions("@Everyone Crew @Dell hello", army), { agentIds: ["mini", "dell"], teamIds: [team.id] });
  assert.deepEqual(hub.resolveMentions("@everyone hello", army), { agentIds: ["mini", "mini-fake", "dell"], teamIds: [] });
  assert.deepEqual(hub.resolveMentions("@everyone.", army), { agentIds: ["mini", "mini-fake", "dell"], teamIds: [] });
  const posted = await hub.post({ text: "@Everyone Crew hello", clientMessageId: "everyone-crew" });
  assert.deepEqual(posted.recipients, ["mini"]);
  assert.deepEqual(posted.executions.map((execution) => execution.agentId), ["mini"]);
});

test("disabled everyone-prefixed names consume without broadcasting", async (t) => {
  const { hub, directory } = await makeHub(t, 3);
  const team = await hub.createTeam({ name: "Everyone Crew", leadAgentId: "mini", memberIds: ["mini"], enabled: false });
  const bot = await hub.createAgent({
    name: "Everyone Bot",
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: join(directory, "everyone-bot-workspace"),
    state: join(directory, "everyone-bot-state"),
    centralWorkspace: join(directory, "everyone-bot-central"),
    enabled: false,
  });
  const dormant = await hub.createTeam({ name: "Dormant", leadAgentId: "dell", memberIds: ["dell"], enabled: false });
  const army = hub.state.rooms.find((room) => room.id === "army");

  assert.deepEqual(hub.resolveMentions("@Everyone Crew hello", army), { agentIds: [], teamIds: [] });
  assert.deepEqual(hub.resolveMentions("@Everyone Bot hello", army), { agentIds: [], teamIds: [] });
  assert.deepEqual(hub.resolveMentions("@Dormant hello", army), { agentIds: [], teamIds: [] });
  assert.deepEqual(hub.resolveMentions("@Mini hello", army), { agentIds: ["mini"], teamIds: [] });
  assert.deepEqual(hub.resolveMentions("@everyone hello", army), { agentIds: ["mini", "mini-fake", "dell"], teamIds: [] });

  const before = hub.state.messages.length;
  const crew = await hub.post({ text: "@Everyone Crew hello", clientMessageId: "disabled-everyone-crew" });
  assert.deepEqual(crew.recipients, []);
  assert.deepEqual(crew.executions, []);
  const botPost = await hub.post({ text: "@Everyone Bot hello", clientMessageId: "disabled-everyone-bot" });
  assert.deepEqual(botPost.recipients, []);
  assert.deepEqual(botPost.executions, []);
  const dormantPost = await hub.post({ text: "@Dormant hello", clientMessageId: "disabled-dormant" });
  assert.deepEqual(dormantPost.recipients, []);
  assert.equal(hub.state.executions.length, 0);
  assert.equal(hub.state.messages.length, before + 3);
  assert.equal(hub.state.messages.some((message) => message.authorType === "agent"), false);

  await hub.updateTeam(team.id, { enabled: true });
  assert.deepEqual(hub.resolveMentions("@Everyone Crew hello", army), { agentIds: ["mini"], teamIds: [team.id] });
  assert.equal(bot.enabled, false);
  assert.equal(dormant.enabled, false);
});

test("retry preserves team and delegation provenance", async (t) => {
  const { hub } = await makeHub(t, 3);
  const at = new Date().toISOString();
  const origin = {
    id: "retry-origin",
    roomId: "army",
    authorId: "mo",
    authorType: "user",
    authorName: "Mo",
    text: "@Ops retry target",
    createdAt: at,
  };
  hub.state.messages.push(origin);
  const previous = {
    id: "retry-previous",
    roomId: "army",
    originId: origin.id,
    rootOriginId: "root-message",
    parentExecutionId: "parent-execution",
    depth: 1,
    delegatedBy: "mini",
    taskId: "task-preview",
    teamId: "team-preview",
    promptText: "delegated instruction",
    agentId: "dell",
    status: "failed",
    retrySafe: true,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    endedAt: at,
    attempt: 1,
    retryOf: null,
    dispatched: false,
    error: "pre-execution failure",
    resultMessageId: null,
    events: [],
    history: [{ from: "queued", to: "failed", at }],
  };
  hub.state.executions.push(previous);
  const retried = await hub.retryExecution(previous.id);
  assert.equal(retried.rootOriginId, "root-message");
  assert.equal(retried.parentExecutionId, "parent-execution");
  assert.equal(retried.depth, 1);
  assert.equal(retried.delegatedBy, "mini");
  assert.equal(retried.taskId, "task-preview");
  assert.equal(retried.teamId, "team-preview");
  assert.equal(retried.promptText, "delegated instruction");
  assert.equal(retried.retryOf, previous.id);
  assert.equal(retried.attempt, 2);
});
