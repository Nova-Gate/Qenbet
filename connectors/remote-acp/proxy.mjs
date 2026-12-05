import net from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readConfig, readToken, jsonLine, normalizeAgentEndpoints } from "./lib.mjs";

const MAX_CONTROL_FRAME = 256 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 4;
const MAX_CHUNK_BYTES = 64 * 1024;
const PULL_IDLE_MS = Number(process.env.QENBET_PULL_IDLE_MS ?? 15_000);
const PULL_TOTAL_MS = Number(process.env.QENBET_PULL_TOTAL_MS ?? 120_000);
const CONTROL_TIMEOUTS = {
  prepare: 10_000,
  pull: 150_000,
  cleanup: 10_000,
  "qenbet/agents/list": 15_000,
  "qenbet/agents/register": 15_000,
  "qenbet/agents/unregister": 15_000,
};
const REGISTRATION_METHODS = new Set(["qenbet/agents/list", "qenbet/agents/register", "qenbet/agents/unregister"]);
const MEDIA_TYPES = new Set(["text/plain", "text/markdown", "text/csv", "application/json", "application/pdf", "image/png", "image/jpeg"]);

const args = process.argv.slice(2);
const configIndex = args.indexOf("--config");
const expectIndex = args.indexOf("--expect-node");
if (configIndex < 0 || !args[configIndex + 1]) {
  throw new Error("Usage: proxy.mjs --config <agent-config.json> --expect-node <nodeId>");
}
if (expectIndex < 0 || !args[expectIndex + 1]) {
  throw new Error("Usage: proxy.mjs --config <agent-config.json> --expect-node <nodeId>");
}
const expectedNode = args[expectIndex + 1];
if (!expectedNode || expectedNode.length > 60 || /[\u0000-\u001F\u007F]/.test(expectedNode)) {
  throw new Error("The expected node ID is invalid.");
}
const config = await readConfig(args[configIndex + 1]);
let endpoints;
try {
  endpoints = normalizeAgentEndpoints(config);
} catch (error) {
  // Print only the message: a stack trace would carry a Hub-side filesystem
  // path into the execution error. Field labels are enough to fix the file.
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
const token = await readToken(config.fromRoot(config.tokenFile));

const MAX_HANDSHAKE_BYTES = 16 * 1024;
const HANDSHAKE_TIMEOUT_MS = (() => {
  const configured = Number(process.env.QENBET_ENDPOINT_TIMEOUT_MS ?? 5_000);
  return Number.isFinite(configured) && configured >= 50 ? configured : 5_000;
})();

// The ACP channel selects exactly one endpoint. The control channel awaits the
// same promise instead of re-reading the config, so a failover can never split
// the two channels across different paths.
let selectedEndpoint = null;
let resolveSelection;
let rejectSelection;
const selection = new Promise((resolvePromise, rejectPromise) => {
  resolveSelection = resolvePromise;
  rejectSelection = rejectPromise;
});
selection.catch(() => {});

const singleLine = (value) => String(value ?? "").replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, 300) || "unknown error";

function failNow(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

// One connection attempt. It resolves only after the node's ready frame; the
// socket stays paused so no ACP byte is delivered before the caller has
// verified the node identity and attached the session.
function attemptHandshake(endpoint) {
  return new Promise((resolveAttempt, rejectAttempt) => {
    let socket;
    try {
      socket = net.createConnection({ host: endpoint.host, port: endpoint.port });
    } catch (error) {
      rejectAttempt(error);
      return;
    }
    let buffer = "";
    let settled = false;
    let timer;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) {
        socket.on("error", () => {});
        socket.destroy();
        rejectAttempt(error);
        return;
      }
      socket.pause();
      socket.off("data", onData);
      resolveAttempt(value);
    };
    timer = setTimeout(() => {
      finish(Object.assign(new Error(`no handshake response within ${HANDSHAKE_TIMEOUT_MS} ms`), { code: "ETIMEDOUT" }));
    }, HANDSHAKE_TIMEOUT_MS);
    timer.unref?.();
    const onData = (chunk) => {
      if (settled) return;
      buffer += chunk.toString("utf8");
      const index = buffer.indexOf("\n");
      if (index < 0) {
        if (buffer.length > MAX_HANDSHAKE_BYTES) finish(new Error("Qenbet node returned an oversized handshake."));
        return;
      }
      let ready;
      try {
        ready = JSON.parse(buffer.slice(0, index));
      } catch {
        finish(new Error("Qenbet node returned an invalid handshake."));
        return;
      }
      finish(null, { socket, ready, rest: buffer.slice(index + 1) });
    };
    socket.on("data", onData);
    socket.on("error", (error) => finish(error));
    socket.on("close", () => finish(new Error("the connection closed before the handshake completed")));
    socket.once("connect", () => {
      jsonLine(socket, {
        type: "qenbet.connect",
        version: 2,
        agentId: config.agentId,
        token,
      });
    });
  });
}

async function selectEndpoint() {
  const failures = [];
  for (const endpoint of endpoints) {
    const target = `${endpoint.host}:${endpoint.port}`;
    let attempt;
    try {
      attempt = await attemptHandshake(endpoint);
    } catch (error) {
      failures.push(`${target}: ${singleLine(error.message)}`);
      continue;
    }
    const { socket, ready, rest } = attempt;
    if (ready?.type === "qenbet.error") {
      socket.destroy();
      failures.push(`${target}: Qenbet connection refused: ${singleLine(ready.message ?? "unknown error")}`);
      continue;
    }
    if (ready?.type !== "qenbet.ready") {
      socket.destroy();
      failures.push(`${target}: Qenbet node returned an invalid handshake.`);
      continue;
    }
    // A live node that answers with another identity is not a "path down"
    // condition: it is an identity failure. Abort instead of dialing the next
    // endpoint so a misdirected or rogue listener can never be skipped past
    // silently.
    if (ready.nodeId !== expectedNode) {
      socket.destroy();
      rejectSelection(new Error("The node identity did not match."));
      failNow(`Qenbet node identity mismatch at ${target}: expected node "${expectedNode}", but the node reported "${typeof ready.nodeId === "string" && ready.nodeId ? ready.nodeId : "none"}". No fallback is allowed.`);
    }
    selectedEndpoint = endpoint;
    resolveSelection(endpoint);
    return { socket, ready, rest, endpoint };
  }
  const message = [
    `Qenbet could not connect to node "${expectedNode}" for agent "${config.agentId}" on any configured endpoint:`,
    ...failures.map((failure) => `- ${failure}`),
    "No local or different-node fallback is used.",
  ].join("\n");
  rejectSelection(new Error(message));
  failNow(message);
}

function startSession({ socket, ready, rest, endpoint }) {
  // A node may close immediately after its ready frame. The handshake promise
  // resumes on a microtask, so a close can land before the session listeners
  // below are attached; refuse a dead socket instead of piping into it.
  if (socket.destroyed) {
    failNow(`Qenbet endpoint ${endpoint.host}:${endpoint.port} closed the connection before the session started. No fallback is allowed.`);
  }
  process.stderr.write(`Qenbet connected: agent=${config.agentId} node=${ready.nodeId} host=${ready.hostname} endpoint=${endpoint.host}:${endpoint.port}\n`);
  if (rest) process.stdout.write(rest);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.on("error", (error) => {
    process.stderr.write(`Qenbet proxy error: ${error.message}\n`);
    process.exitCode = 1;
  });
  socket.on("close", () => {
    process.stdin.destroy();
    if (sideband) sideband.destroy();
    if (controlSocket) controlSocket.destroy();
  });
  process.stdin.on("error", () => socket.destroy());
}

// ---------------------------------------------------------------------------
// Sideband control channel (fd 3). Absent when an older launcher spawns only
// the three ACP stdio fds; in that case control requests are simply unused.
// ---------------------------------------------------------------------------
let sideband = null;
try {
  sideband = new net.Socket({ fd: 3, readable: true, writable: true });
} catch {
  sideband = null;
}

let sidebandBuffer = "";
let controlSocket = null;
let controlBuffer = "";
let controlUnsupported = false;
let controlConnecting = null;
let controlFeatures = new Set();
let controlError = null;
let controlSeq = 1;
const controlPending = new Map();
let pullHandler = null;

function controlReply(id, payload) {
  if (!sideband?.writable) return;
  sideband.write(`${JSON.stringify({ id, ...payload })}\n`);
}

function controlFailure(error) {
  return {
    error: {
      code: typeof error?.code === "string" ? error.code : "CONTROL_FAILED",
      message: error?.message ?? "Control request failed.",
    },
  };
}

function closeControl() {
  if (controlSocket) controlSocket.destroy();
  controlSocket = null;
  controlBuffer = "";
  for (const entry of controlPending.values()) {
    clearTimeout(entry.timer);
    entry.reject(new Error("The control connection closed."));
  }
  controlPending.clear();
  pullHandler = null;
}

async function openControl() {
  if (controlSocket) return controlSocket;
  if (controlUnsupported) return null;
  if (controlConnecting) return controlConnecting;
  // Never dial a guessed endpoint: the control channel belongs to whichever
  // endpoint completed the ACP handshake. A control request that races the
  // selection waits for it instead of opening a second path.
  const endpoint = selectedEndpoint ?? await selection;
  controlConnecting = new Promise((resolveOpen) => {
    const connection = net.createConnection({ host: endpoint.host, port: endpoint.port });
    let buffer = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      controlConnecting = null;
      resolveOpen(value);
    };
    const timer = setTimeout(() => {
      connection.destroy();
      finish(null);
    }, 5_000);
    connection.setEncoding("utf8");
    const onHandshakeData = (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          connection.destroy();
          finish(null);
          return;
        }
        if (!settled) {
          if (message.type === "qenbet.control.ready") {
            if (message.nodeId !== expectedNode) {
              controlError = Object.assign(new Error(`Qenbet node identity mismatch on the control channel: expected "${expectedNode}", node reported "${typeof message.nodeId === "string" && message.nodeId ? message.nodeId : "none"}".`), { code: "NODE_IDENTITY_MISMATCH" });
              connection.destroy();
              finish(null);
              return;
            }
            const features = Array.isArray(message.features) ? message.features.filter((feature) => typeof feature === "string") : [];
            if (
              !features.includes("generated-files/1")
              && !features.includes("node-identity/1")
              && !features.includes("agent-registration/1")
            ) {
              connection.destroy();
              finish(null);
              return;
            }
            controlFeatures = new Set(features);
            connection.off("data", onHandshakeData);
            controlSocket = connection;
            connection.on("data", (next) => consumeControl(next));
            connection.on("error", () => closeControl());
            connection.on("close", () => closeControl());
            finish(connection);
            return;
          }
          connection.destroy();
          finish(null);
          return;
        }
        handleControlLine(message);
      }
    };
    connection.once("connect", () => {
      jsonLine(connection, { type: "qenbet.control", version: 1, agentId: config.agentId, token });
    });
    connection.on("data", onHandshakeData);
    connection.once("error", () => finish(null));
    connection.once("close", () => {
      if (!settled) finish(null);
    });
  });
  const opened = await controlConnecting;
  if (!opened) controlUnsupported = true;
  return opened;
}

function handleControlLine(message) {
  if (message.type === "qenbet.pull.warning") {
    pullHandler?.warning?.(message);
    return;
  }
  if (message.type?.startsWith("qenbet.pull.")) {
    pullHandler?.event?.(message);
    return;
  }
  if (message.type !== "qenbet.control.result" || message.id === undefined) return;
  const entry = controlPending.get(message.id);
  if (!entry) return;
  controlPending.delete(message.id);
  clearTimeout(entry.timer);
  if (message.error) {
    const error = new Error(message.error.message ?? "Control request failed.");
    error.code = typeof message.error.code === "string" ? message.error.code : "CONTROL_FAILED";
    entry.reject(error);
  } else entry.resolve(message.result ?? {});
}

function consumeControl(chunk) {
  controlBuffer += chunk;
  if (controlBuffer.length > MAX_CONTROL_FRAME && !controlBuffer.includes("\n")) {
    controlUnsupported = true;
    closeControl();
    return;
  }
  for (let index = controlBuffer.indexOf("\n"); index >= 0; index = controlBuffer.indexOf("\n")) {
    const line = controlBuffer.slice(0, index);
    controlBuffer = controlBuffer.slice(index + 1);
    if (!line.trim()) continue;
    if (line.length > MAX_CONTROL_FRAME) {
      closeControl();
      controlUnsupported = true;
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      closeControl();
      controlUnsupported = true;
      return;
    }
    handleControlLine(message);
  }
}

async function controlRequest(method, params, onEvent = null) {
  const connection = await openControl();
  if (!connection) {
    if (controlError) throw controlError;
    return { supported: false };
  }
  const id = controlSeq++;
  return new Promise((resolveRequest, rejectRequest) => {
    const timer = setTimeout(() => {
      controlPending.delete(id);
      closeControl();
      rejectRequest(new Error(`${method} timed out.`));
    }, CONTROL_TIMEOUTS[method] ?? 150_000);
    controlPending.set(id, { resolve: resolveRequest, reject: rejectRequest, timer });
    pullHandler = onEvent ? { event: onEvent, warning: onEvent } : null;
    try {
      jsonLine(connection, { type: "qenbet.control.request", id, method, params });
    } catch (error) {
      clearTimeout(timer);
      controlPending.delete(id);
      rejectRequest(error);
    }
  });
}

function filesystemFailure(action, error) {
  const code = typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "error";
  return Object.assign(new Error(`${action} (${code}).`), { code });
}

function relParts(rel) {
  if (typeof rel !== "string" || !rel || rel.includes("\u0000")) return null;
  const segments = rel.split("/");
  if (segments.length > 4) return null;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".")) return null;
  }
  return segments;
}

async function pullFiles(params, executionId) {
  const incomingDir = params?.incomingDir;
  if (typeof incomingDir !== "string" || !resolve(incomingDir)) throw new Error("The pull destination is invalid.");
  try {
    await mkdir(incomingDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw filesystemFailure("The incoming directory could not be created", error);
  }
  const state = { files: [], warnings: [], current: null, total: 0, fileCount: null, nextIndex: 0, aborted: 0, abortedIndexes: new Set(), error: null };
  let idleTimer = null;
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      state.error = state.error ?? new Error("The pull stream went idle.");
      closeControl();
    }, PULL_IDLE_MS);
    idleTimer.unref?.();
  };
  const cleanup = async () => {
    clearTimeout(idleTimer);
    for (const file of state.files) await rm(join(incomingDir, file.tempId), { force: true }).catch(() => {});
    if (state.current) await rm(join(incomingDir, state.current.tempId), { force: true }).catch(() => {});
  };
  const onEvent = (message) => {
    try {
      resetIdle();
      switch (message.type) {
        case "qenbet.pull.start": {
          if (state.fileCount !== null) throw new Error("Duplicate pull start.");
          const count = Number(message.fileCount ?? 0);
          if (!Number.isInteger(count) || count < 0 || count > MAX_FILES) throw new Error("The pull file count is invalid.");
          state.fileCount = count;
          break;
        }
        case "qenbet.pull.file": {
          if (state.current) throw new Error("A pull file is already open.");
          if (!Number.isInteger(message.index) || message.index !== state.nextIndex) throw new Error("The pull file index is invalid.");
          if (state.files.length + state.aborted >= MAX_FILES) throw new Error("The pull exceeded 4 files.");
          if (!relParts(message.rel) || typeof message.name !== "string" || typeof message.mediaType !== "string" || !MEDIA_TYPES.has(message.mediaType)) {
            throw new Error("The pull file metadata is invalid.");
          }
          const size = Number(message.size);
          if (!Number.isInteger(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error("The pull file size is invalid.");
          if (state.total + size > MAX_TOTAL_BYTES) throw new Error("The pull total size is invalid.");
          state.current = {
            tempId: randomUUID(),
            rel: message.rel,
            name: message.name,
            mediaType: message.mediaType,
            declaredSize: size,
            chunks: [],
            seq: 0,
            bytes: 0,
            hash: createHash("sha256"),
          };
          state.nextIndex += 1;
          break;
        }
        case "qenbet.pull.chunk": {
          const current = state.current;
          if (!current) throw new Error("A pull chunk arrived without a file.");
          if (!Number.isInteger(message.seq) || message.seq !== current.seq) throw new Error("The pull chunk sequence is invalid.");
          if (typeof message.data !== "string") throw new Error("The pull chunk is invalid.");
          const chunk = Buffer.from(message.data, "base64");
          if (chunk.length > MAX_CHUNK_BYTES) throw new Error("The pull chunk is too large.");
          current.seq += 1;
          current.bytes += chunk.length;
          if (current.bytes > MAX_FILE_BYTES || state.total + current.bytes > MAX_TOTAL_BYTES) throw new Error("The pull stream exceeded its size limit.");
          current.hash.update(chunk);
          current.chunks.push(chunk);
          break;
        }
        case "qenbet.pull.file.end": {
          const current = state.current;
          if (!current) throw new Error("A pull file ended without being opened.");
          if (current.bytes !== current.declaredSize) throw new Error("The pull file size did not match its declaration.");
          const sha256 = current.hash.digest("hex");
          if (typeof message.sha256 !== "string" || message.sha256.toLowerCase() !== sha256) throw new Error("The pull file hash did not match.");
          if (Number(message.size) !== current.bytes) throw new Error("The pull file end size did not match.");
          state.files.push({
            tempId: current.tempId,
            rel: current.rel,
            name: current.name,
            mediaType: current.mediaType,
            size: current.bytes,
            sha256,
            chunks: current.chunks,
          });
          state.total += current.bytes;
          state.current = null;
          break;
        }
        case "qenbet.pull.file.abort": {
          const current = state.current;
          const index = message.index === undefined && current ? state.nextIndex - 1 : message.index;
          if (!Number.isInteger(index)) break;
          let matched = false;
          if (current) {
            // The node opened this file; only its own index may close it.
            if (index === state.nextIndex - 1) {
              state.current = null;
              matched = true;
            }
          } else if (index === state.nextIndex) {
            // The node failed before the header, so no file was opened. Consume
            // the attempted index just like a header would have.
            state.nextIndex = Math.max(state.nextIndex, index + 1);
            matched = true;
          }
          // A stray or duplicate abort must not inflate the done-count check.
          if (!matched || state.abortedIndexes.has(index)) break;
          state.abortedIndexes.add(index);
          state.aborted += 1;
          if (message.rel || message.reason) {
            state.warnings.push({ rel: typeof message.rel === "string" ? message.rel.slice(0, 120) : "", reason: typeof message.reason === "string" ? message.reason.slice(0, 200) : "read failed" });
          }
          break;
        }
        case "qenbet.pull.warning":
          state.warnings.push({ rel: typeof message.rel === "string" ? message.rel.slice(0, 120) : "", reason: typeof message.reason === "string" ? message.reason.slice(0, 200) : "rejected" });
          break;
        case "qenbet.pull.done":
          if (state.current) throw new Error("The pull finished with an open file.");
          if (state.fileCount !== null && state.files.length + state.aborted !== state.fileCount) throw new Error("The pull file count did not match.");
          break;
        default:
          throw new Error("The pull stream contained an unknown event.");
      }
    } catch (error) {
      state.error = error;
      closeControl();
    }
  };
  let totalTimer;
  try {
    resetIdle();
    totalTimer = setTimeout(() => {
      state.error = state.error ?? new Error("The pull exceeded its total time limit.");
      closeControl();
    }, PULL_TOTAL_MS);
    totalTimer.unref?.();
    const result = await controlRequest("qenbet/generated/pull", { executionId }, onEvent);
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
    if (state.error) throw state.error;
    if (result.supported === false) {
      await cleanup();
      return { supported: false };
    }
    // Persist only after the stream has been fully verified.
    try {
      for (const file of state.files) {
        await writeFile(join(incomingDir, file.tempId), Buffer.concat(file.chunks), { mode: 0o600, flag: "wx" });
      }
    } catch (error) {
      throw filesystemFailure("The pulled file could not be stored", error);
    }
    return {
      supported: true,
      files: state.files.map(({ chunks, ...file }) => file),
      warnings: state.warnings,
      manifest: result.manifest === true,
    };
  } catch (error) {
    clearTimeout(totalTimer);
    clearTimeout(idleTimer);
    await cleanup();
    throw state.error ?? error;
  }
}

async function describeNode() {
  const connection = await openControl();
  if (!connection) {
    throw controlError ?? Object.assign(
      new Error("The node does not expose a control channel; workspace negotiation is unavailable."),
      { code: "CAPABILITY_UNAVAILABLE" },
    );
  }
  if (!controlFeatures.has("node-identity/1")) {
    throw Object.assign(
      new Error("The node does not support qenbet/node/describe (node-identity/1); no fallback workspace is used."),
      { code: "CAPABILITY_UNAVAILABLE" },
    );
  }
  const result = await controlRequest("qenbet/node/describe", {});
  if (!result || typeof result !== "object" || result.nodeId !== expectedNode || result.agentId !== config.agentId || typeof result.workspace !== "string") {
    throw Object.assign(new Error("The node returned an invalid describe result."), { code: "DESCRIBE_INVALID" });
  }
  return result;
}

async function handleSideband(message) {
  const { id, method, params = {} } = message;
  // Establish the authenticated control channel before consulting its feature
  // list; otherwise every generated-file request would report "unsupported"
  // against a node that simply has not been connected yet.
  await openControl();
  if (method === "qenbet/node/describe") {
    try {
      controlReply(id, { result: await describeNode() });
    } catch (error) {
      controlReply(id, controlFailure(error));
    }
    return;
  }
  // Self-service registration is feature-gated. An older node must receive no
  // unknown method at all: the proxy answers with a string-coded unsupported
  // error locally and writes nothing on the node.
  if (REGISTRATION_METHODS.has(method)) {
    if (controlError) {
      controlReply(id, controlFailure(controlError));
      return;
    }
    if (controlUnsupported || !controlFeatures.has("agent-registration/1")) {
      controlReply(id, {
        error: {
          code: "NODE_FEATURE_UNSUPPORTED",
          message: `The node does not support agent registration (agent-registration/1); ${method} was not sent.`,
        },
      });
      return;
    }
    try {
      const result = await controlRequest(method, params);
      controlReply(id, { result });
    } catch (error) {
      controlReply(id, controlFailure(error));
    }
    return;
  }
  const generatedUnsupported = () => controlUnsupported || !controlFeatures.has("generated-files/1");
  if (method === "qenbet/generated/prepare") {
    if (controlError) {
      controlReply(id, controlFailure(controlError));
      return;
    }
    if (generatedUnsupported()) {
      controlReply(id, { result: { supported: false } });
      return;
    }
    try {
      const result = await controlRequest("qenbet/generated/prepare", { executionId: params.executionId });
      controlReply(id, { result: result.supported === false ? { supported: false } : { supported: true, warnings: result.warnings ?? [] } });
    } catch (error) {
      controlReply(id, controlFailure(error));
    }
    return;
  }
  if (method === "qenbet/generated/pull") {
    if (controlError) {
      controlReply(id, controlFailure(controlError));
      return;
    }
    if (generatedUnsupported()) {
      controlReply(id, { result: { supported: false } });
      return;
    }
    try {
      const result = await pullFiles(params, params.executionId);
      controlReply(id, { result });
    } catch (error) {
      controlReply(id, controlFailure(error));
    }
    return;
  }
  if (method === "qenbet/generated/cleanup") {
    if (controlError) {
      controlReply(id, controlFailure(controlError));
      return;
    }
    if (generatedUnsupported()) {
      controlReply(id, { result: { supported: false } });
      return;
    }
    try {
      const result = await controlRequest("qenbet/generated/cleanup", {
        executionId: params.executionId,
        delivered: Array.isArray(params.delivered) ? params.delivered.filter((rel) => relParts(rel)) : [],
        manifest: params.manifest === true,
      });
      controlReply(id, { result: result.supported === false ? { supported: false } : { supported: true, warnings: result.warnings ?? [] } });
      closeControl();
    } catch (error) {
      controlReply(id, controlFailure(error));
    }
    return;
  }
  controlReply(id, { error: { code: -32601, message: "Unsupported control method." } });
}

if (sideband) {
  sideband.setEncoding("utf8");
  sideband.on("data", (chunk) => {
    sidebandBuffer += chunk;
    // Mirror the node-side guard: never buffer an unterminated frame past the
    // cap. Close the channel so a pending Hub request rejects instead of
    // waiting for its timeout.
    if (sidebandBuffer.length > MAX_CONTROL_FRAME && !sidebandBuffer.includes("\n")) {
      sidebandBuffer = "";
      closeControl();
      sideband.destroy();
      return;
    }
    for (let index = sidebandBuffer.indexOf("\n"); index >= 0; index = sidebandBuffer.indexOf("\n")) {
      const line = sidebandBuffer.slice(0, index);
      sidebandBuffer = sidebandBuffer.slice(index + 1);
      if (!line.trim()) continue;
      if (line.length > MAX_CONTROL_FRAME) {
        sidebandBuffer = "";
        closeControl();
        sideband.destroy();
        return;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id === undefined || typeof message.method !== "string") continue;
      handleSideband(message).catch(() => {});
    }
  });
  sideband.on("error", () => {});
}

// Exactly one endpoint carries this proxy. Selection runs after the sideband
// is ready and completes before any ACP byte is forwarded; a total failure
// exits here with one actionable error instead of leaving the Hub waiting.
startSession(await selectEndpoint());
