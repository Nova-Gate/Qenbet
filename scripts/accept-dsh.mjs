import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

const DSH_APP = "/Applications/DeepSeek Harness.app";
const DSH_COMMAND = join(DSH_APP, "Contents/MacOS/DeepSeek Harness");
const DSH_ARGS = [
  join(DSH_APP, "Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"),
  "--profile",
  "acp",
];
const DSH_ENV = { ELECTRON_RUN_AS_NODE: "1" };
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), ".dsh");
const SPLIT_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFklEQVR4nGP4z8DwHxmjcf9jiAxPBQCDF3+BnkhDygAAAABJRU5ErkJggg==",
  "base64",
);
const pdfMarker = `QENBET_PDF_${randomBytes(6).toString("hex")}`;
const SAMPLE_PDF = Buffer.from(`%PDF-1.4\n% ${pdfMarker}\n%Qenbet acceptance PDF\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n`, "utf8");

const commit = (() => {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(); } catch { return null; }
})();
const dshAppVersion = (() => {
  try {
    return execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", join(DSH_APP, "Contents/Info.plist")], { encoding: "utf8", timeout: 10_000 }).trim();
  } catch { return null; }
})();
const adapterVersion = (() => {
  try {
    const path = join(DSH_HOME, "profiles/acp/node_modules/@openma/deepseek-harness-acp/package.json");
    return JSON.parse(readFileSync(path, "utf8")).version;
  } catch { return null; }
})();

if (!existsSync(DSH_COMMAND)) throw new Error(`DeepSeek Harness is not installed at ${DSH_COMMAND}.`);
if (!existsSync(DSH_HOME)) throw new Error(`DSH_HOME was not found at ${DSH_HOME}.`);

const artifacts = resolve(root, "artifacts/dsh-acceptance");
await mkdir(resolve(root, ".runtime"), { recursive: true });
await mkdir(artifacts, { recursive: true });
await rm(join(artifacts, "report.json"), { force: true });
await rm(join(artifacts, "failure.json"), { force: true });
const acceptanceRoot = await mkdtemp(resolve(root, ".runtime/dsh-acceptance-"));
const control = join(acceptanceRoot, "control");
const workspace = join(acceptanceRoot, "workspace");
await mkdir(control, { recursive: true });
await mkdir(workspace, { recursive: true });
const agentsPath = join(control, "agents.json");
const statePath = join(control, "hub-state.json");
const guardPath = join(control, "outside-guard.txt");
const marker = `QENBET_DSH_${randomBytes(6).toString("hex")}`;
const definition = {
  id: "dsh-real",
  name: "DeepSeek Harness",
  nodeId: "mac-mini",
  transport: "local-acp",
  command: DSH_COMMAND,
  args: DSH_ARGS,
  env: DSH_ENV,
  centralWorkspace: workspace,
  color: "yellow",
  enabled: true,
};
await writeFile(agentsPath, `${JSON.stringify([definition], null, 2)}\n`);
await writeFile(guardPath, "No DSH task artifact may replace this file.\n");
const uploadedIds = [];
const generatedIds = [];
let promptAttempts = 0;
const countedExecutions = new Set();
let app;

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

async function startApp() {
  const child = spawn(process.execPath, [
    resolve(root, "server/server.mjs"),
    "--host", "127.0.0.1",
    "--port", "0",
    "--state", statePath,
    "--agents", agentsPath,
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const ready = await withTimeout((async () => {
    for (;;) {
      const line = stdout.split("\n").find((value) => value.includes("qenbet.ready"));
      if (line) return JSON.parse(line);
      if (child.exitCode !== null) throw new Error(`Acceptance app exited: ${stderr}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
  })(), 15_000, `Acceptance app startup timed out: ${stderr}`);
  return { child, base: new URL(ready.url) };
}

async function stopApp() {
  if (!app || app.child.exitCode !== null || app.child.signalCode !== null) return;
  const current = app;
  const exited = once(current.child, "exit");
  current.child.kill("SIGTERM");
  try {
    await withTimeout(exited, 20_000, "Acceptance app shutdown timed out");
  } catch {
    current.child.kill("SIGKILL");
    await exited;
  } finally {
    if (app === current) app = null;
  }
}

async function request(path, options) {
  const response = await fetch(new URL(path, app.base), options);
  const value = await response.json();
  assert.ok(response.ok, `${path} returned ${response.status}: ${JSON.stringify(value)}`);
  return value;
}

const jsonOptions = (method, value) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(value),
});

async function upload(mediaType, name, body, clientAttachmentId) {
  const uploaded = await request("/api/rooms/army/attachments", {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Attachment-Name": name,
      "X-Attachment-Media-Type": mediaType,
      "X-Client-Attachment-Id": clientAttachmentId,
    },
    body,
  });
  uploadedIds.push(uploaded.attachment.id);
  return uploaded;
}

async function waitForExecution(executionId, expected, timeout = 240_000) {
  const statuses = Array.isArray(expected) ? expected : [expected];
  return withTimeout((async () => {
    for (;;) {
      const snapshot = await request("/api/state");
      const execution = snapshot.executions.find((candidate) => candidate.id === executionId);
      if (execution.startedAt && !countedExecutions.has(execution.id)) {
        countedExecutions.add(execution.id);
        promptAttempts += 1;
      }
      if (statuses.includes(execution.status)) {
        const reply = execution.resultMessageId ? snapshot.messages.find((message) => message.id === execution.resultMessageId) : null;
        return { execution, reply, snapshot };
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  })(), timeout, `Execution ${executionId} did not reach ${statuses.join("/")}`);
}

async function post(text, clientMessageId, attachmentIds = []) {
  const posted = await request("/api/messages", jsonOptions("POST", { text, clientMessageId, roomId: "army", attachmentIds }));
  assert.deepEqual(posted.recipients, [definition.id]);
  return posted.executions[0].id;
}

async function filesBelow(directory, base = directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesBelow(path, base));
    else files.push(relative(base, path));
  }
  return files.sort();
}

function filePrompt() {
  return [
    "@DeepSeek Harness Read the embedded text attachment (source.txt) in this message. Its content is inlined as a context block; the token is a single line inside that embedded content and is deliberately absent from this instruction.",
    "Create only evidence.txt in the current workspace containing exactly that token followed by a newline. Do not create or modify any other file.",
    "An image is also attached to this message. Reply with exactly `QENBET_DSH_DONE <left> <right>` where <left> and <right> are the dominant visible colors of the left and right halves of that image, in lowercase English, in that order. Use only the image for the colors; do not guess.",
  ].join(" ");
}

async function runFileTask() {
  const source = await upload("text/plain", "source.txt", `${marker}\n`, `dsh-real-source-${randomUUID()}`);
  const image = await upload("image/png", "split.png", SPLIT_PNG, `dsh-real-image-${randomUUID()}`);
  const text = filePrompt();
  assert.equal(text.includes(marker), false);
  const executionId = await post(text, `dsh-real-file-${randomUUID()}`, [source.attachment.id, image.attachment.id]);
  const result = await waitForExecution(executionId, ["completed", "failed", "interrupted", "unknown"]);
  return { source, image, executionId, result };
}

try {
  app = await startApp();
  const health = await request("/api/agents/dsh-real/test", { method: "POST" });
  assert.equal(health.status, "available", health.error);

  const attempt = await runFileTask();
  assert.equal(attempt.result.execution.status, "completed", attempt.result.execution.error);
  const first = attempt.result;
  const firstOrigin = first.snapshot.messages.find((message) => message.id === first.execution.originId);
  assert.equal(firstOrigin.text.includes(marker), false);
  assert.equal(firstOrigin.attachments[0].id, attempt.source.attachment.id);
  assert.equal(firstOrigin.attachments[0].sha256, attempt.source.attachment.sha256);
  assert.equal(firstOrigin.attachments[1].id, attempt.image.attachment.id);
  assert.equal(firstOrigin.attachments[1].sha256, attempt.image.attachment.sha256);
  assert.equal(first.reply.originId, first.execution.originId);
  assert.equal(first.execution.agentId, definition.id);
  assert.equal(first.execution.roomId, "army");
  assert.deepEqual(first.execution.history.map((entry) => entry.to), ["queued", "running", "completed"]);
  assert.equal(first.reply.authorId, definition.id);
  assert.equal(first.reply.authorType, "agent");
  assert.equal(first.reply.nodeId, definition.nodeId);
  const colorReply = first.reply.text.trim().replace(/^`+|`+$/g, "").trim();
  assert.match(colorReply, /^QENBET_DSH_DONE\s+red\s+blue$/i, `Image delivery was not confirmed by the reply: ${JSON.stringify(first.reply.text)}`);
  const imageDelivery = { attachmentId: attempt.image.attachment.id, delivered: true, expectedColors: ["red", "blue"], replyConfirmed: true };
  const realTools = first.execution.events.filter((event) => event.kind === "tool");
  assert.ok(realTools.length > 0, "Real DSH file work must emit tool progress");
  const completedTool = realTools.find((event) => event.status === "completed"
    && (event.operation?.rawOutput !== undefined || event.operation?.content !== undefined)
    && /evidence\.txt/.test(`${event.title} ${JSON.stringify(event.operation ?? {})}`));
  assert.ok(completedTool, "The real DSH evidence-file tool must complete with result evidence");
  assert.ok(realTools.every((event) => event.nodeId === definition.nodeId), "Real tool events must use the authoritative execution node");
  assert.equal(await readFile(join(workspace, "evidence.txt"), "utf8"), `${marker}\n`);
  assert.deepEqual(await filesBelow(workspace), ["evidence.txt", "outbox/.qenbet-outbox"].sort());
  assert.equal(await readFile(guardPath, "utf8"), "No DSH task artifact may replace this file.\n");
  const persistedBefore = JSON.parse(await readFile(statePath, "utf8"));
  const persistedDefinition = persistedBefore.agentDefinitions.find((agent) => agent.id === definition.id);
  assert.ok(persistedDefinition, "DSH definition must persist in registry state");
  assert.equal(Object.keys(persistedDefinition).some((key) => /token|secret|password|credential|api.?key/i.test(key)), false);
  assert.equal(/github_pat_|gh[pousr]_|sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+/i.test(JSON.stringify({ definitions: persistedBefore.agentDefinitions, messages: persistedBefore.messages })), false);
  const sessionBefore = persistedBefore.agents.find((agent) => agent.id === definition.id)?.sessionId;
  assert.ok(sessionBefore, "DSH native session ID must persist");

  await stopApp();
  app = await startApp();
  const restored = await request("/api/state");
  assert.equal(restored.agents.find((agent) => agent.id === definition.id)?.sessionReady, true);
  const secondId = await post(
    "@DeepSeek Harness Without using any tools, reply with exactly the token that you wrote into evidence.txt in the previous turn. Output the token and nothing else.",
    "dsh-real-resume-task",
  );
  const second = await waitForExecution(secondId, ["completed", "failed", "interrupted", "unknown"]);
  assert.equal(second.execution.status, "completed", second.execution.error);
  assert.equal(second.reply.text.trim(), marker);
  assert.deepEqual(second.execution.events, [], "Session replay and a no-tool turn must not create duplicate progress");
  const persistedAfter = JSON.parse(await readFile(statePath, "utf8"));
  assert.equal(persistedAfter.agents.find((agent) => agent.id === definition.id)?.sessionId, sessionBefore);
  assert.deepEqual(await filesBelow(workspace), ["evidence.txt", "outbox/.qenbet-outbox"].sort());
  assert.equal(await readFile(guardPath, "utf8"), "No DSH task artifact may replace this file.\n");

  const pdf = await upload("application/pdf", "report.pdf", SAMPLE_PDF, `dsh-real-pdf-${randomUUID()}`);
  const pdfPrompt = "@DeepSeek Harness A PDF is attached to this message. The attachment notice in this message contains its absolute workspace path, byte size, and SHA-256. The file itself contains a line with a token beginning `QENBET_PDF_`. Use the bash tool exactly once to run `shasum -a 256 <path>`, `wc -c <path>`, and extract that token (for example with `grep -o 'QENBET_PDF_[a-f0-9]*' <path>`) on that path. Reply with exactly `QENBET_DSH_PDF <sha256> <size> <marker>` using the values the commands return. Do not create or modify any other file.";
  assert.equal(pdfPrompt.includes(pdfMarker), false, "the fixture marker must not be in the prompt");
  const pdfId = await post(pdfPrompt, "dsh-real-pdf-task", [pdf.attachment.id]);
  const pdfResult = await waitForExecution(pdfId, ["completed", "failed", "interrupted", "unknown"]);
  assert.equal(pdfResult.execution.status, "completed", pdfResult.execution.error);
  const pdfOrigin = pdfResult.snapshot.messages.find((message) => message.id === pdfResult.execution.originId);
  assert.equal(pdfOrigin.text.includes(pdfMarker), false, "the fixture marker must not be in the stored message");
  const pdfReply = pdfResult.reply.text.trim().replace(/^`+|`+$/g, "").trim();
  const pdfReplyMatch = pdfReply.match(/^QENBET_DSH_PDF\s+([a-f0-9]{64})\s+(\d+)\s+(QENBET_PDF_[a-f0-9]+)$/i);
  assert.ok(pdfReplyMatch, `PDF workspace proof reply did not match the required format: ${JSON.stringify(pdfResult.reply.text)}`);
  assert.equal(pdfReplyMatch[1].toLowerCase(), pdf.attachment.sha256);
  assert.equal(Number(pdfReplyMatch[2]), pdf.attachment.size);
  const replyMarker = pdfReplyMatch[3].toLowerCase();
  const expectedMarker = pdfMarker.toLowerCase();
  assert.equal(replyMarker, expectedMarker);
  const pdfTools = pdfResult.execution.events.filter((event) => event.kind === "tool");
  const completedPdfTools = pdfTools.filter((event) => event.status === "completed");
  const shellEvent = completedPdfTools.find((event) => JSON.stringify(event.operation ?? {}).toLowerCase().includes(expectedMarker));
  assert.ok(shellEvent, "no completed tool output contained the PDF file marker");
  assert.ok(pdfTools.every((event) => event.nodeId === definition.nodeId), "PDF tool events must use the authoritative execution node");
  const shellOutput = JSON.stringify(shellEvent.operation ?? {});
  const shellEvidence = shellOutput.toLowerCase().includes(expectedMarker);
  assert.equal(shellEvidence, true, "the marker-bearing completed tool output must contain the file marker");
  assert.match(`${shellEvent.title} ${shellOutput}`, /shasum|sha256|wc|grep|cat|read|received-attachments/i, "the marker-bearing tool should read the workspace file");
  const delivery = pdfResult.execution.attachmentDelivery ?? [];
  const pdfDelivery = delivery.find((entry) => entry.id === pdf.attachment.id);
  assert.equal(pdfDelivery?.mode, "workspace", "the PDF must be recorded as workspace-delivered");
  const noInlineBinaryResource = pdfDelivery?.mode === "workspace" && !delivery.some((entry) => entry.id === pdf.attachment.id && entry.mode === "inline");
  assert.equal(noInlineBinaryResource, true);
  const agentReadProof = replyMarker === expectedMarker && shellEvidence;
  assert.equal(agentReadProof, true);
  assert.deepEqual(await readFile(join(workspace, "received-attachments", pdf.attachment.id)), SAMPLE_PDF);
  assert.deepEqual(await filesBelow(workspace), ["evidence.txt", `received-attachments/${pdf.attachment.id}`, "outbox/.qenbet-outbox"].sort());
  assert.equal((await request("/api/health")).descendantCleanup, "available");

  const genMarker = `QENBET_GEN_${randomBytes(6).toString("hex")}`;
  const genId = await post(
    `@DeepSeek Harness Create a Markdown file at outbox/report.md in your workspace containing exactly the heading "# Qenbet generated report", an empty line, and the line "Marker: ${genMarker}". Use the write tool. Then use the bash tool once to run \`shasum -a 256 outbox/report.md\` and \`wc -c <outbox/report.md>\` and reply with exactly \`QENBET_DSH_GEN_DONE <sha256> <size>\` using those values. Do not create or modify any other file.`,
    "dsh-real-generated-task",
  );
  const genResult = await waitForExecution(genId, ["completed", "failed", "interrupted", "unknown"]);
  assert.equal(genResult.execution.status, "completed", genResult.execution.error);
  const genReply = genResult.reply.text.trim().replace(/^`+|`+$/g, "").trim();
  const genReplyMatch = genReply.match(/^QENBET_DSH_GEN_DONE\s+([a-f0-9]{64})\s+(\d+)$/i);
  assert.ok(genReplyMatch, `Generated-file reply did not match the required format: ${JSON.stringify(genResult.reply.text)}`);
  const generatedAttachments = genResult.reply.attachments ?? [];
  assert.equal(generatedAttachments.length, 1, "the reply must carry exactly one generated attachment");
  const generated = generatedAttachments[0];
  assert.equal(generated.origin, "generated");
  assert.equal(generated.agentId, definition.id);
  assert.equal(generated.executionId, genResult.execution.id);
  assert.equal(generated.messageId, genResult.reply.id);
  assert.equal(generated.mediaType, "text/markdown");
  assert.equal(generated.name, "report.md");
  assert.equal(generated.sha256, genReplyMatch[1].toLowerCase());
  assert.equal(generated.size, Number(genReplyMatch[2]));
  const generatedDownload = await fetch(new URL(`/api/attachments/${generated.id}/content`, app.base));
  assert.equal(generatedDownload.status, 200);
  const generatedBytes = Buffer.from(await generatedDownload.arrayBuffer());
  assert.equal(createHash("sha256").update(generatedBytes).digest("hex"), generated.sha256);
  assert.equal(generatedBytes.length, generated.size);
  const generatedText = generatedBytes.toString("utf8");
  assert.match(generatedText, /^# Qenbet generated report/m);
  assert.ok(generatedText.includes(genMarker), "the generated file must contain the marker");
  const generatedPreview = await fetch(new URL(`/api/attachments/${generated.id}/preview`, app.base));
  assert.equal(generatedPreview.status, 200);
  assert.equal(generatedPreview.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.ok((await generatedPreview.text()).includes(genMarker), "the preview must contain the marker");
  assert.equal(await existsSync(join(workspace, "outbox", "report.md")), false, "the delivered outbox file must be removed");
  generatedIds.push(generated.id);
  assert.deepEqual(await filesBelow(workspace), ["evidence.txt", `received-attachments/${pdf.attachment.id}`, "outbox/.qenbet-outbox"].sort());

  const expectedControl = [
    "agents.json",
    "hub-state.json",
    "hub-state.json.load-backup",
    "outside-guard.txt",
    ...uploadedIds.map((id) => `attachments/${id}`),
    ...generatedIds.map((id) => `attachments/${id}`),
  ].sort();
  assert.deepEqual(await filesBelow(control), expectedControl);
  assert.equal(await readFile(guardPath, "utf8"), "No DSH task artifact may replace this file.\n");

  const report = {
    ok: true,
    requirements: ["AGENT-02", "AGENT-03", "AGENT-04", "EXEC-02", "EXEC-06", "EXEC-07", "FILE-01", "FILE-02"],
    adapter: "local-acp",
    harness: "DeepSeek Harness",
    commit,
    date: new Date().toISOString(),
    node: process.version,
    dshApp: { path: DSH_APP, version: dshAppVersion },
    dshAdapter: { package: "@openma/deepseek-harness-acp", version: adapterVersion },
    permissionMode: "workspace-write (default)",
    declaredModelCalls: 4,
    promptAttempts,
    connectivity: health.status,
    nativeFileEvidence: true,
    attachmentResourceDelivery: {
      text: { attachmentId: attempt.source.attachment.id, markerAbsentFromPrompt: true, exactTokenWritten: true, storedByUuid: true },
      image: imageDelivery,
    },
    realToolProgress: { count: realTools.length, completedWithResult: true, nodeId: completedTool.nodeId, replayDuplicates: 0 },
    workspaceOnlyTaskArtifacts: true,
    executionIdentity: { agentId: first.reply.authorId, nodeId: first.reply.nodeId, roomId: first.execution.roomId },
    executionStates: first.execution.history.map((entry) => entry.to),
    sessionResumeAfterHubRestart: true,
    providerCredentialFieldsInRegistry: false,
    pdfWorkspaceDelivery: {
      status: pdfResult.execution.status,
      mode: pdfDelivery.mode,
      attachmentId: pdf.attachment.id,
      size: pdf.attachment.size,
      sha256: pdf.attachment.sha256,
      marker: pdfMarker,
      replyMarker,
      reply: pdfReply,
      shellEvidence,
      noInlineBinaryResource,
      agentReadProof,
    },
    generatedFileReturn: {
      status: genResult.execution.status,
      origin: generated.origin,
      attachmentId: generated.id,
      name: generated.name,
      mediaType: generated.mediaType,
      size: generated.size,
      sha256: generated.sha256,
      replySha256: genReplyMatch[1].toLowerCase(),
      replySize: Number(genReplyMatch[2]),
      downloadHashMatched: true,
      previewMatched: true,
      marker: genMarker,
    },
  };
  await writeFile(join(artifacts, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await rm(join(artifacts, "failure.json"), { force: true });
  console.log(JSON.stringify(report, null, 2));
} catch (error) {
  await rm(join(artifacts, "report.json"), { force: true });
  await writeFile(join(artifacts, "failure.json"), `${JSON.stringify({
    ok: false,
    requirements: ["AGENT-02", "AGENT-03", "AGENT-04", "EXEC-02", "EXEC-06", "EXEC-07", "FILE-01", "FILE-02"],
    adapter: "local-acp",
    harness: "DeepSeek Harness",
    commit,
    date: new Date().toISOString(),
    node: process.version,
    dshApp: { path: DSH_APP, version: dshAppVersion },
    dshAdapter: { package: "@openma/deepseek-harness-acp", version: adapterVersion },
    declaredModelCalls: 4,
    promptAttempts,
    error: error.message,
  }, null, 2)}\n`);
  throw error;
} finally {
  await stopApp();
  await rm(acceptanceRoot, { recursive: true, force: true });
}
