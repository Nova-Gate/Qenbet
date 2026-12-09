import { access, copyFile, cp, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { constants as FS_CONSTANTS } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { hostname as systemHostname } from "node:os";
import { randomBytes, randomUUID } from "node:crypto";
import { AgentRuntime } from "./agent-runtime.mjs";
import { acpAttachmentBlock, allowedAttachmentTypes, AttachmentStore, attachmentMediaType, attachmentName, deliverAttachmentToWorkspace, isPreviewableMediaType, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE, needsWorkspaceDelivery, publicAttachment, workspaceDeliveryText } from "./attachments.mjs";
import { collectGeneratedFiles, prepareManagedOutbox, sweepGeneratedStaleRoot } from "./generated-files.mjs";
import { prepareIncomingDir, removeIncomingDir, validateRemotePull } from "./remote-generated.mjs";
import { normalizeForm, protocolValue, validateFormContent } from "./elicitation.mjs";
import { normalizeExecutionEvent } from "./execution-events.mjs";
import { looksLikeCredential, redactError } from "./redact.mjs";

const MAX_TURNS_PER_REQUEST = 6;
const MAX_DELEGATION_DEPTH = 2;
const MAX_DELEGATION_FANOUT = 3;
const MAX_TASK_TURNS = 6;
const DELEGATION_DIRECTIVE = /^[ \t]*@delegate[ \t]+@([^:\n]+?)[ \t]*:[ \t]*(.*?)[ \t]*$/iu;
const TEAM_NAME_LIMIT = 60;
const TEAM_PURPOSE_LIMIT = 240;
const COLORS = new Set(["yellow", "pink", "lavender"]);
const TRANSPORTS = new Set(["local-fake", "local-acp", "remote-acp"]);
const EXECUTION_FIELDS = ["nodeId", "transport", "command", "args", "env", "workspace", "state", "config", "centralWorkspace"];
const STATE_VERSION = 10;
const NODE_ID_LIMIT = 60;
const NODE_NAME_LIMIT = 60;
const NODE_HOSTNAME_LIMIT = 255;
const SINGLE_LINE = /[\u0000-\u001F\u007F]/;

// Node identity is the exact wire label from the connector handshake. Stored
// records and API bodies follow the same field contract; display names are
// UTF-16 text with no control characters. These helpers return a message so the
// caller can choose an HTTP problem or a fatal state-load error.
const nodeIdIssue = (value) => {
  if (typeof value !== "string" || !value) return "Node ID is required.";
  if (value !== value.trim()) return "Node ID must not have leading or trailing whitespace.";
  if (value.length > NODE_ID_LIMIT) return `Node ID must be at most ${NODE_ID_LIMIT} characters.`;
  if (SINGLE_LINE.test(value)) return "Node ID must be a single line without control characters.";
  // WHATWG path normalization collapses "." and ".." before routing, so such
  // a record could be created but never patched or deleted.
  if (/^\.+$/.test(value)) return "Node ID must not be a dot-only path segment.";
  return null;
};
const nodeNameIssue = (value) => {
  if (typeof value !== "string" || !value) return "Node name is required.";
  if (value !== value.trim()) return "Node name must not have leading or trailing whitespace.";
  if (value.length > NODE_NAME_LIMIT) return `Node name must be at most ${NODE_NAME_LIMIT} characters.`;
  if (SINGLE_LINE.test(value)) return "Node name must be a single line without control characters.";
  return null;
};
const isIsoTimestamp = (value) => typeof value === "string"
  && value.length <= 40
  && !SINGLE_LINE.test(value)
  && !Number.isNaN(Date.parse(value));
const isNodeHostname = (value) => typeof value === "string"
  && value.length > 0
  && value.length <= NODE_HOSTNAME_LIMIT
  && value === value.trim()
  && !SINGLE_LINE.test(value);

// The machine that runs the Hub is always offered as a node. Its label is
// derived from the machine's own hostname, never hardcoded: the short form
// (no trailing .local) is lower-cased and reduced to [a-z0-9_-] so it is a
// valid wire label. Anything unusable falls back to "local". The identity is
// only seeded when the registry has no node with that ID, so an existing
// record (or an operator rename) is never overwritten.
const LOCAL_NODE_FALLBACK_ID = "local";
export const localNodeIdentity = (hostname) => {
  const raw = typeof hostname === "string" ? hostname : "";
  const short = raw.trim().replace(/\.local$/i, "");
  const display = short.replace(/[\u0000-\u001F\u007F]/g, "").trim() || LOCAL_NODE_FALLBACK_ID;
  const sanitized = short.toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+/g, "")
    .slice(0, NODE_ID_LIMIT)
    .replace(/-+$/g, "");
  const nodeId = sanitized && !nodeIdIssue(sanitized) ? sanitized : LOCAL_NODE_FALLBACK_ID;
  return { nodeId, label: display };
};

const ensureLocalNode = (nodes, hostname, at) => {
  const { nodeId, label } = localNodeIdentity(hostname);
  if (nodes.some((node) => node.nodeId === nodeId)) return nodeId;
  const base = `This machine (${label})`;
  const taken = new Set(nodes.map((node) => node.name.toLowerCase()));
  let name = base.slice(0, NODE_NAME_LIMIT).trimEnd();
  if (taken.has(name.toLowerCase())) {
    for (let suffix = 2; ; suffix += 1) {
      const marker = ` (${suffix})`;
      const candidate = `${base.slice(0, NODE_NAME_LIMIT - marker.length).trimEnd()}${marker}`;
      if (!taken.has(candidate.toLowerCase())) {
        name = candidate;
        break;
      }
    }
  }
  nodes.push({
    nodeId,
    name,
    createdAt: at,
    updatedAt: at,
    lastVerifiedAt: null,
    lastVerifiedHostname: null,
  });
  return nodeId;
};
const canonicalField = (field, value) => {
  if (field === "args") return JSON.stringify(value ?? []);
  if (field === "env") {
    const entries = Object.entries(value ?? {}).sort(([left], [right]) => left.localeCompare(right));
    return JSON.stringify(Object.fromEntries(entries));
  }
  return value;
};
const sameFieldValue = (field, next, previous) => canonicalField(field, next) === canonicalField(field, previous);
const CREDENTIAL_NAME = /(^|_)(TOKEN|SECRET|PASSWORD|PASS|PASSWD|KEY|APIKEY|CREDENTIAL|CREDENTIALS|AUTH|BEARER|PAT|PRIVATE)(_|$)/i;
const CREDENTIAL_FLAG_SEGMENTS = new Set(["token", "secret", "password", "passwd", "key", "apikey", "auth", "bearer", "credential", "pat", "header"]);
function looksLikeCredentialFlag(argument) {
  if (!argument.startsWith("-")) return false;
  const name = argument.replace(/^-+/, "").split("=", 1)[0].toLowerCase();
  return name.split(/[-_]/).some((segment) => CREDENTIAL_FLAG_SEGMENTS.has(segment));
}
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const clean = (value, fallback = "") => typeof value === "string" ? value.trim() : fallback;
const GENERATED_CONFIG_MARKER = "qenbet-hub/1";
const GENERATED_NODE_AGENT_ID = /^a[0-9a-f]{32}$/;
const REGISTRATION_TITLE_LIMIT = 120;
const CONTROL_STATUS = {
  NODE_FEATURE_UNSUPPORTED: 501,
  REGISTRATION_DISABLED: 501,
  REGISTRATION_INVALID: 400,
  REGISTRATION_FAILED: 502,
  REGISTRATION_IO: 500,
  REGISTRATION_BUSY: 503,
  REGISTRATION_TIMEOUT: 504,
  REGISTRATION_ROLLED_BACK: 400,
  ROLLBACK_FAILED: 500,
  BOOTSTRAP_UNAVAILABLE: 409,
  BOOTSTRAP_INVALID: 409,
  GENERATED_CONFIG_IO: 500,
  GENERATED_CONFIG_EXISTS: 500,
  AGENT_NAME_TAKEN: 409,
  AGENT_EXISTS: 409,
  AGENT_STATIC: 409,
  AGENT_UNKNOWN: 409,
  AGENT_REMOVED: 409,
  AGENT_LIMIT: 409,
  AGENT_BUSY: 409,
  SOURCE_UNAVAILABLE: 409,
  NODE_UNREACHABLE: 502,
};
const controlProblem = (message, code, status = CONTROL_STATUS[code] ?? 502, details = undefined) => {
  const error = problem(message, status);
  error.code = code;
  if (details) error.details = details;
  return error;
};
const registrationTitleIssue = (value) => {
  if (typeof value !== "string" || !value) return "Agent title is required.";
  if (value !== value.trim()) return "Agent title must not have leading or trailing whitespace.";
  if (value.length > REGISTRATION_TITLE_LIMIT) return `Agent title must be at most ${REGISTRATION_TITLE_LIMIT} characters.`;
  if (/[\u0000-\u001F\u007F\u2028\u2029]/.test(value)) return "Agent title must be one line without control characters.";
  return null;
};
const nodeLooksUnreachable = (error) => /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|could not connect|timed out|no handshake response/i.test(String(error?.message ?? ""))
  || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH"].includes(error?.code);
// A control failure without a node result does not prove the request was not
// applied. The local ACP client rejects without a code (closed sideband,
// exited proxy, unsendable frame); the remote proxy maps a dropped node
// connection to CONTROL_FAILED ("The control connection closed."); a raw
// socket failure carries its syscall code. Any of those can follow a request
// the node already processed, so they are reconciled like a timeout. A
// structured node error keeps its own code and stays definitive.
const SOCKET_FAILURE_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"]);
const registrationOutcomeUnknown = (error) => Boolean(error) && (
  error.code === "REGISTRATION_TIMEOUT"
  || /timed out/i.test(String(error.message ?? ""))
  || error.code === undefined
  || error.code === null
  || error.code === "CONTROL_FAILED"
  || SOCKET_FAILURE_CODES.has(error.code)
);
const MAX_WARNING_ENTRIES = 20;
const MAX_WARNING_PATH = 120;
const MAX_WARNING_REASON = 200;
const truncateWarning = (value, limit) => {
  const text = String(value ?? "");
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};
const redactWorkspaceRoots = (value, roots) => {
  let text = String(value ?? "");
  for (const root of roots) {
    if (!root) continue;
    for (const variant of new Set([root, root.replaceAll("\\", "/")])) {
      if (variant) text = text.split(variant).join("<workspace>");
    }
  }
  return text;
};

// The internal delivery record keeps the absolute agent-workspace path for
// diagnostics, but the state API exposes only the mode and attachment identity.
const publicExecution = (execution) => {
  if (!Array.isArray(execution.attachmentDelivery)) return execution;
  return {
    ...execution,
    attachmentDelivery: execution.attachmentDelivery.map(({ path: _path, ...rest }) => rest),
  };
};

// State v8 adds generated-file provenance. Existing attachments (and their
// public snapshots on old messages) migrate to upload with null fields.
const normalizeStoredAttachment = (attachment) => {
  const generated = attachment?.origin === "generated";
  return {
    ...attachment,
    origin: generated ? "generated" : "upload",
    agentId: generated ? (attachment.agentId ?? null) : null,
    executionId: generated ? (attachment.executionId ?? null) : null,
    width: attachment.width ?? null,
    height: attachment.height ?? null,
  };
};

const defaultAgents = () => [
  {
    id: "mini-fake",
    name: "Mini Fake",
    nodeId: "mac-mini",
    transport: "local-fake",
    workspace: "runtime/hub/mini-workspace",
    state: "runtime/hub/mini-state",
    centralWorkspace: "runtime/hub/mini-central",
    color: "yellow",
    enabled: true,
  },
  {
    id: "dell-fake",
    name: "Dell Fake",
    nodeId: "demo-dell",
    transport: "remote-acp",
    config: "config/agent.demo.json",
    centralWorkspace: "runtime/hub/dell-central",
    color: "pink",
    enabled: true,
  },
];

// State v10 makes the node registry authoritative. A v9 file has no registry,
// so one record is derived per unique valid agent node label. Invalid or blank
// labels get no record: those agents stay visible but unregistered and fail
// closed at execution. Display-name collisions are repaired with a numeric
// suffix; the wire label itself is never altered.
const deriveNodes = (definitions, migratedAt) => {
  const nodes = [];
  const labels = new Set();
  const names = new Set();
  for (const definition of definitions) {
    const nodeId = definition?.nodeId;
    if (nodeIdIssue(nodeId) || labels.has(nodeId)) continue;
    labels.add(nodeId);
    let name = nodeId;
    if (names.has(name.toLowerCase())) {
      for (let suffix = 2; ; suffix += 1) {
        const marker = ` (${suffix})`;
        const candidate = `${nodeId.slice(0, NODE_NAME_LIMIT - marker.length).trimEnd()}${marker}`;
        if (!names.has(candidate.toLowerCase())) {
          name = candidate;
          break;
        }
      }
    }
    names.add(name.toLowerCase());
    nodes.push({
      nodeId,
      name,
      createdAt: migratedAt,
      updatedAt: migratedAt,
      lastVerifiedAt: null,
      lastVerifiedHostname: null,
    });
  }
  return nodes;
};

const normalizeStoredNodes = (stored) => {
  if (!Array.isArray(stored)) throw new Error("Hub state is invalid: version 10 requires a nodes array.");
  const nodes = stored.map((record, index) => {
    const label = `Hub state is invalid: nodes[${index}]`;
    if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error(`${label} must be an object.`);
    const idIssue = nodeIdIssue(record.nodeId);
    if (idIssue) throw new Error(`${label}: ${idIssue}`);
    const nameIssue = nodeNameIssue(record.name);
    if (nameIssue) throw new Error(`${label}: ${nameIssue}`);
    for (const key of ["createdAt", "updatedAt"]) {
      if (!isIsoTimestamp(record[key])) throw new Error(`${label}.${key} must be an ISO timestamp.`);
    }
    const verifiedAt = record.lastVerifiedAt;
    const verifiedHostname = record.lastVerifiedHostname;
    const hasVerifiedAt = verifiedAt !== null;
    const hasVerifiedHostname = verifiedHostname !== null;
    if (hasVerifiedAt !== hasVerifiedHostname) {
      throw new Error(`${label} must provide both lastVerifiedAt and lastVerifiedHostname, or neither.`);
    }
    if (hasVerifiedAt && !isIsoTimestamp(verifiedAt)) throw new Error(`${label}.lastVerifiedAt must be null or an ISO timestamp.`);
    if (hasVerifiedHostname && !isNodeHostname(verifiedHostname)) {
      throw new Error(`${label}.lastVerifiedHostname must be null or a single-line hostname.`);
    }
    return {
      nodeId: record.nodeId,
      name: record.name,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastVerifiedAt: hasVerifiedAt ? verifiedAt : null,
      lastVerifiedHostname: hasVerifiedHostname ? verifiedHostname : null,
    };
  });
  const labels = new Set();
  const names = new Set();
  for (const node of nodes) {
    if (labels.has(node.nodeId)) throw new Error(`Hub state is invalid: duplicate node ID ${node.nodeId}.`);
    labels.add(node.nodeId);
    const folded = node.name.toLowerCase();
    if (names.has(folded)) throw new Error(`Hub state is invalid: duplicate node name ${node.name}.`);
    names.add(folded);
  }
  return nodes;
};

const armyRoom = () => ({
  id: "army",
  name: "Army",
  purpose: "One room for every agent and every machine.",
  global: true,
  agentIds: [],
});

// `local-opencode` was retired in favour of the generic `local-acp` transport.
// Persisted definitions are migrated in place when their stored launch data is
// sufficient; otherwise they are kept but marked misconfigured so startup never
// crashes and the old definition cannot silently fall through to another path.
function migrateRetiredDefinition(agent) {
  if (!agent || agent.transport !== "local-opencode") return { definition: agent, error: null };
  const command = typeof agent.command === "string" ? agent.command.trim() : "";
  const workspace = typeof agent.centralWorkspace === "string" ? agent.centralWorkspace.trim() : "";
  if (command && workspace) {
    return {
      definition: {
        ...agent,
        transport: "local-acp",
        args: Array.isArray(agent.args) ? agent.args : ["acp"],
        env: agent.env && typeof agent.env === "object" && !Array.isArray(agent.env) ? agent.env : {},
      },
      error: null,
    };
  }
  return {
    definition: { ...agent, transport: "local-acp", command: "", args: [], env: {} },
    error: "This agent used the retired OpenCode transport and cannot be migrated because its command or workspace is missing. Reconfigure it as a Custom ACP agent or remove it.",
  };
}

export class Hub {
  constructor({
    root,
    statePath,
    agents = null,
    approvalTimeoutMs = 600_000,
    shutdownGraceMs = 5_000,
    requestTimeoutMs = 120_000,
    promptIdleTimeoutMs = 600_000,
    promptAbsoluteTimeoutMs = 1_800_000,
    cancelGraceMs = 2_000,
    descendantPollMs = 250,
    descendantSweepGraceMs = 1_500,
    attachmentTtlMs = 86_400_000,
    attachmentGcIntervalMs = 3_600_000,
    hostname = systemHostname(),
  }) {
    this.root = root;
    this.statePath = statePath;
    this.configuredAgents = agents;
    this.hostname = hostname;
    this.approvalTimeoutMs = approvalTimeoutMs;
    this.shutdownGraceMs = shutdownGraceMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.promptIdleTimeoutMs = promptIdleTimeoutMs;
    this.promptAbsoluteTimeoutMs = promptAbsoluteTimeoutMs;
    this.cancelGraceMs = cancelGraceMs;
    this.descendantPollMs = descendantPollMs;
    this.descendantSweepGraceMs = descendantSweepGraceMs;
    this.attachmentTtlMs = attachmentTtlMs;
    this.attachmentGcIntervalMs = attachmentGcIntervalMs;
    this.attachmentGcTimer = null;
    this.attachmentCollection = null;
    this.stopping = false;
    this.listeners = new Set();
    this.state = null;
    this.localNodeId = null;
    this.runtime = null;
    this.saveQueue = Promise.resolve();
    this.pendingApprovals = new Map();
    this.approvalTimers = new Map();
    this.pendingAttachmentUploads = new Map();
    this.synthesizingTasks = new Set();
    this.attachmentStore = new AttachmentStore(resolve(dirname(statePath), "attachments"));
  }

  async load() {
    let saved = null;
    let savedVersion = 0;
    try {
      saved = JSON.parse(await readFile(this.statePath, "utf8"));
      if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("Hub state must be a JSON object.");
      const numericVersion = typeof saved.version === "number" ? saved.version : Number(saved.version ?? 0);
      savedVersion = Number.isFinite(numericVersion) ? numericVersion : 0;
      // A newer file must never be downgraded: this fixed-shape v10 loader
      // would silently drop newer-only data on its next save. Refuse before
      // any backup write or state rewrite, leaving the original bytes intact.
      if (savedVersion > STATE_VERSION) {
        throw new Error(`Hub state version ${savedVersion} is newer than this build supports (${STATE_VERSION}); the original file was left unchanged.`);
      }
      await copyFile(this.statePath, `${this.statePath}.load-backup`);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw new Error(`Hub state could not be loaded; the original file was left unchanged: ${redactError(error.message)}`);
      }
    }
    if (saved && savedVersion < STATE_VERSION) {
      // One durable rollback point per state file. COPYFILE_EXCL keeps a later
      // start from overwriting the true pre-upgrade snapshot.
      try {
        await copyFile(this.statePath, `${this.statePath}.v9-pre-v10`, FS_CONSTANTS.COPYFILE_EXCL);
      } catch (error) {
        if (error.code !== "EEXIST") throw new Error(`Hub state could not be backed up before migration: ${redactError(error.message)}`);
      }
    }
    const seededAgents = this.configuredAgents ?? defaultAgents();
    const retiredErrors = new Map();
    const definitions = (saved?.agentDefinitions ?? seededAgents).map((agent) => {
      const migrated = migrateRetiredDefinition(agent);
      if (migrated.error && migrated.definition?.id) retiredErrors.set(migrated.definition.id, migrated.error);
      return migrated.definition;
    });
    const migratedAt = new Date().toISOString();
    const nodes = savedVersion >= STATE_VERSION ? normalizeStoredNodes(saved?.nodes) : deriveNodes(definitions, migratedAt);
    // Every Hub run offers the machine it runs on as a node. Seeding is
    // additive and idempotent: an existing record with the derived ID is
    // never renamed, re-derived, or overwritten, and its verification
    // observation is preserved.
    this.localNodeId = ensureLocalNode(nodes, this.hostname, migratedAt);
    const savedRooms = Array.isArray(saved?.rooms) && saved.rooms.length ? saved.rooms : [saved?.room ?? armyRoom()];
    const rooms = savedRooms.map((room) => ({
      ...room,
      global: room.id === "army" ? true : Boolean(room.global),
      agentIds: Array.isArray(room.agentIds) ? room.agentIds : [],
    }));
    if (!rooms.some((room) => room.id === "army")) rooms.unshift(armyRoom());
    const teams = (Array.isArray(saved?.teams) ? saved.teams : [])
      .filter((team) => team && typeof team === "object" && typeof team.id === "string" && typeof team.name === "string")
      .map((team) => ({
        id: team.id,
        name: team.name,
        purpose: typeof team.purpose === "string" ? team.purpose : "",
        leadAgentId: typeof team.leadAgentId === "string" ? team.leadAgentId : null,
        memberIds: Array.isArray(team.memberIds) ? [...new Set(team.memberIds.filter((id) => typeof id === "string"))] : [],
        enabled: team.enabled !== false,
      }));
    const savedExecutions = Array.isArray(saved?.executions) ? saved.executions : [];
    const tasks = (Array.isArray(saved?.tasks) ? saved.tasks : [])
      .filter((task) => task && typeof task === "object" && typeof task.id === "string")
      .map((task) => {
        const rootExecutionIds = Array.isArray(task.rootExecutionIds) ? task.rootExecutionIds.filter((id) => typeof id === "string") : [];
        // State v9 gained a per-task turn budget. Older tasks derive the charge
        // from their persisted executions once; later loads preserve it, so a
        // restart never re-charges an already-counted turn.
        const derivedTurns = savedExecutions.filter((execution) => execution && (execution.taskId === task.id || rootExecutionIds.includes(execution.id)) && !execution.retryOf).length;
        return {
          id: task.id,
          roomId: typeof task.roomId === "string" ? task.roomId : "army",
          originId: typeof task.originId === "string" ? task.originId : null,
          teamId: typeof task.teamId === "string" ? task.teamId : null,
          teamName: typeof task.teamName === "string" ? task.teamName : "",
          ownerAgentId: typeof task.ownerAgentId === "string" ? task.ownerAgentId : null,
          ownerAgentName: typeof task.ownerAgentName === "string" ? task.ownerAgentName : null,
          status: typeof task.status === "string" ? task.status : "queued",
          rootExecutionIds,
          synthesisMessageId: typeof task.synthesisMessageId === "string" ? task.synthesisMessageId : null,
          turnsUsed: Number.isInteger(task.turnsUsed) && task.turnsUsed >= 0 ? task.turnsUsed : derivedTurns,
          maxTurns: Number.isInteger(task.maxTurns) && task.maxTurns > 0 ? task.maxTurns : MAX_TASK_TURNS,
          createdAt: task.createdAt ?? null,
          updatedAt: task.updatedAt ?? null,
          completedAt: task.completedAt ?? null,
        };
      });
    const recoveredAt = new Date().toISOString();
    const executions = (saved?.executions ?? []).map((execution) => {
      // State v9 adds optional delegation/team provenance. Older executions
      // load with null/zero defaults; originId remains the root for top-level work.
      const withEvents = {
        ...execution,
        events: Array.isArray(execution.events) ? execution.events : [],
        rootOriginId: execution.rootOriginId ?? execution.originId ?? null,
        parentExecutionId: execution.parentExecutionId ?? null,
        depth: Number.isInteger(execution.depth) && execution.depth >= 0 ? execution.depth : 0,
        delegatedBy: execution.delegatedBy ?? null,
        taskId: execution.taskId ?? null,
        teamId: execution.teamId ?? null,
      };
      if (!["queued", "running", "waiting"].includes(execution.status)) return withEvents;
      const error = "The hub restarted before this execution finished; its outcome is unknown and it was not rerun.";
      return {
        ...withEvents,
        status: "unknown",
        updatedAt: recoveredAt,
        endedAt: recoveredAt,
        error,
        history: [...(execution.history ?? []), { from: execution.status, to: "unknown", at: recoveredAt, error }],
      };
    });
    const approvals = (saved?.approvals ?? []).map((approval) => {
      if (approval.status !== "pending") return approval;
      return {
        ...approval,
        status: "interrupted",
        updatedAt: recoveredAt,
        resolvedAt: recoveredAt,
        error: "The hub restarted before this decision was answered; the execution outcome is unknown.",
      };
    });
    const savedReceipts = saved?.receipts ?? {};
    const legacyReceipts = !saved?.version || Number(saved.version) < 7;
    const receipts = {};
    for (const [key, messageId] of Object.entries(savedReceipts)) {
      if (!legacyReceipts) {
        receipts[key] = messageId;
        continue;
      }
      const roomId = (saved?.messages ?? []).find((message) => message.id === messageId)?.roomId ?? "army";
      receipts[`${roomId}:${key}`] = messageId;
    }
    this.state = {
      version: STATE_VERSION,
      nodes,
      rooms,
      agentDefinitions: definitions.map((agent) => ({ ...agent, enabled: agent.enabled !== false })),
      teams,
      tasks,
      agents: definitions.map((definition) => {
        const savedAgent = saved?.agents?.find((agent) => agent.id === definition.id);
        const health = savedAgent?.health?.status === "checking" ? null : savedAgent?.health;
        const retiredError = retiredErrors.get(definition.id);
        return {
          id: definition.id,
          sessionId: savedAgent?.sessionId ?? null,
          health: retiredError
            ? { status: "misconfigured", checkedAt: null, error: retiredError }
            : health ?? { status: definition.enabled === false ? "disabled" : "unknown", checkedAt: null, error: null },
        };
      }),
      messages: (saved?.messages ?? [{
        id: randomUUID(),
        roomId: "army",
        authorId: "system",
        authorType: "system",
        text: "Army room ready. Mention an agent or @everyone. No accounts, external APIs, or paid model calls are used in this demo.",
        createdAt: new Date().toISOString(),
      }]).map((message) => ({
        ...message,
        roomId: message.roomId ?? "army",
        ...(Array.isArray(message.attachments) ? { attachments: message.attachments.map(normalizeStoredAttachment) } : {}),
      })),
      executions,
      approvals,
      attachments: (saved?.attachments ?? []).map(normalizeStoredAttachment),
      attachmentReceipts: saved?.attachmentReceipts ?? {},
      receipts,
    };
    const knownMessageIds = new Set(this.state.messages.map((message) => message.id));
    for (const [key, messageId] of Object.entries(this.state.receipts)) {
      if (!knownMessageIds.has(messageId)) delete this.state.receipts[key];
    }
    this.runtime = new AgentRuntime({
      root: this.root,
      agents: this.state.agentDefinitions,
      onSession: async (agentId, sessionId) => {
        const agent = this.state.agents.find((candidate) => candidate.id === agentId);
        if (!agent) return;
        agent.sessionId = sessionId;
        await this.save();
        this.emit("change");
      },
      onRequest: (request) => this.requestApproval(request),
      onNotification: (notification) => this.recordExecutionEvent(notification),
      onVerified: (nodeId, hostname) => this.recordNodeVerification(nodeId, hostname),
      requestTimeoutMs: this.requestTimeoutMs,
      promptIdleTimeoutMs: this.promptIdleTimeoutMs,
      promptAbsoluteTimeoutMs: this.promptAbsoluteTimeoutMs,
      cancelGraceMs: this.cancelGraceMs,
      descendantPollMs: this.descendantPollMs,
      descendantSweepGraceMs: this.descendantSweepGraceMs,
    });
    await mkdir(dirname(this.statePath), { recursive: true });
    await this.attachmentStore.init();
    await this.sweepIncomingDirs().catch(() => {});
    await this.collectAbandonedAttachments(Date.now(), { temporaryOlderThanMs: 0, orphanOlderThanMs: 0 });
    await this.save();
    await this.reconcileTasks();
    if (this.attachmentGcIntervalMs > 0) {
      this.attachmentGcTimer = setInterval(() => {
        this.collectAbandonedAttachments().catch((error) => {
          console.error(`Attachment sweep failed: ${redactError(error.message)}`);
        });
      }, this.attachmentGcIntervalMs);
      this.attachmentGcTimer.unref();
    }
  }

  snapshot() {
    const nodeIds = new Set((this.state.nodes ?? []).map((node) => node.nodeId));
    return {
      rooms: this.state.rooms,
      nodes: this.state.nodes ?? [],
      // The machine this Hub runs on. Presentation uses it to treat the row as
      // local (no remote self-service action); it is not part of the persisted
      // node record shape.
      localNodeId: this.localNodeId,
      agents: this.state.agentDefinitions.map((definition) => {
        const session = this.state.agents.find((agent) => agent.id === definition.id);
        return {
          ...definition,
          nodeRegistered: nodeIds.has(definition.nodeId),
          sessionReady: Boolean(session?.sessionId),
          health: session?.health ?? { status: definition.enabled ? "unknown" : "disabled", checkedAt: null, error: null },
        };
      }),
      messages: this.state.messages,
      executions: this.state.executions.map(publicExecution),
      approvals: this.state.approvals,
      teams: this.state.teams ?? [],
      tasks: this.state.tasks ?? [],
      attachments: this.state.attachments.map(publicAttachment),
      attachmentTypes: allowedAttachmentTypes(),
      limits: {
        maxTurnsPerRequest: MAX_TURNS_PER_REQUEST,
        maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
        maxAttachmentsPerMessage: MAX_ATTACHMENTS_PER_MESSAGE,
        maxDelegationDepth: MAX_DELEGATION_DEPTH,
        maxDelegationFanout: MAX_DELEGATION_FANOUT,
        maxTaskTurns: MAX_TASK_TURNS,
      },
    };
  }

  listTeams() {
    return { teams: this.state.teams };
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(type) {
    for (const listener of this.listeners) listener(type);
  }

  save() {
    const operation = this.saveQueue.catch(() => {}).then(async () => {
      const temporary = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
      await writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
      await rename(temporary, this.statePath);
    });
    this.saveQueue = operation;
    return operation;
  }

  room(roomId) {
    const room = this.state.rooms.find((candidate) => candidate.id === roomId);
    if (!room) throw problem("Room not found.", 404);
    return room;
  }

  members(room) {
    return this.state.agentDefinitions.filter((agent) => agent.enabled && (room.global || room.agentIds.includes(agent.id)));
  }

  resolveMentions(text, room) {
    const members = this.members(room);
    let rest = text.trimStart().toLowerCase();
    if (!rest.startsWith("@")) return { agentIds: [], teamIds: [] };
    const memberIds = new Set(members.map((agent) => agent.id));
    // Consume every known name, including disabled or out-of-room targets. A
    // matched target that is not an enabled room member yields no recipients
    // and must not fall through to the bare @everyone keyword.
    const targets = [
      ...this.state.teams.map((team) => ({
        type: "team",
        id: team.id,
        name: team.name.toLowerCase(),
        enabled: team.enabled,
        expansion: team.enabled ? team.memberIds.filter((id) => memberIds.has(id)) : [],
      })),
      ...this.state.agentDefinitions.map((agent) => {
        const active = agent.enabled && memberIds.has(agent.id);
        return {
          type: "agent",
          id: agent.id,
          name: agent.name.toLowerCase(),
          enabled: active,
          expansion: active ? [agent.id] : [],
        };
      }),
    ];
    const selected = [];
    const everyoneEnd = 9;
    while (rest.startsWith("@")) {
      const match = targets
        .filter(({ name }) => rest.startsWith(`@${name}`))
        .map((target) => ({ target, end: 1 + target.name.length }))
        .filter(({ end }) => !/^[\p{L}\p{N}_@]/u.test(rest.slice(end)))
        .sort((left, right) => right.end - left.end)[0];
      // A team or agent name wins when it extends past the bare keyword. Only
      // a standalone word-boundary "@everyone" selects the whole room.
      if (/^@everyone(?![\p{L}\p{N}_@])/u.test(rest) && (!match || match.end <= everyoneEnd)) {
        selected.push({ type: "everyone", expansion: members.map((agent) => agent.id) });
        rest = rest.slice(everyoneEnd).replace(/^[\s,;:.!?]+/u, "");
        continue;
      }
      if (!match) break;
      selected.push(match.target);
      rest = rest.slice(match.end).replace(/^[\s,;:.!?]+/u, "");
    }
    const agentIds = [];
    const teamIds = [];
    for (const target of selected) {
      if (target.type === "team" && target.enabled) teamIds.push(target.id);
      for (const agentId of target.expansion) agentIds.push(agentId);
    }
    return { agentIds: [...new Set(agentIds)], teamIds: [...new Set(teamIds)] };
  }

  recipients(text, room) {
    return this.resolveMentions(text, room).agentIds;
  }

  roomName(value, excludeId = null) {
    const name = clean(value);
    if (!name) throw problem("Room name is required.");
    if (name.length > 80) throw problem("Room name is too long.");
    if (this.state.rooms.some((room) => room.id !== excludeId && room.name.toLowerCase() === name.toLowerCase())) {
      throw problem("A room with that name already exists.", 409);
    }
    return name;
  }

  roomPurpose(value, fallback = "A focused room for coordinated work.") {
    const purpose = clean(value, fallback);
    if (purpose.length > 240) throw problem("Room purpose is too long.");
    return purpose;
  }

  roomMembers(agentIds) {
    if (!Array.isArray(agentIds)) throw problem("Room members must be an array.");
    const known = new Set(this.state.agentDefinitions.map((agent) => agent.id));
    const members = [...new Set(agentIds)];
    if (members.some((id) => typeof id !== "string" || !known.has(id))) throw problem("Room contains an unknown agent.");
    return members;
  }

  listNodes() {
    return this.state.nodes ?? [];
  }

  node(nodeId) {
    const node = (this.state.nodes ?? []).find((candidate) => candidate.nodeId === nodeId);
    if (!node) throw problem("Node not found.", 404);
    return node;
  }

  nodeRegistered(nodeId) {
    return (this.state.nodes ?? []).some((candidate) => candidate.nodeId === nodeId);
  }

  normalizeNodeName(value, excludeNodeId = null) {
    const issue = nodeNameIssue(value);
    if (issue) throw problem(issue);
    if ((this.state.nodes ?? []).some((node) => node.nodeId !== excludeNodeId && node.name.toLowerCase() === value.toLowerCase())) {
      throw problem("A node with that name already exists.", 409);
    }
    return value;
  }

  normalizeNewNodeId(value) {
    const issue = nodeIdIssue(value);
    if (issue) throw problem(issue);
    if ((this.state.nodes ?? []).some((node) => node.nodeId === value)) throw problem("A node with that ID already exists.", 409);
    return value;
  }

  async createNode(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw problem("A node body is required.");
    const nodeId = this.normalizeNewNodeId(input.nodeId);
    const name = input.name === undefined ? this.normalizeNodeName(nodeId) : this.normalizeNodeName(input.name);
    const at = new Date().toISOString();
    const node = {
      nodeId,
      name,
      createdAt: at,
      updatedAt: at,
      lastVerifiedAt: null,
      lastVerifiedHostname: null,
    };
    this.state.nodes.push(node);
    try {
      await this.save();
    } catch (error) {
      this.state.nodes = this.state.nodes.filter((candidate) => candidate !== node);
      throw error;
    }
    this.emit("change");
    return node;
  }

  async updateNode(nodeId, input) {
    const node = this.node(nodeId);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw problem("A node update body is required.");
    if (input.nodeId !== undefined) throw problem("A node's ID cannot be changed.");
    if (input.name === undefined) throw problem("Node name is required.");
    const name = this.normalizeNodeName(input.name, nodeId);
    const previous = { name: node.name, updatedAt: node.updatedAt };
    node.name = name;
    node.updatedAt = new Date().toISOString();
    try {
      await this.save();
    } catch (error) {
      Object.assign(node, previous);
      throw error;
    }
    this.emit("change");
    return node;
  }

  async removeNode(nodeId) {
    const node = this.node(nodeId);
    const referenced = this.state.agentDefinitions.filter((agent) => agent.nodeId === nodeId);
    if (referenced.length) {
      const listed = referenced.map((agent) => `${agent.name} (${agent.id})`).join(", ");
      throw problem(`Node ${nodeId} is used by ${referenced.length} agent${referenced.length === 1 ? "" : "s"}: ${listed}. Reassign or remove ${referenced.length === 1 ? "that agent" : "those agents"} first.`, 409);
    }
    const index = this.state.nodes.indexOf(node);
    this.state.nodes.splice(index, 1);
    try {
      await this.save();
    } catch (error) {
      this.state.nodes.splice(index, 0, node);
      throw error;
    }
    this.emit("change");
    return { removed: nodeId };
  }

  // The only writer of lastVerified*: called after an authenticated,
  // label-matching `qenbet/node/describe` on the remote connector's control
  // channel. A node that is not registered is ignored, never auto-created.
  async recordNodeVerification(nodeId, hostname) {
    const node = (this.state.nodes ?? []).find((candidate) => candidate.nodeId === nodeId);
    if (!node || !isNodeHostname(hostname)) return false;
    node.lastVerifiedAt = new Date().toISOString();
    node.lastVerifiedHostname = hostname;
    try {
      await this.save();
    } catch (error) {
      console.error(`Node verification could not be saved: ${redactError(error.message)}`);
      return false;
    }
    this.emit("change");
    return true;
  }

  // ---- Self-service node agents -------------------------------------------
  // A registration is two records: the node's identity file and the Hub's
  // agent definition with a generated connector config. The node bearer token
  // stays the only authority; the Hub never supplies a command, arguments,
  // environment, workspace, or state path. The generated config lives beside
  // the operator's existing bootstrap connector config, never in a directory
  // derived from the raw node ID.

  async bootstrapForNode(nodeId, { excludeAgentId = null } = {}) {
    this.node(nodeId);
    const candidates = this.state.agentDefinitions.filter((agent) => agent.nodeId === nodeId
      && agent.transport === "remote-acp"
      && typeof agent.config === "string"
      && agent.config
      && agent.id !== excludeAgentId);
    const ordered = [
      ...candidates.filter((agent) => agent.enabled !== false),
      ...candidates.filter((agent) => agent.enabled === false),
    ];
    if (!ordered.length) {
      throw controlProblem(`Node "${nodeId}" has no remote ACP agent to use as a connection source. Add one manually first.`, "BOOTSTRAP_UNAVAILABLE", 409);
    }
    const failures = [];
    for (const agent of ordered) {
      const configPath = resolve(this.root, agent.config);
      let config;
      try {
        config = JSON.parse(await readFile(configPath, "utf8"));
      } catch (error) {
        failures.push(`${agent.name}: ${error.code === "ENOENT" ? "connector config does not exist" : "connector config is not readable JSON"}`);
        continue;
      }
      if (!config || typeof config !== "object" || Array.isArray(config)) {
        failures.push(`${agent.name}: connector config must be a JSON object`);
        continue;
      }
      if (typeof config.host !== "string" || !config.host || config.host !== config.host.trim()
        || /[\u0000-\u001F\u007F]/.test(config.host)
        || !Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) {
        failures.push(`${agent.name}: connector config must declare host and port (an endpoints-only bootstrap is not supported for registration)`);
        continue;
      }
      if (typeof config.tokenFile !== "string" || !config.tokenFile || config.tokenFile.includes("\u0000")) {
        failures.push(`${agent.name}: connector config must declare tokenFile`);
        continue;
      }
      const tokenFile = resolve(dirname(configPath), "..", config.tokenFile);
      try {
        await access(tokenFile, FS_CONSTANTS.R_OK);
      } catch {
        failures.push(`${agent.name}: token file is not readable`);
        continue;
      }
      return {
        agent,
        config,
        configPath,
        configDir: dirname(configPath),
        tokenFile,
        nodeAgentId: typeof config.agentId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(config.agentId) ? config.agentId : null,
      };
    }
    throw controlProblem(`Node "${nodeId}" has no usable remote ACP connection source for self-service registration: ${failures.join("; ")}.`, "BOOTSTRAP_INVALID", 409);
  }

  async listNodeAgents(nodeId) {
    this.node(nodeId);
    const base = {
      nodeId,
      reachable: false,
      supported: false,
      registrationEnabled: false,
      maxAgents: null,
      sources: [],
      agents: [],
      bootstrapAgentId: null,
      error: null,
    };
    let bootstrap;
    try {
      bootstrap = await this.bootstrapForNode(nodeId);
    } catch (error) {
      return { ...base, error: { code: error.code ?? "BOOTSTRAP_UNAVAILABLE", message: error.message } };
    }
    base.bootstrapAgentId = bootstrap.nodeAgentId;
    let result;
    try {
      result = await this.runtime.controlRequest(bootstrap.agent.id, "qenbet/agents/list", {}, 20_000);
    } catch (error) {
      if (error.code === "NODE_FEATURE_UNSUPPORTED" || error.code === "REGISTRATION_DISABLED") {
        return { ...base, reachable: true, error: { code: error.code, message: error.message } };
      }
      if (nodeLooksUnreachable(error)) {
        return {
          ...base,
          error: { code: "NODE_UNREACHABLE", message: `Node "${nodeId}" is unreachable. Check that it is running and retry.` },
        };
      }
      return {
        ...base,
        reachable: true,
        error: { code: typeof error.code === "string" ? error.code : "NODE_CONTROL_FAILED", message: redactError(error.message) },
      };
    }
    if (!result || result.supported === false) {
      return {
        ...base,
        reachable: true,
        error: {
          code: "NODE_FEATURE_UNSUPPORTED",
          message: "This node's software does not support self-service registration; upgrade the node or add an agent manually.",
        },
      };
    }
    return {
      ...base,
      reachable: true,
      supported: true,
      registrationEnabled: true,
      maxAgents: Number.isInteger(result.maxAgents) ? result.maxAgents : null,
      sources: Array.isArray(result.sources) ? result.sources.filter((source) => typeof source === "string") : [],
      agents: Array.isArray(result.agents) ? result.agents : [],
    };
  }

  async prepareGeneratedDir(configDir) {
    let base;
    try {
      base = await realpath(configDir);
    } catch {
      throw controlProblem("The connector config directory is not accessible.", "BOOTSTRAP_INVALID", 409);
    }
    const directory = join(base, "generated");
    const existing = await lstat(directory).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existing?.isSymbolicLink()) {
      throw controlProblem("The generated config directory must not be a symbolic link.", "GENERATED_CONFIG_IO", 500);
    }
    if (existing && !existing.isDirectory()) {
      throw controlProblem("The generated config path is not a directory.", "GENERATED_CONFIG_IO", 500);
    }
    if (!existing) {
      try {
        await mkdir(directory, { mode: 0o700 });
      } catch (error) {
        throw controlProblem(`The generated config directory could not be created (${error.code ?? "error"}).`, "GENERATED_CONFIG_IO", 500);
      }
    }
    const real = await realpath(directory);
    if (real !== directory) {
      throw controlProblem("The generated config directory must resolve directly beside the bootstrap config.", "GENERATED_CONFIG_IO", 500);
    }
    return real;
  }

  async writeGeneratedConfig(path, value) {
    const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
    try {
      let handle;
      try {
        handle = await open(temporary, "wx", 0o600);
        await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
        await handle.sync();
      } catch (error) {
        throw controlProblem(`The generated connector config could not be written (${error.code ?? "error"}).`, "GENERATED_CONFIG_IO", 500);
      } finally {
        await handle?.close().catch(() => {});
      }
      try {
        await link(temporary, path);
      } catch (error) {
        if (error.code === "EEXIST") {
          throw controlProblem("A generated connector config already exists for the allocated agent ID.", "GENERATED_CONFIG_EXISTS", 500);
        }
        throw controlProblem(`The generated connector config could not be published (${error.code ?? "error"}).`, "GENERATED_CONFIG_IO", 500);
      }
    } finally {
      // A failed write or fsync must not leave a temporary connector file behind.
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  storableConfigPath(path) {
    const stored = relative(this.root, path);
    return stored && !stored.startsWith("..") && !isAbsolute(stored) ? stored : path;
  }

  async rollbackNodeRegistration(bootstrap, nodeAgentId, finalPath) {
    let node = false;
    let config = false;
    try {
      await this.runtime.controlRequest(bootstrap.agent.id, "qenbet/agents/unregister", { agentId: nodeAgentId }, 10_000);
      node = true;
    } catch (error) {
      if (error.code === "AGENT_UNKNOWN") node = true;
    }
    if (node) {
      try {
        await rm(finalPath, { force: true });
        config = true;
      } catch {
        config = false;
      }
    }
    return { node, config };
  }

  async registerNodeAgent(nodeId, input) {
    this.node(nodeId);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw problem("A registration body is required.");
    const name = clean(input.name);
    if (!name) throw problem("Agent name is required.");
    if (name.length > 60) throw problem("Agent name must be at most 60 characters.");
    if (/[\u0000-\u001F\u007F]/.test(name)) throw problem("Agent name must be a single line.");
    if (/\s/.test(name)) throw problem("Agent names cannot contain spaces.");
    if (this.state.agentDefinitions.some((agent) => agent.name.toLowerCase() === name.toLowerCase())) {
      throw controlProblem("An agent with that name already exists.", "AGENT_NAME_TAKEN", 409);
    }
    const title = input.title === undefined ? name : clean(input.title);
    const titleIssue = registrationTitleIssue(title);
    if (titleIssue) throw controlProblem(titleIssue, "REGISTRATION_INVALID", 400);
    if (input.sourceAgentId !== undefined && typeof input.sourceAgentId !== "string") {
      throw controlProblem("sourceAgentId must be text.", "REGISTRATION_INVALID", 400);
    }

    const listing = await this.listNodeAgents(nodeId);
    if (!listing.supported) {
      const code = listing.error?.code ?? "NODE_FEATURE_UNSUPPORTED";
      throw controlProblem(listing.error?.message ?? "This node does not support self-service registration.", code);
    }
    const sources = new Set(listing.sources);
    const staticAgents = new Map(listing.agents.filter((agent) => agent?.managed === false).map((agent) => [agent.agentId, agent]));
    const requestedSource = input.sourceAgentId === undefined ? null : clean(input.sourceAgentId);
    let sourceAgentId = requestedSource;
    if (sourceAgentId) {
      if (!sources.has(sourceAgentId) || !staticAgents.has(sourceAgentId)) {
        throw controlProblem(`The source agent "${sourceAgentId}" is not an available static source on node "${nodeId}".`, "SOURCE_UNAVAILABLE", 409);
      }
    } else {
      const preferred = [listing.bootstrapAgentId, ...listing.sources]
        .find((candidate) => candidate && sources.has(candidate) && staticAgents.get(candidate)?.available !== false);
      if (!preferred) {
        throw controlProblem(`Node "${nodeId}" exposes no available source agent for registration.`, "SOURCE_UNAVAILABLE", 409);
      }
      sourceAgentId = preferred;
    }

    const bootstrap = await this.bootstrapForNode(nodeId);
    const generatedDir = await this.prepareGeneratedDir(bootstrap.configDir);

    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const nodeAgentId = `a${randomBytes(16).toString("hex")}`;
      const finalPath = join(generatedDir, `${nodeAgentId}.json`);
      const generated = {
        agentId: nodeAgentId,
        host: bootstrap.config.host,
        port: bootstrap.config.port,
        tokenFile: bootstrap.tokenFile,
        generatedBy: GENERATED_CONFIG_MARKER,
        nodeId,
        createdAt: new Date().toISOString(),
      };
      const storedConfig = this.storableConfigPath(finalPath);
      await this.writeGeneratedConfig(finalPath, generated);

      let nodeAgent;
      try {
        const result = await this.runtime.controlRequest(bootstrap.agent.id, "qenbet/agents/register", { agentId: nodeAgentId, title, sourceAgentId }, 20_000);
        if (!result || result.supported === false) {
          await rm(finalPath, { force: true }).catch(() => {});
          throw controlProblem("The node reported that agent registration is unsupported.", "NODE_FEATURE_UNSUPPORTED", 501);
        }
        if (!result.agent || result.agent.agentId !== nodeAgentId) {
          await rm(finalPath, { force: true }).catch(() => {});
          throw controlProblem("The node returned an invalid registration result.", "REGISTRATION_INVALID", 502);
        }
        nodeAgent = { ...result.agent, created: result.created !== false };
      } catch (error) {
        const timedOut = error.code === "REGISTRATION_TIMEOUT" || /timed out/i.test(String(error.message ?? ""));
        if (timedOut || registrationOutcomeUnknown(error)) {
          // The node may have created the identity before its reply was lost
          // (a timeout or a dropped control connection). Reconcile with the
          // node's authoritative list before declaring failure.
          let listed = null;
          try {
            const result = await this.runtime.controlRequest(bootstrap.agent.id, "qenbet/agents/list", {}, 5_000);
            if (result && Array.isArray(result.agents)) listed = result;
          } catch {
            listed = null;
          }
          const confirmed = listed?.agents.find((candidate) => candidate?.agentId === nodeAgentId) ?? null;
          if (confirmed) {
            nodeAgent = { ...confirmed, created: false };
          } else {
            await rm(finalPath, { force: true }).catch(() => {});
            if (timedOut) {
              throw controlProblem(
                `The node did not confirm the registration of ${nodeAgentId}. The node may have created it after the timeout; check the node's registration store before retrying. No Hub agent was created.`,
                "REGISTRATION_TIMEOUT",
                504,
                { nodeAgentId },
              );
            }
            if (listed) {
              throw controlProblem(
                `The node did not create agent ${nodeAgentId}; its agent list confirms no such registration. No Hub agent was created.`,
                "REGISTRATION_FAILED",
                502,
                { nodeAgentId },
              );
            }
            throw controlProblem(
              `The control connection to node "${nodeId}" was lost before it confirmed the registration of ${nodeAgentId}. The node may hold a registration for this id; check the node's registration store before retrying. No Hub agent was created.`,
              "REGISTRATION_UNCONFIRMED",
              502,
              { nodeAgentId },
            );
          }
        } else {
          await rm(finalPath, { force: true }).catch(() => {});
          lastError = error;
          if ((error.code === "AGENT_EXISTS" || error.code === "AGENT_REMOVED") && attempt === 0) continue;
          throw controlProblem(error.message, error.code ?? "REGISTRATION_FAILED");
        }
      }

      if (!nodeAgent) {
        if (lastError) throw controlProblem(lastError.message, lastError.code ?? "REGISTRATION_FAILED");
        throw controlProblem("The node did not return a registration result.", "REGISTRATION_INVALID", 502);
      }

      let agent;
      try {
        agent = await this.createAgent({ name, nodeId, transport: "remote-acp", config: storedConfig, enabled: true });
      } catch (createError) {
        const rollback = await this.rollbackNodeRegistration(bootstrap, nodeAgentId, finalPath);
        const complete = rollback.node && rollback.config;
        const suffix = complete
          ? " The node registration was rolled back and no agent was created."
          : ` Rollback was incomplete; node agent ${nodeAgentId} may still be registered. Remove it manually.`;
        throw controlProblem(
          `${createError.message}${suffix}`,
          complete ? "REGISTRATION_ROLLED_BACK" : "ROLLBACK_FAILED",
          complete ? (createError.status ?? 400) : 500,
          { nodeAgentId, rollback },
        );
      }
      return {
        agent,
        nodeAgent: {
          agentId: nodeAgent.agentId,
          title: nodeAgent.title,
          sourceAgentId: nodeAgent.sourceAgentId,
          createdAt: nodeAgent.createdAt,
          created: nodeAgent.created !== false,
        },
        config: storedConfig,
      };
    }
    throw controlProblem(lastError?.message ?? "The registration could not be completed.", lastError?.code ?? "REGISTRATION_FAILED");
  }

  async generatedNodeAgent(agent) {
    if (!agent || agent.transport !== "remote-acp" || typeof agent.config !== "string" || !agent.config) return null;
    const configPath = resolve(this.root, agent.config);
    try {
      const config = JSON.parse(await readFile(configPath, "utf8"));
      if (config?.generatedBy === GENERATED_CONFIG_MARKER
        && config.nodeId === agent.nodeId
        && typeof config.agentId === "string"
        && GENERATED_NODE_AGENT_ID.test(config.agentId)) {
        return { configPath, nodeAgentId: config.agentId };
      }
    } catch {
      return null;
    }
    return null;
  }

  team(teamId) {
    const team = this.state.teams.find((candidate) => candidate.id === teamId);
    if (!team) throw problem("Team not found.", 404);
    return team;
  }

  teamName(value, excludeId = null) {
    const name = clean(value);
    if (!name) throw problem("Team name is required.");
    if (name.length > TEAM_NAME_LIMIT) throw problem(`Team name must be at most ${TEAM_NAME_LIMIT} characters.`);
    if (/[\u0000-\u001F\u007F]/.test(name)) throw problem("Team name must be a single line.");
    if (/^everyone$/i.test(name)) throw problem("Team name is reserved.", 409);
    if (this.state.teams.some((team) => team.id !== excludeId && team.name.toLowerCase() === name.toLowerCase())) {
      throw problem("A team with that name already exists.", 409);
    }
    if (this.state.agentDefinitions.some((agent) => agent.name.toLowerCase() === name.toLowerCase())) {
      throw problem("A team cannot use an agent's name.", 409);
    }
    return name;
  }

  teamPurpose(value, fallback = "") {
    const purpose = clean(value, fallback);
    if (purpose.length > TEAM_PURPOSE_LIMIT) throw problem(`Team purpose must be at most ${TEAM_PURPOSE_LIMIT} characters.`);
    return purpose;
  }

  teamMembers(agentIds) {
    if (!Array.isArray(agentIds)) throw problem("Team members must be an array.");
    const known = new Set(this.state.agentDefinitions.map((agent) => agent.id));
    const members = [...new Set(agentIds)];
    if (members.some((id) => typeof id !== "string" || !known.has(id))) throw problem("Team contains an unknown agent.");
    if (!members.length) throw problem("A team needs at least one member.");
    return members;
  }

  normalizeTeam(input, existing = null) {
    const memberIds = input.memberIds === undefined ? existing?.memberIds ?? [] : this.teamMembers(input.memberIds);
    const leadAgentId = clean(input.leadAgentId, existing?.leadAgentId ?? "");
    if (!leadAgentId) throw problem("A team lead is required.");
    if (!this.state.agentDefinitions.some((agent) => agent.id === leadAgentId)) throw problem("Team lead is not a known agent.");
    if (!memberIds.includes(leadAgentId)) throw problem("The team lead must be a member of the team.");
    return {
      id: existing?.id ?? randomUUID(),
      name: input.name === undefined && existing ? existing.name : this.teamName(input.name, existing?.id ?? null),
      purpose: this.teamPurpose(input.purpose, existing?.purpose ?? ""),
      leadAgentId,
      memberIds,
      enabled: typeof input.enabled === "boolean" ? input.enabled : existing?.enabled ?? true,
    };
  }

  async createTeam(input) {
    const team = this.normalizeTeam(input);
    this.state.teams.push(team);
    await this.save();
    this.emit("change");
    return team;
  }

  async updateTeam(teamId, input) {
    const existing = this.team(teamId);
    const team = this.normalizeTeam(input, existing);
    this.state.teams[this.state.teams.indexOf(existing)] = team;
    await this.save();
    this.emit("change");
    return team;
  }

  async removeTeam(teamId) {
    const team = this.team(teamId);
    if ((this.state.tasks ?? []).some((task) => task.teamId === team.id && this.taskIsActive(task))) {
      throw problem("Team deletion is blocked while a task from this team is active.", 409);
    }
    this.state.teams = this.state.teams.filter((candidate) => candidate.id !== team.id);
    await this.save();
    this.emit("change");
    return { removed: team.id };
  }

  taskExecutions(task) {
    const rootIds = new Set(task.rootExecutionIds ?? []);
    return this.state.executions.filter((execution) => execution.taskId === task.id || rootIds.has(execution.id));
  }

  taskIsActive(task) {
    return this.taskExecutions(task).some((execution) => ["queued", "running", "waiting"].includes(execution.status));
  }

  allTaskExecutionsTerminal(task) {
    const executions = this.taskExecutions(task);
    return executions.length > 0 &&
      executions.every((execution) => ["completed", "failed", "interrupted", "unknown"].includes(execution.status));
  }

  deriveTaskStatus(task) {
    const executions = this.taskExecutions(task);
    if (!executions.length) return "unknown";
    const statuses = executions.map((execution) => execution.status);
    if (statuses.includes("unknown")) return "unknown";
    if (statuses.includes("interrupted")) return "interrupted";
    if (statuses.includes("failed")) return "failed";
    // Reflect the most blocking active state first.
    if (statuses.includes("waiting")) return "waiting";
    if (statuses.includes("running")) return "running";
    if (statuses.includes("queued")) return "queued";
    return "completed";
  }

  taskOwner(task) {
    return this.state.agentDefinitions.find((agent) => agent.id === task.ownerAgentId) ?? null;
  }

  taskDetail(value) {
    const text = redactWorkspaceRoots(String(value ?? ""), [this.root])
      .replace(/(^|[\s("'])\/(?:[^\s)"']+)/g, "$1<path>");
    return truncateWarning(text, 240);
  }

  taskSynthesisText(task, executions) {
    const owner = this.taskOwner(task);
    const lines = executions.map((execution, index) => {
      const agent = this.state.agentDefinitions.find((candidate) => candidate.id === execution.agentId);
      const name = agent?.name ?? execution.agentId;
      const detail = execution.resultMessageId
        ? `reply ${execution.resultMessageId}`
        : execution.error ? this.taskDetail(execution.error) : "";
      const indent = execution.depth > 0 ? `${"  ".repeat(execution.depth)}↳ ` : "";
      return `${index + 1}. ${indent}${name}: ${execution.status}${detail ? ` — ${detail}` : ""}`;
    });
    return truncateWarning([
      `Task synthesis — team ${task.teamName || task.teamId}`,
      `Owner: ${owner?.name ?? task.ownerAgentId ?? "unassigned"}`,
      ...lines,
    ].join("\n"), 4_000);
  }

  refreshTask(task, { synthesize = true } = {}) {
    const at = new Date().toISOString();
    task.turnsUsed = this.taskTurnsUsed(task);
    task.maxTurns = this.taskTurnLimit(task);
    task.status = this.deriveTaskStatus(task);
    task.updatedAt = at;
    if (this.allTaskExecutionsTerminal(task)) {
      task.completedAt ??= at;
      if (synthesize && !task.synthesisMessageId) {
        void this.synthesizeTask(task).catch((error) => {
          console.error(`Task synthesis failed: ${redactError(error.message)}`);
        });
      }
    } else {
      task.completedAt = null;
    }
    return task;
  }

  refreshTasksForExecution(execution) {
    for (const task of this.state.tasks ?? []) {
      if (execution.taskId === task.id || (task.rootExecutionIds ?? []).includes(execution.id)) this.refreshTask(task);
    }
  }

  createTask({ room, message, mentions, recipients, executions }) {
    const recipientSet = new Set(recipients);
    let team = null;
    for (const teamId of mentions.teamIds) {
      const candidate = (this.state.teams ?? []).find((entry) => entry.id === teamId);
      if (candidate && candidate.memberIds.some((id) => recipientSet.has(id))) {
        team = candidate;
        break;
      }
    }
    if (!team || !recipients.length) return null;
    const ownerAgentId = (recipientSet.has(team.leadAgentId) ? team.leadAgentId : null)
      ?? team.memberIds.find((id) => recipientSet.has(id))
      ?? recipients[0];
    const at = new Date().toISOString();
    const task = {
      id: randomUUID(),
      roomId: room.id,
      originId: message.id,
      teamId: team.id,
      teamName: team.name,
      ownerAgentId,
      ownerAgentName: this.state.agentDefinitions.find((agent) => agent.id === ownerAgentId)?.name ?? null,
      status: "queued",
      rootExecutionIds: executions.map((execution) => execution.id),
      synthesisMessageId: null,
      turnsUsed: executions.length,
      maxTurns: MAX_TASK_TURNS,
      createdAt: at,
      updatedAt: at,
      completedAt: null,
    };
    this.refreshTask(task, { synthesize: false });
    return task;
  }

  taskForExecution(execution) {
    if (execution.taskId) {
      const direct = (this.state.tasks ?? []).find((task) => task.id === execution.taskId);
      if (direct) return direct;
    }
    return (this.state.tasks ?? []).find((task) => (task.rootExecutionIds ?? []).includes(execution.id)) ?? null;
  }

  taskTurnLimit(task) {
    return Number.isInteger(task.maxTurns) && task.maxTurns > 0 ? task.maxTurns : MAX_TASK_TURNS;
  }

  taskTurnsUsed(task) {
    if (Number.isInteger(task.turnsUsed) && task.turnsUsed >= 0) return task.turnsUsed;
    // Migration fallback for a task created before the budget was persisted:
    // a retry re-runs an already-charged turn and is not a new turn.
    return this.taskExecutions(task).filter((execution) => !execution.retryOf).length;
  }

  taskRemainingTurns(task) {
    return Math.max(0, this.taskTurnLimit(task) - this.taskTurnsUsed(task));
  }

  delegationChain(execution) {
    const chain = new Set();
    const seen = new Set();
    let current = execution;
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      chain.add(current.agentId);
      current = current.parentExecutionId
        ? this.state.executions.find((candidate) => candidate.id === current.parentExecutionId) ?? null
        : null;
    }
    return chain;
  }

  delegationTurnCount(execution) {
    const task = this.taskForExecution(execution);
    if (task) return this.taskExecutions(task).length;
    const root = execution.rootOriginId ?? execution.originId;
    return this.state.executions.filter((candidate) => (candidate.rootOriginId ?? candidate.originId) === root).length;
  }

  delegationFanout(execution) {
    return this.state.executions.filter((candidate) => candidate.parentExecutionId === execution.id).length;
  }

  resolveDelegationTarget(name, room) {
    const normalized = clean(name).toLowerCase();
    if (!normalized) return { reason: "agent name is required" };
    const matches = this.state.agentDefinitions.filter((agent) => agent.name.toLowerCase() === normalized);
    if (!matches.length) return { reason: "unknown agent" };
    const enabled = matches.filter((agent) => agent.enabled);
    if (!enabled.length) return { reason: "agent is disabled" };
    if (!room) return { reason: "room is not available" };
    const roomMemberIds = new Set(this.members(room).map((agent) => agent.id));
    const eligible = enabled.filter((agent) => roomMemberIds.has(agent.id));
    if (!eligible.length) return { reason: "agent is not a member of this room" };
    if (eligible.length > 1) return { reason: "agent name is ambiguous" };
    return { agent: eligible[0] };
  }

  applyDelegations(execution, answer) {
    const text = typeof answer === "string" ? answer : "";
    const lines = text.split("\n");
    const acceptedLines = new Set();
    const accepted = [];
    const warnings = [];
    const chain = this.delegationChain(execution);
    const acceptedTargets = new Set();
    const task = this.taskForExecution(execution);
    if (task && !execution.taskId) execution.taskId = task.id;
    let turnsUsed = task ? this.taskTurnsUsed(task) : this.delegationTurnCount(execution);
    const turnLimit = task ? this.taskTurnLimit(task) : MAX_TASK_TURNS;
    const room = (this.state.rooms ?? []).find((candidate) => candidate.id === execution.roomId) ?? null;
    for (const [index, line] of lines.entries()) {
      const match = DELEGATION_DIRECTIVE.exec(line);
      if (!match) continue;
      const targetName = match[1].trim();
      const instruction = match[2].trim();
      const reject = (reason) => warnings.push({ target: targetName || "(empty)", reason });
      if (!instruction) {
        reject("instruction is required");
        continue;
      }
      if (accepted.length >= MAX_DELEGATION_FANOUT) {
        reject(`at most ${MAX_DELEGATION_FANOUT} delegation directives are accepted per reply`);
        continue;
      }
      const depth = (Number.isInteger(execution.depth) ? execution.depth : 0) + 1;
      if (depth > MAX_DELEGATION_DEPTH) {
        reject(`depth limit of ${MAX_DELEGATION_DEPTH} reached`);
        continue;
      }
      if (this.delegationFanout(execution) >= MAX_DELEGATION_FANOUT) {
        reject(`fan-out limit of ${MAX_DELEGATION_FANOUT} children reached`);
        continue;
      }
      if (turnsUsed >= turnLimit) {
        reject(`task turn limit of ${turnLimit} reached (${turnsUsed}/${turnLimit} turns used)`);
        continue;
      }
      const target = this.resolveDelegationTarget(targetName, room);
      if (target.reason) {
        reject(target.reason);
        continue;
      }
      if (chain.has(target.agent.id)) {
        reject("agent is already in this delegation chain");
        continue;
      }
      if (acceptedTargets.has(target.agent.id)) {
        reject("agent is already targeted by this reply");
        continue;
      }
      const at = new Date().toISOString();
      const child = {
        id: randomUUID(),
        roomId: execution.roomId,
        originId: execution.originId,
        rootOriginId: execution.rootOriginId ?? execution.originId,
        parentExecutionId: execution.id,
        depth,
        delegatedBy: execution.agentId,
        taskId: task?.id ?? execution.taskId ?? null,
        teamId: task?.teamId ?? execution.teamId ?? null,
        agentId: target.agent.id,
        agentName: target.agent.name,
        promptText: instruction,
        status: "queued",
        createdAt: at,
        updatedAt: at,
        startedAt: null,
        endedAt: null,
        attempt: 1,
        retryOf: null,
        retrySafe: false,
        dispatched: false,
        error: null,
        resultMessageId: null,
        events: [],
        history: [{ from: null, to: "queued", at }],
      };
      this.state.executions.push(child);
      if (task) task.turnsUsed = turnsUsed + 1;
      turnsUsed += 1;
      accepted.push(child);
      acceptedTargets.add(target.agent.id);
      acceptedLines.add(index);
    }
    if (accepted.length && task) this.refreshTask(task, { synthesize: false });
    let visible = text;
    if (accepted.length) {
      visible = lines.filter((_, index) => !acceptedLines.has(index)).join("\n");
      if (!visible.trim()) {
        visible = `Delegated to ${accepted.map((child) => this.state.agentDefinitions.find((agent) => agent.id === child.agentId)?.name ?? child.agentId).join(", ")}.`;
      }
    }
    return { text: visible, children: accepted, warnings };
  }

  delegationWarningMessage(execution, origin, warnings) {
    const details = warnings.map((warning) => `- @${this.taskDetail(warning.target)}: ${this.taskDetail(warning.reason)}`);
    return {
      id: randomUUID(),
      roomId: execution.roomId,
      authorId: "system",
      authorType: "system",
      authorName: "Qenbet",
      originId: origin.id,
      taskId: execution.taskId ?? null,
      delegationWarning: true,
      text: truncateWarning(`Delegation warnings:\n${details.join("\n")}`, 1_000),
      createdAt: new Date().toISOString(),
    };
  }

  async synthesizeTask(task) {
    if (task.synthesisMessageId) return null;
    if (this.synthesizingTasks.has(task.id)) return null;
    if (!this.allTaskExecutionsTerminal(task)) return null;
    this.synthesizingTasks.add(task.id);
    try {
      const existing = this.state.messages.find((message) => message.taskId === task.id && message.authorType === "system" && !message.delegationWarning);
      if (existing) {
        task.synthesisMessageId = existing.id;
        task.updatedAt = new Date().toISOString();
        await this.save();
        return existing;
      }
      const message = {
        id: randomUUID(),
        roomId: task.roomId,
        authorId: "system",
        authorType: "system",
        authorName: "Qenbet",
        originId: task.originId,
        taskId: task.id,
        synthesis: true,
        text: this.taskSynthesisText(task, this.taskExecutions(task)),
        createdAt: new Date().toISOString(),
      };
      const previous = task.synthesisMessageId;
      task.synthesisMessageId = message.id;
      task.updatedAt = message.createdAt;
      this.state.messages.push(message);
      try {
        await this.save();
      } catch (error) {
        this.state.messages = this.state.messages.filter((candidate) => candidate.id !== message.id);
        task.synthesisMessageId = previous ?? null;
        throw error;
      }
      this.emit("change");
      return message;
    } finally {
      this.synthesizingTasks.delete(task.id);
    }
  }

  async reconcileTasks() {
    if (!(this.state.tasks ?? []).length) return;
    for (const task of this.state.tasks ?? []) this.refreshTask(task, { synthesize: false });
    await this.save();
    for (const task of this.state.tasks ?? []) {
      if (this.allTaskExecutionsTerminal(task) && !task.synthesisMessageId) {
        try {
          await this.synthesizeTask(task);
        } catch (error) {
          console.error(`Task synthesis failed: ${redactError(error.message)}`);
        }
      }
    }
  }

  async createRoom({ name, purpose, agentIds }) {
    const room = {
      id: randomUUID(),
      name: this.roomName(name),
      purpose: this.roomPurpose(purpose),
      global: false,
      agentIds: this.roomMembers(agentIds),
    };
    this.state.rooms.push(room);
    this.state.messages.push({
      id: randomUUID(),
      roomId: room.id,
      authorId: "system",
      authorType: "system",
      text: `${room.name} is ready with ${room.agentIds.length} member${room.agentIds.length === 1 ? "" : "s"}.`,
      createdAt: new Date().toISOString(),
    });
    await this.save();
    this.emit("change");
    return room;
  }

  async updateRoom(roomId, input) {
    const room = this.room(roomId);
    if (room.global) {
      if (input.name !== undefined && clean(input.name) !== room.name) throw problem("The global room cannot be renamed.", 409);
      if (input.global !== undefined && input.global !== room.global) throw problem("The room's global status cannot be changed.", 409);
      if (input.agentIds !== undefined) throw problem("Global room membership cannot be changed.", 409);
    } else if (input.global !== undefined && input.global !== room.global) {
      throw problem("The room's global status cannot be changed.", 409);
    }
    const name = input.name === undefined ? room.name : this.roomName(input.name, room.id);
    const purpose = this.roomPurpose(input.purpose, room.purpose);
    const agentIds = input.agentIds === undefined ? room.agentIds : this.roomMembers(input.agentIds);
    Object.assign(room, { name, purpose, agentIds });
    await this.save();
    this.emit("change");
    return room;
  }

  async removeRoom(roomId, confirmation) {
    const room = this.room(roomId);
    if (room.global) throw problem("The global room cannot be deleted.", 409);
    if (confirmation !== "delete-history") throw problem("Room deletion requires delete-history confirmation.", 409);
    if (this.state.executions.some((execution) => execution.roomId === room.id && ["queued", "running", "waiting"].includes(execution.status))) {
      throw problem("Room deletion is blocked while work is active.", 409);
    }
    if (this.pendingAttachmentUploads.get(room.id)) {
      throw problem("Room deletion is blocked while an attachment upload is active.", 409);
    }
    const deletedMessages = this.state.messages.filter((message) => message.roomId === room.id);
    const deletedMessageIds = new Set(deletedMessages.map((message) => message.id));
    const deletedExecutions = this.state.executions.filter((execution) => execution.roomId === room.id).length;
    const deletedTasks = (this.state.tasks ?? []).filter((task) => task.roomId === room.id).length;
    const deletedApprovals = this.state.approvals.filter((approval) => approval.roomId === room.id).length;
    const deletedAttachments = this.state.attachments.filter((attachment) => attachment.roomId === room.id);
    const deletedAttachmentIds = new Set(deletedAttachments.map((attachment) => attachment.id));
    this.state.rooms = this.state.rooms.filter((candidate) => candidate.id !== room.id);
    this.state.messages = this.state.messages.filter((message) => message.roomId !== room.id);
    this.state.executions = this.state.executions.filter((execution) => execution.roomId !== room.id);
    this.state.tasks = (this.state.tasks ?? []).filter((task) => task.roomId !== room.id);
    this.state.approvals = this.state.approvals.filter((approval) => approval.roomId !== room.id);
    this.state.attachments = this.state.attachments.filter((attachment) => attachment.roomId !== room.id);
    this.state.attachmentReceipts = Object.fromEntries(Object.entries(this.state.attachmentReceipts).filter(([, attachmentId]) => !deletedAttachmentIds.has(attachmentId)));
    this.state.receipts = Object.fromEntries(Object.entries(this.state.receipts).filter(([, messageId]) => !deletedMessageIds.has(messageId)));
    await this.save();
    await Promise.all(deletedAttachments.map((attachment) => this.attachmentStore.remove(attachment.id)));
    this.emit("change");
    return { removed: room.id, deletedMessages: deletedMessages.length, deletedExecutions, deletedTasks, deletedApprovals, deletedAttachments: deletedAttachments.length };
  }

  normalizeAgent(input, existing = null) {
    const name = clean(input.name, existing?.name);
    const nodeId = clean(input.nodeId, existing?.nodeId);
    const transport = clean(input.transport, existing?.transport ?? "local-fake");
    if (!name || !nodeId) throw problem("Agent name and node ID are required.");
    if (name.length > 60 || nodeId.length > 60) throw problem("Agent name and node ID must be at most 60 characters.");
    if (/[\u0000-\u001F\u007F]/.test(name) || /[\u0000-\u001F\u007F]/.test(nodeId)) throw problem("Agent identity must be a single line.");
    // Mentions address an agent by its whole name, so whitespace would make an
    // agent impossible to type unambiguously. Existing space-named agents keep
    // working (and stay editable) because an unchanged name is not re-checked.
    if (/\s/.test(name) && name.toLowerCase() !== existing?.name?.toLowerCase()) throw problem("Agent names cannot contain spaces.");
    if (!this.nodeRegistered(nodeId)) throw problem(`Node "${nodeId}" is not registered. Add the node first, or choose a registered node.`);
    if (!TRANSPORTS.has(transport)) throw problem("Unsupported agent transport.");
    const color = clean(input.color, existing?.color ?? "yellow");
    if (!COLORS.has(color)) throw problem("Unsupported agent color.");
    const agent = {
      id: existing?.id ?? randomUUID(),
      name,
      nodeId,
      transport,
      centralWorkspace: clean(input.centralWorkspace, existing?.centralWorkspace ?? (transport === "local-acp" ? "" : "runtime/hub/central")),
      color,
      enabled: typeof input.enabled === "boolean" ? input.enabled : existing?.enabled ?? true,
    };
    if (transport === "remote-acp") {
      agent.config = clean(input.config, existing?.config);
      if (!agent.config) throw problem("Remote ACP agents require a connector config path.");
    } else if (transport === "local-acp") {
      agent.command = clean(input.command, existing?.command);
      agent.args = this.normalizeArguments(input.args, existing?.args);
      agent.env = this.normalizeEnvironment(input.env, existing?.env);
      if (!agent.command || !agent.centralWorkspace) throw problem("Custom ACP agents require a command and workspace.");
    } else {
      agent.workspace = clean(input.workspace, existing?.workspace);
      agent.state = clean(input.state, existing?.state);
      if (!agent.workspace || !agent.state) throw problem("Local fake agents require workspace and state paths.");
    }
    return agent;
  }

  normalizeArguments(input, existing) {
    if (input === undefined) return existing ?? [];
    if (!Array.isArray(input)) throw problem("Arguments must be a list of strings.");
    if (input.length > 32) throw problem("At most 32 arguments are allowed.");
    return input.map((argument) => {
      if (typeof argument !== "string") throw problem("Each argument must be text.");
      if (argument.length > 1024) throw problem("Each argument must be at most 1024 characters.");
      if (argument.includes("\u0000")) throw problem("Arguments cannot contain NUL.");
      if (looksLikeCredential(argument) || looksLikeCredentialFlag(argument)) {
        throw problem("Arguments must not carry provider secrets; use the harness profile.");
      }
      return argument;
    });
  }

  normalizeEnvironment(input, existing) {
    if (input === undefined) return existing ?? {};
    if (!input || typeof input !== "object" || Array.isArray(input)) throw problem("Environment must be a name/value map.");
    const entries = Object.entries(input);
    if (entries.length > 32) throw problem("At most 32 environment variables are allowed.");
    const env = {};
    for (const [rawName, rawValue] of entries) {
      const name = rawName.trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) throw problem(`Invalid environment name: ${name.slice(0, 40) || "(empty)"}.`);
      if (CREDENTIAL_NAME.test(name)) {
        throw problem(`Environment variable ${name} looks like a credential; credentials belong in the harness profile.`);
      }
      if (typeof rawValue !== "string") throw problem(`Environment value for ${name} must be text.`);
      if (rawValue.length > 4096) throw problem(`Environment value for ${name} is too long.`);
      if (rawValue.includes("\u0000")) throw problem("Environment values cannot contain NUL.");
      if (looksLikeCredential(rawValue)) throw problem(`Environment value for ${name} looks like a credential; use the harness profile.`);
      if (env[name] !== undefined) throw problem(`Duplicate environment variable: ${name}.`);
      env[name] = rawValue;
    }
    return env;
  }

  assertUniqueAgentName(agent) {
    if (this.state.agentDefinitions.some((candidate) => candidate.id !== agent.id && candidate.name.toLowerCase() === agent.name.toLowerCase())) {
      throw problem("An agent with that name already exists.", 409);
    }
    if (this.state.teams.some((team) => team.name.toLowerCase() === agent.name.toLowerCase())) {
      throw problem("An agent cannot use a team's name.", 409);
    }
    if (agent.transport === "local-acp") {
      const workspace = resolve(this.root, agent.centralWorkspace);
      const duplicate = this.state.agentDefinitions.some((candidate) => candidate.id !== agent.id && candidate.transport === "local-acp" && resolve(this.root, candidate.centralWorkspace) === workspace);
      if (duplicate) throw problem("Another ACP agent already owns that workspace.", 409);
    }
  }

  async createAgent(input) {
    const agent = this.normalizeAgent(input);
    this.assertUniqueAgentName(agent);
    this.state.agentDefinitions.push(agent);
    this.state.agents.push({
      id: agent.id,
      sessionId: null,
      health: { status: agent.enabled ? "unknown" : "disabled", checkedAt: null, error: null },
    });
    await this.save();
    this.emit("change");
    return agent;
  }

  async updateAgent(agentId, input) {
    const index = this.state.agentDefinitions.findIndex((agent) => agent.id === agentId);
    if (index < 0) throw problem("Agent not found.", 404);
    if (this.state.executions.some((execution) => execution.agentId === agentId && ["queued", "running", "waiting"].includes(execution.status))) {
      throw problem("Stop active work before changing this agent.", 409);
    }
    const previous = this.state.agentDefinitions[index];
    const agent = this.normalizeAgent(input, previous);
    this.assertUniqueAgentName(agent);
    const resetSession = EXECUTION_FIELDS.some((field) => !sameFieldValue(field, agent[field], previous[field]));
    const restart = resetSession || agent.name !== previous.name || agent.enabled === false;
    if (restart) await this.runtime.stopAgent(agentId);
    this.state.agentDefinitions[index] = agent;
    const session = this.state.agents.find((candidate) => candidate.id === agentId);
    if (session) {
      if (resetSession) session.sessionId = null;
      if (!agent.enabled) session.health = { status: "disabled", checkedAt: new Date().toISOString(), error: null };
      else if (!previous.enabled || resetSession) session.health = { status: "unknown", checkedAt: null, error: null };
    }
    await this.save();
    this.emit("change");
    return agent;
  }

  async removeAgent(agentId, { force = false } = {}) {
    const index = this.state.agentDefinitions.findIndex((agent) => agent.id === agentId);
    if (index < 0) throw problem("Agent not found.", 404);
    const definition = this.state.agentDefinitions[index];
    if (this.state.executions.some((execution) => execution.agentId === agentId && ["queued", "running", "waiting"].includes(execution.status))) {
      throw problem("Stop active work before removing this agent.", 409);
    }
    const generated = await this.generatedNodeAgent(definition);
    let revocation = null;
    if (generated) {
      // The node refuses to unregister while this process still holds an ACP
      // connection. Stop it first, then unregister through another remote ACP
      // agent on the same node; the target's own config would recreate the
      // connection and be refused as busy.
      await this.runtime.stopAgent(agentId);
      try {
        const bootstrap = await this.bootstrapForNode(definition.nodeId, { excludeAgentId: agentId });
        await this.runtime.controlRequest(bootstrap.agent.id, "qenbet/agents/unregister", { agentId: generated.nodeAgentId }, 20_000);
        revocation = "confirmed";
      } catch (error) {
        if (error.code === "AGENT_STATIC" || error.code === "AGENT_UNKNOWN") {
          revocation = "not-managed";
        } else if (force) {
          revocation = "unconfirmed";
        } else if (error.code === "BOOTSTRAP_UNAVAILABLE") {
          // The node is healthy but this was its last remote ACP connection
          // source, so there is no channel left to send the unregister on.
          throw controlProblem(
            `Node "${definition.nodeId}" has no other remote ACP connection source, so agent ${generated.nodeAgentId} could not be unregistered. Remove it on the node, or force removal to leave the node registration active.`,
            "REVOCATION_UNCONFIRMED",
            409,
            { nodeAgentId: generated.nodeAgentId },
          );
        } else {
          throw controlProblem(
            `The node could not unregister agent ${generated.nodeAgentId}: ${error.message} The agent was not removed; retry when the node is reachable, or force removal to leave the node registration active.`,
            "REVOCATION_UNCONFIRMED",
            error.code === "AGENT_BUSY" ? 409 : 502,
            { nodeAgentId: generated.nodeAgentId },
          );
        }
      }
    } else {
      await this.runtime.stopAgent(agentId);
    }
    this.state.agentDefinitions.splice(index, 1);
    this.state.agents = this.state.agents.filter((agent) => agent.id !== agentId);
    for (const room of this.state.rooms) room.agentIds = room.agentIds.filter((id) => id !== agentId);
    for (const team of this.state.teams) {
      if (!team.memberIds.includes(agentId) && team.leadAgentId !== agentId) continue;
      team.memberIds = team.memberIds.filter((id) => id !== agentId);
      if (team.leadAgentId === agentId) {
        team.leadAgentId = null;
        team.enabled = false;
      }
    }
    await this.save();
    // A confirmed or never-managed node identity is cleaned up; an unconfirmed
    // one stays on disk for reconciliation and is never silently re-used.
    if (generated && (revocation === "confirmed" || revocation === "not-managed")) {
      await rm(generated.configPath, { force: true }).catch((error) => {
        console.error(`Generated connector config could not be removed: ${redactError(error.message)}`);
      });
    }
    this.emit("change");
    return { removed: agentId, ...(revocation ? { revocation } : {}) };
  }

  async testAgent(agentId) {
    const agent = this.definitionPublic(agentId);
    const session = this.state.agents.find((candidate) => candidate.id === agentId);
    if (!agent.enabled) return { agentId, ...session.health };
    if (!this.nodeRegistered(agent.nodeId)) {
      session.health = {
        status: "misconfigured",
        checkedAt: new Date().toISOString(),
        error: `Node "${agent.nodeId}" is not registered. Add the node first, or choose a registered node.`,
      };
      await this.save();
      this.emit("change");
      return { agentId, ...session.health };
    }
    session.health = { status: "checking", checkedAt: null, error: null };
    this.emit("change");
    try {
      await this.runtime.test(agentId);
      session.health = { status: "available", checkedAt: new Date().toISOString(), error: null };
    } catch (error) {
      const message = redactError(error.message);
      // Connectivity failures (nothing listening, timeout, DNS) stay
      // "unavailable"; configuration, identity, and workspace-negotiation
      // failures are actionable setup problems.
      const unreachable = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|timed out/i.test(message)
        || ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EHOSTUNREACH"].includes(error.code);
      const status = !unreachable && /config|credential|token|required|ENOENT|failed|identity|describe|capability/i.test(message)
        ? "misconfigured"
        : "unavailable";
      session.health = { status, checkedAt: new Date().toISOString(), error: message };
    }
    await this.save();
    this.emit("change");
    return { agentId, ...session.health };
  }

  async uploadAttachment(roomId, { name, mediaType, clientAttachmentId, body }) {
    const room = this.room(roomId);
    const safeName = attachmentName(name);
    const safeMediaType = attachmentMediaType(safeName, mediaType);
    const receipt = clean(clientAttachmentId);
    if (!receipt || receipt.length > 128 || /[\u0000-\u001f\u007f]/.test(receipt)) throw problem("A stable client attachment ID of at most 128 characters is required.");
    const key = `${room.id}:${receipt}`;
    this.pendingAttachmentUploads.set(room.id, (this.pendingAttachmentUploads.get(room.id) ?? 0) + 1);
    try {
      const saved = await this.attachmentStore.save({ name: safeName, mediaType: safeMediaType, body });
      const existingId = this.state.attachmentReceipts[key];
      if (existingId) {
        try {
          const existing = this.state.attachments.find((attachment) => attachment.id === existingId);
          if (!existing) throw problem("The attachment receipt points to missing metadata.", 409);
          const [original, duplicate] = await Promise.all([this.attachmentStore.read(existing), this.attachmentStore.read(saved)]);
          if (existing.name !== saved.name || existing.mediaType !== saved.mediaType || !original.equals(duplicate)) {
            throw problem("This client attachment ID was already used for different content.", 409);
          }
          return { attachment: publicAttachment(existing), duplicate: true };
        } finally {
          await this.attachmentStore.remove(saved.id);
        }
      }
      const attachment = {
        id: saved.id,
        roomId: room.id,
        name: saved.name,
        mediaType: saved.mediaType,
        size: saved.size,
        sha256: saved.sha256,
        createdAt: saved.createdAt,
        messageId: null,
        origin: "upload",
        agentId: null,
        executionId: null,
        width: null,
        height: null,
      };
      this.state.attachments.push(attachment);
      this.state.attachmentReceipts[key] = attachment.id;
      try {
        await this.save();
      } catch (error) {
        this.state.attachments = this.state.attachments.filter((candidate) => candidate.id !== attachment.id);
        delete this.state.attachmentReceipts[key];
        await this.attachmentStore.remove(attachment.id);
        throw error;
      }
      this.emit("change");
      return { attachment: publicAttachment(attachment), duplicate: false };
    } finally {
      const remaining = this.pendingAttachmentUploads.get(room.id) - 1;
      if (remaining > 0) this.pendingAttachmentUploads.set(room.id, remaining);
      else this.pendingAttachmentUploads.delete(room.id);
    }
  }

  async attachmentContent(attachmentId) {
    const attachment = this.state.attachments.find((candidate) => candidate.id === attachmentId);
    if (!attachment) throw problem("Attachment not found.", 404);
    return { attachment: publicAttachment(attachment), content: await this.attachmentStore.read(attachment) };
  }

  async removeAttachment(attachmentId) {
    const attachment = this.state.attachments.find((candidate) => candidate.id === attachmentId);
    if (!attachment) throw problem("Attachment not found.", 404);
    if (attachment.messageId) throw problem("An attachment that has been sent cannot be deleted.", 409);
    const receiptKeys = Object.entries(this.state.attachmentReceipts)
      .filter(([, id]) => id === attachmentId)
      .map(([key]) => key);
    this.state.attachments = this.state.attachments.filter((candidate) => candidate.id !== attachmentId);
    for (const key of receiptKeys) delete this.state.attachmentReceipts[key];
    try {
      await this.save();
    } catch (error) {
      this.state.attachments.push(attachment);
      for (const key of receiptKeys) this.state.attachmentReceipts[key] = attachmentId;
      throw error;
    }
    await this.attachmentStore.remove(attachment.id);
    this.emit("change");
    return { removed: attachment.id };
  }

  collectAbandonedAttachments(now = Date.now(), { temporaryOlderThanMs = 60 * 60 * 1000, orphanOlderThanMs = 60 * 60 * 1000 } = {}) {
    if (this.attachmentCollection) return this.attachmentCollection;
    this.attachmentCollection = this.#collectAbandonedAttachments(now, temporaryOlderThanMs, orphanOlderThanMs)
      .finally(() => { this.attachmentCollection = null; });
    return this.attachmentCollection;
  }

  async #collectAbandonedAttachments(now, temporaryOlderThanMs, orphanOlderThanMs) {
    const staleBefore = now - this.attachmentTtlMs;
    const stale = this.state.attachments.filter((attachment) => !attachment.messageId && new Date(attachment.createdAt).getTime() < staleBefore);
    const staleIds = new Set(stale.map((attachment) => attachment.id));
    const remainingIds = new Set(this.state.attachments.filter((attachment) => !staleIds.has(attachment.id)).map((attachment) => attachment.id));
    const orphanReceiptKeys = Object.entries(this.state.attachmentReceipts)
      .filter(([, attachmentId]) => !remainingIds.has(attachmentId))
      .map(([key]) => key);
    if (stale.length || orphanReceiptKeys.length) {
      const previousAttachments = this.state.attachments;
      const previousReceipts = this.state.attachmentReceipts;
      this.state.attachments = this.state.attachments.filter((attachment) => !staleIds.has(attachment.id));
      this.state.attachmentReceipts = { ...this.state.attachmentReceipts };
      for (const key of orphanReceiptKeys) delete this.state.attachmentReceipts[key];
      try {
        await this.save();
      } catch (error) {
        this.state.attachments = previousAttachments;
        this.state.attachmentReceipts = previousReceipts;
        throw error;
      }
    }
    await Promise.all(stale.map((attachment) => this.attachmentStore.remove(attachment.id)));
    const files = await this.attachmentStore.list(orphanOlderThanMs);
    const referenced = new Set(this.state.attachments.map((attachment) => attachment.id));
    const orphans = files.filter((id) => !referenced.has(id));
    await Promise.all(orphans.map((id) => this.attachmentStore.remove(id)));
    const temporaries = await this.attachmentStore.listTemporary(temporaryOlderThanMs);
    await Promise.all(temporaries.map((name) => this.attachmentStore.removeTemporary(name)));
    return { expired: stale.length, orphans: orphans.length, temporaries: temporaries.length, receipts: orphanReceiptKeys.length };
  }

  async post({ text, clientMessageId, roomId = "army", attachmentIds = [] }) {
    if (this.stopping) throw problem("The hub is shutting down; no new work can be queued.", 503);
    const messageText = clean(text);
    if (!messageText) throw problem("Message text is required.");
    if (messageText.length > 16_000) throw problem("Message is too long.", 413);
    const room = this.room(roomId);
    const receipt = clean(clientMessageId).slice(0, 128) || randomUUID();
    const receiptKey = `${room.id}:${receipt}`;
    const existingId = this.state.receipts[receiptKey];
    if (existingId) {
      return { message: this.state.messages.find((message) => message.id === existingId), recipients: [], executions: [], duplicate: true };
    }
    if (!Array.isArray(attachmentIds) || attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE || attachmentIds.some((id) => typeof id !== "string")) {
      throw problem(`Attachments must be an array of at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachment IDs.`);
    }
    if (new Set(attachmentIds).size !== attachmentIds.length) throw problem("An attachment can be included only once per message.", 409);
    const attachments = attachmentIds.map((id) => {
      const attachment = this.state.attachments.find((candidate) => candidate.id === id);
      if (!attachment) throw problem("Attachment not found.", 404);
      if (attachment.roomId !== room.id) throw problem("Attachments can only be used in the room where they were uploaded.", 409);
      if (attachment.messageId) throw problem("An attachment can only be sent once.", 409);
      return attachment;
    });
    const mentions = this.resolveMentions(messageText, room);
    const recipients = mentions.agentIds;
    // A leading @ declares whom the message addresses. If every typed name is
    // unknown, disabled, or outside this room, the sender made a mistake that
    // used to be stored silently; refuse before persisting anything. Use the
    // same trimmed view as resolveMentions so indented @ messages cannot slip
    // through the check.
    const addressedText = messageText.trimStart();
    if (addressedText.startsWith("@") && recipients.length === 0) {
      // Name the longest known agent or team spelled at the start so a spaced
      // name is quoted whole; an unknown prefix falls back to the first token.
      const known = [...this.state.agents, ...this.state.teams]
        .map((candidate) => candidate.name)
        .sort((left, right) => right.length - left.length)
        .find((name) => name && addressedText.slice(1, 1 + name.length).toLowerCase() === name.toLowerCase()
          && !/^[\p{L}\p{N}_@]/u.test(addressedText.slice(1 + name.length)));
      const typed = known ? addressedText.slice(0, 1 + known.length) : addressedText.match(/^@[^\s,;:.!?]*/u)?.[0] ?? "@";
      throw problem(`"${typed}" does not address any enabled agent or team in this room.`);
    }
    if (recipients.length > MAX_TURNS_PER_REQUEST) {
      throw problem(`A request can start at most ${MAX_TURNS_PER_REQUEST} agent turns.`, 409);
    }
    const teamForAgent = new Map();
    for (const teamId of mentions.teamIds) {
      const team = this.state.teams.find((candidate) => candidate.id === teamId);
      for (const agentId of team?.memberIds ?? []) {
        if (!teamForAgent.has(agentId)) teamForAgent.set(agentId, teamId);
      }
    }
    const message = {
      id: randomUUID(),
      roomId: room.id,
      authorId: "mo",
      authorType: "user",
      authorName: "Mo",
      text: messageText,
      createdAt: new Date().toISOString(),
      recipients,
    };
    for (const attachment of attachments) attachment.messageId = message.id;
    message.attachments = attachments.map(publicAttachment);
    const executions = recipients.map((agentId) => {
      const at = new Date().toISOString();
      return {
        id: randomUUID(),
        roomId: room.id,
        originId: message.id,
        rootOriginId: message.id,
        parentExecutionId: null,
        depth: 0,
        delegatedBy: null,
        taskId: null,
        teamId: teamForAgent.get(agentId) ?? null,
        agentId,
        agentName: this.state.agentDefinitions.find((agent) => agent.id === agentId)?.name ?? null,
        promptText: null,
        status: "queued",
        createdAt: at,
        updatedAt: at,
        startedAt: null,
        endedAt: null,
        attempt: 1,
        retryOf: null,
        retrySafe: false,
        dispatched: false,
        error: null,
        resultMessageId: null,
        events: [],
        history: [{ from: null, to: "queued", at }],
      };
    });
    const task = this.createTask({ room, message, mentions, recipients, executions });
    if (task) for (const execution of executions) execution.taskId = task.id;
    this.state.messages.push(message);
    this.state.executions.push(...executions);
    if (task) (this.state.tasks ??= []).push(task);
    this.state.receipts[receiptKey] = message.id;
    try {
      await this.save();
    } catch (error) {
      this.state.messages = this.state.messages.filter((candidate) => candidate.id !== message.id);
      const failedExecutions = new Set(executions.map((execution) => execution.id));
      this.state.executions = this.state.executions.filter((candidate) => !failedExecutions.has(candidate.id));
      if (task) this.state.tasks = (this.state.tasks ?? []).filter((candidate) => candidate.id !== task.id);
      if (this.state.receipts[receiptKey] === message.id) delete this.state.receipts[receiptKey];
      for (const attachment of attachments) attachment.messageId = null;
      throw error;
    }
    this.emit("change");
    for (const execution of executions) void this.execute(execution.id);
    return { message, recipients, executions: executions.map(publicExecution), duplicate: false, ...(task ? { task } : {}) };
  }

  transitionExecution(execution, status, { error = undefined, resultMessageId = undefined } = {}) {
    const allowed = {
      queued: ["running", "waiting", "failed", "interrupted", "unknown"],
      running: ["waiting", "completed", "failed", "interrupted", "unknown"],
      waiting: ["queued", "running", "failed", "interrupted", "unknown"],
      completed: [],
      failed: [],
      interrupted: [],
      unknown: [],
    };
    if (!allowed[execution.status]?.includes(status)) throw problem(`Cannot change execution from ${execution.status} to ${status}.`, 409);
    const at = new Date().toISOString();
    const previous = execution.status;
    execution.status = status;
    execution.updatedAt = at;
    if (status === "running" && !execution.startedAt) execution.startedAt = at;
    if (["completed", "failed", "interrupted", "unknown"].includes(status)) execution.endedAt = at;
    if (error !== undefined) execution.error = error;
    if (resultMessageId !== undefined) execution.resultMessageId = resultMessageId;
    execution.history.push({ from: previous, to: status, at, ...(error ? { error } : {}) });
    this.refreshTasksForExecution(execution);
  }

  settleApproval(approval, result = null) {
    const timer = this.approvalTimers.get(approval.id);
    if (timer) clearTimeout(timer);
    this.approvalTimers.delete(approval.id);
    const pending = this.pendingApprovals.get(approval.id);
    this.pendingApprovals.delete(approval.id);
    const cancelled = approval.kind === "question" ? { action: "cancel" } : { outcome: { outcome: "cancelled" } };
    if (!this.stopping) this.runtime.resumePromptTimers(approval.agentId);
    pending?.resolve(result ?? cancelled);
  }

  interruptExecutionApprovals(executionId, error) {
    const at = new Date().toISOString();
    for (const approval of this.state.approvals.filter((candidate) => candidate.executionId === executionId && candidate.status === "pending")) {
      Object.assign(approval, { status: "interrupted", updatedAt: at, resolvedAt: at, error });
      this.settleApproval(approval);
    }
  }

  async requestApproval({ agentId, executionId, sessionId, method = "session/request_permission", params }) {
    const execution = this.execution(executionId);
    const currentSession = this.state.agents.find((candidate) => candidate.id === agentId)?.sessionId;
    if (execution.status !== "running" || currentSession !== sessionId || this.state.approvals.some((candidate) => candidate.executionId === executionId && candidate.status === "pending")) {
      throw problem("Agent interaction does not match the active execution.", 409);
    }
    const question = method === "elicitation/create";
    if (!question && method !== "session/request_permission") throw problem("Unsupported agent interaction.", 400);
    const form = question ? normalizeForm(params) : null;
    // Some ACP harnesses (for example the DSH adapter) send only a toolCallId in
    // the permission request. Enrich the decision from the already-recorded tool
    // progress for this execution so the room still shows actionable details.
    const toolCall = question ? {} : (params.toolCall ?? {});
    const toolCallId = clean(toolCall.toolCallId);
    const toolEvent = toolCallId
      ? (execution.events ?? []).find((event) => event.kind === "tool" && event.toolCallId === toolCallId)
      : null;
    const permissionTitle = clean(toolCall.title) || toolEvent?.title || "";
    const permissionOperation = question ? null : protocolValue({ ...(toolEvent?.operation ?? {}), ...toolCall });
    const options = question ? [] : (Array.isArray(params.options) ? params.options.slice(0, 8).map((option) => ({
      id: clean(option.optionId).slice(0, 120),
      label: redactError(clean(option.name)).slice(0, 160),
      kind: clean(option.kind, "allow_once").slice(0, 40),
    })) : []);
    if (!question && (!options.length || options.some((option) => !option.id || !option.label) || new Set(options.map((option) => option.id)).size !== options.length)) {
      throw problem("Permission request has invalid options.", 400);
    }
    const at = new Date().toISOString();
    const approval = {
      id: randomUUID(),
      kind: question ? "question" : "permission",
      executionId,
      roomId: execution.roomId,
      agentId,
      sessionId,
      title: redactError(clean(question ? params.message : permissionTitle, question ? "Agent requests information" : "Agent requests a decision")).slice(0, 240),
      operation: permissionOperation,
      form,
      options,
      status: "pending",
      createdAt: at,
      updatedAt: at,
      expiresAt: new Date(Date.now() + this.approvalTimeoutMs).toISOString(),
      resolvedAt: null,
      selectedOptionId: null,
      responseAction: null,
      responseContent: null,
      error: null,
    };
    this.runtime.pausePromptTimers(agentId);
    this.state.approvals.push(approval);
    this.transitionExecution(execution, "waiting");
    const pending = new Promise((resolve) => this.pendingApprovals.set(approval.id, { resolve }));
    const timer = setTimeout(() => { void this.expireApproval(approval.id); }, this.approvalTimeoutMs);
    timer.unref();
    this.approvalTimers.set(approval.id, timer);
    try {
      await this.save();
    } catch (error) {
      this.runtime.resumePromptTimers(agentId);
      throw error;
    }
    this.emit("change");
    return pending;
  }

  async respondApproval(approvalId, input) {
    const approval = this.state.approvals.find((candidate) => candidate.id === approvalId);
    if (!approval) throw problem("Approval not found.", 404);
    if (approval.status !== "pending") throw problem("This decision is already terminal.", 409);
    const execution = this.execution(approval.executionId);
    const currentSession = this.state.agents.find((candidate) => candidate.id === approval.agentId)?.sessionId;
    if (execution.status !== "waiting" || currentSession !== approval.sessionId) throw problem("The decision no longer matches the active execution session.", 409);
    const at = new Date().toISOString();
    let result;
    if (approval.kind === "question") {
      const action = clean(input?.action);
      if (!["accept", "decline", "cancel"].includes(action)) throw problem("Choose accept, decline, or cancel.", 400);
      const content = action === "accept" ? validateFormContent(approval.form, input.content) : null;
      Object.assign(approval, {
        status: action === "accept" ? "answered" : action === "decline" ? "declined" : "cancelled",
        responseAction: action,
        responseContent: content,
        updatedAt: at,
        resolvedAt: at,
        error: null,
      });
      result = { action, ...(content ? { content } : {}) };
    } else {
      const optionId = typeof input === "string" ? input : input?.optionId;
      const option = approval.options.find((candidate) => candidate.id === clean(optionId));
      if (!option) throw problem("Choose one of the offered options.", 400);
      Object.assign(approval, {
        status: /reject|deny/i.test(option.kind) ? "rejected" : "approved",
        selectedOptionId: option.id,
        updatedAt: at,
        resolvedAt: at,
        error: null,
      });
      result = { outcome: { outcome: "selected", optionId: option.id } };
    }
    this.transitionExecution(execution, "running");
    await this.save();
    this.settleApproval(approval, result);
    this.emit("change");
    return approval;
  }

  async expireApproval(approvalId) {
    const approval = this.state.approvals.find((candidate) => candidate.id === approvalId);
    if (!approval || approval.status !== "pending") return approval;
    const execution = this.execution(approval.executionId);
    if (execution.status !== "waiting") return approval;
    const at = new Date().toISOString();
    const error = "Decision expired; the active execution was stopped without retrying it.";
    Object.assign(approval, { status: "expired", updatedAt: at, resolvedAt: at, error });
    this.settleApproval(approval);
    const agent = this.definitionPublic(execution.agentId);
    const reply = {
      id: randomUUID(),
      roomId: execution.roomId,
      authorId: execution.agentId,
      authorType: "error",
      authorName: agent.name,
      nodeId: agent.nodeId,
      originId: execution.originId,
      text: `Execution failed: ${error}`,
      createdAt: at,
    };
    this.state.messages.push(reply);
    this.transitionExecution(execution, "failed", { error, resultMessageId: reply.id });
    execution.retrySafe = false;
    await this.runtime.interrupt(execution.agentId);
    await this.save();
    this.emit("change");
    return approval;
  }

  async recordExecutionEvent({ agentId, executionId, sessionId, params }) {
    const normalized = normalizeExecutionEvent(params);
    if (!normalized) return null;
    const execution = this.execution(executionId);
    const agent = this.definitionPublic(agentId);
    const currentSession = this.state.agents.find((candidate) => candidate.id === agentId)?.sessionId;
    if (execution.agentId !== agentId || currentSession !== sessionId || !["running", "waiting"].includes(execution.status)) return null;
    execution.events ??= [];
    const at = new Date().toISOString();
    let event = normalized.type === "tool"
      ? execution.events.find((candidate) => candidate.kind === "tool" && candidate.toolCallId === normalized.toolCallId)
      : execution.events.find((candidate) => candidate.kind === "plan");
    if (event) {
      event.title = normalized.title || event.title;
      event.status = normalized.status || event.status;
      event.updatedAt = at;
      if (normalized.type === "tool") event.operation = { ...event.operation, ...normalized.operation };
      else event.entries = normalized.entries;
    } else {
      event = {
        id: randomUUID(),
        kind: normalized.type,
        nodeId: agent.nodeId,
        title: normalized.title,
        status: normalized.status,
        createdAt: at,
        updatedAt: at,
        ...(normalized.type === "tool" ? { toolCallId: normalized.toolCallId, operation: normalized.operation } : { entries: normalized.entries }),
      };
      execution.events.push(event);
      if (execution.events.length > 100) execution.events.splice(0, execution.events.length - 100);
    }
    await this.save();
    this.emit("change");
    return event;
  }

  generatedWorkspace(agent) {
    if (agent.transport === "local-fake") return resolve(this.root, agent.workspace);
    return resolve(this.root, agent.centralWorkspace ?? agent.workspace ?? "runtime/hub/central");
  }

  async workspaceRedactionRoots(agent) {
    if (!agent) return [];
    const roots = [];
    try { roots.push(this.generatedWorkspace(agent)); } catch {}
    try { roots.push(this.runtime.workspace(agent)); } catch {}
    try {
      const described = this.runtime.describedWorkspace(agent);
      if (described) roots.push(described);
    } catch {}
    for (const root of [...roots]) {
      try { roots.push(await realpath(root)); } catch {}
    }
    return roots;
  }

  async pullRedactionRoots(agent, incoming) {
    const roots = await this.workspaceRedactionRoots(agent);
    const stateRoot = resolve(dirname(this.statePath));
    for (const root of [incoming, dirname(incoming), stateRoot]) {
      if (!root) continue;
      roots.push(root);
      try { roots.push(await realpath(root)); } catch {}
    }
    return roots;
  }

  async sweepGeneratedStale(options = {}) {
    const stateRoot = resolve(dirname(this.statePath));
    await sweepGeneratedStaleRoot({ staleRoot: join(stateRoot, "generated-stale"), stateRoot, ...options });
  }

  async sweepIncomingDirs({ now = Date.now(), retentionMs = 24 * 60 * 60 * 1000 } = {}) {
    const stateRoot = resolve(dirname(this.statePath));
    const incomingRoot = join(stateRoot, "incoming");
    const rootInfo = await lstat(incomingRoot).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
    if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return;
    let realState;
    let realIncoming;
    try {
      realState = await realpath(stateRoot);
      realIncoming = await realpath(incomingRoot);
    } catch {
      return;
    }
    if (realIncoming !== join(realState, "incoming")) return;
    const entries = await readdir(incomingRoot, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
    for (const entry of entries) {
      if (!/^[-a-f0-9]{36}$/.test(entry.name)) continue;
      const path = join(incomingRoot, entry.name);
      const info = await lstat(path).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
      if (now - info.mtimeMs > retentionMs) await rm(path, { recursive: true, force: true });
    }
  }

  async prepareGeneratedOutbox(agent, executionId) {
    if (agent.transport === "remote-acp") {
      try {
        const result = await this.runtime.controlRequest(agent.id, "qenbet/generated/prepare", { executionId }, 12_000);
        if (result?.supported !== false) return;
        return;
      } catch (error) {
        const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "CONTROL_FAILED";
        await this.runtime.interrupt(agent.id).catch(() => {});
        const detail = redactWorkspaceRoots(error.message, await this.workspaceRedactionRoots(agent));
        throw problem(`The remote agent outbox could not be prepared (${code}): ${detail}`, 409);
      }
    }
    const stateRoot = resolve(dirname(this.statePath));
    try {
      await prepareManagedOutbox({
        outbox: join(this.generatedWorkspace(agent), "outbox"),
        staleRoot: join(stateRoot, "generated-stale"),
        stateRoot,
        executionId,
      });
    } catch (error) {
      if (error.status) throw problem(error.message, error.status);
      const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "unknown";
      throw problem(`The agent outbox could not be inspected (${code}); check its permissions.`, 409);
    }
  }

  async collectGeneratedReply(agent, execution, origin) {
    if (agent.transport === "remote-acp") return this.collectRemoteGeneratedReply(agent, execution, origin);
    const result = await collectGeneratedFiles({ outbox: join(this.generatedWorkspace(agent), "outbox"), store: this.attachmentStore });
    return {
      ...result,
      attachments: result.attachments.map((stored) => ({
        id: stored.id,
        roomId: origin.roomId,
        name: stored.name,
        mediaType: stored.mediaType,
        size: stored.size,
        sha256: stored.sha256,
        createdAt: stored.createdAt,
        messageId: null,
        origin: "generated",
        agentId: agent.id,
        executionId: execution.id,
        width: null,
        height: null,
      })),
    };
  }

  async collectRemoteGeneratedReply(agent, execution, origin) {
    await removeIncomingDir(this.statePath, execution.id);
    const incoming = await prepareIncomingDir(this.statePath, execution.id);
    try {
      let pulled;
      try {
        pulled = await this.runtime.controlRequest(
          agent.id,
          "qenbet/generated/pull",
          { executionId: execution.id, incomingDir: incoming },
          150_000,
        );
      } catch (error) {
        const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "pull";
        const detail = truncateWarning(redactWorkspaceRoots(error.message, await this.pullRedactionRoots(agent, incoming)), MAX_WARNING_REASON);
        const summary = `pull failed (${code})${detail ? `: ${detail}` : ""}`;
        return {
          attachments: [],
          warnings: [{ path: "outbox", reason: truncateWarning(summary, MAX_WARNING_REASON) }],
          error: `Remote generated-file pull failed (${code})${detail ? `: ${detail}` : ""}.`,
          delivered: [],
          manifestPath: null,
          outbox: null,
          remote: null,
        };
      }
      if (!pulled || pulled.supported === false) {
        return { attachments: [], warnings: [], error: null, delivered: [], manifestPath: null, outbox: null, remote: null };
      }
      const validated = validateRemotePull({ files: pulled.files, warnings: pulled.warnings, incomingDir: incoming });
      const attachments = [];
      const savedRels = [];
      let error = null;
      for (const file of validated.files) {
        try {
          const stored = await this.attachmentStore.saveFile({
            name: file.name,
            mediaType: file.mediaType,
            sourcePath: file.tempPath,
            expectedSha256: file.sha256,
          });
          if (stored.size !== file.size || stored.sha256 !== file.sha256) {
            await this.attachmentStore.remove(stored.id).catch(() => {});
            validated.warnings.push({ path: file.rel, reason: "stored size or hash did not match the declaration" });
            continue;
          }
          attachments.push({
            id: stored.id,
            roomId: origin.roomId,
            name: stored.name,
            mediaType: stored.mediaType,
            size: stored.size,
            sha256: stored.sha256,
            createdAt: stored.createdAt,
            messageId: null,
            origin: "generated",
            agentId: agent.id,
            executionId: execution.id,
            width: null,
            height: null,
          });
          savedRels.push(file.rel);
        } catch (err) {
          if (err.status !== undefined || err.code) {
            validated.warnings.push({ path: file.rel, reason: `read failed (${err.code ?? "error"})` });
            continue;
          }
          error = "Remote generated-file save failed.";
          break;
        }
      }
      return {
        attachments,
        warnings: validated.warnings,
        error,
        delivered: [],
        manifestPath: null,
        outbox: null,
        remote: { delivered: savedRels, manifest: savedRels.length > 0 && pulled.manifest === true },
      };
    } finally {
      await removeIncomingDir(this.statePath, execution.id);
    }
  }

  recordGeneratedWarning(execution, agent, origin, warnings, { title = "Generated files not returned", summary = "Generated files not returned", workspace = null } = {}) {
    if (this.stopping || (execution.status && execution.status !== "running")) return;
    const at = new Date().toISOString();
    const roots = [workspace, this.generatedWorkspace(agent)];
    const prepared = warnings.map((warning) => ({
      path: truncateWarning(redactWorkspaceRoots(warning.path ?? "", roots), MAX_WARNING_PATH),
      reason: truncateWarning(redactWorkspaceRoots(warning.reason ?? "", roots), MAX_WARNING_REASON),
    }));
    const shown = prepared.slice(0, MAX_WARNING_ENTRIES);
    const omitted = prepared.length - shown.length;
    const entries = shown.map((warning) => warning.path ? `${warning.path}: ${warning.reason}` : warning.reason);
    if (omitted > 0) entries.push(`${omitted} more warnings omitted`);
    execution.events ??= [];
    execution.events.push({
      id: randomUUID(),
      kind: "warning",
      nodeId: agent.nodeId,
      title,
      status: "warning",
      entries,
      createdAt: at,
      updatedAt: at,
    });
    if (execution.events.length > 100) execution.events.splice(0, execution.events.length - 100);
    const details = shown.map((warning) => warning.path ? `${warning.path} (${warning.reason})` : warning.reason).join("; ");
    this.state.messages.push({
      id: randomUUID(),
      roomId: origin.roomId,
      authorId: "system",
      authorType: "system",
      text: `${summary}: ${details}${omitted > 0 ? `; ${omitted} more warnings omitted` : ""}.`,
      createdAt: at,
    });
  }

  async removeGeneratedSources(generated, agent, execution, origin) {
    if (generated.remote) return this.removeRemoteGeneratedSources(generated.remote, agent, execution, origin);
    const { delivered, manifestPath, outbox } = generated;
    const warnings = [];
    const targets = [
      ...delivered.map((entry) => ({ path: entry.path, rel: entry.rel })),
      ...(manifestPath ? [{ path: manifestPath, rel: "manifest.json" }] : []),
    ];
    for (const target of targets) {
      try {
        await rm(target.path, { force: true });
      } catch (error) {
        // The file was returned successfully; only its outbox copy survived.
        // Keep the reason short and path-free.
        warnings.push({ path: target.rel, reason: `cleanup failed${error.code ? ` (${error.code})` : ""}` });
      }
    }
    if (warnings.length) {
      this.recordGeneratedWarning(execution, agent, origin, warnings, {
        title: "Generated file cleanup failed",
        summary: "Generated files were returned but their outbox copies could not be removed",
        workspace: outbox,
      });
    }
  }

  async removeRemoteGeneratedSources(remote, agent, execution, origin) {
    if (agent.transport !== "remote-acp") return;
    try {
      const result = await this.runtime.controlRequest(agent.id, "qenbet/generated/cleanup", {
        executionId: execution.id,
        delivered: remote.delivered,
        manifest: remote.manifest,
      }, 12_000);
      if (result?.supported === false) return;
      const warnings = (Array.isArray(result?.warnings) ? result.warnings : []).map((warning) => ({
        path: typeof warning?.rel === "string" ? warning.rel.slice(0, 120) : "",
        reason: typeof warning?.reason === "string" ? warning.reason.slice(0, 200) : "cleanup failed",
      }));
      if (warnings.length) {
        this.recordGeneratedWarning(execution, agent, origin, warnings, {
          title: "Generated file cleanup failed",
          summary: "Generated files were returned but their remote outbox copies could not be removed",
        });
      }
    } catch (error) {
      const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "control";
      const detail = redactWorkspaceRoots(error.message, await this.workspaceRedactionRoots(agent));
      this.recordGeneratedWarning(execution, agent, origin, [{ path: "outbox", reason: `cleanup request failed (${code}): ${detail}` }], {
        title: "Generated file cleanup failed",
        summary: "Generated files were returned but the remote cleanup request failed",
      });
    }
  }

  async attachmentPreview(attachmentId) {
    const attachment = this.state.attachments.find((candidate) => candidate.id === attachmentId);
    if (!attachment) throw problem("Attachment not found.", 404);
    if (!isPreviewableMediaType(attachment.mediaType)) throw problem("Preview is only available for text-like attachments.", 415);
    const content = await this.attachmentStore.read(attachment);
    return { attachment: publicAttachment(attachment), content: content.subarray(0, 4096) };
  }

  async settleGeneratedReply(execution, origin, agent, result) {
    if (this.stopping || execution.status !== "running") return;
    let generated;
    try {
      generated = await this.collectGeneratedReply(agent, execution, origin);
    } catch (error) {
      // A catastrophic read must not discard the agent's answer, and the error
      // text may contain a realpath. Keep only a code.
      const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "error";
      generated = { attachments: [], warnings: [], error: `Generated-file collection failed (${code}).`, delivered: [], manifestPath: null, outbox: null };
    }
    // A stop or shutdown that lands during collection must not publish a reply
    // or bind attachments after the terminal transition.
    if (this.stopping || execution.status !== "running") {
      for (const attachment of generated.attachments) await this.attachmentStore.remove(attachment.id).catch(() => {});
      return;
    }
    const publish = async (deliveryError) => {
      const delegation = this.applyDelegations(execution, result.answer ?? "");
      const replyId = randomUUID();
      const attachments = generated.attachments;
      for (const attachment of attachments) attachment.messageId = replyId;
      const reply = {
        id: replyId,
        roomId: origin.roomId,
        authorId: execution.agentId,
        authorType: "agent",
        authorName: agent.name,
        nodeId: agent.nodeId,
        originId: origin.id,
        text: delegation.text || `Agent completed with stop reason ${result.stopReason}.`,
        createdAt: new Date().toISOString(),
        ...(attachments.length ? { attachments: attachments.map(publicAttachment) } : {}),
      };
      if (generated.warnings.length) this.recordGeneratedWarning(execution, agent, origin, generated.warnings);
      for (const attachment of attachments) this.state.attachments.push(attachment);
      this.state.messages.push(reply);
      if (delegation.warnings.length) this.state.messages.push(this.delegationWarningMessage(execution, origin, delegation.warnings));
      if (deliveryError) {
        execution.retrySafe = false;
        this.transitionExecution(execution, "failed", { error: deliveryError, resultMessageId: reply.id });
      } else {
        this.transitionExecution(execution, "completed", { error: null, resultMessageId: reply.id });
      }
      await this.save();
      this.emit("change");
      for (const child of delegation.children) void this.execute(child.id);
    };
    if (generated.error) {
      if (this.stopping || execution.status !== "running") {
        for (const attachment of generated.attachments) await this.attachmentStore.remove(attachment.id).catch(() => {});
        return;
      }
      const detail = redactWorkspaceRoots(generated.error, await this.workspaceRedactionRoots(agent));
      await publish(`Generated-file delivery failed: ${detail}`);
      return;
    }
    // Two-phase delivery: attachments are copied and bound to a reply ID, then
    // cleanup runs, then a final stop guard decides whether to publish.
    await this.removeGeneratedSources(generated, agent, execution, origin);
    if (this.stopping || execution.status !== "running") {
      for (const attachment of generated.attachments) await this.attachmentStore.remove(attachment.id).catch(() => {});
      return;
    }
    await publish(null);
  }

  async execute(executionId) {
    const execution = this.state.executions.find((candidate) => candidate.id === executionId);
    if (!execution) throw problem("Execution not found.", 404);
    if (execution.status !== "queued") return execution;
    const origin = this.state.messages.find((message) => message.id === execution.originId);
    const agent = this.state.agentDefinitions.find((candidate) => candidate.id === execution.agentId);
    // `local-acp` harnesses may reject binary ACP resources. Any non-inline
    // attachment is delivered into that agent's own workspace instead. Fake and
    // remote connectors keep receiving the existing inline content blocks.
    let inlineBinary = false;
    try {
      if (!origin || !agent) throw problem("Execution origin or agent is missing.", 404);
      if (!this.nodeRegistered(agent.nodeId)) {
        throw problem(`Agent ${agent.name} (${agent.id}) points at node "${agent.nodeId}", which is not registered. Add the node or choose a registered node before running this agent.`, 409);
      }
      const sessionId = this.state.agents.find((candidate) => candidate.id === execution.agentId)?.sessionId;
      const result = await this.runtime.run(execution.agentId, sessionId, execution.promptText ?? origin.text, {
        executionId,
        onStart: async () => {
          if (this.stopping || execution.status !== "queued") return;
          this.transitionExecution(execution, "running");
          await this.save();
          this.emit("change");
        },
        prepare: async () => {
          await this.prepareGeneratedOutbox(agent, executionId);
          const attachments = [];
          const workspaceLines = [];
          const delivery = [];
          // A delegated child receives only its instruction. Root attachments
          // must not be re-delivered down the chain.
          const metadataSource = execution.parentExecutionId ? [] : (origin.attachments ?? []);
          for (const metadata of metadataSource) {
            const attachment = this.state.attachments.find((candidate) => candidate.id === metadata.id && candidate.roomId === origin.roomId);
            if (!attachment) throw problem("Execution attachment metadata is missing.", 409);
            const content = await this.attachmentStore.read(attachment);
            if (agent.transport === "local-acp" && needsWorkspaceDelivery(attachment)) {
              const path = await deliverAttachmentToWorkspace({ workspace: this.runtime.workspace(agent), attachment, content });
              workspaceLines.push(workspaceDeliveryText(attachment, path));
              delivery.push({ id: attachment.id, name: attachment.name, mediaType: attachment.mediaType, mode: "workspace", path });
            } else {
              attachments.push(acpAttachmentBlock(attachment, content));
              delivery.push({ id: attachment.id, name: attachment.name, mediaType: attachment.mediaType, mode: "inline" });
              if (agent.transport !== "local-acp" && needsWorkspaceDelivery(attachment)) inlineBinary = true;
            }
          }
          if (workspaceLines.length) attachments.push({ type: "text", text: `\n${workspaceLines.join("\n")}\n` });
          execution.attachmentDelivery = delivery;
          await this.save();
          this.emit("change");
          return attachments;
        },
        onDispatch: async () => {
          execution.dispatched = true;
          await this.save();
        },
        // Runs inside the per-agent queue after the prompt resolves, so the
        // next turn's prepare cannot move this turn's files before collection.
        afterPrompt: async (promptResult) => {
          await this.settleGeneratedReply(execution, origin, agent, promptResult);
        },
      });
      return execution;
    } catch (error) {
      if (!["queued", "running", "waiting"].includes(execution.status)) return execution;
      const message = redactWorkspaceRoots(redactError(error.message), await this.workspaceRedactionRoots(agent));
      const unknown = error.outcomeUnknown === true;
      const binaryRejected = inlineBinary && !unknown && /unsupported prompt content|resource \(binary\)|binary/i.test(message);
      const summary = binaryRejected
        ? `Execution failed: this transport rejected an inline binary attachment. Binary attachments are delivered into the workspace for custom ACP agents; this transport does not use that path. Use text or image attachments or extend delivery for this transport. ${message}`
        : unknown
          ? `Execution outcome unknown${error.timeout ? " (prompt timed out)" : ""}: ${message}`
          : `Execution failed: ${message}`;
      this.interruptExecutionApprovals(execution.id, `Execution ended before a decision was completed: ${message}`);
      const reply = {
        id: randomUUID(),
        roomId: execution.roomId,
        authorId: execution.agentId,
        authorType: "error",
        authorName: agent?.name ?? execution.agentId,
        nodeId: agent?.nodeId,
        originId: execution.originId,
        text: summary,
        createdAt: new Date().toISOString(),
      };
      this.state.messages.push(reply);
      execution.retrySafe = unknown ? false : error.retrySafe === true;
      this.transitionExecution(execution, unknown ? "unknown" : "failed", { error: summary, resultMessageId: reply.id });
      await this.save();
      this.emit("change");
    }
    return execution;
  }

  execution(executionId) {
    const execution = this.state.executions.find((candidate) => candidate.id === executionId);
    if (!execution) throw problem("Execution not found.", 404);
    return execution;
  }

  async stopExecution(executionId) {
    const execution = this.execution(executionId);
    if (!["queued", "running", "waiting"].includes(execution.status)) throw problem("Only active work can be stopped.", 409);
    const status = execution.status;
    this.runtime.cancel(execution.id);
    this.interruptExecutionApprovals(execution.id, "Stopped by Mo before a decision was completed.");
    this.transitionExecution(execution, "interrupted", { error: "Stopped by Mo.", resultMessageId: null });
    execution.retrySafe = false;
    if (status === "running" || status === "waiting") await this.runtime.interrupt(execution.agentId);
    await removeIncomingDir(this.statePath, execution.id);
    await this.save();
    this.emit("change");
    return publicExecution(execution);
  }

  async retryExecution(executionId) {
    const previous = this.execution(executionId);
    if (previous.status !== "failed" || !previous.retrySafe) throw problem("Only known-safe pre-execution failures can be retried.", 409);
    if (this.state.executions.some((execution) => execution.retryOf === previous.id)) throw problem("This failure has already been retried.", 409);
    const origin = this.state.messages.find((message) => message.id === previous.originId);
    const agent = this.definitionPublic(previous.agentId);
    this.room(previous.roomId);
    if (!origin) throw problem("Execution origin not found.", 404);
    if (!agent.enabled) throw problem("Enable the agent before retrying.", 409);
    if (!this.nodeRegistered(agent.nodeId)) {
      throw problem(`Agent's node "${agent.nodeId}" is not registered. Add the node or choose a registered one before retrying.`, 409);
    }
    const at = new Date().toISOString();
    const execution = {
      id: randomUUID(),
      roomId: previous.roomId,
      originId: previous.originId,
      rootOriginId: previous.rootOriginId ?? previous.originId,
      parentExecutionId: previous.parentExecutionId ?? null,
      depth: previous.depth ?? 0,
      delegatedBy: previous.delegatedBy ?? null,
      taskId: previous.taskId ?? null,
      teamId: previous.teamId ?? null,
      promptText: previous.promptText ?? null,
      agentId: previous.agentId,
      agentName: previous.agentName ?? agent.name,
      status: "queued",
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      endedAt: null,
      attempt: previous.attempt + 1,
      retryOf: previous.id,
      retrySafe: false,
      dispatched: false,
      error: null,
      resultMessageId: null,
      events: [],
      history: [{ from: null, to: "queued", at }],
    };
    this.state.executions.push(execution);
    await this.save();
    this.emit("change");
    void this.execute(execution.id);
    return publicExecution(execution);
  }

  definitionPublic(agentId) {
    const agent = this.state.agentDefinitions.find((candidate) => candidate.id === agentId);
    if (!agent) throw problem(`Unknown agent ${agentId}`, 404);
    return agent;
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    if (this.attachmentGcTimer) {
      clearInterval(this.attachmentGcTimer);
      this.attachmentGcTimer = null;
    }
    if (this.attachmentCollection) await this.attachmentCollection.catch(() => {});
    const queued = this.state.executions.filter((execution) => execution.status === "queued");
    const active = this.state.executions.filter((execution) => ["running", "waiting"].includes(execution.status));
    for (const execution of queued) {
      const error = "The hub stopped before this execution started; it did not run and was not retried.";
      this.runtime.cancel(execution.id);
      execution.retrySafe = false;
      this.transitionExecution(execution, "interrupted", { error });
    }
    for (const execution of active) {
      // A turn that has not dispatched its prompt has no agent side effect yet;
      // shutdown can report interrupted instead of unknown.
      const dispatched = execution.dispatched !== false;
      const error = dispatched
        ? "The hub stopped while this execution was in progress; its outcome is unknown and it was not rerun."
        : "The hub stopped before this execution was dispatched; it did not run and was not retried.";
      this.runtime.cancel(execution.id);
      this.interruptExecutionApprovals(execution.id, error);
      execution.retrySafe = false;
      this.transitionExecution(execution, dispatched ? "unknown" : "interrupted", { error });
    }
    for (const timer of this.approvalTimers.values()) clearTimeout(timer);
    this.approvalTimers.clear();
    let saveError = null;
    const persist = async () => {
      try {
        await this.save();
        await this.saveQueue;
      } catch (error) {
        saveError ??= error;
      }
    };
    await persist();
    try {
      await this.runtime.shutdown({ graceMs: this.shutdownGraceMs });
    } finally {
      // A killed proxy cannot always finish its own incoming cleanup. Remove
      // every active/queued execution's Hub-owned incoming directory before
      // the final state save, so a shutdown mid-pull leaves no partial temp.
      for (const execution of [...queued, ...active]) {
        await removeIncomingDir(this.statePath, execution.id);
      }
      await persist();
    }
    if (saveError) throw new Error(`Terminal execution state could not be persisted: ${redactError(saveError.message)}`);
  }
}
