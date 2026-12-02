import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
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
  const directory = await mkdtemp(join(tmpdir(), "qenbet-delegation-"));
  const definitions = NAMES.slice(0, count).map(([id, name]) => agent(directory, id, name));
  const statePath = join(directory, "hub-state.json");
  if (state) await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  const hub = new Hub({ root, statePath, agents: state ? [] : definitions });
  await hub.load();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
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

test("scripted delegation links the child, waits for it, then synthesizes once", async (t) => {
  const { hub, directory } = await makeHub(t, 2);
  const team = await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const posted = await hub.post({
    text: "@Ops QENBET_DELEGATE: @Dell Fake: slow:1200 inspect delegated payload",
    clientMessageId: "delegate-basic",
  });
  const rootExecution = hub.state.executions.find((execution) => execution.id === posted.task.rootExecutionIds[0]);
  await waitFor(() => hub.state.messages.some((message) => message.originId === posted.message.id && message.authorId === "mini-fake"), "Parent reply missing");
  await waitFor(() => hub.state.executions.some((execution) => execution.parentExecutionId === rootExecution.id && execution.status === "running"), "Child did not start");
  const child = hub.state.executions.find((execution) => execution.parentExecutionId === rootExecution.id);
  assert.equal(taskOf(hub, posted).status, "running");
  assert.equal(hub.state.messages.filter((message) => message.taskId === posted.task.id).length, 0, "Synthesis must wait for children");

  await waitFor(() => taskOf(hub, posted).status === "completed", "Task did not complete");
  const stored = taskOf(hub, posted);
  assert.equal(stored.teamId, team.id);
  assert.deepEqual(stored.rootExecutionIds, [rootExecution.id]);
  assert.equal(rootExecution.taskId, stored.id);
  assert.equal(rootExecution.depth, 0);
  assert.equal(child.parentExecutionId, rootExecution.id);
  assert.equal(child.rootOriginId, rootExecution.rootOriginId);
  assert.equal(child.depth, 1);
  assert.equal(child.delegatedBy, "mini-fake");
  assert.equal(child.taskId, stored.id);
  assert.equal(child.teamId, team.id);
  assert.equal(child.agentId, "dell-fake");
  assert.equal(child.promptText, "slow:1200 inspect delegated payload");
  assert.equal(await readFile(join(directory, "ws-dell-fake", "last-prompt.txt"), "utf8"), "slow:1200 inspect delegated payload\n");

  const parentReply = hub.state.messages.find((message) => message.originId === posted.message.id && message.authorId === "mini-fake");
  assert.equal(parentReply.text.includes("@delegate"), false, "Accepted directive must be stripped");
  const childReply = hub.state.messages.find((message) => message.originId === posted.message.id && message.authorId === "dell-fake");
  assert.ok(childReply);
  assert.equal(childReply.roomId, "army");
  const synthesis = hub.state.messages.filter((message) => message.taskId === stored.id && !message.delegationWarning);
  assert.equal(synthesis.length, 1);
  assert.match(synthesis[0].text, /Mini Fake: completed/);
  assert.match(synthesis[0].text, /↳ Dell Fake: completed/);
  assert.ok(synthesis[0].text.includes(parentReply.id));
  assert.ok(synthesis[0].text.includes(childReply.id));
  assert.equal(synthesis[0].text.includes(directory), false);
});

test("depth limit rejects before any model call", async (t) => {
  const { hub, directory } = await makeHub(t, 4);
  await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const posted = await hub.post({
    text: "@Ops QENBET_DELEGATE: @Dell Fake: QENBET_DELEGATE: @Dev: QENBET_DELEGATE: @Echo: too deep",
    clientMessageId: "delegate-depth",
  });
  await waitFor(() => taskOf(hub, posted).status === "completed", "Depth task did not complete");
  const executions = hub.state.executions.filter((execution) => execution.taskId === posted.task.id);
  assert.deepEqual(executions.map((execution) => execution.depth).sort(), [0, 1, 2]);
  assert.equal(executions.some((execution) => execution.agentId === "echo"), false);
  assert.equal(await promptCount(directory, "echo"), 0, "Depth-rejected target must not be prompted");
  const warning = hub.state.messages.find((message) => message.taskId === posted.task.id && message.delegationWarning);
  assert.match(warning.text, /@Echo/);
  assert.match(warning.text, /depth limit of 2 reached/);
  assert.equal(hub.state.messages.filter((message) => message.taskId === posted.task.id && !message.delegationWarning).length, 1);
});

test("fan-out allows three children and rejects the fourth without a call", async (t) => {
  const { hub, directory } = await makeHub(t, 5);
  await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const posted = await hub.post({
    text: "@Ops QENBET_DELEGATE: @Dell Fake: first|@Dev: second|@Echo: third|@Foxtrot: fourth",
    clientMessageId: "delegate-fanout",
  });
  await waitFor(() => taskOf(hub, posted).status === "completed", "Fan-out task did not complete");
  const children = hub.state.executions.filter((execution) => execution.parentExecutionId === posted.task.rootExecutionIds[0]);
  assert.equal(children.length, 3);
  assert.equal(children.some((execution) => execution.agentId === "foxtrot"), false);
  assert.equal(await promptCount(directory, "foxtrot"), 0);
  for (const id of ["dell-fake", "dev", "echo"]) assert.equal(await promptCount(directory, id), 1);
  const warning = hub.state.messages.find((message) => message.taskId === posted.task.id && message.delegationWarning);
  assert.match(warning.text, /@Foxtrot/);
  assert.match(warning.text, /at most 3 delegation directives/);
});

test("unknown, disabled, and out-of-room targets are rejected with one bounded warning", async (t) => {
  const { hub, directory } = await makeHub(t, 4);
  await hub.updateAgent("dell-fake", { enabled: false });
  await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const room = await hub.createRoom({ name: "Mini and Dev", purpose: "Target policy", agentIds: ["mini-fake", "dev"] });
  const posted = await hub.post({
    text: "@Ops QENBET_DELEGATE: @Dell Fake: disabled|@Echo: outside|@Ghost: unknown",
    clientMessageId: "delegate-targets",
    roomId: room.id,
  });
  await waitFor(() => taskOf(hub, posted).status === "completed", "Target-policy task did not complete");
  assert.equal(hub.state.executions.some((execution) => execution.parentExecutionId === posted.task.rootExecutionIds[0]), false);
  assert.equal(await promptCount(directory, "dell-fake"), 0);
  assert.equal(await promptCount(directory, "echo"), 0);
  const warnings = hub.state.messages.filter((message) => message.taskId === posted.task.id && message.delegationWarning);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].text, /@Dell Fake: agent is disabled/);
  assert.match(warnings[0].text, /@Echo: agent is not a member of this room/);
  assert.match(warnings[0].text, /@Ghost: unknown agent/);
  assert.equal(warnings[0].text.includes(directory), false);
  assert.ok(warnings[0].text.length <= 1_000);
  const parentReply = hub.state.messages.find((message) => message.originId === posted.message.id && message.authorId === "mini-fake");
  assert.match(parentReply.text, /@delegate @Dell Fake: disabled/);
  assert.match(parentReply.text, /@delegate @Ghost: unknown/);
});

test("mixed directives strip accepted lines, keep rejected lines, and run the valid child", async (t) => {
  const { hub } = await makeHub(t, 2);
  await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const posted = await hub.post({
    text: "@Ops QENBET_DELEGATE: @Dell Fake: accepted child|@Ghost: rejected child",
    clientMessageId: "delegate-mixed",
  });
  await waitFor(() => taskOf(hub, posted).status === "completed", "Mixed task did not complete");
  const parentReply = hub.state.messages.find((message) => message.originId === posted.message.id && message.authorId === "mini-fake");
  assert.equal(parentReply.text.includes("@delegate @Dell Fake"), false);
  assert.match(parentReply.text, /@delegate @Ghost: rejected child/);
  const children = hub.state.executions.filter((execution) => execution.parentExecutionId === posted.task.rootExecutionIds[0]);
  assert.equal(children.length, 1);
  assert.equal(children[0].agentId, "dell-fake");
  const warnings = hub.state.messages.filter((message) => message.taskId === posted.task.id && message.delegationWarning);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].text, /@Ghost/);
});

test("a child cannot re-target an agent already in the chain", async (t) => {
  const { hub, directory } = await makeHub(t, 2);
  await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const posted = await hub.post({
    text: "@Ops QENBET_DELEGATE: @Dell Fake: QENBET_DELEGATE: @Mini Fake: back to root",
    clientMessageId: "delegate-chain",
  });
  await waitFor(() => taskOf(hub, posted).status === "completed", "Chain task did not complete");
  const miniExecutions = hub.state.executions.filter((execution) => execution.agentId === "mini-fake");
  assert.equal(miniExecutions.length, 1);
  assert.equal(await promptCount(directory, "mini-fake"), 1);
  const warning = hub.state.messages.find((message) => message.taskId === posted.task.id && message.delegationWarning);
  assert.match(warning.text, /@Mini Fake/);
  assert.match(warning.text, /already in this delegation chain/);
});

test("a child receives only its instruction and no root attachment", async (t) => {
  const { hub, directory } = await makeHub(t, 2);
  await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: ["mini-fake"] });
  const uploaded = await hub.uploadAttachment("army", {
    name: "root.txt",
    mediaType: "text/plain",
    clientAttachmentId: "root-attachment",
    body: Readable.from([Buffer.from("ROOT_ATTACHMENT_SECRET\n")]),
  });
  const posted = await hub.post({
    text: "@Ops QENBET_DELEGATE: @Dell Fake: inspect instruction only",
    clientMessageId: "delegate-attachment",
    attachmentIds: [uploaded.attachment.id],
  });
  await waitFor(() => taskOf(hub, posted).status === "completed", "Attachment task did not complete");
  const rootExecution = hub.state.executions.find((execution) => execution.id === posted.task.rootExecutionIds[0]);
  const child = hub.state.executions.find((execution) => execution.parentExecutionId === rootExecution.id);
  assert.deepEqual(child.attachmentDelivery, []);
  assert.equal(rootExecution.attachmentDelivery.length, 1);
  assert.equal(rootExecution.attachmentDelivery[0].mode, "inline");
  const childPrompt = await readFile(join(directory, "ws-dell-fake", "last-prompt.txt"), "utf8");
  assert.equal(childPrompt, "inspect instruction only\n");
  assert.equal(childPrompt.includes("ROOT_ATTACHMENT_SECRET"), false);
  const childReply = hub.state.messages.find((message) => message.originId === posted.message.id && message.authorId === "dell-fake");
  assert.equal(childReply.text.includes("ROOT_ATTACHMENT_SECRET"), false);
});

test("the six-turn task cap rejects every child before a model call", async (t) => {
  const { hub, directory } = await makeHub(t, 7);
  const roots = ["mini-fake", "dell-fake", "dev", "echo", "foxtrot", "golf"];
  await hub.createTeam({ name: "Ops", leadAgentId: "mini-fake", memberIds: roots });
  const posted = await hub.post({
    text: "@Ops QENBET_DELEGATE: @Hotel: should not run",
    clientMessageId: "delegate-task-cap",
  });
  assert.equal(posted.recipients.length, 6);
  await waitFor(() => taskOf(hub, posted).status === "completed", "Cap task did not complete");
  assert.equal(hub.state.executions.filter((execution) => execution.parentExecutionId).length, 0);
  assert.equal(await promptCount(directory, "hotel"), 0, "Cap-rejected target must not be prompted");
  const warnings = hub.state.messages.filter((message) => message.taskId === posted.task.id && message.delegationWarning);
  assert.equal(warnings.length, 6);
  assert.ok(warnings.every((warning) => /task turn limit of 6 reached/.test(warning.text)));
  assert.equal(hub.state.messages.filter((message) => message.taskId === posted.task.id && !message.delegationWarning).length, 1);
});

test("restart keeps child links and synthesizes once across reloads", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-delegation-restart-"));
  const definitions = NAMES.slice(0, 2).map(([id, name]) => agent(directory, id, name));
  const statePath = join(directory, "hub-state.json");
  const at = "2026-12-02T12:00:00.000Z";
  const originId = "origin-delegation-restart";
  const rootId = "execution-root";
  const childId = "execution-child";
  const taskId = "task-delegation-restart";
  const state = {
    version: 9,
    rooms: [{ id: "army", name: "Army", purpose: "x", global: true, agentIds: [] }],
    agentDefinitions: definitions,
    agents: definitions.map((entry) => ({ id: entry.id, sessionId: null, health: { status: "unknown", checkedAt: null, error: null } })),
    teams: [{ id: "team-delegation", name: "Delegation crew", purpose: "", leadAgentId: "mini-fake", memberIds: ["mini-fake"], enabled: true }],
    messages: [{ id: originId, roomId: "army", authorId: "mo", authorType: "user", authorName: "Mo", text: "@Delegation crew delegate", createdAt: at }],
    executions: [
      {
        id: rootId, roomId: "army", originId, rootOriginId: originId, parentExecutionId: null, depth: 0,
        delegatedBy: null, taskId, teamId: "team-delegation", agentId: "mini-fake", promptText: null,
        status: "running", createdAt: at, updatedAt: at, startedAt: at, endedAt: null, attempt: 1,
        retryOf: null, retrySafe: false, dispatched: true, error: null, resultMessageId: null, events: [],
        history: [{ from: "queued", to: "running", at }],
      },
      {
        id: childId, roomId: "army", originId, rootOriginId: originId, parentExecutionId: rootId, depth: 1,
        delegatedBy: "mini-fake", taskId, teamId: "team-delegation", agentId: "dell-fake",
        promptText: "child instruction", status: "running", createdAt: at, updatedAt: at, startedAt: at,
        endedAt: null, attempt: 1, retryOf: null, retrySafe: false, dispatched: true, error: null,
        resultMessageId: null, events: [], history: [{ from: "queued", to: "running", at }],
      },
    ],
    tasks: [{
      id: taskId, roomId: "army", originId, teamId: "team-delegation", teamName: "Delegation crew",
      ownerAgentId: "mini-fake", status: "running", rootExecutionIds: [rootId], synthesisMessageId: null,
      createdAt: at, updatedAt: at, completedAt: null,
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
  const child = hub.state.executions.find((execution) => execution.id === childId);
  assert.equal(child.parentExecutionId, rootId);
  assert.equal(child.depth, 1);
  assert.equal(child.delegatedBy, "mini-fake");
  assert.equal(child.taskId, taskId);
  assert.equal(child.status, "unknown");
  assert.equal(hub.state.tasks[0].status, "unknown");
  const first = hub.state.messages.filter((message) => message.taskId === taskId && !message.delegationWarning);
  assert.equal(first.length, 1);
  assert.match(first[0].text, /↳ Dell Fake: unknown/);

  await hub.stop();
  hub = new Hub({ root, statePath, agents: [] });
  await hub.load();
  const second = hub.state.messages.filter((message) => message.taskId === taskId && !message.delegationWarning);
  assert.equal(second.length, 1);
  assert.equal(second[0].id, first[0].id);
  assert.equal(hub.state.tasks[0].synthesisMessageId, first[0].id);
});
