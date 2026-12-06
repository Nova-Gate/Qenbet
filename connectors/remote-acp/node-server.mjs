import net from "node:net";
import { spawn } from "node:child_process";
import { hostname } from "node:os";
import { realpath } from "node:fs/promises";
import { readConfig, readToken, tokensEqual, jsonLine, validateNodeConfig, resolveNodeRoot, ensureContainedDir, isUnspecifiedBindHost } from "./lib.mjs";
import { createRegistrationStore } from "./registration-store.mjs";
import { cleanupNodeOutbox, inspectNodeOutbox, prepareNodeOutbox, streamNodeSource } from "./outbox.mjs";

const MAX_CONTROL_FRAME = 256 * 1024;
const SHUTDOWN_GRACE_MS = 3_000;
const SHUTDOWN_FORCE_WAIT_MS = 1_000;

const args = process.argv.slice(2);
const configIndex = args.indexOf("--config");
if (configIndex < 0 || !args[configIndex + 1]) {
  throw new Error("Usage: node-server.mjs --config <node-config.json>");
}
const config = await readConfig(args[configIndex + 1]);
validateNodeConfig(config);
const token = await readToken(config.fromRoot(config.tokenFile));
const tokenFile = await realpath(config.fromRoot(config.tokenFile));
const agents = new Map(config.agents.map((agent) => [agent.agentId, agent]));
const workspaceRoot = await resolveNodeRoot(config.fromRoot(config.workspaceRoot), "workspaceRoot");
const stateRootBase = await resolveNodeRoot(config.fromRoot(config.stateRoot), "stateRoot");

// Registration is an optional node policy. An absent block is the owner's kill
// switch: no feature is advertised, no directory is scanned, and static ACP
// service is unchanged. A present-but-unsafe policy is logged loudly and also
// leaves the node serving static agents only.
let registration = null;
if (config.registration) {
  const created = await createRegistrationStore({
    policy: config.registration,
    fromRoot: config.fromRoot,
    nodeId: config.nodeId,
    staticAgents: agents,
    workspaceRoot,
    stateRoot: stateRootBase,
    tokenFile,
    log: (line) => process.stderr.write(`[${config.nodeId}] ${line}\n`),
  });
  registration = created.store;
  if (!registration) process.stderr.write(`[${config.nodeId}] agent registration disabled: ${created.reason}\n`);
}
const controlFeatures = ["generated-files/1", "node-identity/1", ...(registration ? ["agent-registration/1"] : [])];
// A registered identity may not be unregistered while this process still
// carries a live ACP connection for it. Connections through another listener
// process are invisible here; revocation is guaranteed for new handshakes.
const activeAgents = new Map();
const markActive = (agentId) => activeAgents.set(agentId, (activeAgents.get(agentId) ?? 0) + 1);
const markInactive = (agentId) => {
  const count = (activeAgents.get(agentId) ?? 0) - 1;
  if (count > 0) activeAgents.set(agentId, count);
  else activeAgents.delete(agentId);
};
// Harnesses outlive individual sockets only while their agent connection is
// open, but a node shutdown can land before the socket close event fires, so
// track them to terminate on exit instead of orphaning a child process.
const children = new Set();
const sockets = new Set();
let shuttingDown = false;

function readHandshake(socket) {
  socket.setEncoding("utf8");
  return new Promise((resolve) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk;
      if (buffer.length > 16_384) {
        socket.destroy();
        resolve(null);
        return;
      }
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      socket.off("data", onData);
      try {
        resolve({ handshake: JSON.parse(buffer.slice(0, index)), rest: buffer.slice(index + 1) });
      } catch {
        resolve(null);
      }
    };
    socket.on("data", onData);
    socket.once("error", () => resolve(null));
  });
}

// Agent directories are always resolved inside the already-canonical roots.
// The full node config is validated at startup, so a failure here means the
// filesystem changed after load (a planted symlink, a replaced root, a file in
// place of the directory). It must fail the connection, never the process.
async function ensureAgentDirs(agentId) {
  const workspace = await ensureContainedDir(workspaceRoot, agentId, "workspace");
  const stateRoot = await ensureContainedDir(stateRootBase, agentId, "state root");
  return { workspace, stateRoot };
}

// Static agents win. A dynamic identity is re-read from the shared directory on
// every handshake, so a registration written through another listener is
// visible without a restart and an unregistered one is refused immediately.
async function resolveAgent(agentId) {
  const staticAgent = typeof agentId === "string" ? agents.get(agentId) : null;
  if (staticAgent) return { agent: staticAgent, managed: false, reason: null };
  if (!registration) return { agent: null, managed: false, reason: "unknown" };
  return { ...(await registration.resolve(agentId)), managed: true };
}

async function serveAcp(socket, handshake) {
  if (shuttingDown) {
    socket.destroy();
    return;
  }
  if (!tokensEqual(handshake.token, token)) {
    jsonLine(socket, { type: "qenbet.error", message: "Unknown agent or invalid credential" });
    socket.end();
    return;
  }
  let resolved;
  try {
    resolved = await resolveAgent(handshake.agentId);
  } catch (error) {
    process.stderr.write(`[${config.nodeId}] agent lookup failed: ${error.message}\n`);
    resolved = { agent: null, reason: "unknown" };
  }
  if (!resolved.agent) {
    const message = resolved.reason === "source"
      ? `Agent source is unavailable: ${resolved.detail}.`
      : resolved.reason === "removed"
        ? "This agent registration was removed on the node."
        : "Unknown agent or invalid credential";
    jsonLine(socket, { type: "qenbet.error", message });
    socket.end();
    return;
  }
  const agent = resolved.agent;
  let paths;
  try {
    paths = await ensureAgentDirs(agent.agentId);
  } catch (error) {
    jsonLine(socket, { type: "qenbet.error", message: `Agent workspace rejected: ${error.message}` });
    socket.end();
    return;
  }
  const { workspace, stateRoot } = paths;
  // A client can disconnect while the awaits above are still pending. Node has
  // already emitted "close" in that case, so attaching a listener now would
  // never fire and the active count would leak forever. Check synchronously,
  // then mark and attach with no await in between.
  if (socket.destroyed) return;
  markActive(agent.agentId);
  socket.once("close", () => markInactive(agent.agentId));
  // The ready frame lets the proxy verify this node's identity before any ACP
  // byte crosses. The harness starts lazily on the first ACP message so a
  // rejected or mismatched client never spawns a process or writes a file.
  jsonLine(socket, { type: "qenbet.ready", nodeId: config.nodeId, hostname: hostname() });
  socket.setEncoding("utf8");
  let child = null;
  const stopChild = () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  const startChild = (initial) => {
    // A shutdown may land after the ready frame but before the first ACP byte.
    // Never spawn a harness into a dying node.
    if (shuttingDown) {
      socket.destroy();
      return;
    }
    child = spawn(process.execPath, [config.fromRoot(agent.command)], {
      cwd: workspace,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        QENBET_NODE_ID: config.nodeId,
        QENBET_AGENT_TITLE: agent.title,
        QENBET_WORKSPACE: workspace,
        QENBET_STATE_ROOT: stateRoot,
      },
    });
    child.stdin.on("error", () => {});
    children.add(child);
    child.once("error", (error) => {
      process.stderr.write(`[${config.nodeId}/${agent.agentId}] harness failed to start: ${error.message}\n`);
      jsonLine(socket, { type: "qenbet.error", message: `Harness failed to start (${error.code ?? "error"}).` });
      socket.end();
    });
    child.stdout.pipe(socket);
    child.stderr.on("data", (data) => {
      process.stderr.write(`[${config.nodeId}/${agent.agentId}] ${data.toString("utf8")}`);
    });
    if (initial) child.stdin.write(initial);
    socket.pipe(child.stdin);
    socket.once("close", stopChild);
    socket.once("error", stopChild);
    child.once("close", () => {
      children.delete(child);
      socket.end();
    });
  };
  socket.on("data", (chunk) => {
    socket.removeAllListeners("data");
    if (shuttingDown) {
      socket.destroy();
      return;
    }
    startChild(chunk);
  });
}

function writeLine(socket, value) {
  return new Promise((resolve) => {
    socket.write(`${JSON.stringify(value)}\n`, () => resolve());
  });
}

function safeControlError(error) {
  if (error?.status) return { code: error.code ?? "CONTROL_FAILED", message: error.message };
  return { code: error?.code ?? "CONTROL_FAILED", message: `Control request failed (${error?.code ?? "error"}).` };
}

async function serveControl(socket, handshake, rest) {
  if (shuttingDown) {
    socket.destroy();
    return;
  }
  if (config.control === false) {
    jsonLine(socket, { type: "qenbet.error", message: "Control plane disabled" });
    socket.end();
    return;
  }
  if (!tokensEqual(handshake.token, token)) {
    jsonLine(socket, { type: "qenbet.error", message: "Unknown agent or invalid credential" });
    socket.end();
    return;
  }
  let resolved;
  try {
    resolved = await resolveAgent(handshake.agentId);
  } catch (error) {
    process.stderr.write(`[${config.nodeId}] agent lookup failed: ${error.message}\n`);
    resolved = { agent: null, reason: "unknown" };
  }
  if (!resolved.agent) {
    const message = resolved.reason === "source"
      ? `Agent source is unavailable: ${resolved.detail}.`
      : resolved.reason === "removed"
        ? "This agent registration was removed on the node."
        : "Unknown agent or invalid credential";
    jsonLine(socket, { type: "qenbet.error", message });
    socket.end();
    return;
  }
  const agent = resolved.agent;
  // The control plane must never start a harness; it only touches the agent
  // workspace, its state root, and the outbox.
  let paths;
  try {
    paths = await ensureAgentDirs(agent.agentId);
  } catch (error) {
    jsonLine(socket, { type: "qenbet.error", message: `Agent workspace rejected: ${error.message}` });
    socket.end();
    return;
  }
  const { workspace, stateRoot } = paths;
  jsonLine(socket, {
    type: "qenbet.control.ready",
    version: 1,
    nodeId: config.nodeId,
    features: controlFeatures,
  });
  socket.setEncoding("utf8");
  let buffer = rest ?? "";

  const handle = async (message) => {
    if (message?.type !== "qenbet.control.request" || message.id === undefined) return;
    const id = message.id;
    const reply = (result) => writeLine(socket, { type: "qenbet.control.result", id, result });
    const fail = (error) => writeLine(socket, { type: "qenbet.control.result", id, error: safeControlError(error) });
    try {
      if (message.method === "qenbet/node/describe") {
        await reply({ nodeId: config.nodeId, hostname: hostname(), agentId: agent.agentId, workspace });
        return;
      }
      if (message.method === "qenbet/agents/list") {
        if (!registration) {
          throw Object.assign(new Error("Agent registration is not enabled on this node."), { code: "REGISTRATION_DISABLED", status: 403 });
        }
        await reply(await registration.list());
        return;
      }
      if (message.method === "qenbet/agents/register") {
        if (!registration) {
          throw Object.assign(new Error("Agent registration is not enabled on this node."), { code: "REGISTRATION_DISABLED", status: 403 });
        }
        const params = message.params ?? {};
        const result = await registration.register({
          agentId: params.agentId,
          title: params.title,
          sourceAgentId: params.sourceAgentId,
        });
        await reply(result);
        return;
      }
      if (message.method === "qenbet/agents/unregister") {
        if (!registration) {
          throw Object.assign(new Error("Agent registration is not enabled on this node."), { code: "REGISTRATION_DISABLED", status: 403 });
        }
        const agentId = message.params?.agentId;
        if (typeof agentId === "string" && agents.has(agentId)) {
          throw Object.assign(new Error("A static agent is built into the node config and cannot be unregistered."), { code: "AGENT_STATIC", status: 409 });
        }
        if (typeof agentId === "string" && (activeAgents.get(agentId) ?? 0) > 0) {
          throw Object.assign(new Error("This agent has an active connection on this node; stop it before unregistering."), { code: "AGENT_BUSY", status: 409 });
        }
        await reply(await registration.unregister(agentId));
        return;
      }
      if (message.method === "qenbet/generated/prepare") {
        await prepareNodeOutbox({ workspace, stateRoot, executionId: String(message.params?.executionId ?? "") });
        await reply({ supported: true, warnings: [] });
        return;
      }
      if (message.method === "qenbet/generated/pull") {
        const inspected = await inspectNodeOutbox({ workspace });
        const files = inspected.candidates;
        await writeLine(socket, { type: "qenbet.pull.start", fileCount: files.length });
        for (const warning of inspected.warnings) {
          await writeLine(socket, { type: "qenbet.pull.warning", rel: warning.path, reason: warning.reason });
        }
        let index = 0;
        for (const file of files) {
          await streamNodeSource({ file, index, write: (message) => writeLine(socket, message) });
          index += 1;
        }
        await writeLine(socket, { type: "qenbet.pull.done" });
        await reply({ supported: true, warnings: inspected.warnings.map((warning) => ({ rel: warning.path, reason: warning.reason })), manifest: Boolean(inspected.manifestPath) });
        return;
      }
      if (message.method === "qenbet/generated/cleanup") {
        const warnings = await cleanupNodeOutbox({
          workspace,
          delivered: Array.isArray(message.params?.delivered) ? message.params.delivered : [],
          manifest: message.params?.manifest === true,
        });
        await reply({ supported: true, warnings });
        return;
      }
      await fail(Object.assign(new Error("Unsupported control method."), { code: "METHOD_NOT_FOUND" }));
    } catch (error) {
      await fail(error);
    }
  };

  const consume = async () => {
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      if (line.length > MAX_CONTROL_FRAME) {
        socket.destroy();
        return;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      await handle(message);
      if (socket.destroyed) return;
    }
  };
  let processing = Promise.resolve();
  const schedule = () => {
    processing = processing.then(consume).catch(() => socket.destroy());
    return processing;
  };
  socket.on("data", (chunk) => {
    if (shuttingDown) {
      socket.destroy();
      return;
    }
    buffer += chunk;
    schedule();
  });
  await schedule();
  socket.on("error", () => {});
}

async function accept(socket) {
  const parsed = await readHandshake(socket);
  if (!parsed) {
    jsonLine(socket, { type: "qenbet.error", message: "Invalid connector handshake" });
    socket.end();
    return;
  }
  const { handshake, rest } = parsed;
  if (handshake.type === "qenbet.control" && handshake.version === 1) {
    await serveControl(socket, handshake, rest);
    return;
  }
  if (handshake.type !== "qenbet.connect" || handshake.version !== 2) {
    jsonLine(socket, { type: "qenbet.error", message: "Invalid connector handshake" });
    socket.end();
    return;
  }
  await serveAcp(socket, handshake);
}

const server = net.createServer((socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  accept(socket).catch((error) => {
    process.stderr.write(`Qenbet node error: ${error.message}\n`);
    socket.destroy();
  });
});
server.listen(config.listenPort, config.listenHost, () => {
  const address = server.address();
  const boundHost = typeof address === "object" && address ? address.address : config.listenHost;
  // Defense in depth: the config validator already parses wildcard spellings,
  // but a hostname that resolves to 0.0.0.0/:: is only visible after bind.
  if (config.allowWildcardBind !== true && isUnspecifiedBindHost(boundHost)) {
    process.stderr.write(`Qenbet node refused a wildcard bind on ${boundHost}; set allowWildcardBind: true to permit it.\n`);
    server.close(() => process.exit(1));
    return;
  }
  process.stdout.write(`${JSON.stringify({
    type: "qenbet.listening",
    nodeId: config.nodeId,
    host: config.listenHost,
    port: typeof address === "object" && address ? address.port : config.listenPort,
  })}\n`);
});

// Shutdown is bounded and covers every way a peer can keep the node alive:
// idle accepted sockets are destroyed, late ACP frames cannot spawn a harness,
// and a child that ignores SIGTERM is escalated to SIGKILL before exit.
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  if (server.listening) server.close();
  for (const socket of sockets) socket.destroy();
  const live = [...children].filter((child) => child.exitCode === null && child.signalCode === null);
  const exited = Promise.all(live.map((child) => new Promise((resolveExit) => child.once("exit", resolveExit))));
  let forced = false;
  const escalate = setTimeout(() => {
    forced = true;
    for (const child of live) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, SHUTDOWN_GRACE_MS);
  // Last-resort deadline: an unkillable/wedged child must not hold the node.
  const deadline = setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS + SHUTDOWN_FORCE_WAIT_MS);
  for (const child of live) child.kill("SIGTERM");
  exited.then(() => {
    clearTimeout(escalate);
    clearTimeout(deadline);
    process.exit(forced ? 1 : 0);
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, shutdown);
}
