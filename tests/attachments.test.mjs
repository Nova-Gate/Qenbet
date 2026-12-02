import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hub } from "../server/hub.mjs";
import { MAX_ATTACHMENT_BYTES, deliverAttachmentToWorkspace } from "../server/attachments.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeScript = resolve(root, "connectors/remote-acp/node-server.mjs");
const serverScript = resolve(root, "server/server.mjs");
const harnessScript = resolve(root, "connectors/remote-acp/fake-harness.mjs");
const sha256 = (content) => createHash("sha256").update(content).digest("hex");
const delay = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

function waitForEvent(child, type, stderr) {
  return withTimeout(new Promise((resolveEvent, reject) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === type) {
          child.stdout.off("data", onData);
          resolveEvent(event);
          return;
        }
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code) => reject(new Error(`Process exited with ${code}: ${stderr()}`)));
  }), 5_000, `${type} startup timed out: ${stderr()}`);
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await withTimeout(exited, 5_000, "Process shutdown timed out");
}

async function startApp(directory) {
  const child = spawn(process.execPath, [
    serverScript,
    "--host", "127.0.0.1",
    "--port", "0",
    "--state", join(directory, "hub-state.json"),
    "--agents", join(directory, "agents.json"),
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const ready = await waitForEvent(child, "qenbet.ready", () => stderr);
  return { child, base: new URL(ready.url) };
}

async function request(app, path, options) {
  const response = await fetch(new URL(path, app.base), options);
  const value = await response.json();
  assert.ok(response.ok, `${path} returned ${response.status}: ${JSON.stringify(value)}`);
  return value;
}

async function requestError(app, path, options, status) {
  const response = await fetch(new URL(path, app.base), options);
  const value = await response.json();
  assert.equal(response.status, status, JSON.stringify(value));
  return value;
}

const jsonOptions = (method, value) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(value),
});

function uploadOptions(content, { name = "source.txt", mediaType = "text/plain", receipt = randomUUID() } = {}) {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Attachment-Name": encodeURIComponent(name),
      "X-Attachment-Media-Type": mediaType,
      "X-Client-Attachment-Id": receipt,
    },
    body: content,
  };
}

const upload = (app, content, options, roomId = "army") => request(app, `/api/rooms/${roomId}/attachments`, uploadOptions(content, options));
const uploadError = (app, content, options, status, roomId = "army") => requestError(app, `/api/rooms/${roomId}/attachments`, uploadOptions(content, options), status);
const post = (app, value) => request(app, "/api/messages", jsonOptions("POST", { roomId: "army", ...value }));

async function waitForExecution(app, executionId) {
  return withTimeout((async () => {
    for (;;) {
      const state = await request(app, "/api/state");
      const execution = state.executions.find((candidate) => candidate.id === executionId);
      if (execution.status === "completed") return { execution, state };
      if (["failed", "interrupted", "unknown"].includes(execution.status)) throw new Error(execution.error);
      await delay(40);
    }
  })(), 8_000, `Execution ${executionId} timed out`);
}

async function waitForTerminal(app, executionId) {
  return withTimeout((async () => {
    for (;;) {
      const state = await request(app, "/api/state");
      const execution = state.executions.find((candidate) => candidate.id === executionId);
      if (["completed", "failed", "interrupted", "unknown"].includes(execution.status)) return execution;
      await delay(40);
    }
  })(), 8_000, `Execution ${executionId} did not finish`);
}

async function setup(t, remote = false) {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-attachments-test-"));
  const context = { directory, app: null, node: null };
  let node;
  if (remote) {
    const token = randomBytes(32).toString("hex");
    await writeFile(join(directory, "token"), `${token}\n`, { mode: 0o600 });
    await writeFile(join(directory, "node.json"), JSON.stringify({
      nodeId: "demo-dell",
      listenHost: "127.0.0.1",
      listenPort: 0,
      tokenFile: join(directory, "token"),
      workspaceRoot: join(directory, "dell-workspace"),
      stateRoot: join(directory, "dell-state"),
      agents: [{ agentId: "dell-fake", title: "Dell Fake", command: harnessScript }],
    }));
    node = spawn(process.execPath, [nodeScript, "--config", join(directory, "node.json")], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    context.node = node;
    let nodeStderr = "";
    node.stderr.on("data", (chunk) => { nodeStderr += chunk.toString("utf8"); });
    const listening = await waitForEvent(node, "qenbet.listening", () => nodeStderr);
    await writeFile(join(directory, "agent.json"), JSON.stringify({ agentId: "dell-fake", host: "127.0.0.1", port: listening.port, tokenFile: join(directory, "token") }));
  }
  const agents = [{
    id: "mini-fake",
    name: "Mini Fake",
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: join(directory, "mini-workspace"),
    state: join(directory, "mini-state"),
    centralWorkspace: join(directory, "mini-central"),
    color: "yellow",
  }];
  if (remote) agents.push({
    id: "dell-fake",
    name: "Dell Fake",
    nodeId: "demo-dell",
    transport: "remote-acp",
    config: join(directory, "agent.json"),
    centralWorkspace: join(directory, "dell-central"),
    color: "pink",
  });
  await writeFile(join(directory, "agents.json"), JSON.stringify(agents));
  context.app = await startApp(directory);
  t.after(async () => {
    await stopProcess(context.app?.child);
    await stopProcess(node);
    await rm(directory, { recursive: true, force: true });
  });
  return context;
}

test("attachment API enforces integrity, receipts, limits, safe names, and one-room one-message use", { timeout: 30_000 }, async (t) => {
  const context = await setup(t);
  const { app, directory } = context;
  const content = Buffer.from("Deliberate attachment payload\n", "utf8");
  const receipt = randomUUID();
  const uploaded = await upload(app, content, { receipt });
  assert.equal(uploaded.duplicate, false);
  assert.equal(uploaded.attachment.name, "source.txt");
  assert.equal(uploaded.attachment.size, content.length);
  assert.equal(uploaded.attachment.sha256, sha256(content));
  assert.equal(uploaded.attachment.messageId, null);
  assert.equal("path" in uploaded.attachment, false);
  const attachmentId = uploaded.attachment.id;
  assert.deepEqual(await readdir(join(directory, "attachments")), [attachmentId]);
  assert.deepEqual(await readFile(join(directory, "attachments", attachmentId)), content);

  const duplicate = await upload(app, content, { receipt });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.attachment.id, attachmentId);
  assert.deepEqual(await readdir(join(directory, "attachments")), [attachmentId]);
  await uploadError(app, "different content", { receipt }, 409);
  assert.deepEqual(await readdir(join(directory, "attachments")), [attachmentId]);

  await uploadError(app, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1, 65), {}, 413);
  await uploadError(app, "plain", { name: "source.exe", mediaType: "application/octet-stream" }, 400);
  for (const name of ["../escape.txt", "/tmp/escape.txt", "..\\escape.txt", ".", ""]) {
    await uploadError(app, "plain", { name }, 400);
  }
  await uploadError(app, Buffer.from([0xc3, 0x28]), {}, 400);
  await uploadError(app, "not a png", { name: "pixel.png", mediaType: "image/png" }, 400);
  await uploadError(app, "", {}, 400);

  const filesBeforeAbort = await readdir(join(directory, "attachments"));
  await new Promise((resolveAbort) => {
    const request = http.request({
      hostname: app.base.hostname,
      port: app.base.port,
      path: "/api/rooms/army/attachments",
      method: "POST",
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": 1024,
        "X-Attachment-Name": "partial.txt",
        "X-Attachment-Media-Type": "text/plain",
        "X-Client-Attachment-Id": randomUUID(),
      },
    });
    request.on("response", () => resolveAbort());
    request.on("error", () => resolveAbort());
    request.write("partial");
    setTimeout(() => { request.destroy(); resolveAbort(); }, 50);
  });
  await delay(100);
  assert.deepEqual(await readdir(join(directory, "attachments")), filesBeforeAbort);

  const otherRoom = await request(app, "/api/rooms", jsonOptions("POST", { name: "Other", purpose: "Cross-room rejection", agentIds: [] }));
  const clientMessageId = randomUUID();
  const posted = await post(app, { text: "Attachment without execution", clientMessageId, attachmentIds: [attachmentId] });
  assert.equal(posted.message.attachments[0].id, attachmentId);
  assert.equal(posted.message.attachments[0].messageId, posted.message.id);
  const duplicateMessage = await post(app, { text: "Attachment without execution", clientMessageId, attachmentIds: [attachmentId] });
  assert.equal(duplicateMessage.duplicate, true);
  assert.equal(duplicateMessage.message.id, posted.message.id);
  await requestError(app, "/api/messages", jsonOptions("POST", { text: "Reuse", clientMessageId: randomUUID(), roomId: "army", attachmentIds: [attachmentId] }), 409);
  await requestError(app, "/api/messages", jsonOptions("POST", { text: "Wrong room", clientMessageId: randomUUID(), roomId: otherRoom.id, attachmentIds: [attachmentId] }), 409);

  const response = await fetch(new URL(`/api/attachments/${attachmentId}/content`, app.base));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/plain");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(response.headers.get("content-disposition"), /^attachment;/);
  const downloaded = Buffer.from(await response.arrayBuffer());
  assert.deepEqual(downloaded, content);
  assert.equal(sha256(downloaded), uploaded.attachment.sha256);
  const state = await request(app, "/api/state");
  assert.equal(state.attachments.length, 1);
  assert.equal(JSON.stringify(state).includes(content.toString("utf8")), false);
});

test("Mini and remote Dell receive identical bytes, downloads survive restart, and room deletion cleans files", { timeout: 30_000 }, async (t) => {
  const context = await setup(t, true);
  const { directory } = context;
  const content = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3, 4, 5, 255]);
  const uploaded = await upload(context.app, content, { name: "pixel.png", mediaType: "image/png" });
  const attachmentId = uploaded.attachment.id;
  const posted = await post(context.app, { text: "@everyone inspect the attachment", clientMessageId: randomUUID(), attachmentIds: [attachmentId] });
  assert.deepEqual(posted.recipients.sort(), ["dell-fake", "mini-fake"]);
  for (const execution of posted.executions) await waitForExecution(context.app, execution.id);
  for (const workspace of ["mini-workspace", "dell-workspace/dell-fake"]) {
    const receivedDirectory = join(directory, workspace, "received-attachments");
    assert.deepEqual(await readdir(receivedDirectory), [attachmentId]);
    const received = await readFile(join(receivedDirectory, attachmentId));
    assert.deepEqual(received, content);
    assert.equal(sha256(received), uploaded.attachment.sha256);
  }
  assert.deepEqual(await readdir(join(directory, "attachments")), [attachmentId]);
  assert.equal(await readFile(join(directory, "escape.txt"), "utf8").catch((error) => error.code), "ENOENT");

  await stopProcess(context.app.child);
  context.app = await startApp(directory);
  const response = await fetch(new URL(`/api/attachments/${attachmentId}/content`, context.app.base));
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), content);

  const room = await request(context.app, "/api/rooms", jsonOptions("POST", { name: "Disposable files", purpose: "Deletion cleanup", agentIds: [] }));
  const disposableUpload = await upload(context.app, "delete me", { receipt: randomUUID() }, room.id);
  await post(context.app, { text: "Room attachment", clientMessageId: randomUUID(), roomId: room.id, attachmentIds: [disposableUpload.attachment.id] });
  await request(context.app, `/api/rooms/${room.id}?confirm=delete-history`, { method: "DELETE" });
  assert.equal(await readFile(join(directory, "attachments", disposableUpload.attachment.id)).catch((error) => error.code), "ENOENT");
  const state = await request(context.app, "/api/state");
  assert.equal(state.attachments.some((attachment) => attachment.id === disposableUpload.attachment.id), false);
  assert.equal(Object.values(JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8")).attachmentReceipts).includes(disposableUpload.attachment.id), false);
});

test("local-acp binary attachments are delivered through the agent workspace with containment and cleanup", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-workspace-delivery-"));
  const promptPath = join(directory, "prompt.json");
  const harnessPath = join(directory, "workspace-harness.mjs");
  const agentWorkspace = join(directory, "workspace");
  await writeFile(harnessPath, [
    'import { writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    "const promptPath = process.argv[2];",
    'const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\\n`);',
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    "  const message = JSON.parse(line);",
    '  if (message.method === "initialize") write({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });',
    '  else if (message.method === "session/new") write({ id: message.id, result: { sessionId: "workspace-session" } });',
    '  else if (message.method === "session/load") write({ id: message.id, result: {} });',
    '  else if (message.method === "session/prompt") {',
    "    writeFileSync(promptPath, JSON.stringify(message.params.prompt));",
    '    write({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "workspace delivery proof" } } } });',
    '    write({ id: message.id, result: { stopReason: "end_turn" } });',
    "  }",
    "});",
  ].join("\n") + "\n", { mode: 0o755 });
  const agents = [{
    id: "ws-acp",
    name: "Workspace ACP",
    nodeId: "mac-mini",
    transport: "local-acp",
    command: process.execPath,
    args: [harnessPath, promptPath],
    env: {},
    centralWorkspace: agentWorkspace,
    color: "yellow",
    enabled: true,
  }];
  await writeFile(join(directory, "agents.json"), JSON.stringify(agents));
  const app = await startApp(directory);
  t.after(async () => { await stopProcess(app.child); await rm(directory, { recursive: true, force: true }); });

  const pdf = Buffer.from("%PDF-1.4\n%Qenbet workspace delivery proof\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n", "utf8");
  const first = await upload(app, pdf, { name: "report.pdf", mediaType: "application/pdf" });
  const firstPost = await post(app, { text: "@Workspace ACP inspect the PDF", clientMessageId: randomUUID(), attachmentIds: [first.attachment.id] });
  assert.equal("attachmentDelivery" in firstPost.executions[0], false, "post responses must not carry execution delivery records");
  const firstExecution = await waitForTerminal(app, firstPost.executions[0].id);
  assert.equal(firstExecution.status, "completed", firstExecution.error);
  const blocks = JSON.parse(await readFile(promptPath, "utf8"));
  assert.equal(blocks.some((block) => block.type === "resource" && typeof block.resource?.blob === "string"), false, "binary content must not be sent as an ACP resource");
  const promptText = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
  assert.match(promptText, new RegExp(`received-attachments/${first.attachment.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(promptText, /available in your workspace at \//, "the prompt must carry an absolute agent-visible path");
  assert.match(promptText, new RegExp(`${first.attachment.size} bytes`));
  assert.match(promptText, new RegExp(`SHA-256 ${first.attachment.sha256}`));
  const delivered = join(agentWorkspace, "received-attachments", first.attachment.id);
  assert.deepEqual(await readFile(delivered), pdf);
  if (process.platform !== "win32") assert.equal((await stat(delivered)).mode & 0o777, 0o600);
  assert.equal("path" in firstExecution.attachmentDelivery[0], false, "the state API must not disclose the workspace path");
  const persisted = JSON.parse(await readFile(join(directory, "hub-state.json"), "utf8"));
  assert.equal(typeof persisted.executions.find((execution) => execution.id === firstPost.executions[0].id).attachmentDelivery[0].path, "string", "the internal delivery record keeps the path");
  await requestError(app, `/api/attachments/${first.attachment.id}`, { method: "DELETE" }, 409);

  const outside = join(directory, "outside");
  await mkdir(outside, { recursive: true });
  await writeFile(join(outside, "guard.txt"), "outside guard\n");

  // A symlinked delivery directory must fail closed.
  await rm(join(agentWorkspace, "received-attachments"), { recursive: true, force: true });
  await symlink(outside, join(agentWorkspace, "received-attachments"));
  const second = await upload(app, Buffer.concat([pdf, Buffer.from("second\n")]), { name: "second.pdf", mediaType: "application/pdf" });
  const secondPost = await post(app, { text: "@Workspace ACP second PDF", clientMessageId: randomUUID(), attachmentIds: [second.attachment.id] });
  const secondExecution = await waitForTerminal(app, secondPost.executions[0].id);
  assert.equal(secondExecution.status, "failed");
  assert.match(secondExecution.error, /symlink/i);
  assert.equal(secondExecution.retrySafe, false);
  assert.ok(secondExecution.startedAt);
  assert.deepEqual(secondExecution.history.map((entry) => entry.to), ["queued", "running", "failed"]);
  assert.deepEqual(await readdir(outside), ["guard.txt"]);
  await rm(join(agentWorkspace, "received-attachments"), { force: true });

  // A symlinked target must fail closed without touching the outside file.
  await mkdir(join(agentWorkspace, "received-attachments"), { recursive: true });
  const third = await upload(app, Buffer.concat([pdf, Buffer.from("third\n")]), { name: "third.pdf", mediaType: "application/pdf" });
  await symlink(join(outside, "guard.txt"), join(agentWorkspace, "received-attachments", third.attachment.id));
  const thirdPost = await post(app, { text: "@Workspace ACP third PDF", clientMessageId: randomUUID(), attachmentIds: [third.attachment.id] });
  const thirdExecution = await waitForTerminal(app, thirdPost.executions[0].id);
  assert.equal(thirdExecution.status, "failed");
  assert.match(thirdExecution.error, /symlink/i);
  assert.equal(await readFile(join(outside, "guard.txt"), "utf8"), "outside guard\n");
  await rm(join(agentWorkspace, "received-attachments", third.attachment.id), { force: true });

  // Unsent deletion removes the store bytes and never leaves a workspace copy.
  const unsent = await upload(app, Buffer.concat([pdf, Buffer.from("unsent\n")]), { name: "unsent.pdf", mediaType: "application/pdf" });
  await request(app, `/api/attachments/${unsent.attachment.id}`, { method: "DELETE" });
  assert.equal(await readFile(join(directory, "attachments", unsent.attachment.id)).catch((error) => error.code), "ENOENT");
  assert.equal(await readFile(join(agentWorkspace, "received-attachments", unsent.attachment.id)).catch((error) => error.code), "ENOENT");
});

test("workspace delivery rejects invalid identities and different bytes, and reuses identical bytes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-delivery-helper-"));
  t.after(async () => { await rm(directory, { recursive: true, force: true }); });
  const workspace = join(directory, "workspace");
  const content = Buffer.from("pdf proof\n");
  const attachment = { id: randomUUID(), name: "proof.pdf", mediaType: "application/pdf", size: content.length, sha256: sha256(content) };
  await assert.rejects(deliverAttachmentToWorkspace({ workspace, attachment: { ...attachment, id: "../../escape" }, content }), /Invalid attachment identity/);
  const first = await deliverAttachmentToWorkspace({ workspace, attachment, content });
  assert.equal(first, await realpath(join(workspace, "received-attachments", attachment.id)));
  assert.deepEqual(await readFile(first), content);
  if (process.platform !== "win32") assert.equal((await stat(first)).mode & 0o777, 0o600);
  const reused = await deliverAttachmentToWorkspace({ workspace, attachment, content });
  assert.equal(reused, first);
  assert.deepEqual(await readFile(first), content);
  await writeFile(first, "different length");
  await assert.rejects(deliverAttachmentToWorkspace({ workspace, attachment, content }), /different bytes/);
  assert.equal(await readFile(first, "utf8"), "different length");
  await writeFile(first, "bad proof\n");
  await assert.rejects(deliverAttachmentToWorkspace({ workspace, attachment, content }), /different bytes/);
  assert.equal(await readFile(first, "utf8"), "bad proof\n");

  const deliveryDirectory = join(workspace, "received-attachments");
  const matchingTemporary = join(deliveryDirectory, `${randomUUID()}.${process.pid}.${randomUUID()}.tmp`);
  const unrelatedTemporary = join(deliveryDirectory, "keep.tmp");
  await writeFile(matchingTemporary, "stale");
  await writeFile(unrelatedTemporary, "keep");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await utimes(matchingTemporary, old, old);
  await utimes(unrelatedTemporary, old, old);
  const secondContent = Buffer.from("second proof\n");
  const secondAttachment = { id: randomUUID(), name: "second.pdf", mediaType: "application/pdf", size: secondContent.length, sha256: sha256(secondContent) };
  await deliverAttachmentToWorkspace({ workspace, attachment: secondAttachment, content: secondContent });
  assert.equal(await readFile(matchingTemporary).catch((error) => error.code), "ENOENT");
  assert.equal(await readFile(unrelatedTemporary, "utf8"), "keep");
});

test("a queued local-acp turn does not deliver its workspace attachment before it starts", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-delivery-order-"));
  const startedPath = join(directory, "started.txt");
  const releasePath = join(directory, "release.txt");
  const harnessPath = join(directory, "queue-harness.mjs");
  const agentWorkspace = join(directory, "workspace");
  await writeFile(harnessPath, [
    'import { existsSync, writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    "const startedPath = process.argv[2];",
    "const releasePath = process.argv[3];",
    'const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\\n`);',
    "const respond = (message, text) => {",
    '  write({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });',
    '  write({ id: message.id, result: { stopReason: "end_turn" } });',
    "};",
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    "  const message = JSON.parse(line);",
    '  if (message.method === "initialize") write({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });',
    '  else if (message.method === "session/new") write({ id: message.id, result: { sessionId: "queue-session" } });',
    '  else if (message.method === "session/load") write({ id: message.id, result: {} });',
    '  else if (message.method === "session/prompt") {',
    '    const text = message.params.prompt.filter((block) => block.type === "text").map((block) => block.text).join(" ");',
    "    writeFileSync(startedPath, text);",
    '    if (text.includes("slow")) {',
    "      const timer = setInterval(() => {",
    "        if (!existsSync(releasePath)) return;",
    "        clearInterval(timer);",
    '        respond(message, "released");',
    "      }, 25);",
    "    } else {",
    '      respond(message, "done");',
    "    }",
    "  }",
    "});",
  ].join("\n") + "\n", { mode: 0o755 });
  const agents = [{
    id: "queue-acp",
    name: "Queue ACP",
    nodeId: "mac-mini",
    transport: "local-acp",
    command: process.execPath,
    args: [harnessPath, startedPath, releasePath],
    env: {},
    centralWorkspace: agentWorkspace,
    color: "yellow",
    enabled: true,
  }];
  await writeFile(join(directory, "agents.json"), JSON.stringify(agents));
  const app = await startApp(directory);
  t.after(async () => { await stopProcess(app.child); await rm(directory, { recursive: true, force: true }); });

  const pdf = Buffer.from("%PDF-1.4\n%queued delivery proof\n%%EOF\n", "utf8");
  const uploaded = await upload(app, pdf, { name: "queued.pdf", mediaType: "application/pdf" });
  const first = await post(app, { text: "@Queue ACP slow first", clientMessageId: randomUUID() });
  await withTimeout((async () => {
    for (;;) {
      const started = await readFile(startedPath, "utf8").catch(() => null);
      if (started?.includes("slow first")) return;
      await delay(25);
    }
  })(), 5_000, "The first turn never started");
  const second = await post(app, { text: "@Queue ACP second with PDF", clientMessageId: randomUUID(), attachmentIds: [uploaded.attachment.id] });
  await delay(150);
  const deliveredPath = join(agentWorkspace, "received-attachments", uploaded.attachment.id);
  assert.equal(await readFile(deliveredPath).catch((error) => error.code), "ENOENT", "a queued turn delivered its file before starting");
  const queuedState = await request(app, "/api/state");
  assert.equal(queuedState.executions.find((execution) => execution.id === second.executions[0].id).status, "queued");
  await writeFile(releasePath, "go");
  const firstDone = await waitForExecution(app, first.executions[0].id);
  const secondDone = await waitForExecution(app, second.executions[0].id);
  assert.equal(firstDone.execution.status, "completed");
  assert.equal(secondDone.execution.status, "completed");
  assert.deepEqual(await readFile(deliveredPath), pdf);
  assert.equal(secondDone.execution.attachmentDelivery.find((entry) => entry.id === uploaded.attachment.id)?.mode, "workspace");
});

test("a transport that rejects an inline binary gets an accurate actionable message", { timeout: 30_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-binary-reject-"));
  const token = randomBytes(32).toString("hex");
  await writeFile(join(directory, "token"), `${token}\n`, { mode: 0o600 });
  const harness = join(directory, "reject-harness.mjs");
  await writeFile(harness, [
    'import { createInterface } from "node:readline";',
    'const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\\n`);',
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    "  const message = JSON.parse(line);",
    '  if (message.method === "initialize") write({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });',
    '  else if (message.method === "session/new") write({ id: message.id, result: { sessionId: "reject-session" } });',
    '  else if (message.method === "session/load") write({ id: message.id, result: {} });',
    '  else if (message.method === "session/prompt") {',
    '    const binary = message.params.prompt.some((block) => block.type === "resource" && typeof block.resource?.blob === "string");',
    '    if (binary) write({ id: message.id, error: { code: -32602, message: "unsupported prompt content type: resource (binary)" } });',
    "    else {",
    '      write({ method: "session/update", params: { sessionId: message.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });',
    '      write({ id: message.id, result: { stopReason: "end_turn" } });',
    "    }",
    "  }",
    "});",
  ].join("\n") + "\n", { mode: 0o755 });
  const nodeConfig = join(directory, "node.json");
  await writeFile(nodeConfig, JSON.stringify({
    nodeId: "demo-dell",
    listenHost: "127.0.0.1",
    listenPort: 0,
    tokenFile: join(directory, "token"),
    workspaceRoot: join(directory, "node-workspace"),
    stateRoot: join(directory, "node-state"),
    agents: [{ agentId: "reject-agent", title: "Reject Agent", command: harness }],
  }));
  const node = spawn(process.execPath, [nodeScript, "--config", nodeConfig], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let nodeStderr = "";
  node.stderr.on("data", (chunk) => { nodeStderr += chunk.toString("utf8"); });
  const listening = await waitForEvent(node, "qenbet.listening", () => nodeStderr);
  const agentConfig = join(directory, "agent.json");
  await writeFile(agentConfig, JSON.stringify({ agentId: "reject-agent", host: "127.0.0.1", port: listening.port, tokenFile: join(directory, "token") }));
  await writeFile(join(directory, "agents.json"), JSON.stringify([{
    id: "reject-agent",
    name: "Reject Agent",
    nodeId: "demo-dell",
    transport: "remote-acp",
    config: agentConfig,
    centralWorkspace: join(directory, "central"),
    color: "pink",
    enabled: true,
  }]));
  const app = await startApp(directory);
  t.after(async () => {
    await stopProcess(app.child);
    await stopProcess(node);
    await rm(directory, { recursive: true, force: true });
  });
  const pdf = Buffer.from("%PDF-1.4\n%reject proof\n%%EOF\n", "utf8");
  const uploaded = await upload(app, pdf, { name: "reject.pdf", mediaType: "application/pdf" });
  const posted = await post(app, { text: "@Reject Agent inspect", clientMessageId: randomUUID(), attachmentIds: [uploaded.attachment.id] });
  const execution = await waitForTerminal(app, posted.executions[0].id);
  assert.equal(execution.status, "failed");
  assert.match(execution.error, /workspace for custom ACP agents/i);
  assert.match(execution.error, /does not use that path/i);
  assert.doesNotMatch(execution.error, /FILE-02/);
});

test("room deletion waits for delayed uploads and releases guards after aborted transfers", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-upload-race-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statePath = join(directory, "state.json");
  const hub = new Hub({ root: directory, statePath, agents: [] });
  await hub.load();
  const room = await hub.createRoom({ name: "Delayed uploads", purpose: "Upload deletion race", agentIds: [] });
  const deferred = () => {
    let resolve;
    const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
    return { promise, resolve };
  };
  const started = deferred();
  const resume = deferred();
  async function* delayedBody() {
    started.resolve();
    yield "delayed ";
    await resume.promise;
    yield "payload";
  }
  const pendingUpload = hub.uploadAttachment(room.id, {
    name: "delayed.txt",
    mediaType: "text/plain",
    clientAttachmentId: "delayed-upload",
    body: delayedBody(),
  });
  await started.promise;
  const deletionError = await hub.removeRoom(room.id, "delete-history")
    .then(() => null, (error) => error)
    .finally(() => resume.resolve());
  assert.equal(deletionError?.status, 409);
  assert.match(deletionError.message, /attachment upload is active/);
  const uploaded = await pendingUpload;
  assert.equal(uploaded.duplicate, false);
  assert.deepEqual(await readFile(join(directory, "attachments", uploaded.attachment.id), "utf8"), "delayed payload");

  const abortStarted = deferred();
  async function* abortedBody() {
    abortStarted.resolve();
    yield "partial";
    throw new Error("Simulated aborted transfer");
  }
  const abortedUpload = hub.uploadAttachment(room.id, {
    name: "aborted.txt",
    mediaType: "text/plain",
    clientAttachmentId: "aborted-upload",
    body: abortedBody(),
  });
  await abortStarted.promise;
  await assert.rejects(abortedUpload, /Simulated aborted transfer/);

  const removed = await hub.removeRoom(room.id, "delete-history");
  assert.equal(removed.deletedAttachments, 1);
  assert.equal(await readFile(join(directory, "attachments", uploaded.attachment.id), "utf8").catch((error) => error.code), "ENOENT");
  assert.deepEqual(await readdir(join(directory, "attachments")), []);
  assert.deepEqual(hub.state.attachments, []);
  const persisted = JSON.parse(await readFile(statePath, "utf8"));
  assert.deepEqual(persisted.attachments, []);
  assert.deepEqual(persisted.attachmentReceipts, {});
});

test("legacy state loads with empty attachment metadata and limits", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-legacy-attachments-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statePath = join(directory, "state.json");
  await writeFile(statePath, JSON.stringify({
    version: 5,
    rooms: [{ id: "army", name: "Army", purpose: "Legacy", global: true, agentIds: [] }],
    agentDefinitions: [],
    agents: [],
    messages: [],
    executions: [],
    approvals: [],
    receipts: {},
  }));
  const hub = new Hub({ root: directory, statePath, agents: [] });
  await hub.load();
  const snapshot = hub.snapshot();
  assert.deepEqual(snapshot.attachments, []);
  assert.equal(snapshot.limits.maxAttachmentBytes, MAX_ATTACHMENT_BYTES);
  assert.equal(snapshot.limits.maxAttachmentsPerMessage, 4);
  assert.deepEqual(JSON.parse(await readFile(statePath, "utf8")).attachmentReceipts, {});
});
