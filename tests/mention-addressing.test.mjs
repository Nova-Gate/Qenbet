import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hub } from "../server/hub.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const agent = (directory, id, name, extra = {}) => ({
  id,
  name,
  nodeId: "mac-mini",
  transport: "local-fake",
  workspace: join(directory, `ws-${id}`),
  state: join(directory, `st-${id}`),
  centralWorkspace: join(directory, `central-${id}`),
  color: "yellow",
  enabled: true,
  ...extra,
});

async function makeHub(t, definitions) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-mentions-"));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: definitions(directory) });
  await hub.load();
  t.after(async () => { await hub.stop(); await rm(directory, { recursive: true, force: true }); });
  return { hub, directory };
}

test("new agent names reject whitespace on create and rename, while existing names stay editable", async (t) => {
  const { hub, directory } = await makeHub(t, (base) => [
    agent(base, "mini", "Mini"),
    agent(base, "dell-dsh", "Dell DSH"),
  ]);
  const fields = (name) => ({
    name,
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: join(directory, `created-${name.replace(/\s+/gu, "-")}`),
    state: join(directory, `created-state-${name.replace(/\s+/gu, "-")}`),
  });

  await assert.rejects(hub.createAgent(fields("Space Name")), /Agent names cannot contain spaces\./);
  await assert.rejects(hub.createAgent(fields("Tab\tName")), /single line/);
  await assert.rejects(hub.createAgent(fields("Line\nBreak")), /single line/);
  await assert.rejects(hub.createAgent(fields("Non\u00A0Break")), /Agent names cannot contain spaces\./);
  const created = await hub.createAgent(fields("New-Agent"));
  assert.equal(created.name, "New-Agent");

  // Editing a pre-existing spaced agent must keep working: its stored name is
  // not a rename, so toggling or other field changes stay allowed.
  const disabled = await hub.updateAgent("dell-dsh", { enabled: false });
  assert.equal(disabled.name, "Dell DSH");
  const enabled = await hub.updateAgent("dell-dsh", { enabled: true });
  assert.equal(enabled.name, "Dell DSH");
  const sameName = await hub.updateAgent("dell-dsh", { name: "dell dsh" });
  assert.equal(sameName.name, "dell dsh");
  await assert.rejects(hub.updateAgent("dell-dsh", { name: "Dell Renamed" }), /Agent names cannot contain spaces\./);
  const renamed = await hub.updateAgent("dell-dsh", { name: "Dell-Renamed" });
  assert.equal(renamed.name, "Dell-Renamed");
});

test("node self-service registration rejects whitespace names", async (t) => {
  const { hub } = await makeHub(t, (base) => [agent(base, "mini", "Mini")]);
  const before = hub.state.agentDefinitions.length;
  await assert.rejects(hub.registerNodeAgent("mac-mini", { name: "Dell Research" }), /Agent names cannot contain spaces\./);
  await assert.rejects(hub.registerNodeAgent("mac-mini", { name: "Dell\tResearch" }), /single line/);
  await assert.rejects(hub.registerNodeAgent("mac-mini", { name: "Dell\nResearch" }), /single line/);
  assert.equal(hub.state.agentDefinitions.length, before);
});

test("an existing spaced agent still resolves and runs when addressed by its whole name", async (t) => {
  const { hub } = await makeHub(t, (base) => [agent(base, "dell-dsh", "Dell DSH")]);
  const army = hub.state.rooms.find((room) => room.id === "army");
  assert.deepEqual(hub.resolveMentions("@Dell DSH hello", army), { agentIds: ["dell-dsh"], teamIds: [] });
  assert.deepEqual(hub.resolveMentions("@dell hello", army), { agentIds: [], teamIds: [] });

  const posted = await hub.post({ text: "@Dell DSH hello", clientMessageId: "whole-spaced-name" });
  assert.deepEqual(posted.recipients, ["dell-dsh"]);
  assert.equal(posted.executions.length, 1);
});

test("a leading @ that reaches nobody is refused before anything is stored", async (t) => {
  const { hub } = await makeHub(t, (base) => [
    agent(base, "mini", "Mini"),
    agent(base, "dell-dsh", "Dell DSH"),
  ]);
  const army = hub.state.rooms.find((room) => room.id === "army");

  const messagesBefore = hub.state.messages.length;
  const executionsBefore = hub.state.executions.length;
  await assert.rejects(
    hub.post({ text: "@dell test", clientMessageId: "typo-partial" }),
    /"@dell" does not address any enabled agent or team in this room\./,
  );
  assert.equal(hub.state.messages.length, messagesBefore);
  assert.equal(hub.state.executions.length, executionsBefore);
  assert.equal("army:typo-partial" in hub.state.receipts, false);

  await hub.updateAgent("mini", { enabled: false });
  await assert.rejects(
    hub.post({ text: "@Mini disabled", clientMessageId: "disabled-address" }),
    /"@Mini" does not address any enabled agent or team in this room\./,
  );
  await hub.updateAgent("mini", { enabled: true });

  const dellOnly = await hub.createRoom({ name: "Dell only", purpose: "Out-of-room mention", agentIds: ["dell-dsh"] });
  await assert.rejects(
    hub.post({ text: "@Mini elsewhere", clientMessageId: "out-of-room", roomId: dellOnly.id }),
    /"@Mini" does not address any enabled agent or team in this room\./,
  );

  await hub.createTeam({ name: "Dormant Squad", purpose: "Disabled", leadAgentId: "mini", memberIds: ["mini"], enabled: false });
  await assert.rejects(
    hub.post({ text: "@Dormant Squad hello", clientMessageId: "disabled-team" }),
    /"@Dormant Squad" does not address any enabled agent or team in this room\./,
  );

  // Plain messages keep the old behavior: stored without recipients.
  const plain = await hub.post({ text: "no mention here", clientMessageId: "plain-message" });
  assert.deepEqual(plain.recipients, []);
  assert.equal(plain.message.text, "no mention here");
  assert.equal(hub.state.messages.some((message) => message.id === plain.message.id), true);

  // Case-insensitive whole-name addressing and @everyone still work.
  const addressed = await hub.post({ text: "@MINI hello", clientMessageId: "case-insensitive" });
  assert.deepEqual(addressed.recipients, ["mini"]);
  const everyone = await hub.post({ text: "@everyone hello", clientMessageId: "everyone-army" });
  assert.deepEqual(everyone.recipients, ["mini", "dell-dsh"]);
  assert.equal(army.id, "army");
});

test("leading whitespace before an addressless @ is refused on the same trimmed view", async (t) => {
  const { hub } = await makeHub(t, (base) => [
    agent(base, "mini", "Mini"),
    agent(base, "dell-dsh", "Dell DSH"),
  ]);

  const messagesBefore = hub.state.messages.length;
  const executionsBefore = hub.state.executions.length;
  for (const [text, clientMessageId, expected] of [
    ["  @dell hi", "indented-partial", /"@dell" does not address any enabled agent or team in this room\./],
    ["\t@Ghost hi", "tabbed-unknown", /"@Ghost" does not address any enabled agent or team in this room\./],
    [" \n @nobody hello", "newline-unknown", /"@nobody" does not address any enabled agent or team in this room\./],
  ]) {
    await assert.rejects(hub.post({ text, clientMessageId }), expected);
    assert.equal(`army:${clientMessageId}` in hub.state.receipts, false);
  }
  assert.equal(hub.state.messages.length, messagesBefore);
  assert.equal(hub.state.executions.length, executionsBefore);

  // Indentation must not stop a valid leading mention from resolving; the
  // stored text keeps the hub's existing trimmed form.
  const addressed = await hub.post({ text: "  @Mini hi", clientMessageId: "indented-valid" });
  assert.deepEqual(addressed.recipients, ["mini"]);
  assert.equal(addressed.message.text, "@Mini hi");
  const spaced = await hub.post({ text: "\t@Dell DSH hi", clientMessageId: "tabbed-spaced" });
  assert.deepEqual(spaced.recipients, ["dell-dsh"]);
  assert.equal(spaced.message.text, "@Dell DSH hi");
});
