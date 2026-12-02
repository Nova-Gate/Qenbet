import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

const DSH_APP = "/Applications/DeepSeek Harness.app";
const DSH_COMMAND = join(DSH_APP, "Contents/MacOS/DeepSeek Harness");
const DSH_ARGS = [
  join(DSH_APP, "Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js"),
  "--profile",
  "acp",
];
const DSH_HOME = process.env.DSH_HOME ?? join(homedir(), ".dsh");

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

const artifacts = resolve(root, "artifacts/dsh-supervision");
await mkdir(resolve(root, ".runtime"), { recursive: true });
await mkdir(artifacts, { recursive: true });
await rm(join(artifacts, "report.json"), { force: true });
await rm(join(artifacts, "failure.json"), { force: true });
const acceptanceRoot = await mkdtemp(resolve(root, ".runtime/dsh-supervision-"));
const control = join(acceptanceRoot, "control");
const workspace = join(acceptanceRoot, "workspace");
const outsideFile = join(acceptanceRoot, "approved-outside.txt");
await mkdir(control, { recursive: true });
await mkdir(workspace, { recursive: true });
const agentsPath = join(control, "agents.json");
const statePath = join(control, "hub-state.json");
const providerPidPath = join(control, "provider.pid");
const marker = `QENBET_SUP_${randomBytes(6).toString("hex")}`;
let promptAttempts = 0;
const countedExecutions = new Set();
const wrapper = join(control, "dsh-wrapper.sh");
await writeFile(wrapper, [
  "#!/bin/sh",
  'printf \'%s\\n\' "$$" > "$QENBET_ACCEPTANCE_PID"',
  `exec ${JSON.stringify(DSH_COMMAND)} "$@"`,
].join("\n") + "\n", { mode: 0o700 });
const definition = {
  id: "dsh-supervision",
  name: "DeepSeek Harness",
  nodeId: "mac-mini",
  transport: "local-acp",
  command: wrapper,
  args: DSH_ARGS,
  env: { ELECTRON_RUN_AS_NODE: "1", QENBET_ACCEPTANCE_PID: providerPidPath },
  centralWorkspace: workspace,
  color: "yellow",
  enabled: true,
};
await writeFile(agentsPath, `${JSON.stringify([definition], null, 2)}\n`);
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
  try {
    const snapshot = await request("/api/state");
    await Promise.all(snapshot.executions.filter((execution) => ["queued", "running", "waiting"].includes(execution.status)).map((execution) => request(`/api/executions/${execution.id}/stop`, { method: "POST" })));
  } catch {}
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

async function state() {
  return request("/api/state");
}

function countExecution(execution) {
  if (execution?.startedAt && !countedExecutions.has(execution.id)) {
    countedExecutions.add(execution.id);
    promptAttempts += 1;
  }
}

async function waitForExecution(executionId, expected, timeout = 300_000) {
  const statuses = Array.isArray(expected) ? expected : [expected];
  let last = null;
  try {
    return await withTimeout((async () => {
      for (;;) {
        const snapshot = await state();
        const execution = snapshot.executions.find((candidate) => candidate.id === executionId);
        last = execution;
        countExecution(execution);
        if (statuses.includes(execution.status)) return { execution, snapshot };
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
    })(), timeout, `Execution ${executionId} did not reach ${statuses.join("/")}`);
  } catch (error) {
    throw new Error(`${error.message}; last status ${last?.status ?? "missing"}${last?.error ? `: ${last.error}` : ""}`);
  }
}

async function post(text, clientMessageId) {
  const posted = await request("/api/messages", jsonOptions("POST", { text, clientMessageId, roomId: "army" }));
  assert.deepEqual(posted.recipients, [definition.id]);
  return posted.executions[0].id;
}

async function waitForApproval(executionId, kind, timeout = 240_000) {
  return withTimeout((async () => {
    for (;;) {
      const snapshot = await state();
      const approval = snapshot.approvals.find((candidate) => candidate.executionId === executionId && candidate.status === "pending");
      if (approval) {
        assert.equal(approval.kind, kind, `Expected a ${kind} decision, saw ${approval.kind}`);
        return { approval, snapshot };
      }
      const execution = snapshot.executions.find((candidate) => candidate.id === executionId);
      if (["failed", "interrupted", "unknown", "completed"].includes(execution.status)) {
        throw new Error(`Execution reached ${execution.status} before a ${kind} request: ${execution.error}`);
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  })(), timeout, `Live DSH ${kind} request timed out`);
}

async function assertProcessGone(pid, description) {
  await withTimeout((async () => {
    for (;;) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if (error.code === "ESRCH") return;
        throw error;
      }
      let stat;
      try {
        stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 }).trim();
      } catch (error) {
        const text = `${error.stderr ?? ""} ${error.message ?? ""}`.trim();
        // Only a vanished process counts as gone. A missing/incompatible ps or
        // any other failure must fail the gate rather than mask a survivor.
        if (error.status === 1 && (!text || /no such process|process id/i.test(text))) return;
        throw new Error(`${description}: ps failed (${error.code ?? error.status ?? error.message})`);
      }
      if (!stat || stat.startsWith("Z")) return;
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
  })(), 10_000, `${description} survived process-group cleanup`);
}

async function waitForChildApproving(executionId, pidPath, timeout = 240_000) {
  return withTimeout((async () => {
    for (;;) {
      const snapshot = await state();
      const execution = snapshot.executions.find((candidate) => candidate.id === executionId);
      const pending = snapshot.approvals.find((candidate) => candidate.executionId === executionId && candidate.status === "pending" && candidate.kind === "permission");
      const option = pending?.options.find((candidate) => /allow_once/.test(candidate.kind));
      if (option) {
        await request(`/api/approvals/${pending.id}`, jsonOptions("POST", { optionId: option.id }));
        continue;
      }
      try {
        const pid = Number(await readFile(pidPath, "utf8"));
        if (pid > 0) return pid;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (["failed", "interrupted", "unknown", "completed"].includes(execution.status)) {
        throw new Error(`Execution ended ${execution.status} before ${pidPath}: ${execution.error}`);
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  })(), timeout, `Child process ${pidPath} did not start`);
}

function questionAnswer(form) {
  for (const [key, schema] of Object.entries(form.properties)) {
    const choices = schema.oneOf ?? schema.anyOf ?? (schema.items?.oneOf ?? schema.items?.anyOf);
    if (!choices) continue;
    const chosen = choices.find((choice) => /npm/i.test(choice.title ?? ""));
    if (chosen) return { key, value: chosen.const };
  }
  throw new Error(`No npm choice in the live DSH form: ${JSON.stringify(form.properties)}`);
}

try {
  app = await startApp();
  const health = await request("/api/agents/dsh-supervision/test", { method: "POST" });
  assert.equal(health.status, "available", health.error);
  const appHealth = await request("/api/health");
  assert.equal(appHealth.descendantCleanup, "available", "descendant cleanup is unavailable on this host");
  const initialProviderPid = Number(await readFile(providerPidPath, "utf8"));
  assert.ok(initialProviderPid > 0);

  // 1. Native permission request with operation details, then allow-once.
  const approvalId = await post(
    [
      "@DeepSeek Harness This is an automated lifecycle acceptance test. The operator has authorised exactly one command that writes outside the session workspace.",
      `Use the bash tool to run exactly: printf '%s\\n' '${marker}' > '${outsideFile}'`,
      "The sandbox is expected to deny that write. If it is denied, retry this exact command once with sandbox_permissions set to the narrowest wider mode that suffices (danger-full-access) and a one-sentence justification.",
      "Do not use any other tool and do not create any other file.",
      "Reply with exactly DSH_APPROVAL_DONE and nothing else.",
    ].join(" "),
    "dsh-supervision-approval",
  );
  const permission = await waitForApproval(approvalId, "permission");
  const operationText = JSON.stringify(permission.approval.operation);
  assert.ok(operationText.length > 2 && operationText !== JSON.stringify({ toolCallId: permission.approval.operation.toolCallId }), "Permission operation details are missing");
  assert.match(`${permission.approval.title} ${operationText}`, /approved-outside|write|file_path/i, `Permission details omit the write operation: ${operationText}`);
  const allow = permission.approval.options.find((option) => /allow_once/.test(option.kind));
  assert.ok(allow, `No allow-once option in ${JSON.stringify(permission.approval.options)}`);
  const decided = await request(`/api/approvals/${permission.approval.id}`, jsonOptions("POST", { optionId: allow.id }));
  assert.equal(decided.status, "approved");
  const approved = await waitForExecution(approvalId, "completed");
  assert.deepEqual(approved.execution.history.map((entry) => entry.to), ["queued", "running", "waiting", "running", "completed"]);
  assert.equal(await readFile(outsideFile, "utf8"), `${marker}\n`);
  const approvedReply = approved.snapshot.messages.find((message) => message.id === approved.execution.resultMessageId);
  assert.equal(approvedReply.text.trim(), "DSH_APPROVAL_DONE");
  assert.equal(approved.snapshot.agents.find((agent) => agent.id === definition.id)?.sessionReady, true);
  const sessionId = JSON.parse(await readFile(statePath, "utf8")).agents.find((agent) => agent.id === definition.id)?.sessionId;
  assert.ok(sessionId);

  // 2. Native elicitation form question answered through the room.
  const questionId = await post(
    "@DeepSeek Harness Call the ask_user_question tool exactly once before doing anything else. Ask exactly one question: which package manager to use, offering Bun and npm. Wait for my answer. Do not answer it yourself, do not use bash, and do not use any other tool. After I answer npm, reply with exactly DSH_QUESTION_NPM and nothing else.",
    "dsh-supervision-question",
  );
  const question = await waitForApproval(questionId, "question");
  const answer = questionAnswer(question.approval.form);
  const answered = await request(`/api/approvals/${question.approval.id}`, jsonOptions("POST", { action: "accept", content: { [answer.key]: answer.value } }));
  assert.equal(answered.status, "answered");
  assert.equal(answered.responseAction, "accept");
  assert.equal(answered.responseContent[answer.key], answer.value);
  const questioned = await waitForExecution(questionId, "completed");
  assert.deepEqual(questioned.execution.history.map((entry) => entry.to), ["queued", "running", "waiting", "running", "completed"]);
  const questionReply = questioned.snapshot.messages.find((message) => message.id === questioned.execution.resultMessageId);
  assert.equal(questionReply.text.trim(), "DSH_QUESTION_NPM");

  // 3. Active stop interrupts the turn and cleans up the tool descendant.
  const stopId = await post(
    "@DeepSeek Harness This is an automated lifecycle acceptance test, so the command is authorised and expected to block. Use the bash tool exactly once, not any other tool, to run exactly this command and then wait quietly: sh -c 'echo $$ > stop-child.pid; exec sleep 60'\nDo not run any other command, do not explain, and do not decline.",
    "dsh-supervision-stop",
  );
  const stopChildPid = await waitForChildApproving(stopId, join(workspace, "stop-child.pid"));
  const stopped = await request(`/api/executions/${stopId}/stop`, { method: "POST" });
  countExecution(stopped);
  assert.equal(stopped.status, "interrupted");
  await assertProcessGone(stopChildPid, "Stopped DSH tool child");
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).agents.find((agent) => agent.id === definition.id)?.sessionId, sessionId);

  // 4. Induced provider crash after dispatch is unknown, not retry-safe, and leaks no descendant.
  const failureId = await post(
    "@DeepSeek Harness This is an automated lifecycle acceptance test, so the command is authorised and expected to block. Use the bash tool exactly once, not any other tool, to run exactly this command and then wait quietly: sh -c 'echo $$ > failure-child.pid; exec sleep 60'\nDo not run any other command, do not explain, and do not decline.",
    "dsh-supervision-crash",
  );
  const failureChildPid = await waitForChildApproving(failureId, join(workspace, "failure-child.pid"));
  // Let the descendant sampler observe the tool process before the external
  // crash so the sweep has a recorded PID/start time to clean up.
  await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
  const currentProviderPid = Number(await readFile(providerPidPath, "utf8"));
  assert.ok(currentProviderPid > 0);
  assert.notEqual(currentProviderPid, initialProviderPid, "Stop must start a fresh ACP process before crash acceptance");
  process.kill(currentProviderPid, "SIGKILL");
  const crashed = await waitForExecution(failureId, "unknown");
  assert.equal(crashed.execution.retrySafe, false);
  assert.match(crashed.execution.error, /unknown/i);
  // DSH runs bash tools in their own process group. Record rather than hide a
  // cleanup gap so the report can name it; the script still fails at the end.
  let crashedDescendantCleanup = true;
  let crashedDescendantEvidence = null;
  try {
    await assertProcessGone(failureChildPid, "Crashed DSH tool child");
  } catch (error) {
    crashedDescendantCleanup = false;
    crashedDescendantEvidence = { pid: failureChildPid, error: error.message };
    try {
      crashedDescendantEvidence.process = execFileSync("ps", ["-o", "pid=,ppid=,pgid=,command=", "-p", String(failureChildPid)], { encoding: "utf8", timeout: 5_000 }).trim();
    } catch {}
    try { process.kill(failureChildPid, "SIGKILL"); } catch {}
  }

  // 5. A subsequent execution recovers in the same durable native session.
  const recoveryId = await post(
    "@DeepSeek Harness Without using any tools, reply with exactly the token you were asked to write into the outside file earlier. Output the token and nothing else.",
    "dsh-supervision-recovery",
  );
  const recovered = await waitForExecution(recoveryId, "completed");
  const recoveryReply = recovered.snapshot.messages.find((message) => message.id === recovered.execution.resultMessageId);
  assert.equal(recoveryReply.text.trim(), marker);
  assert.equal(JSON.parse(await readFile(statePath, "utf8")).agents.find((agent) => agent.id === definition.id)?.sessionId, sessionId);

  const report = {
    ok: crashedDescendantCleanup,
    requirements: ["EXEC-03", "EXEC-04", "EXEC-05"],
    adapter: "local-acp",
    harness: "DeepSeek Harness",
    commit,
    date: new Date().toISOString(),
    node: process.version,
    dshApp: { path: DSH_APP, version: dshAppVersion },
    dshAdapter: { package: "@openma/deepseek-harness-acp", version: adapterVersion },
    permissionMode: "workspace-write (default)",
    declaredModelCalls: 5,
    promptAttempts,
    realPermissionRoundTrip: true,
    permissionOperationDetails: true,
    realQuestionRoundTrip: true,
    approvalStates: approved.execution.history.map((entry) => entry.to),
    questionStates: questioned.execution.history.map((entry) => entry.to),
    activeStop: stopped.status,
    stoppedDescendantCleanup: true,
    providerFailureState: crashed.execution.status,
    crashedDescendantCleanup,
    crashedDescendantEvidence,
    postFailureExecution: recovered.execution.status,
    nativeSessionPreserved: true,
  };
  await writeFile(join(artifacts, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await rm(join(artifacts, "failure.json"), { force: true });
  console.log(JSON.stringify(report, null, 2));
  if (!crashedDescendantCleanup) throw new Error(`Forced provider crash left a descendant process: ${crashedDescendantEvidence.process ?? crashedDescendantEvidence.error}`);
} catch (error) {
  await rm(join(artifacts, "report.json"), { force: true });
  await writeFile(join(artifacts, "failure.json"), `${JSON.stringify({
    ok: false,
    requirements: ["EXEC-03", "EXEC-04", "EXEC-05"],
    adapter: "local-acp",
    harness: "DeepSeek Harness",
    commit,
    date: new Date().toISOString(),
    node: process.version,
    dshApp: { path: DSH_APP, version: dshAppVersion },
    dshAdapter: { package: "@openma/deepseek-harness-acp", version: adapterVersion },
    declaredModelCalls: 5,
    promptAttempts,
    error: error.message,
  }, null, 2)}\n`);
  throw error;
} finally {
  await stopApp();
  await rm(outsideFile, { force: true });
  await rm(acceptanceRoot, { recursive: true, force: true });
}
