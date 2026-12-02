import net from "node:net";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import { readConfig, readToken, tokensEqual, jsonLine } from "./lib.mjs";
import { cleanupNodeOutbox, ensureNodeDirs, inspectNodeOutbox, openNodeSource, prepareNodeOutbox } from "./outbox.mjs";

const MAX_CONTROL_FRAME = 256 * 1024;
const CHUNK = 64 * 1024;

const args = process.argv.slice(2);
const configIndex = args.indexOf("--config");
if (configIndex < 0 || !args[configIndex + 1]) {
  throw new Error("Usage: node-server.mjs --config <node-config.json>");
}
const config = await readConfig(args[configIndex + 1]);
const token = await readToken(config.fromRoot(config.tokenFile));
const agents = new Map(config.agents.map((agent) => [agent.agentId, agent]));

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

function agentPaths(agentId) {
  return {
    workspace: join(config.fromRoot(config.workspaceRoot), agentId),
    stateRoot: join(config.fromRoot(config.stateRoot), agentId),
  };
}

async function serveAcp(socket, handshake) {
  const agent = agents.get(handshake.agentId);
  if (!agent || !tokensEqual(handshake.token, token)) {
    jsonLine(socket, { type: "qenbet.error", message: "Unknown agent or invalid credential" });
    socket.end();
    return;
  }
  const { workspace, stateRoot } = agentPaths(agent.agentId);
  await ensureNodeDirs(workspace, stateRoot);
  const child = spawn(process.execPath, [config.fromRoot(agent.command)], {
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
  jsonLine(socket, { type: "qenbet.ready", nodeId: config.nodeId, hostname: hostname() });
  socket.removeAllListeners("data");
  socket.pipe(child.stdin);
  child.stdout.pipe(socket);
  child.stderr.on("data", (data) => {
    process.stderr.write(`[${config.nodeId}/${agent.agentId}] ${data.toString("utf8")}`);
  });
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  socket.once("close", stop);
  socket.once("error", stop);
  child.once("close", () => socket.end());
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
  if (config.control === false) {
    jsonLine(socket, { type: "qenbet.error", message: "Control plane disabled" });
    socket.end();
    return;
  }
  const agent = agents.get(handshake.agentId);
  if (!agent || !tokensEqual(handshake.token, token)) {
    jsonLine(socket, { type: "qenbet.error", message: "Unknown agent or invalid credential" });
    socket.end();
    return;
  }
  // The control plane must never start a harness; it only touches the outbox.
  const { workspace, stateRoot } = agentPaths(agent.agentId);
  await ensureNodeDirs(workspace, stateRoot);
  jsonLine(socket, { type: "qenbet.control.ready", version: 1, nodeId: config.nodeId, features: ["generated-files/1"] });
  socket.setEncoding("utf8");
  let buffer = rest ?? "";

  const handle = async (message) => {
    if (message?.type !== "qenbet.control.request" || message.id === undefined) return;
    const id = message.id;
    const reply = (result) => writeLine(socket, { type: "qenbet.control.result", id, result });
    const fail = (error) => writeLine(socket, { type: "qenbet.control.result", id, error: safeControlError(error) });
    try {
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
          let handleSource;
          let opened = false;
          try {
            handleSource = await openNodeSource(file);
            await writeLine(socket, {
              type: "qenbet.pull.file",
              index,
              rel: file.rel,
              name: file.name,
              mediaType: file.mediaType,
              size: file.size,
            });
            opened = true;
            const hash = createHash("sha256");
            let offset = 0;
            let seq = 0;
            let final = false;
            while (offset < file.size || (file.size === 0 && seq === 0)) {
              const buffer = Buffer.alloc(Math.min(CHUNK, Math.max(file.size - offset, 0)));
              const { bytesRead } = await handleSource.read(buffer, 0, buffer.length, offset);
              if (!bytesRead) break;
              const chunk = buffer.subarray(0, bytesRead);
              hash.update(chunk);
              offset += bytesRead;
              final = offset >= file.size;
              await writeLine(socket, { type: "qenbet.pull.chunk", index, seq, data: chunk.toString("base64"), final });
              seq += 1;
            }
            await writeLine(socket, { type: "qenbet.pull.file.end", index, sha256: hash.digest("hex"), size: offset });
          } catch (error) {
            const reason = `read failed (${error.code ?? "error"})`;
            if (opened) await writeLine(socket, { type: "qenbet.pull.file.abort", index, rel: file.rel, reason });
            else await writeLine(socket, { type: "qenbet.pull.warning", rel: file.rel, reason });
          } finally {
            await handleSource?.close().catch(() => {});
            index += 1;
          }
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
  accept(socket).catch((error) => {
    process.stderr.write(`Qenbet node error: ${error.message}\n`);
    socket.destroy();
  });
});
server.listen(config.listenPort, config.listenHost, () => {
  const address = server.address();
  process.stdout.write(`${JSON.stringify({
    type: "qenbet.listening",
    nodeId: config.nodeId,
    host: config.listenHost,
    port: typeof address === "object" && address ? address.port : config.listenPort,
  })}\n`);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
