import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpClient } from "../server/acp-client.mjs";
import { Hub } from "../server/hub.mjs";
import { cleanupNodeOutbox, streamNodeSource } from "../connectors/remote-acp/outbox.mjs";
import { prepareManagedOutbox } from "../server/generated-files.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const proxyScript = resolve(root, "connectors/remote-acp/proxy.mjs");
const sha256 = (content) => createHash("sha256").update(content).digest("hex");

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited.catch(() => {});
}

function lineReader(socket, onLine) {
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) onLine(line);
    }
  });
}

// Minimal TCP peer that speaks just enough of the node protocol for a direct
// proxy test: an ACP connection that answers initialize/prompt, plus a control
// connection driven by onControl(message, socket).
async function startFakeNode({ onControl, reply = "fake reply", nodeId = "fake-node", workspace = join(tmpdir(), `qenbet-fake-node-${randomUUID()}`) } = {}) {
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    let buffer = "";
    const onHandshake = (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      socket.off("data", onHandshake);
      const handshake = JSON.parse(line);
      if (handshake.type === "qenbet.connect") {
        socket.write(`${JSON.stringify({ type: "qenbet.ready", nodeId, hostname: "fake" })}\n`);
        lineReader(socket, (entry) => {
          const message = JSON.parse(entry);
          if (message.method === "initialize") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } })}\n`);
          else if (message.method === "session/new") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { sessionId: "fake-session" } })}\n`);
          else if (message.method === "session/load") socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} })}\n`);
          else if (message.method === "session/prompt") {
            socket.write(`${JSON.stringify({ method: "session/update", params: { sessionId: "fake-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } })}\n`);
            socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } })}\n`);
          }
        });
        if (buffer) { const rest = buffer; buffer = ""; socket.emit("data", rest); }
        return;
      }
      if (handshake.type === "qenbet.control") {
        socket.write(`${JSON.stringify({ type: "qenbet.control.ready", version: 1, nodeId, features: ["generated-files/1", "node-identity/1"] })}\n`);
        lineReader(socket, (entry) => {
          const message = JSON.parse(entry);
          if (message.type !== "qenbet.control.request") return;
          if (message.method === "qenbet/node/describe") {
            controlResult(socket, message.id, { nodeId, hostname: "fake", agentId: handshake.agentId, workspace });
            return;
          }
          onControl?.(message, socket);
        });
        if (buffer) { const rest = buffer; buffer = ""; socket.emit("data", rest); }
        return;
      }
      socket.destroy();
    };
    socket.on("data", onHandshake);
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return { port, close: () => new Promise((resolveClose) => server.close(resolveClose)) };
}

const controlResult = (socket, id, result) => socket.write(`${JSON.stringify({ type: "qenbet.control.result", id, result })}\n`);
const pull = (socket, value) => socket.write(`${JSON.stringify({ type: value, ...value })}\n`);

function chunkMessage(index, seq, content) {
  return { type: "qenbet.pull.chunk", index, seq, data: Buffer.from(content).toString("base64"), final: true };
}

async function startDirectProxy(directory, port, env = {}) {
  const token = randomBytes(32).toString("hex");
  await writeFile(join(directory, "token"), `${token}\n`, { mode: 0o600 });
  const configPath = join(directory, "agent.json");
  await writeFile(configPath, JSON.stringify({ agentId: "fake", host: "127.0.0.1", port, tokenFile: join(directory, "token") }));
  const child = spawn(process.execPath, [proxyScript, "--config", configPath, "--expect-node", "fake-node"], {
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  const sideband = child.stdio[3];
  const pending = new Map();
  let nextId = 1;
  let sidebandClosed = false;
  lineReader(sideband, (line) => {
    const message = JSON.parse(line);
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) {
      const error = new Error(message.error.message ?? "control failed");
      error.code = message.error.code;
      entry.reject(error);
    } else entry.resolve(message.result);
  });
  sideband.once("close", () => {
    sidebandClosed = true;
    for (const entry of pending.values()) entry.reject(new Error("The proxy sideband closed."));
    pending.clear();
  });
  const request = (method, params = {}) => {
    if (sidebandClosed) return Promise.reject(new Error("The proxy sideband closed."));
    const id = nextId++;
    const promise = withTimeout(new Promise((resolveRequest, rejectRequest) => {
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
    }), 5_000, `${method} timed out`);
    sideband.write(`${JSON.stringify({ id, method, params })}\n`);
    return promise;
  };
  return { child, request };
}

test("a stalled pull rejects with idle, keeps the proxy alive, and leaves no temp", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-idle-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const node = await startFakeNode({
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
      if (message.method === "qenbet/generated/pull") {
        pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
        pull(socket, { type: "qenbet.pull.file", index: 0, rel: "stall.txt", name: "stall.txt", mediaType: "text/plain", size: 10 });
        // Stall after the header without chunks or a result.
      }
    },
  });
  const proxy = await startDirectProxy(directory, node.port, { QENBET_PULL_IDLE_MS: "150" });
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  await proxy.request("qenbet/generated/prepare", { executionId: randomUUID() });
  const incoming = join(directory, "incoming-stall");
  await assert.rejects(proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming }), /idle/i);
  await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  assert.equal(proxy.child.exitCode, null, "the proxy must stay alive after an idle pull");
  assert.deepEqual(await readdir(incoming).catch(() => []), [], "no partial temp may remain");
});

test("a mid-file abort drops only that file and continues the pull", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-abort-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const files = { "a.txt": "aaa", "b.txt": "bbb", "c.txt": "ccc" };
  const node = await startFakeNode({
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
      if (message.method !== "qenbet/generated/pull") return;
      pull(socket, { type: "qenbet.pull.start", fileCount: 3 });
      for (const [index, [rel, content]] of Object.entries(files).entries()) {
        pull(socket, { type: "qenbet.pull.file", index, rel, name: rel, mediaType: "text/plain", size: content.length });
        if (rel === "b.txt") {
          pull(socket, { type: "qenbet.pull.file.abort", index, rel, reason: "read failed (EIO)" });
          continue;
        }
        pull(socket, chunkMessage(index, 0, content));
        pull(socket, { type: "qenbet.pull.file.end", index, sha256: sha256(content), size: content.length });
      }
      pull(socket, { type: "qenbet.pull.done" });
      controlResult(socket, message.id, { supported: true, warnings: [], manifest: false });
    },
  });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  await proxy.request("qenbet/generated/prepare", { executionId: randomUUID() });
  const incoming = join(directory, "incoming-abort");
  const result = await proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming });
  assert.deepEqual(result.files.map((file) => file.rel), ["a.txt", "c.txt"]);
  assert.match(result.warnings.map((warning) => warning.reason).join("\n"), /read failed \(EIO\)/);
  assert.equal((await readdir(incoming)).length, 2);
});

test("pre-open aborts advance the attempt counter while stray aborts are ignored", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-preopen-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const content = "bbb";
  const node = await startFakeNode({
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
      if (message.method !== "qenbet/generated/pull") return;
      pull(socket, { type: "qenbet.pull.start", fileCount: 3 });
      // A stray index that was never attempted must not change the counters.
      pull(socket, { type: "qenbet.pull.file.abort", index: 9, rel: "stray.txt", reason: `read failed (EIO) ${"x".repeat(300)}` });
      // Pre-open failure: no qenbet.pull.file header was sent for index 0.
      pull(socket, { type: "qenbet.pull.file.abort", index: 0, rel: "gone.txt", reason: "read failed (ENOENT)" });
      pull(socket, { type: "qenbet.pull.file", index: 1, rel: "b.txt", name: "b.txt", mediaType: "text/plain", size: content.length });
      pull(socket, chunkMessage(1, 0, content));
      pull(socket, { type: "qenbet.pull.file.end", index: 1, sha256: sha256(content), size: content.length });
      // Last-file pre-open failure must still let pull.done succeed.
      pull(socket, { type: "qenbet.pull.file.abort", index: 2, rel: "last.txt", reason: "read failed (ECHANGED)" });
      pull(socket, { type: "qenbet.pull.done" });
      controlResult(socket, message.id, { supported: true, warnings: [], manifest: false });
    },
  });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  await proxy.request("qenbet/generated/prepare", { executionId: randomUUID() });
  const incoming = join(directory, "incoming-preopen");
  const result = await proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming });
  assert.deepEqual(result.files.map((file) => file.rel), ["b.txt"]);
  assert.deepEqual(result.warnings.map((warning) => warning.rel), ["gone.txt", "last.txt"]);
  assert.match(result.warnings.map((warning) => warning.reason).join("\n"), /read failed \(ENOENT\)/);
  assert.equal(result.warnings.some((warning) => warning.rel === "stray.txt"), false);
  assert.equal(result.warnings.every((warning) => warning.reason.length <= 200), true);
  assert.equal((await readdir(incoming)).length, 1);
});

test("duplicate aborts are counted once and do not disturb the pull", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-dup-abort-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const files = { "b.txt": "bbb", "c.txt": "ccc" };
  const node = await startFakeNode({
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
      if (message.method !== "qenbet/generated/pull") return;
      pull(socket, { type: "qenbet.pull.start", fileCount: 3 });
      pull(socket, { type: "qenbet.pull.file.abort", index: 0, rel: "gone.txt", reason: "read failed (ENOENT)" });
      // Same pre-open abort twice: only the first may consume the attempt.
      pull(socket, { type: "qenbet.pull.file.abort", index: 0, rel: "gone.txt", reason: "read failed (ENOENT)" });
      pull(socket, { type: "qenbet.pull.file", index: 1, rel: "b.txt", name: "b.txt", mediaType: "text/plain", size: files["b.txt"].length });
      pull(socket, chunkMessage(1, 0, files["b.txt"]));
      pull(socket, { type: "qenbet.pull.file.end", index: 1, sha256: sha256(files["b.txt"]), size: files["b.txt"].length });
      pull(socket, { type: "qenbet.pull.file", index: 2, rel: "c.txt", name: "c.txt", mediaType: "text/plain", size: files["c.txt"].length });
      pull(socket, { type: "qenbet.pull.file.abort", index: 2, rel: "c.txt", reason: "read failed (EIO)" });
      // Same open-file abort twice: only the first may count.
      pull(socket, { type: "qenbet.pull.file.abort", index: 2, rel: "c.txt", reason: "read failed (EIO)" });
      pull(socket, { type: "qenbet.pull.done" });
      controlResult(socket, message.id, { supported: true, warnings: [], manifest: false });
    },
  });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  await proxy.request("qenbet/generated/prepare", { executionId: randomUUID() });
  const incoming = join(directory, "incoming-dup-abort");
  const result = await proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming });
  assert.deepEqual(result.files.map((file) => file.rel), ["b.txt"]);
  assert.deepEqual(result.warnings.map((warning) => warning.rel), ["gone.txt", "c.txt"]);
  assert.equal((await readdir(incoming)).length, 1);
});

test("a mismatched abort while a file is open is ignored", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-mismatch-abort-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const contents = ["aaa", "bbb"];
  const node = await startFakeNode({
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
      if (message.method !== "qenbet/generated/pull") return;
      pull(socket, { type: "qenbet.pull.start", fileCount: 2 });
      pull(socket, { type: "qenbet.pull.file", index: 0, rel: "a.txt", name: "a.txt", mediaType: "text/plain", size: contents[0].length });
      // Index 1 is the next attempt but file 0 is open: it must not close or consume it.
      pull(socket, { type: "qenbet.pull.file.abort", index: 1, rel: "wrong.txt", reason: "read failed (EIO)" });
      pull(socket, chunkMessage(0, 0, contents[0]));
      pull(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256(contents[0]), size: contents[0].length });
      pull(socket, { type: "qenbet.pull.file", index: 1, rel: "b.txt", name: "b.txt", mediaType: "text/plain", size: contents[1].length });
      pull(socket, chunkMessage(1, 0, contents[1]));
      pull(socket, { type: "qenbet.pull.file.end", index: 1, sha256: sha256(contents[1]), size: contents[1].length });
      pull(socket, { type: "qenbet.pull.done" });
      controlResult(socket, message.id, { supported: true, warnings: [], manifest: false });
    },
  });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  await proxy.request("qenbet/generated/prepare", { executionId: randomUUID() });
  const incoming = join(directory, "incoming-mismatch-abort");
  const result = await proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming });
  assert.deepEqual(result.files.map((file) => file.rel), ["a.txt", "b.txt"]);
  assert.deepEqual(result.warnings, []);
  assert.equal((await readdir(incoming)).length, 2);
});

test("consecutive pre-open aborts advance the attempt counter", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-consecutive-abort-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const content = "ccc";
  const node = await startFakeNode({
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
      if (message.method !== "qenbet/generated/pull") return;
      pull(socket, { type: "qenbet.pull.start", fileCount: 3 });
      pull(socket, { type: "qenbet.pull.file.abort", index: 0, rel: "gone-0.txt", reason: "read failed (ENOENT)" });
      pull(socket, { type: "qenbet.pull.file.abort", index: 1, rel: "gone-1.txt", reason: "read failed (EACCES)" });
      pull(socket, { type: "qenbet.pull.file", index: 2, rel: "c.txt", name: "c.txt", mediaType: "text/plain", size: content.length });
      pull(socket, chunkMessage(2, 0, content));
      pull(socket, { type: "qenbet.pull.file.end", index: 2, sha256: sha256(content), size: content.length });
      pull(socket, { type: "qenbet.pull.done" });
      controlResult(socket, message.id, { supported: true, warnings: [], manifest: false });
    },
  });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  await proxy.request("qenbet/generated/prepare", { executionId: randomUUID() });
  const incoming = join(directory, "incoming-consecutive-abort");
  const result = await proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming });
  assert.deepEqual(result.files.map((file) => file.rel), ["c.txt"]);
  assert.deepEqual(result.warnings.map((warning) => warning.rel), ["gone-0.txt", "gone-1.txt"]);
  assert.equal((await readdir(incoming)).length, 1);
});

test("a legitimate line of exactly 256 KiB plus a newline is accepted", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-frame-limit-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const node = await startFakeNode({
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
    },
  });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  const max = 256 * 1024;
  const base = JSON.stringify({ id: 1, method: "qenbet/generated/prepare", params: { executionId: "" } });
  const executionId = "x".repeat(max - base.length);
  const line = JSON.stringify({ id: 1, method: "qenbet/generated/prepare", params: { executionId } });
  assert.equal(line.length, max);
  const result = await proxy.request("qenbet/generated/prepare", { executionId });
  assert.equal(result.supported, true);
  assert.equal(proxy.child.exitCode, null);
});

test("the proxy keeps incoming paths out of directory-creation failures", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-incoming-mkdir-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const node = await startFakeNode({ onControl() {} });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  const blocked = join(directory, "blocked");
  await writeFile(blocked, "not a directory\n");
  const incoming = join(blocked, "incoming");
  await assert.rejects(
    proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming }),
    (error) => {
      assert.equal(error.code, "ENOTDIR");
      assert.equal(error.message, "The incoming directory could not be created (ENOTDIR).");
      assert.equal(error.message.includes(directory), false);
      return true;
    },
  );
  assert.equal(proxy.child.exitCode, null);
});

test("the proxy keeps incoming paths out of storage failures", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-incoming-store-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const incoming = join(directory, "incoming-store");
  const content = "stored";
  const node = await startFakeNode({
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
      if (message.method !== "qenbet/generated/pull") return;
      void (async () => {
        // The proxy created the directory before requesting the pull; removing
        // it makes the post-verification write fail deterministically.
        await rm(incoming, { recursive: true, force: true });
        pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
        pull(socket, { type: "qenbet.pull.file", index: 0, rel: "stored.txt", name: "stored.txt", mediaType: "text/plain", size: content.length });
        pull(socket, chunkMessage(0, 0, content));
        pull(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256(content), size: content.length });
        pull(socket, { type: "qenbet.pull.done" });
        controlResult(socket, message.id, { supported: true, warnings: [], manifest: false });
      })();
    },
  });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  await assert.rejects(
    proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming }),
    (error) => {
      assert.equal(error.code, "ENOENT");
      assert.equal(error.message, "The pulled file could not be stored (ENOENT).");
      assert.equal(error.message.includes(directory), false);
      return true;
    },
  );
  assert.equal(proxy.child.exitCode, null);
});

const CORRUPT_PULL_CASES = [
  ["a complete oversized control frame", (socket) => socket.write(`${"x".repeat(300 * 1024)}\n`)],
  ["malformed control JSON", (socket) => socket.write("{not json}\n")],
  ["an unknown pull event", (socket) => {
    pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
    pull(socket, { type: "qenbet.pull.explode" });
  }],
  ["duplicate pull.file headers", (socket) => {
    pull(socket, { type: "qenbet.pull.start", fileCount: 2 });
    pull(socket, { type: "qenbet.pull.file", index: 0, rel: "a.txt", name: "a.txt", mediaType: "text/plain", size: 1 });
    pull(socket, { type: "qenbet.pull.file", index: 1, rel: "b.txt", name: "b.txt", mediaType: "text/plain", size: 1 });
  }],
  ["a bad chunk sequence", (socket) => {
    pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
    pull(socket, { type: "qenbet.pull.file", index: 0, rel: "a.txt", name: "a.txt", mediaType: "text/plain", size: 3 });
    pull(socket, { type: "qenbet.pull.chunk", index: 0, seq: 1, data: Buffer.from("abc").toString("base64"), final: true });
  }],
  ["a duplicate chunk sequence", (socket) => {
    pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
    pull(socket, { type: "qenbet.pull.file", index: 0, rel: "a.txt", name: "a.txt", mediaType: "text/plain", size: 3 });
    pull(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("abc").toString("base64"), final: true });
    pull(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("abc").toString("base64"), final: true });
  }],
  ["a chunk after file.end", (socket) => {
    pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
    pull(socket, { type: "qenbet.pull.file", index: 0, rel: "a.txt", name: "a.txt", mediaType: "text/plain", size: 3 });
    pull(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("abc").toString("base64"), final: true });
    pull(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256("abc"), size: 3 });
    pull(socket, { type: "qenbet.pull.chunk", index: 0, seq: 1, data: Buffer.from("abc").toString("base64"), final: true });
  }],
  ["a short body against its declared size", (socket) => {
    pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
    pull(socket, { type: "qenbet.pull.file", index: 0, rel: "a.txt", name: "a.txt", mediaType: "text/plain", size: 5 });
    pull(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("abc").toString("base64"), final: true });
    pull(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256("abc"), size: 3 });
  }],
  ["a trailing SHA mismatch", (socket) => {
    pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
    pull(socket, { type: "qenbet.pull.file", index: 0, rel: "a.txt", name: "a.txt", mediaType: "text/plain", size: 3 });
    pull(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("abc").toString("base64"), final: true });
    pull(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256("abd"), size: 3 });
  }],
  ["a file.end size mismatch", (socket) => {
    pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
    pull(socket, { type: "qenbet.pull.file", index: 0, rel: "a.txt", name: "a.txt", mediaType: "text/plain", size: 3 });
    pull(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("abc").toString("base64"), final: true });
    pull(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256("abc"), size: 2 });
  }],
  ["a pull.done count mismatch", (socket) => {
    pull(socket, { type: "qenbet.pull.start", fileCount: 2 });
    pull(socket, { type: "qenbet.pull.file", index: 0, rel: "a.txt", name: "a.txt", mediaType: "text/plain", size: 3 });
    pull(socket, { type: "qenbet.pull.chunk", index: 0, seq: 0, data: Buffer.from("abc").toString("base64"), final: true });
    pull(socket, { type: "qenbet.pull.file.end", index: 0, sha256: sha256("abc"), size: 3 });
    pull(socket, { type: "qenbet.pull.done" });
  }],
];

for (const [label, stream] of CORRUPT_PULL_CASES) {
  test(`stream corruption (${label}) fails closed without a temp`, { timeout: 15_000 }, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-corrupt-"));
    t.after(async () => rm(directory, { recursive: true, force: true }));
    const node = await startFakeNode({
      onControl(message, socket) {
        if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
        else if (message.method === "qenbet/generated/pull") stream(socket);
      },
    });
    const proxy = await startDirectProxy(directory, node.port);
    t.after(async () => {
      await stopProcess(proxy.child);
      await node.close();
    });
    await proxy.request("qenbet/generated/prepare", { executionId: randomUUID() });
    const incoming = join(directory, "incoming-corrupt");
    await assert.rejects(
      proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming }),
      (error) => {
        assert.equal(error.code, "CONTROL_FAILED");
        assert.ok(error.message.length <= 200, `message is not bounded: ${error.message.length}`);
        assert.equal(error.message.includes(directory), false);
        return true;
      },
    );
    assert.equal(proxy.child.exitCode, null, "the proxy must stay alive");
    assert.deepEqual(await readdir(incoming).catch(() => []), [], "no partial temp may remain");
  });
}

test("the node emits a code-only abort when the source is gone before its header", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-node-preopen-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const messages = [];
  await streamNodeSource({
    file: {
      sourcePath: join(directory, "gone.txt"),
      rel: "gone.txt",
      name: "gone.txt",
      mediaType: "text/plain",
      size: 4,
      dev: 0,
      ino: 0,
    },
    index: 0,
    write: async (message) => { messages.push(message); },
  });
  assert.deepEqual(messages, [{
    type: "qenbet.pull.file.abort",
    index: 0,
    rel: "gone.txt",
    reason: "read failed (ENOENT)",
  }]);
  assert.equal(messages[0].reason.includes(directory), false);
});

test("the proxy rejects a fifth file header before writing it", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-five-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const node = await startFakeNode({
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
      if (message.method !== "qenbet/generated/pull") return;
      pull(socket, { type: "qenbet.pull.start", fileCount: 4 });
      for (let index = 0; index < 5; index += 1) {
        pull(socket, { type: "qenbet.pull.file", index, rel: `f${index}.txt`, name: `f${index}.txt`, mediaType: "text/plain", size: 1 });
        pull(socket, chunkMessage(index, 0, "x"));
        pull(socket, { type: "qenbet.pull.file.end", index, sha256: sha256("x"), size: 1 });
      }
    },
  });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  await proxy.request("qenbet/generated/prepare", { executionId: randomUUID() });
  const incoming = join(directory, "incoming-five");
  await assert.rejects(proxy.request("qenbet/generated/pull", { executionId: randomUUID(), incomingDir: incoming }), /4 files/i);
  assert.equal(proxy.child.exitCode, null);
  assert.deepEqual(await readdir(incoming).catch(() => []), []);
});

test("an unterminated 300 KiB control frame closes the channel", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-frame-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const node = await startFakeNode({
    onControl(_message, socket) {
      socket.write("x".repeat(300 * 1024));
    },
  });
  const proxy = await startDirectProxy(directory, node.port);
  t.after(async () => {
    await stopProcess(proxy.child);
    await node.close();
  });
  await assert.rejects(
    proxy.request("qenbet/generated/prepare", { executionId: randomUUID() }),
    (error) => error.code === "CONTROL_FAILED" && /control connection closed/i.test(error.message),
  );
  assert.equal(proxy.child.exitCode, null);
});

test("a 300 KiB unterminated fd-3 frame closes the channel and rejects the request", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-sideband-frame-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  let prepareSeen;
  const seen = new Promise((resolveSeen) => { prepareSeen = resolveSeen; });
  const node = await startFakeNode({
    onControl(message) {
      if (message.method === "qenbet/generated/prepare") prepareSeen();
      // Never reply: the request stays pending while the frame guard trips.
    },
  });
  const token = randomBytes(32).toString("hex");
  await writeFile(join(directory, "token"), `${token}\n`, { mode: 0o600 });
  const configPath = join(directory, "agent.json");
  await writeFile(configPath, JSON.stringify({ agentId: "fake", host: "127.0.0.1", port: node.port, tokenFile: join(directory, "token") }));
  const client = new AcpClient({
    command: process.execPath,
    args: [proxyScript, "--config", configPath, "--expect-node", "fake-node"],
    cwd: directory,
    control: true,
    requestTimeoutMs: 5_000,
  });
  t.after(async () => {
    await client.stop().catch(() => {});
    await node.close();
  });
  await client.start();
  const pending = client.controlRequest("qenbet/generated/prepare", { executionId: randomUUID() });
  await withTimeout(seen, 2_000, "prepare never reached the fake node");
  client.controlStream.write("x".repeat(300 * 1024));
  await assert.rejects(pending, /control channel closed/i);
  assert.equal(client.controlStream, null);
  assert.equal(client.child.exitCode, null);
});

test("AcpClient rejects an unterminated oversized sideband frame", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-client-frame-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "frame-child.mjs");
  await writeFile(script, `import net from "node:net";
import { createInterface } from "node:readline";
const side = new net.Socket({ fd: 3, readable: true, writable: true });
const write = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") write({ id: message.id, result: { protocolVersion: 1 } });
});
side.on("data", () => side.write("x".repeat(300 * 1024)));
setInterval(() => {}, 1000);
`, { mode: 0o644 });
  const client = new AcpClient({ command: process.execPath, args: [script], cwd: directory, control: true, requestTimeoutMs: 5_000 });
  t.after(async () => client.stop().catch(() => {}));
  await assert.rejects(client.controlRequest("qenbet/generated/prepare", {}), /256 KiB/);
  assert.equal(client.child.exitCode, null);
});

test("node cleanup skips a delivered rel that was swapped to a symlink", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-cleanlink-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, "workspace");
  const outbox = join(workspace, "outbox");
  await mkdir(outbox, { recursive: true });
  await writeFile(join(outbox, "target.txt"), "keep\n");
  await symlink("target.txt", join(outbox, "link.txt"));
  const warnings = await cleanupNodeOutbox({ workspace, delivered: ["link.txt"], manifest: false });
  assert.equal(await readFile(join(outbox, "target.txt"), "utf8"), "keep\n");
  assert.equal((await lstat(join(outbox, "link.txt"))).isSymbolicLink(), true);
  assert.match(warnings.map((warning) => warning.reason).join("\n"), /non-regular/);
});

test("quarantine refuses a symlinked generated-stale root without writing outside", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-stalelink-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const stateRoot = join(directory, "state");
  const outside = join(directory, "outside");
  const outbox = join(directory, "workspace", "outbox");
  await mkdir(outside, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
  await mkdir(outbox, { recursive: true });
  await writeFile(join(outbox, ".qenbet-outbox"), "managed by Qenbet\n");
  await writeFile(join(outbox, "leftover.txt"), "leftover\n");
  await symlink(outside, join(stateRoot, "generated-stale"));
  await assert.rejects(
    prepareManagedOutbox({ outbox, staleRoot: join(stateRoot, "generated-stale"), stateRoot, executionId: randomUUID(), sweep: false }),
    (error) => error.code === "OUTBOX_STALE_UNSAFE" && !error.message.includes(directory),
  );
  assert.deepEqual(await readdir(outside), []);
  assert.equal(await readFile(join(outbox, "leftover.txt"), "utf8"), "leftover\n");
});

test("Hub fails an idle remote pull but keeps the agent reply", { timeout: 20_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-idle-hub-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const node = await startFakeNode({
    reply: "stalled reply",
    onControl(message, socket) {
      if (message.method === "qenbet/generated/prepare") controlResult(socket, message.id, { supported: true, warnings: [] });
      if (message.method === "qenbet/generated/pull") {
        pull(socket, { type: "qenbet.pull.start", fileCount: 1 });
        pull(socket, { type: "qenbet.pull.file", index: 0, rel: "stall.txt", name: "stall.txt", mediaType: "text/plain", size: 10 });
      }
    },
  });
  const token = randomBytes(32).toString("hex");
  await writeFile(join(directory, "token"), `${token}\n`, { mode: 0o600 });
  await writeFile(join(directory, "agent.json"), JSON.stringify({ agentId: "fake", host: "127.0.0.1", port: node.port, tokenFile: join(directory, "token") }));
  await writeFile(join(directory, "agents.json"), JSON.stringify([{
    id: "fake",
    name: "Fake Remote",
    nodeId: "fake-node",
    transport: "remote-acp",
    config: join(directory, "agent.json"),
    centralWorkspace: join(directory, "central"),
    color: "pink",
    enabled: true,
  }]));
  const child = spawn(process.execPath, [resolve(root, "server/server.mjs"), "--host", "127.0.0.1", "--port", "0", "--state", join(directory, "hub-state.json"), "--agents", join(directory, "agents.json")], {
    cwd: root,
    env: { ...process.env, QENBET_PULL_IDLE_MS: "150" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  t.after(async () => { await stopProcess(child); await node.close(); });
  const url = await withTimeout(new Promise((resolveReady, reject) => {
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const event = JSON.parse(line);
        if (event.type === "qenbet.ready") resolveReady(new URL(event.url));
      }
    });
    child.once("exit", (code) => reject(new Error(`Hub exited ${code}: ${stderr}`)));
  }), 5_000, "Hub startup timed out");
  const posted = await fetch(new URL("/api/messages", url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ roomId: "army", text: "@Fake Remote pull", clientMessageId: `idle-${randomUUID()}` }),
  }).then((response) => response.json());
  const executionId = posted.executions[0].id;
  const state = await withTimeout((async () => {
    for (;;) {
      const value = await fetch(new URL("/api/state", url)).then((response) => response.json());
      const execution = value.executions.find((candidate) => candidate.id === executionId);
      if (execution.status === "failed") return { value, execution };
      if (["completed", "interrupted", "unknown"].includes(execution.status)) throw new Error(`expected failed, got ${execution.status}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 40));
    }
  })(), 10_000, "idle pull did not fail the execution");
  const reply = state.value.messages.find((message) => message.id === state.execution.resultMessageId);
  assert.equal(reply.text, "stalled reply");
  assert.equal(reply.attachments, undefined);
  const warning = state.execution.events.find((event) => event.kind === "warning");
  assert.ok(warning);
  assert.match(warning.entries.join("\n"), /pull failed/);
  assert.equal(await lstat(join(directory, "incoming")).then(() => true).catch(() => false), true);
  assert.deepEqual(await readdir(join(directory, "incoming")), []);
});

test("remote cleanup lists only rels that were saved and bound", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-saved-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const execution = { id: randomUUID(), status: "running", agentId: "fake", originId: "origin", roomId: "army", history: [] };
  const origin = { id: "origin", roomId: "army" };
  const agent = { id: "fake", name: "Fake", nodeId: "fake-node", transport: "remote-acp", centralWorkspace: join(directory, "central") };
  hub.state = { messages: [], attachments: [], executions: [execution] };
  const cleanupCalls = [];
  const sha = "a".repeat(64);
  hub.runtime = {
    workspace: () => join(directory, "central"),
    controlRequest: async (_agentId, method, params) => {
      if (method === "qenbet/generated/pull") {
        return {
          supported: true,
          manifest: true,
          warnings: [],
          files: [
            { tempId: randomUUID(), rel: "good.md", name: "good.md", mediaType: "text/markdown", size: 3, sha256: sha },
            { tempId: randomUUID(), rel: "bad.md", name: "bad.md", mediaType: "text/markdown", size: 3, sha256: sha },
          ],
        };
      }
      if (method === "qenbet/generated/cleanup") {
        cleanupCalls.push(params);
        return { supported: true, warnings: [] };
      }
      throw new Error("unexpected method");
    },
  };
  hub.attachmentStore.saveFile = async ({ name }) => {
    if (name === "bad.md") throw Object.assign(new Error("read failed"), { code: "EIO" });
    return { id: randomUUID(), name, mediaType: "text/markdown", size: 3, sha256: sha, createdAt: new Date().toISOString(), path: join(directory, "store") };
  };
  const generated = await hub.collectRemoteGeneratedReply(agent, execution, origin);
  assert.equal(generated.attachments.length, 1);
  assert.equal(generated.attachments[0].name, "good.md");
  assert.match(generated.warnings.map((warning) => warning.reason).join("\n"), /read failed/);
  assert.deepEqual(generated.remote.delivered, ["good.md"]);
  assert.equal(generated.remote.manifest, true);
  await hub.removeGeneratedSources(generated, agent, execution, origin);
  assert.deepEqual(cleanupCalls[0].delivered, ["good.md"]);
  assert.equal(cleanupCalls[0].manifest, true);
  const nodeWorkspace = join(directory, "node-workspace");
  await mkdir(join(nodeWorkspace, "outbox"), { recursive: true });
  await writeFile(join(nodeWorkspace, "outbox", "good.md"), "good");
  await writeFile(join(nodeWorkspace, "outbox", "bad.md"), "bad");
  await cleanupNodeOutbox({ workspace: nodeWorkspace, delivered: ["good.md"], manifest: false });
  assert.equal(await lstat(join(nodeWorkspace, "outbox", "good.md")).then(() => true).catch(() => false), false);
  assert.equal(await readFile(join(nodeWorkspace, "outbox", "bad.md"), "utf8"), "bad");
});

test("a failed remote prepare retires the started ACP client", { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "qenbet-remote-retire-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const hub = new Hub({ root, statePath: join(directory, "hub-state.json"), agents: [] });
  const agent = { id: "fake", name: "Fake", nodeId: "fake-node", transport: "remote-acp", centralWorkspace: join(directory, "central") };
  const interrupted = [];
  hub.runtime = {
    workspace: () => join(directory, "central"),
    controlRequest: async () => {
      const error = new Error("The agent outbox directory is not empty and is not managed by Qenbet.");
      error.code = "OUTBOX_UNMANAGED";
      throw error;
    },
    interrupt: async (agentId) => { interrupted.push(agentId); },
  };
  await assert.rejects(
    hub.prepareGeneratedOutbox(agent, randomUUID()),
    (error) => error.status === 409 && /OUTBOX_UNMANAGED/.test(error.message) && /not managed by Qenbet/.test(error.message),
  );
  assert.deepEqual(interrupted, ["fake"]);
});
