import { link, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { isPathInside, parseRegistrationRecord, registrationTitleIssue, SAFE_AGENT_ID } from "./lib.mjs";

const LOCK_NAME = ".register.lock";
const LOCK_WAIT_MS = 5_000;
const LOCK_STALE_MS = 10_000;
const LOCK_POLL_MS = 25;
const delay = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));
const problem = (message, code, status = 400) => Object.assign(new Error(message), { code, status });
const isMissing = (error) => error?.code === "ENOENT";

export class RegistrationStore {
  constructor({ root, nodeId, sources, maxAgents = null, staticAgents, log }) {
    this.root = root;
    this.nodeId = nodeId;
    this.sources = new Set(sources);
    this.maxAgents = maxAgents;
    this.staticAgents = staticAgents;
    this.log = log;
  }

  recordPath(agentId) {
    return join(this.root, `${agentId}.json`);
  }

  tombstonePath(agentId) {
    return join(this.root, "removed", `${agentId}.json`);
  }

  async ensureSubdir(name) {
    const candidate = join(this.root, name);
    const existing = await lstat(candidate).catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (existing?.isSymbolicLink()) throw new Error(`${name} must not be a symbolic link`);
    if (existing && !existing.isDirectory()) throw new Error(`${name} must be a directory`);
    if (!existing) await mkdir(candidate, { mode: 0o700 });
    const info = await lstat(candidate);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${name} must be a real directory`);
    const real = await realpath(candidate);
    if (real !== candidate) throw new Error(`${name} must resolve directly inside the registration root`);
    return real;
  }

  // Move a malformed or unsafe file out of the active namespace. The node keeps
  // serving static agents and other valid registrations; one bad file must not
  // stop the listener or be executed.
  async quarantine(name, reason) {
    try {
      const directory = await this.ensureSubdir("quarantine");
      const target = join(directory, `${name}.${Date.now()}.${randomBytes(4).toString("hex")}`);
      await rename(join(this.root, name), target);
      this.log(`registration file quarantined: file=${name} reason=${reason}`);
    } catch (error) {
      this.log(`registration file skipped: file=${name} reason=${reason} quarantine=unavailable`);
    }
  }

  async readRecordFile(name, { quarantine = true } = {}) {
    if (!name.endsWith(".json") || name.startsWith(".")) return null;
    const agentId = name.slice(0, -".json".length);
    if (!SAFE_AGENT_ID.test(agentId)) {
      if (quarantine) await this.quarantine(name, "unsafe file name");
      return null;
    }
    const file = join(this.root, name);
    const info = await lstat(file).catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!info) return null;
    if (info.isSymbolicLink() || !info.isFile()) {
      if (quarantine) await this.quarantine(name, "not a regular file");
      return null;
    }
    let record;
    try {
      record = parseRegistrationRecord(JSON.parse(await readFile(file, "utf8")), { nodeId: this.nodeId });
    } catch (error) {
      if (quarantine) await this.quarantine(name, error.message);
      return null;
    }
    if (record.agentId !== agentId) {
      if (quarantine) await this.quarantine(name, "file name does not match agent ID");
      return null;
    }
    return record;
  }

  async readActiveRecord(agentId) {
    if (typeof agentId !== "string" || !SAFE_AGENT_ID.test(agentId)) return null;
    return this.readRecordFile(`${agentId}.json`);
  }

  async tombstoned(agentId) {
    const info = await lstat(this.tombstonePath(agentId)).catch((error) => {
      if (isMissing(error)) return null;
      throw error;
    });
    return Boolean(info);
  }

  descriptor(record) {
    const available = this.sources.has(record.sourceAgentId) && this.staticAgents.has(record.sourceAgentId);
    return {
      agentId: record.agentId,
      title: record.title,
      sourceAgentId: record.sourceAgentId,
      createdAt: record.createdAt,
      managed: true,
      available,
    };
  }

  // Resolve one connection against the current directory, never a startup
  // cache: a registration written by another listener process is visible on
  // the next handshake, and an unregistered file is refused everywhere that
  // shares the root.
  async resolve(agentId) {
    const record = await this.readActiveRecord(agentId);
    if (!record) {
      if (await this.tombstoned(agentId)) return { agent: null, reason: "removed" };
      return { agent: null, reason: "unknown" };
    }
    const source = this.staticAgents.get(record.sourceAgentId);
    if (!source || !this.sources.has(record.sourceAgentId)) {
      return {
        agent: null,
        reason: "source",
        detail: `the source agent "${record.sourceAgentId}" is not available on this node`,
      };
    }
    return {
      agent: { agentId: record.agentId, title: record.title, command: source.command, managed: true },
      reason: null,
    };
  }

  async activeRecords() {
    const entries = await readdir(this.root, { withFileTypes: true });
    const records = [];
    for (const entry of entries) {
      if (!entry.name.endsWith(".json")) continue;
      const record = await this.readRecordFile(entry.name);
      if (record) records.push(record);
    }
    records.sort((left, right) => left.agentId.localeCompare(right.agentId));
    return records;
  }

  async withLock(operation) {
    const lockPath = join(this.root, LOCK_NAME);
    const deadline = Date.now() + LOCK_WAIT_MS;
    let handle = null;
    while (!handle) {
      try {
        handle = await open(lockPath, "wx", 0o600);
        await handle.writeFile(`${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
      } catch (error) {
        if (error.code !== "EEXIST") {
          await handle?.close().catch(() => {});
          await unlink(lockPath).catch(() => {});
          throw problem("The registration lock could not be created.", "REGISTRATION_IO", 500);
        }
        await handle?.close().catch(() => {});
        handle = null;
        const info = await lstat(lockPath).catch(() => null);
        if (!info) continue;
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
        if (Date.now() > deadline) throw problem("The registration store is busy; retry shortly.", "REGISTRATION_BUSY", 503);
        await delay(LOCK_POLL_MS);
      }
    }
    try {
      return await operation();
    } finally {
      await handle.close().catch(() => {});
      await unlink(lockPath).catch(() => {});
    }
  }

  async writeRecord(record) {
    const final = this.recordPath(record.agentId);
    const temp = join(this.root, `.${record.agentId}.${randomBytes(6).toString("hex")}.tmp`);
    let handle;
    try {
      handle = await open(temp, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`);
      await handle.sync();
    } catch (error) {
      throw problem(`The registration file could not be written (${error.code ?? "error"}).`, "REGISTRATION_IO", 500);
    } finally {
      await handle?.close().catch(() => {});
    }
    try {
      // link() is the cross-process arbiter: the final name appears complete or
      // not at all, and an existing file is never overwritten.
      await link(temp, final);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      if (error.code === "EEXIST") return { created: false, existing: true };
      throw problem(`The registration file could not be published (${error.code ?? "error"}).`, "REGISTRATION_IO", 500);
    }
    await rm(temp, { force: true }).catch(() => {});
    return { created: true };
  }

  matches(record, { title, sourceAgentId }) {
    return record.title === title && record.sourceAgentId === sourceAgentId && record.nodeId === this.nodeId;
  }

  async register({ agentId, title, sourceAgentId } = {}) {
    if (typeof agentId !== "string" || !SAFE_AGENT_ID.test(agentId)) {
      throw problem("The agent ID must be a safe single path segment.", "REGISTRATION_INVALID");
    }
    const titleIssue = registrationTitleIssue(title);
    if (titleIssue) throw problem(`The agent ${titleIssue}`, "REGISTRATION_INVALID");
    if (typeof sourceAgentId !== "string" || !SAFE_AGENT_ID.test(sourceAgentId)) {
      throw problem("A source agent ID is required.", "REGISTRATION_INVALID");
    }
    if (this.staticAgents.has(agentId)) throw problem("A static agent already uses that ID.", "AGENT_STATIC", 409);
    if (!this.sources.has(sourceAgentId) || !this.staticAgents.has(sourceAgentId)) {
      throw problem("The requested source agent is not available on this node.", "SOURCE_UNAVAILABLE", 409);
    }
    return this.withLock(async () => {
      const existing = await this.readActiveRecord(agentId);
      if (existing) {
        if (this.matches(existing, { title, sourceAgentId })) return { created: false, agent: this.descriptor(existing) };
        throw problem("An agent with that ID already exists on this node.", "AGENT_EXISTS", 409);
      }
      if (await this.tombstoned(agentId)) {
        throw problem("That agent ID was removed on this node; choose a new ID.", "AGENT_REMOVED", 409);
      }
      if (this.maxAgents !== null) {
        const active = await this.activeRecords();
        if (active.length >= this.maxAgents) {
          throw problem(`This node already has ${active.length} registered agents (limit ${this.maxAgents}).`, "AGENT_LIMIT", 409);
        }
      }
      const record = {
        version: 1,
        nodeId: this.nodeId,
        agentId,
        title,
        sourceAgentId,
        createdAt: new Date().toISOString(),
      };
      const written = await this.writeRecord(record);
      if (!written.created) {
        // The link lost a race with another process. Idempotency is decided by
        // the file that won, never by overwriting it.
        const winner = await this.readActiveRecord(agentId);
        if (winner && this.matches(winner, { title, sourceAgentId })) return { created: false, agent: this.descriptor(winner) };
        throw problem("An agent with that ID already exists on this node.", "AGENT_EXISTS", 409);
      }
      this.log(`agent registered: agent=${agentId} source=${sourceAgentId} title=${JSON.stringify(title)}`);
      return { created: true, agent: this.descriptor(record) };
    });
  }

  async unregister(agentId) {
    if (typeof agentId !== "string" || !SAFE_AGENT_ID.test(agentId)) {
      throw problem("The agent ID is invalid.", "REGISTRATION_INVALID");
    }
    if (this.staticAgents.has(agentId)) throw problem("A static agent is built into the node config and cannot be unregistered.", "AGENT_STATIC", 409);
    return this.withLock(async () => {
      const record = await this.readActiveRecord(agentId);
      if (!record) throw problem("No registered agent has that ID.", "AGENT_UNKNOWN", 404);
      const directory = await this.ensureSubdir("removed");
      try {
        await rename(this.recordPath(agentId), join(directory, `${agentId}.json`));
      } catch (error) {
        if (isMissing(error)) throw problem("No registered agent has that ID.", "AGENT_UNKNOWN", 404);
        throw problem(`The registration could not be moved to removed/ (${error.code ?? "error"}).`, "REGISTRATION_IO", 500);
      }
      this.log(`agent unregistered: agent=${agentId} source=${record.sourceAgentId}`);
      return { removed: true, agentId };
    });
  }

  async list() {
    await this.ensureSubdir("removed");
    const dynamic = (await this.activeRecords()).map((record) => this.descriptor(record));
    const staticAgents = [...this.staticAgents.values()].map((agent) => ({
      agentId: agent.agentId,
      title: agent.title,
      managed: false,
      available: true,
    }));
    return {
      supported: true,
      nodeId: this.nodeId,
      maxAgents: this.maxAgents,
      sources: [...this.sources],
      agents: [...staticAgents, ...dynamic],
    };
  }
}

async function canonicalCandidate(path, label) {
  const absolute = join(path);
  const existing = await lstat(absolute).catch((error) => {
    if (isMissing(error)) return null;
    throw new Error(`${label} could not be inspected (${error.code ?? "error"}).`);
  });
  if (existing?.isSymbolicLink()) throw new Error(`${label} must not be a symbolic link.`);
  if (existing && !existing.isDirectory()) throw new Error(`${label} must be a directory.`);
  let real;
  try {
    real = existing ? await realpath(absolute) : join(await realpath(dirname(absolute)), basename(absolute));
  } catch (error) {
    throw new Error(`${label} cannot be resolved inside an existing parent directory (${error.code ?? "error"}).`);
  }
  return { absolute, real, exists: Boolean(existing) };
}

// Build the store only after the policy root is proven safe against every
// directory the harness already uses. A rejection is a loud policy error, not
// a node failure: static ACP service continues and no feature is advertised.
export async function createRegistrationStore({
  policy,
  fromRoot,
  nodeId,
  staticAgents,
  workspaceRoot,
  stateRoot,
  tokenFile,
  log,
}) {
  const reject = (reason) => ({ store: null, reason });
  let root;
  try {
    root = await canonicalCandidate(fromRoot(policy.root), "The registration root");
  } catch (error) {
    return reject(error.message);
  }
  const conflicts = [];
  for (const [label, other] of [["workspaceRoot", workspaceRoot], ["stateRoot", stateRoot]]) {
    if (isPathInside(root.real, other) || isPathInside(other, root.real)) conflicts.push(label);
  }
  if (conflicts.length) return reject(`The registration root overlaps ${[...new Set(conflicts)].join(", ")}.`);
  if (isPathInside(tokenFile, root.real)) return reject("The registration root contains the connector token file.");
  for (const source of policy.sources) {
    if (!staticAgents.has(source)) return reject(`registration.sources references "${source}", which is not a static agent in this config.`);
  }
  if (!root.exists) {
    try {
      await mkdir(root.absolute, { mode: 0o700 });
    } catch (error) {
      return reject(`The registration root could not be created (${error.code ?? "error"}).`);
    }
  }
  let real;
  try {
    real = await realpath(root.absolute);
  } catch (error) {
    return reject(`The registration root could not be resolved (${error.code ?? "error"}).`);
  }
  if (real !== root.real) return reject("The registration root changed while it was being prepared.");
  const store = new RegistrationStore({
    root: real,
    nodeId,
    sources: policy.sources,
    maxAgents: policy.maxAgents ?? null,
    staticAgents,
    log,
  });
  try {
    await store.ensureSubdir("removed");
    await store.ensureSubdir("quarantine");
  } catch (error) {
    return reject(`The registration root is not usable: ${error.message}.`);
  }
  return { store, reason: null };
}
