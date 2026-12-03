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

const NAMES = [
  ["mini-fake", "Mini Fake"],
  ["dell-fake", "Dell Fake"],
  ["dev", "Dev"],
  ["echo", "Echo"],
  ["foxtrot", "Foxtrot"],
  ["golf", "Golf"],
  ["hotel", "Hotel"],
];

async function makeHub(t, count = 3, { state = null } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-budget-"));
  const definitions = NAMES.slice(0, count).map(([id, name]) => agent(directory, id, name));
  const statePath = join(directory, "hub-state.json");
  if (state) await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const hub = new Hub({ root, statePath, agents: state ? [] : definitions });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  return { hub, directory, definitions, statePath };
}

async function waitFor(predicate, message, timeout = 10_000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error(message);
}

async function promptCount(directory, id) {
  try {
    const text = await readFile(join(directory, `ws-${id}`, "events.jsonl"), "utf8");
    return text.trim() ? text.trim().split("\n").length : 0;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

function taskOf(hub, posted) {
  return hub.state.tasks.find((task) => task.id === posted.task.id);
}

test("a forced delegation loop stops at six turns with one warning and no seventh prompt", async (t) => {
  const { hub, directory } = await makeHub(t, 7);
  await hub.createTeam({ name: "Loop", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const posted = await hub.post({
    text: "@Loop QENBET_DELEGATE: @Dell Fake: QENBET_DELEGATE: @Foxtrot: branch one|@Dev: QENBET_DELEGATE: @Golf: branch two|@Echo: QENBET_DELEGATE: @Hotel: branch three",
    clientMessageId: "budget-forced-loop",
  });
  assert.equal(posted.task.turnsUsed, 1);
  await waitFor(() => taskOf(hub, posted).status === "completed", "Forced-loop task did not complete");
  const task = taskOf(hub, posted);
  assert.equal(task.maxTurns, 6);
  assert.equal(task.turnsUsed, 6);
  assert.equal(hub.taskRemainingTurns(task), 0);

  const executions = hub.state.executions.filter((execution) => execution.taskId === task.id);
  assert.equal(executions.length, 6);
  assert.deepEqual(executions.map((execution) => execution.depth).sort(), [0, 1, 1, 1, 2, 2]);

  const counts = {};
  for (const [id] of NAMES) counts[id] = await promptCount(directory, id);
  assert.equal(counts["mini-fake"], 1);
  for (const id of ["dell-fake", "dev", "echo"]) assert.equal(counts[id], 1);
  assert.equal(counts.foxtrot + counts.golf + counts.hotel, 2);
  assert.equal(Object.values(counts).reduce((total, value) => total + value, 0), 6, "Exactly six prompts must run");

  const rejected = ["foxtrot", "golf", "hotel"].filter((id) => counts[id] === 0);
  assert.equal(rejected.length, 1, "Exactly one depth-2 target must be rejected");
  assert.equal(await promptCount(directory, rejected[0]), 0, "The rejected target must never be prompted");
  const warning = hub.state.messages.find((message) => message.taskId === task.id && message.delegationWarning);
  assert.ok(warning);
  assert.match(warning.text, /task turn limit of 6 reached \(6\/6 turns used\)/);
  assert.match(warning.text, new RegExp(`@${{ foxtrot: "Foxtrot", golf: "Golf", hotel: "Hotel" }[rejected[0]]}`));
  assert.equal(warning.text.includes(directory), false);
  assert.ok(warning.text.length <= 1_000);
  assert.equal(hub.state.messages.filter((message) => message.taskId === task.id && message.delegationWarning).length, 1);

  const synthesis = hub.state.messages.filter((message) => message.taskId === task.id && !message.delegationWarning);
  assert.equal(synthesis.length, 1);
  assert.equal((synthesis[0].text.match(/: completed/g) ?? []).length, 6);
  assert.equal(synthesis[0].text.includes(directory), false);
});

test("a team mention charges one turn per recipient and persists the budget", async (t) => {
  const { hub, statePath } = await makeHub(t, 4);
  await hub.createTeam({
    name: "Four",
    leadAgentId: "mini-fake",
    memberIds: ["mini-fake", "dell-fake", "dev", "echo"],
  });
  const posted = await hub.post({ text: "@Four plain budget request", clientMessageId: "budget-charge" });
  assert.equal(posted.recipients.length, 4);
  assert.equal(posted.task.turnsUsed, 4);
  assert.equal(posted.task.maxTurns, 6);
  assert.equal(hub.snapshot().limits.maxTaskTurns, 6);
  const persisted = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(persisted.tasks[0].turnsUsed, 4);
  assert.equal(persisted.tasks[0].maxTurns, 6);
  await waitFor(() => taskOf(hub, posted).status === "completed", "Budgeted team task did not complete");
  assert.equal(taskOf(hub, posted).turnsUsed, 4);
  assert.equal(hub.state.messages.some((message) => message.taskId === posted.task.id && message.delegationWarning), false);
});

test("a delegation at the last remaining turn succeeds and the next is rejected without charge", async (t) => {
  const { hub, directory } = await makeHub(t, 6);
  const roots = ["mini-fake", "dell-fake", "dev", "echo", "foxtrot"];
  await hub.createTeam({ name: "Five", leadAgentId: "mini-fake", memberIds: roots });
  const posted = await hub.post({
    text: "@Five QENBET_DELEGATE: @Golf: boundary child",
    clientMessageId: "budget-boundary",
  });
  assert.equal(posted.task.turnsUsed, 5);
  await waitFor(() => taskOf(hub, posted).status === "completed", "Boundary task did not complete");
  const task = taskOf(hub, posted);
  assert.equal(task.turnsUsed, 6);
  assert.equal(hub.taskRemainingTurns(task), 0);

  const children = hub.state.executions.filter((execution) => execution.taskId === task.id && execution.parentExecutionId);
  assert.equal(children.length, 1, "Only the last remaining turn may create a child");
  assert.equal(children[0].agentId, "golf");
  assert.equal(children[0].depth, 1);
  assert.equal(await promptCount(directory, "golf"), 1);
  for (const id of roots) assert.equal(await promptCount(directory, id), 1);

  const warnings = hub.state.messages.filter((message) => message.taskId === task.id && message.delegationWarning);
  assert.equal(warnings.length, 4, "Each over-budget reply posts one warning");
  for (const warning of warnings) {
    assert.match(warning.text, /task turn limit of 6 reached \(6\/6 turns used\)/);
    assert.match(warning.text, /@Golf/);
  }
  assert.equal(hub.state.executions.filter((execution) => execution.taskId === task.id).length, 6, "Rejected directives consume no turn");
});

test("restart preserves turnsUsed and does not re-charge recovered executions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-budget-restart-"));
  const definitions = NAMES.slice(0, 3).map(([id, name]) => agent(directory, id, name));
  const statePath = join(directory, "hub-state.json");
  const at = "2026-12-03T12:00:00.000Z";
  const originId = "origin-budget-restart";
  const taskId = "task-budget-restart";
  const rootIds = ["root-one", "root-two", "root-three"];
  const execution = (id, agentId, status, extra = {}) => ({
    id, roomId: "army", originId, rootOriginId: originId, parentExecutionId: null, depth: 0,
    delegatedBy: null, taskId, teamId: "team-budget-restart", agentId, promptText: null,
    status, createdAt: at, updatedAt: at, startedAt: at, endedAt: status === "running" ? null : at,
    attempt: 1, retryOf: null, retrySafe: false, dispatched: true, error: null, resultMessageId: null,
    events: [], history: [{ from: "queued", to: status, at }], ...extra,
  });
  const state = {
    version: 9,
    rooms: [{ id: "army", name: "Army", purpose: "x", global: true, agentIds: [] }],
    agentDefinitions: definitions,
    agents: definitions.map((entry) => ({ id: entry.id, sessionId: null, health: { status: "unknown", checkedAt: null, error: null } })),
    teams: [{ id: "team-budget-restart", name: "Budget restart", purpose: "", leadAgentId: "mini-fake", memberIds: ["mini-fake"], enabled: true }],
    messages: [{ id: originId, roomId: "army", authorId: "mo", authorType: "user", authorName: "Mo", text: "@Budget restart task", createdAt: at }],
    executions: [
      execution("root-one", "mini-fake", "completed"),
      execution("root-two", "dell-fake", "completed"),
      execution("root-three", "dev", "completed"),
      execution("child-one", "dell-fake", "running", { parentExecutionId: "root-one", depth: 1, delegatedBy: "mini-fake", promptText: "child instruction" }),
    ],
    tasks: [{
      id: taskId, roomId: "army", originId, teamId: "team-budget-restart", teamName: "Budget restart",
      ownerAgentId: "mini-fake", status: "running", rootExecutionIds: rootIds, synthesisMessageId: null,
      turnsUsed: 4, maxTurns: 6, createdAt: at, updatedAt: at, completedAt: null,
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
  let task = hub.state.tasks[0];
  assert.equal(task.turnsUsed, 4);
  assert.equal(task.maxTurns, 6);
  assert.equal(hub.taskRemainingTurns(task), 2);
  assert.equal(hub.state.executions.length, 4, "Restart must not create or duplicate a charged execution");
  assert.equal(hub.state.executions.find((entry) => entry.id === "child-one").status, "unknown");
  const persisted = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(persisted.tasks[0].turnsUsed, 4);
  const first = hub.state.messages.filter((message) => message.taskId === taskId && !message.delegationWarning);
  assert.equal(first.length, 1);
  assert.equal((first[0].text.match(/: (completed|unknown)/g) ?? []).length, 4);

  await hub.stop();
  hub = new Hub({ root, statePath, agents: [] });
  await hub.load();
  task = hub.state.tasks[0];
  assert.equal(task.turnsUsed, 4);
  assert.equal(hub.taskRemainingTurns(task), 2);
  assert.equal(hub.state.executions.length, 4);
  const second = hub.state.messages.filter((message) => message.taskId === taskId && !message.delegationWarning);
  assert.equal(second.length, 1);
  assert.equal(second[0].id, first[0].id);
  assert.equal(task.synthesisMessageId, first[0].id);
});

test("a v9 task without stored budget derives turnsUsed once from persisted executions", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-budget-migrate-"));
  const definitions = NAMES.slice(0, 2).map(([id, name]) => agent(directory, id, name));
  const statePath = join(directory, "hub-state.json");
  const at = "2026-12-03T12:00:00.000Z";
  const originId = "origin-budget-migrate";
  const taskId = "task-budget-migrate";
  const execution = (id, agentId, status, extra = {}) => ({
    id, roomId: "army", originId, rootOriginId: originId, parentExecutionId: null, depth: 0,
    delegatedBy: null, taskId, teamId: "team-budget-migrate", agentId, promptText: null,
    status, createdAt: at, updatedAt: at, startedAt: at, endedAt: status === "running" ? null : at,
    attempt: 1, retryOf: null, retrySafe: false, dispatched: true, error: null, resultMessageId: null,
    events: [], history: [{ from: "queued", to: status, at }], ...extra,
  });
  const state = {
    version: 9,
    rooms: [{ id: "army", name: "Army", purpose: "x", global: true, agentIds: [] }],
    agentDefinitions: definitions,
    agents: definitions.map((entry) => ({ id: entry.id, sessionId: null, health: { status: "unknown", checkedAt: null, error: null } })),
    teams: [{ id: "team-budget-migrate", name: "Budget migrate", purpose: "", leadAgentId: "mini-fake", memberIds: ["mini-fake"], enabled: true }],
    messages: [{ id: originId, roomId: "army", authorId: "mo", authorType: "user", authorName: "Mo", text: "@Budget migrate task", createdAt: at }],
    executions: [
      execution("root-one", "mini-fake", "completed"),
      execution("root-two", "dell-fake", "completed"),
      execution("child-one", "dell-fake", "completed", { parentExecutionId: "root-one", depth: 1, delegatedBy: "mini-fake", promptText: "child instruction" }),
      execution("retry-one", "dell-fake", "failed", { parentExecutionId: "root-one", depth: 1, delegatedBy: "mini-fake", promptText: "child instruction", retryOf: "child-one", attempt: 2 }),
    ],
    tasks: [{
      id: taskId, roomId: "army", originId, teamId: "team-budget-migrate", teamName: "Budget migrate",
      ownerAgentId: "mini-fake", status: "running", rootExecutionIds: ["root-one", "root-two"], synthesisMessageId: null,
      createdAt: at, updatedAt: at, completedAt: null,
    }],
    approvals: [],
    attachments: [],
    attachmentReceipts: {},
    receipts: {},
  };
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const hub = new Hub({ root, statePath, agents: [] });
  await hub.load();
  t.after(async () => { await hub.stop().catch(() => {}); await rm(directory, { recursive: true, force: true }); });
  const task = hub.state.tasks[0];
  assert.equal(task.turnsUsed, 3, "A retried execution is not a new charged turn");
  assert.equal(task.maxTurns, 6);
  assert.equal(hub.taskRemainingTurns(task), 3);
  const persisted = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(persisted.tasks[0].turnsUsed, 3);
  assert.equal(hub.state.messages.filter((message) => message.taskId === taskId && !message.delegationWarning).length, 1);
});

test("the top-level six-recipient cap still blocks a seventh turn before any prompt", async (t) => {
  const { hub, directory } = await makeHub(t, 7);
  await hub.createTeam({
    name: "Seven",
    leadAgentId: "mini-fake",
    memberIds: ["mini-fake", "dell-fake", "dev", "echo", "foxtrot", "golf", "hotel"],
  });
  await assert.rejects(
    () => hub.post({ text: "@Seven overflow", clientMessageId: "budget-cap" }),
    (error) => error.status === 409 && /at most 6 agent turns/.test(error.message),
  );
  assert.equal((hub.state.tasks ?? []).length, 0);
  assert.equal(hub.state.executions.length, 0);
  assert.equal(hub.state.messages.some((message) => message.authorType === "user"), false);
  for (const [id] of NAMES) assert.equal(await promptCount(directory, id), 0, `${id} must not be prompted`);
});
