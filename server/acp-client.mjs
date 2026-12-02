import { execFile, spawn } from "node:child_process";
import { redactError } from "./redact.mjs";

const failure = (message, extra = {}) => Object.assign(new Error(redactError(message)), extra);
const PROCESS_SNAPSHOT_TIMEOUT_MS = 1_500;
const MIN_DESCENDANT_POLL_MS = 50;
const DESCENDANT_WAIT_STEP_MS = 100;
let processSnapshotStatusValue = "unknown";

// Parse `ps -axo pid=,ppid=,pgid=,sess=,stat=,lstart=` output. `lstart` is the
// only portable start marker available without platform APIs; it is compared
// before every signal so a reused PID is never mistaken for the recorded
// process. `stat` lets a reaped-but-unwaited zombie count as gone.
export function parseProcessSnapshot(output) {
  const processes = new Map();
  for (const line of String(output ?? "").split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    processes.set(pid, {
      pid,
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      sid: Number(match[4]),
      stat: match[5],
      start: match[6],
    });
  }
  return processes;
}

export function readProcessSnapshot() {
  return new Promise((resolveSnapshot) => {
    execFile("ps", ["-axo", "pid=,ppid=,pgid=,sess=,stat=,lstart="], { timeout: PROCESS_SNAPSHOT_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) {
        processSnapshotStatusValue = "unavailable";
        resolveSnapshot(null);
        return;
      }
      processSnapshotStatusValue = "available";
      resolveSnapshot(parseProcessSnapshot(stdout));
    });
  });
}

// `unknown` until the first probe; `unavailable` when `ps` is absent (for
// example a stripped BusyBox image). Cleanup never falls back to a broad kill.
export function processSnapshotStatus() {
  return processSnapshotStatusValue;
}

export function isZombieProcess(entry) {
  return typeof entry?.stat === "string" && entry.stat.startsWith("Z");
}

export function sameRecordedProcess(recorded, current) {
  return Boolean(recorded && current && recorded.pid === current.pid && recorded.start === current.start);
}

export function recordedProcessGone(recorded, current) {
  return !sameRecordedProcess(recorded, current) || isZombieProcess(current);
}

export class AcpClient {
  constructor({
    command,
    args,
    env = {},
    cwd,
    requestTimeoutMs = 120_000,
    promptIdleTimeoutMs = 600_000,
    promptAbsoluteTimeoutMs = 1_800_000,
    cancelGraceMs = 2_000,
    descendantPollMs = 250,
    descendantSweepGraceMs = 1_500,
    onRequest = null,
    onNotification = null,
    control = false,
  }) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.requestTimeoutMs = requestTimeoutMs;
    this.promptIdleTimeoutMs = promptIdleTimeoutMs;
    this.promptAbsoluteTimeoutMs = promptAbsoluteTimeoutMs;
    this.cancelGraceMs = cancelGraceMs;
    this.descendantPollMs = Math.max(MIN_DESCENDANT_POLL_MS, Number(descendantPollMs) || 250);
    this.descendantSweepGraceMs = Math.max(DESCENDANT_WAIT_STEP_MS, Number(descendantSweepGraceMs) || 1_500);
    this.onRequest = onRequest;
    this.onNotification = onNotification;
    this.control = control;
    this.controlStream = null;
    this.controlBuffer = "";
    this.controlPending = new Map();
    this.nextControlId = 1;
    this.child = null;
    this.pending = new Map();
    this.notifications = [];
    this.notificationQueue = Promise.resolve();
    this.notificationError = null;
    this.nextId = 1;
    this.buffer = "";
    this.stderr = "";
    this.startPromise = null;
    this.stopPromise = null;
    this.descendants = new Map();
    this.descendantTimer = null;
    this.descendantSample = null;
    this.descendantSweep = null;
    this.descendantEpoch = 0;
    this.descendantTracking = false;
  }

  #clearTimers(entry) {
    clearTimeout(entry.timer);
    clearTimeout(entry.idleTimer);
    clearTimeout(entry.absoluteTimer);
  }

  #rejectPending(reason) {
    const base = reason instanceof Error ? reason.message : String(reason);
    for (const [id, entry] of this.pending) {
      this.#clearTimers(entry);
      const extra = reason instanceof Error ? { ...reason } : {};
      delete extra.message;
      entry.reject(failure(base, {
        ...extra,
        dispatched: entry.dispatched ?? true,
        outcomeUnknown: true,
        fatal: true,
        ...(entry.prompt ? { prompt: true, sessionId: entry.sessionId } : {}),
      }));
      this.pending.delete(id);
    }
  }

  #beginDescendantTracking() {
    if (process.platform === "win32" || !this.child?.pid) return;
    this.#stopDescendantTracking();
    this.descendants.clear();
    this.descendantTracking = true;
    this.descendantEpoch += 1;
    const epoch = this.descendantEpoch;
    const root = this.child.pid;
    const sample = () => {
      if (!this.descendantTracking || this.descendantEpoch !== epoch) return;
      void this.#sampleDescendants(root, epoch);
    };
    this.descendantTimer = setInterval(sample, this.descendantPollMs);
    this.descendantTimer.unref();
    sample();
  }

  #stopDescendantTracking() {
    this.descendantTracking = false;
    this.descendantEpoch += 1;
    if (this.descendantTimer) {
      clearInterval(this.descendantTimer);
      this.descendantTimer = null;
    }
  }

  async #sampleDescendants(root, epoch) {
    if (this.descendantSample) return this.descendantSample;
    this.descendantSample = (async () => {
      const snapshot = await this.#processSnapshot();
      if (!snapshot || !this.descendantTracking || this.descendantEpoch !== epoch) return;
      const children = new Map();
      for (const entry of snapshot.values()) {
        if (!children.has(entry.ppid)) children.set(entry.ppid, []);
        children.get(entry.ppid).push(entry);
      }
      const queue = [root];
      const seen = new Set([root]);
      while (queue.length) {
        const parent = queue.shift();
        for (const child of children.get(parent) ?? []) {
          if (seen.has(child.pid)) continue;
          seen.add(child.pid);
          this.descendants.set(child.pid, { ...child });
          queue.push(child.pid);
        }
      }
    })().catch(() => {}).finally(() => {
      this.descendantSample = null;
    });
    return this.descendantSample;
  }

  #processSnapshot() {
    return readProcessSnapshot();
  }

  #sweepDescendants() {
    if (this.descendantSweep) return this.descendantSweep;
    this.descendantSweep = (async () => {
      if (process.platform === "win32") return;
      const recorded = [...this.descendants.values()].filter((entry) => entry.pid > 1 && entry.pid !== process.pid);
      if (!recorded.length) return;
      const signaled = await this.#signalRecorded(recorded, "SIGTERM");
      if (!signaled.length) return;
      const survivors = await this.#waitForRecordedGone(signaled, this.descendantSweepGraceMs);
      if (!survivors.length) return;
      const remaining = await this.#signalRecorded(survivors, "SIGKILL");
      // SIGKILL is definitive; only a short confirmation keeps shutdown bounded.
      if (remaining.length) await this.#waitForRecordedGone(remaining, Math.min(500, this.descendantSweepGraceMs));
    })().catch(() => {}).finally(() => {
      this.descendantSweep = null;
      this.descendants.clear();
    });
    return this.descendantSweep;
  }

  async #signalRecorded(entries, signal) {
    const snapshot = await this.#processSnapshot();
    if (!snapshot) return [];
    const signaled = [];
    const groups = new Set();
    for (const entry of entries) {
      const current = snapshot.get(entry.pid);
      if (!sameRecordedProcess(entry, current) || isZombieProcess(current)) continue;
      let delivered = false;
      try {
        process.kill(entry.pid, signal);
        delivered = true;
      } catch (error) {
        if (error.code === "ESRCH") continue;
      }
      if (entry.pgid > 1 && entry.pgid === entry.pid && entry.pgid !== process.pid && !groups.has(entry.pgid)) {
        groups.add(entry.pgid);
        try { process.kill(-entry.pgid, signal); delivered = true; } catch {}
      }
      if (delivered) signaled.push(entry);
    }
    return signaled;
  }

  async #waitForRecordedGone(entries, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let remaining = entries;
    while (remaining.length && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, DESCENDANT_WAIT_STEP_MS));
      const snapshot = await this.#processSnapshot();
      if (!snapshot) return remaining;
      remaining = remaining.filter((entry) => !recordedProcessGone(entry, snapshot.get(entry.pid)));
      if (Date.now() >= deadline) return remaining;
    }
    return remaining;
  }

  async start() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      const child = spawn(this.command, this.args, {
        cwd: this.cwd,
        env: { ...process.env, ...this.env },
        stdio: this.control ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      this.child = child;
      if (this.control) {
        const controlStream = child.stdio[3] ?? null;
        this.controlStream = controlStream;
        controlStream?.on("data", (chunk) => this.#consumeControl(chunk));
        controlStream?.once("error", () => {});
        // A closed sideband (for example the proxy's pre-newline frame guard)
        // must reject in-flight control requests instead of waiting for their
        // timeout. A child exit rejects with its own more specific reason first.
        controlStream?.once("close", () => {
          if (this.controlStream === controlStream) this.controlStream = null;
          this.#rejectControl(failure("The control channel closed.", { dispatched: false }));
        });
      }
      child.stderr.on("data", (chunk) => {
        this.stderr = redactError(`${this.stderr}${chunk.toString("utf8")}`).slice(-16_000);
      });
      child.stdout.on("data", (chunk) => this.#consume(chunk));
      child.once("error", (cause) => {
        this.#rejectPending(failure(`ACP process failed: ${redactError(cause.message)}`, { dispatched: false }));
      });
      child.stdin.once("error", (cause) => {
        this.#rejectPending(failure(`ACP input failed: ${redactError(cause.message)}`, { dispatched: true }));
      });
      child.once("exit", (code) => {
        for (const [id, entry] of this.controlPending) {
          clearTimeout(entry.timer);
          entry.reject(failure(`Control channel exited (${code}).`, { dispatched: false }));
        }
        this.controlPending.clear();
        this.controlStream = null;
        this.#stopDescendantTracking();
        if (child.pid && process.platform !== "win32") {
          try { process.kill(-child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
          const cleanup = setTimeout(() => {
            try { process.kill(-child.pid, "SIGKILL"); } catch {}
          }, 2_000);
          cleanup.unref();
        }
        this.#rejectPending(failure(`ACP process exited (${code}): ${this.stderr}`, { dispatched: true }));
        if (this.child === child) this.child = null;
        this.startPromise = null;
        void this.#sweepDescendants();
      });
      await this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
      });
    })();
    try {
      await this.startPromise;
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  #consumeControl(chunk) {
    this.controlBuffer += chunk.toString("utf8");
    if (this.controlBuffer.length > 256 * 1024 && !this.controlBuffer.includes("\n")) {
      this.#rejectControl(failure("The control frame exceeded 256 KiB.", { dispatched: false }));
      return;
    }
    for (let index = this.controlBuffer.indexOf("\n"); index >= 0; index = this.controlBuffer.indexOf("\n")) {
      const line = this.controlBuffer.slice(0, index);
      this.controlBuffer = this.controlBuffer.slice(index + 1);
      if (!line.trim()) continue;
      if (line.length > 256 * 1024) {
        this.#rejectControl(failure("The control frame exceeded 256 KiB.", { dispatched: false }));
        continue;
      }
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.#rejectControl(failure("The control channel returned malformed JSON.", { dispatched: false }));
        continue;
      }
      const pending = this.controlPending.get(message.id);
      if (!pending) continue;
      this.controlPending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        const error = failure(message.error.message ?? "Control request failed.", { dispatched: false });
        error.code = typeof message.error.code === "string" ? message.error.code : "CONTROL_FAILED";
        pending.reject(error);
      } else pending.resolve(message.result);
    }
  }

  #rejectControl(error) {
    for (const [id, entry] of this.controlPending) {
      clearTimeout(entry.timer);
      entry.reject(error);
      this.controlPending.delete(id);
    }
    this.controlStream?.destroy();
    this.controlStream = null;
  }

  async controlRequest(method, params = {}, timeoutMs = 150_000) {
    await this.start();
    if (!this.controlStream?.writable) throw failure("The control channel is unavailable.", { dispatched: false });
    const id = this.nextControlId++;
    const promise = new Promise((resolveControl, rejectControl) => {
      const entry = { resolve: resolveControl, reject: rejectControl };
      entry.timer = setTimeout(() => {
        this.controlPending.delete(id);
        rejectControl(failure(`Control request ${method} timed out.`, { dispatched: false }));
      }, timeoutMs);
      this.controlPending.set(id, entry);
      try {
        this.controlStream.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        this.controlPending.delete(id);
        clearTimeout(entry.timer);
        rejectControl(failure(`Control request could not be sent: ${error.message}`, { dispatched: false }));
      }
    });
    return promise;
  }

  #respond(id, payload) {
    if (!this.child?.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n`);
  }

  async #handleRequest(message) {
    this.#touchPrompts();
    try {
      if (!["session/request_permission", "elicitation/create"].includes(message.method) || !this.onRequest) {
        this.#respond(message.id, { error: { code: -32601, message: `Unsupported client method: ${message.method}` } });
        return;
      }
      const result = await this.onRequest(message.params, { method: message.method });
      this.#respond(message.id, { result });
    } catch (error) {
      this.#respond(message.id, { error: { code: error.status === 400 ? -32602 : -32000, message: redactError(error.message) } });
    }
  }

  #consume(chunk) {
    this.buffer += chunk.toString("utf8");
    for (let index = this.buffer.indexOf("\n"); index >= 0; index = this.buffer.indexOf("\n")) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.#rejectPending(failure("ACP stream contained malformed JSON.", { dispatched: true }));
        continue;
      }
      if (message.id !== undefined && message.method) {
        void this.#handleRequest(message);
      } else if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id);
        this.#clearTimers(pending);
        if (message.error) {
          const error = failure(`${message.error.code}: ${message.error.message}`, {
            dispatched: pending.dispatched ?? true,
            outcomeUnknown: false,
            retrySafe: message.error.code === -32010,
            ...(pending.prompt ? { prompt: true, sessionId: pending.sessionId } : {}),
          });
          pending.reject(error);
        } else pending.resolve(message.result);
      } else if (message.method === "session/update") {
        this.#touchPrompts();
        this.#queueNotification(message.params);
      }
    }
  }

  #touchPrompts() {
    for (const entry of this.pending.values()) {
      if (!entry.prompt || entry.paused) continue;
      clearTimeout(entry.idleTimer);
      entry.idleTimer = setTimeout(() => this.#promptTimedOut(entry.id), this.promptIdleTimeoutMs);
    }
  }

  #promptTimedOut(id, absolute = false) {
    const entry = this.pending.get(id);
    if (!entry?.prompt) return;
    this.pending.delete(id);
    this.#clearTimers(entry);
    const cleanup = this.#abort(entry.sessionId);
    cleanup.catch(() => {});
    entry.reject(failure(
      absolute
        ? "The prompt exceeded its absolute time limit; it may still have run, so its outcome is unknown."
        : "The agent stopped making progress and the prompt timed out; it may still have run, so its outcome is unknown.",
      { dispatched: true, outcomeUnknown: true, prompt: true, timeout: true, fatal: true, sessionId: entry.sessionId, cleanup },
    ));
  }

  async #abort(sessionId) {
    this.cancel(sessionId);
    await new Promise((resolveWait) => setTimeout(resolveWait, this.cancelGraceMs));
    await this.stop().catch(() => {});
  }

  #queueNotification(params) {
    this.notificationQueue = this.notificationQueue.then(async () => {
      this.notifications.push(params);
      if (this.onNotification) await this.onNotification(params);
    }).catch((error) => {
      this.notificationError ??= error;
    });
  }

  async settleNotifications() {
    await this.notificationQueue;
    if (!this.notificationError) return;
    const error = this.notificationError;
    this.notificationError = null;
    throw error;
  }

  request(method, params = {}) {
    if (!this.child) throw failure("ACP client is not running.", { dispatched: false });
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      const entry = { resolve, reject, dispatched: false, prompt: false };
      entry.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(failure(`${method} timed out: ${this.stderr}`, { dispatched: entry.dispatched, fatal: true }));
      }, this.requestTimeoutMs);
      this.pending.set(id, entry);
      try {
        this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        entry.dispatched = true;
      } catch (error) {
        this.pending.delete(id);
        this.#clearTimers(entry);
        reject(failure(`${method} could not be sent: ${error.message}`, { dispatched: false, fatal: true }));
      }
    });
    return promise;
  }

  async prompt(sessionId, text, attachments = []) {
    if (!this.child) throw failure("ACP client is not running.", { dispatched: false, prompt: true });
    this.#beginDescendantTracking();
    const baseline = this.notifications.length;
    const id = this.nextId++;
    const promise = new Promise((resolve, reject) => {
      const entry = { resolve, reject, prompt: true, sessionId, dispatched: false, paused: false, id };
      entry.idleTimer = setTimeout(() => this.#promptTimedOut(id), this.promptIdleTimeoutMs);
      entry.absoluteTimer = setTimeout(() => this.#promptTimedOut(id, true), this.promptAbsoluteTimeoutMs);
      this.pending.set(id, entry);
      try {
        this.child.stdin.write(`${JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text }, ...attachments] },
        })}\n`);
        entry.dispatched = true;
      } catch (error) {
        this.pending.delete(id);
        this.#clearTimers(entry);
        reject(failure(`The prompt could not be sent: ${error.message}`, { dispatched: false, outcomeUnknown: false, prompt: true, fatal: true }));
      }
    });
    try {
      const result = await promise;
      await this.settleNotifications();
      const answer = this.notifications.slice(baseline)
        .filter((entry) => entry.sessionId === sessionId && entry.update?.sessionUpdate === "agent_message_chunk")
        .map((entry) => entry.update.content?.text ?? "")
        .join("");
      this.#stopDescendantTracking();
      this.descendants.clear();
      return { answer, stopReason: result.stopReason };
    } catch (error) {
      // An abnormal end keeps the recorded descendants so stop/exit cleanup can
      // sweep reparented tool processes that left the agent's process group.
      this.#stopDescendantTracking();
      throw error;
    } finally {
      this.notifications.length = 0;
    }
  }

  pausePromptTimers() {
    for (const entry of this.pending.values()) {
      if (!entry.prompt) continue;
      entry.paused = true;
      clearTimeout(entry.idleTimer);
    }
  }

  resumePromptTimers() {
    for (const entry of this.pending.values()) {
      if (!entry.prompt || !entry.paused) continue;
      entry.paused = false;
      clearTimeout(entry.idleTimer);
      entry.idleTimer = setTimeout(() => this.#promptTimedOut(entry.id), this.promptIdleTimeoutMs);
    }
  }

  cancel(sessionId) {
    if (!sessionId || !this.child?.stdin.writable) return;
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })}\n`);
    } catch {}
  }

  async ensureSession(sessionId, cwd) {
    await this.start();
    if (sessionId) {
      try {
        await this.request("session/load", { sessionId, cwd, mcpServers: [] });
        await this.settleNotifications();
        this.notifications.length = 0;
        return sessionId;
      } catch (error) {
        if (!/not found/i.test(error.message)) throw error;
      }
    }
    const created = await this.request("session/new", { cwd, mcpServers: [] });
    await this.settleNotifications();
    this.notifications.length = 0;
    return created.sessionId;
  }

  #signal(child, signal) {
    try {
      if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }

  stop() {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.#stopInternal().finally(() => { this.stopPromise = null; });
    return this.stopPromise;
  }

  async #stopInternal() {
    const child = this.child;
    this.child = null;
    this.startPromise = null;
    this.#stopDescendantTracking();
    this.#rejectPending(failure("ACP client stopped.", { dispatched: true }));
    if (child && child.pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      const grace = (milliseconds) => new Promise((resolve) => {
        const timer = setTimeout(resolve, milliseconds);
        timer.unref();
      });
      this.#signal(child, "SIGTERM");
      await Promise.race([exited, grace(2_000)]);
      if (child.exitCode === null && child.signalCode === null) {
        this.#signal(child, "SIGKILL");
        await Promise.race([exited, grace(2_000)]);
      }
    }
    // DSH and similar harnesses run tool processes in their own process group,
    // so a group kill from the agent PID cannot reach them. Sweep the recorded
    // descendants before reporting the client stopped.
    await this.#sweepDescendants();
  }
}
