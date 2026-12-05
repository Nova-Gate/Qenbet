import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const html = await readFile(resolve(root, "web/index.html"), "utf8");
const app = await readFile(resolve(root, "web/app.js"), "utf8");
const styles = await readFile(resolve(root, "web/styles.css"), "utf8");

const dialogMarkup = (() => {
  const start = html.indexOf('id="node-agent-dialog"');
  assert.notEqual(start, -1, "the self-service dialog must exist");
  const open = html.lastIndexOf("<dialog", start);
  const close = html.indexOf("</dialog>", start);
  assert.notEqual(open, -1);
  assert.notEqual(close, -1);
  return html.slice(open, close + "</dialog>".length);
})();

test("the node row exposes a new-agent action that opens the registration dialog", () => {
  assert.match(app, /aria-label", `New agent on node \$\{node\.name\}`/);
  assert.match(app, /addEventListener\("click", \(\) => openNodeAgentDialog\(node\.nodeId\)\)/);
  assert.match(app, /function openNodeAgentDialog\(nodeId\)/);
  assert.match(app, /#node-agent-dialog"\)\.showModal\(\)/);
  assert.match(styles, /\.node-add\s*\{/);
});

test("the registration dialog asks only for a name and states where the command comes from", () => {
  assert.match(dialogMarkup, /id="node-agent-form"/);
  assert.match(dialogMarkup, /id="node-agent-name"[^>]*maxlength="60"[^>]*required/);
  assert.match(dialogMarkup, /id="node-agent-status" role="status" aria-live="polite"/);
  assert.match(dialogMarkup, /id="node-agent-submit"[^>]*disabled/);
  assert.match(dialogMarkup, /id="node-agent-retry"[^>]*hidden/);
  assert.match(dialogMarkup, /The node resolves the approved program from its own configured source agent\. The Hub never supplies a command or filesystem path\./);
  assert.equal((dialogMarkup.match(/<input\b/g) ?? []).length, 1, "the dialog must ask for exactly one value: the name");
  assert.equal(/<textarea|<select/.test(dialogMarkup), false);
  for (const forbidden of ["command", "args", "env", "workspace", "state", "token", "path"]) {
    const nameField = new RegExp(`name="${forbidden}"`, "i");
    assert.equal(nameField.test(dialogMarkup), false, `the dialog must not collect ${forbidden}`);
  }
});

test("submitting the dialog registers by name only against the node route", () => {
  assert.match(app, /api\(`\/api\/nodes\/\$\{encodeURIComponent\(registeringNodeId\)\}\/agents`\)/);
  assert.match(app, /body: JSON\.stringify\(\{ name \}\)/);
  assert.equal(/body: JSON\.stringify\(\{\s*name\s*,/.test(app), false, "the registration body must not carry extra fields");
  assert.match(app, /#node-agent-form"\)\.addEventListener\("submit"/);
  assert.match(app, /showToast\(`\$\{name\} is registered\. Test it from the agent panel\.`\)/);
});

test("each refusal reason has a distinct message", () => {
  for (const code of [
    "AGENT_NAME_TAKEN",
    "NODE_FEATURE_UNSUPPORTED",
    "REGISTRATION_DISABLED",
    "NODE_UNREACHABLE",
    "SOURCE_UNAVAILABLE",
    "REGISTRATION_ROLLED_BACK",
    "ROLLBACK_FAILED",
    "BOOTSTRAP_UNAVAILABLE",
    "BOOTSTRAP_INVALID",
  ]) {
    assert.match(app, new RegExp(`case "${code}":`), `missing message for ${code}`);
  }
  assert.match(app, /An agent named "\$\{name\}" already exists/);
  assert.match(app, /does not support self-service registration yet/);
  assert.match(app, /Agent registration is turned off in this node's configuration/);
  assert.match(app, /The node is unreachable/);
  assert.match(app, /no available source agent to copy/);
});

test("capability loading disables the form and reports node errors without inventing support", () => {
  assert.match(app, /listing = await api\(`\/api\/nodes\/\$\{encodeURIComponent\(registeringNodeId\)\}\/agents`\)/);
  assert.match(app, /if \(!listing\.supported\)/);
  const load = app.slice(app.indexOf("async function loadNodeAgentCapability"), app.indexOf("function openNodeAgentDialog"));
  assert.match(load, /retry\.hidden = false/);
  assert.match(load, /name\.disabled = true/);
  assert.match(load, /submit\.disabled = true/);
  assert.match(app, /nodeAgentListing = null/);
});

test("removal never claims success when the node registration stays live", () => {
  assert.match(app, /error\.code !== "REVOCATION_UNCONFIRMED"/);
  assert.match(app, /api\(`\/api\/agents\/\$\{encodeURIComponent\(id\)\}\?force=1`, \{ method: "DELETE" \}\)/);
  assert.match(app, /Its node registration is still active; remove it on the node manually/);
  assert.match(app, /Remove the Hub agent anyway and leave the node registration active\?/);
});

test("the existing manual agent dialog is untouched", () => {
  assert.match(html, /id="agent-dialog"/);
  assert.match(html, /id="agent-form"/);
  assert.match(html, /id="agent-dialog-title">Add an agent</);
  assert.match(app, /#agent-form"\)\.addEventListener\("submit"/);
});
