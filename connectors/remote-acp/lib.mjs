import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { timingSafeEqual } from "node:crypto";

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
export const SAFE_AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_AGENT_ENDPOINTS = 8;
export const AGENT_TITLE_MAX = 120;
const REGISTRATION_VERSION = 1;
const MAX_REGISTRATION_AGENTS = 32;

const ipv6Groups = (input) => {
  let text = input;
  if (text.startsWith("[") && text.endsWith("]")) text = text.slice(1, -1);
  text = text.split("%")[0];
  if (!text.includes(":")) return null;
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (parts) => {
    const groups = [];
    for (const part of parts) {
      if (part.includes(".")) {
        const v4 = part.split(".").map(Number);
        if (v4.length !== 4 || v4.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
        continue;
      }
      if (!/^[0-9a-fA-F]{1,4}$/.test(part)) return null;
      groups.push(parseInt(part, 16));
    }
    return groups;
  };
  const head = parse(halves[0] ? halves[0].split(":") : []);
  const tail = parse(halves.length === 2 && halves[1] ? halves[1].split(":") : []);
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  return [...head, ...Array(missing).fill(0), ...tail];
};

// The operating system accepts many textual spellings of the unspecified
// address ("0", "00", "::0", "0:0:0:0:0:0:0:0", IPv4-mapped forms, ...).
// A string denylist misses them and silently opens every interface, so parse
// the address instead.
export function isUnspecifiedBindHost(input) {
  const text = String(input ?? "").trim().toLowerCase();
  if (!text || text === "*" || text === "[::]") return true;
  if (/^[0-9.]+$/.test(text)) {
    const parts = text.split(".");
    if (parts.length <= 4 && parts.every((part) => part.length > 0 && Number(part) === 0)) return true;
  }
  const groups = ipv6Groups(text);
  if (!groups) return false;
  if (groups.every((group) => group === 0)) return true;
  // IPv4-mapped unspecified: ::ffff:0.0.0.0
  return groups.slice(0, 5).every((group) => group === 0)
    && groups[5] === 0xffff
    && groups[6] === 0
    && groups[7] === 0;
}

// Path containment over already-canonical absolute paths. Equality counts as
// inside so a root cannot be reused as its own registration directory.
export function isPathInside(child, parent) {
  if (typeof child !== "string" || typeof parent !== "string" || !child || !parent) return false;
  if (child === parent) return true;
  return child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

// Titles travel to the Hub and into logs. A dynamic title is strictly one
// line and bounded; U+2028/U+2029 are line separators even though they are not
// C0 controls.
export function registrationTitleIssue(value) {
  if (typeof value !== "string" || !value) return "title is required.";
  if (value.trim() !== value) return "title must not have leading or trailing whitespace.";
  if (value.length > AGENT_TITLE_MAX) return `title must be at most ${AGENT_TITLE_MAX} characters.`;
  if (/[\u0000-\u001F\u007F\u2028\u2029]/.test(value)) return "title must be one line without control characters.";
  return null;
}

// A registration file is an identity record only: it never carries a command,
// argument list, environment, workspace, state path, or token. The command is
// resolved by reference from the static source agent at connection time.
export function parseRegistrationRecord(value, { nodeId } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Registration record must be a JSON object.");
  if (value.version !== REGISTRATION_VERSION) throw new Error("Registration record version is unsupported.");
  if (typeof value.nodeId !== "string" || value.nodeId !== nodeId) throw new Error("Registration record belongs to another node.");
  if (typeof value.agentId !== "string" || !SAFE_AGENT_ID.test(value.agentId)) throw new Error("Registration record agent ID is invalid.");
  const titleIssue = registrationTitleIssue(value.title);
  if (titleIssue) throw new Error(`Registration record ${titleIssue}`);
  if (typeof value.sourceAgentId !== "string" || !SAFE_AGENT_ID.test(value.sourceAgentId)) {
    throw new Error("Registration record source agent ID is invalid.");
  }
  if (typeof value.createdAt !== "string" || value.createdAt.length > 40 || CONTROL_CHARS.test(value.createdAt) || Number.isNaN(Date.parse(value.createdAt))) {
    throw new Error("Registration record createdAt must be an ISO timestamp.");
  }
  return {
    version: REGISTRATION_VERSION,
    nodeId: value.nodeId,
    agentId: value.agentId,
    title: value.title,
    sourceAgentId: value.sourceAgentId,
    createdAt: value.createdAt,
  };
}

// The node config is trusted operator input, but a copied or malformed file
// must fail at startup instead of pointing a harness at an unsafe directory or
// exposing an unauthenticated listener. Identity, bind, roots, and agent IDs
// are all validated before the token is read or the port is opened.
export function validateNodeConfig(config) {
  const fail = (message) => { throw new Error(`Invalid node configuration: ${message}`); };
  if (!config || typeof config !== "object" || Array.isArray(config)) fail("the config must be a JSON object.");
  if (typeof config.nodeId !== "string" || !config.nodeId) fail("nodeId is required.");
  if (config.nodeId.trim() !== config.nodeId) fail("nodeId must not have leading or trailing whitespace.");
  if (config.nodeId.length > 60) fail("nodeId must be at most 60 characters.");
  if (CONTROL_CHARS.test(config.nodeId)) fail("nodeId must be a single line without control characters.");
  // A dot-only wire label cannot be managed through a URL path segment.
  if (/^\.+$/.test(config.nodeId)) fail("nodeId must not be a dot-only path segment.");
  if (typeof config.listenHost !== "string" || !config.listenHost) {
    fail("listenHost is required; choose an explicit interface such as 127.0.0.1 or a Tailscale address.");
  }
  if (CONTROL_CHARS.test(config.listenHost)) fail("listenHost must be a single host.");
  if (isUnspecifiedBindHost(config.listenHost) && config.allowWildcardBind !== true) {
    fail("listenHost must be explicit; a wildcard bind requires allowWildcardBind: true.");
  }
  if (!Number.isInteger(config.listenPort) || config.listenPort < 0 || config.listenPort > 65_535) {
    fail("listenPort must be an integer between 0 and 65535.");
  }
  if (typeof config.tokenFile !== "string" || !config.tokenFile || config.tokenFile.includes("\u0000")) fail("tokenFile is required.");
  for (const key of ["workspaceRoot", "stateRoot"]) {
    if (typeof config[key] !== "string" || !config[key] || config[key].includes("\u0000")) fail(`${key} is required.`);
  }
  if (config.control !== undefined && typeof config.control !== "boolean") fail("control must be true or false.");
  if (config.allowWildcardBind !== undefined && typeof config.allowWildcardBind !== "boolean") fail("allowWildcardBind must be true or false.");
  if (config.registration !== undefined) {
    const registration = config.registration;
    if (!registration || typeof registration !== "object" || Array.isArray(registration)) fail("registration must be an object.");
    if (typeof registration.root !== "string" || !registration.root || registration.root.includes("\u0000")) {
      fail("registration.root must be a non-empty path.");
    }
    if (!Array.isArray(registration.sources)) fail("registration.sources must be an array of static agent IDs.");
    const sources = new Set();
    for (const [index, source] of registration.sources.entries()) {
      if (typeof source !== "string" || !SAFE_AGENT_ID.test(source)) {
        fail(`registration.sources[${index}] must be a safe static agent ID.`);
      }
      if (sources.has(source)) fail(`registration.sources[${index}] duplicates ${source}.`);
      sources.add(source);
    }
    if (registration.maxAgents !== undefined) {
      // The cap is optional: an absent maxAgents means unlimited. A configured
      // cap is a small operator-set bound, never a client-supplied value.
      if (!Number.isInteger(registration.maxAgents) || registration.maxAgents < 1 || registration.maxAgents > MAX_REGISTRATION_AGENTS) {
        fail(`registration.maxAgents must be an integer between 1 and ${MAX_REGISTRATION_AGENTS}.`);
      }
    }
  }
  if (!Array.isArray(config.agents) || !config.agents.length) fail("agents must be a non-empty array.");
  const seen = new Set();
  for (const [index, agent] of config.agents.entries()) {
    const label = `agents[${index}]`;
    if (!agent || typeof agent !== "object" || Array.isArray(agent)) fail(`${label} must be an object.`);
    if (typeof agent.agentId !== "string" || !SAFE_AGENT_ID.test(agent.agentId)) {
      fail(`${label}.agentId must be a safe single path segment (letters, digits, dot, dash, underscore).`);
    }
    if (seen.has(agent.agentId)) fail(`agents[${index}].agentId duplicates ${agent.agentId}.`);
    seen.add(agent.agentId);
    if (typeof agent.title !== "string" || !agent.title.trim() || CONTROL_CHARS.test(agent.title)) {
      fail(`${label}.title is required and must be one line.`);
    }
    if (typeof agent.command !== "string" || !agent.command || agent.command.includes("\u0000")) fail(`${label}.command is required.`);
  }
  return config;
}

// Resolve a node root without following a symlink at the configured path. Any
// canonical path is returned so containment checks compare real paths; the
// directory is created with 0700 when missing.
export async function resolveNodeRoot(path, label) {
  const absolute = resolve(path);
  const existing = await lstat(absolute).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing?.isSymbolicLink()) throw new Error(`${label} must not be a symbolic link.`);
  if (existing && !existing.isDirectory()) throw new Error(`${label} must be a directory.`);
  if (!existing) await mkdir(absolute, { recursive: true, mode: 0o700 });
  const info = await lstat(absolute);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${label} must be a real directory.`);
  return realpath(absolute);
}

// Create or verify <rootReal>/<name> and require it to resolve to exactly that
// path. A symlinked agent directory, a non-directory, or any path that escapes
// the root is rejected before a harness can start.
export async function ensureContainedDir(rootReal, name, label) {
  if (!SAFE_AGENT_ID.test(name)) throw new Error(`${label} must be a safe single path segment.`);
  const candidate = join(rootReal, name);
  const existing = await lstat(candidate).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (existing?.isSymbolicLink()) throw new Error(`${label} must not be a symbolic link.`);
  if (existing && !existing.isDirectory()) throw new Error(`${label} must be a directory.`);
  if (!existing) await mkdir(candidate, { recursive: true, mode: 0o700 });
  const info = await lstat(candidate);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${label} must be a real directory.`);
  const real = await realpath(candidate);
  if (real !== candidate) throw new Error(`${label} must resolve directly inside its root.`);
  return real;
}

export async function readConfig(path) {
  const configPath = resolve(path);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const root = resolve(dirname(configPath), "..");
  const fromRoot = (value) => (value ? resolve(root, value) : value);
  return { ...config, configPath, root, fromRoot };
}

// A Hub-side agent config names the node it dials. The legacy single
// host/port pair is passed through exactly as before; an ordered `endpoints`
// list is validated here so a copied or malformed file fails before a token
// is sent or a socket is opened. Every entry still has to pass the full
// connection handshake (agent ID, token, exact node ID) at dial time.
export function normalizeAgentEndpoints(config) {
  const fail = (message) => { throw new Error(`Invalid agent configuration: ${message}`); };
  if (!config || typeof config !== "object" || Array.isArray(config)) fail("the config must be a JSON object.");
  const legacy = config.host !== undefined || config.port !== undefined;
  if (config.endpoints === undefined) {
    if (!legacy) fail("host and port are required when endpoints are not declared.");
    return [{ host: config.host, port: config.port }];
  }
  if (legacy) fail("declare either host/port or endpoints, not both.");
  if (!Array.isArray(config.endpoints) || config.endpoints.length === 0) fail("endpoints must be a non-empty array.");
  if (config.endpoints.length > MAX_AGENT_ENDPOINTS) fail(`endpoints must contain at most ${MAX_AGENT_ENDPOINTS} entries.`);
  const seen = new Set();
  return config.endpoints.map((entry, index) => {
    const label = `endpoints[${index}]`;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(`${label} must be an object.`);
    if (typeof entry.host !== "string" || !entry.host) fail(`${label}.host is required.`);
    if (entry.host.trim() !== entry.host) fail(`${label}.host must not have leading or trailing whitespace.`);
    if (entry.host.length > 255) fail(`${label}.host must be at most 255 characters.`);
    if (CONTROL_CHARS.test(entry.host)) fail(`${label}.host must be a single host without control characters.`);
    if (!Number.isInteger(entry.port) || entry.port < 1 || entry.port > 65_535) {
      fail(`${label}.port must be an integer between 1 and 65535.`);
    }
    const key = `${entry.host.toLowerCase()}:${entry.port}`;
    if (seen.has(key)) fail(`${label} duplicates ${entry.host}:${entry.port}.`);
    seen.add(key);
    return { host: entry.host, port: entry.port };
  });
}

export async function readToken(path) {
  const token = (await readFile(path, "utf8")).trim();
  if (token.length < 32) throw new Error("The connector token must contain at least 32 characters.");
  return token;
}

export function tokensEqual(left, right) {
  const a = Buffer.from(left ?? "");
  const b = Buffer.from(right ?? "");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function jsonLine(socket, value) {
  socket.write(`${JSON.stringify(value)}\n`);
}

export function textFromPrompt(prompt) {
  const blocks = Array.isArray(prompt) ? prompt : [];
  const texts = blocks.filter((block) => block?.type === "text" && typeof block.text === "string");
  return texts.at(-1)?.text ?? "";
}

export function attachmentsFromPrompt(prompt) {
  const blocks = Array.isArray(prompt) ? prompt : [];
  return blocks.filter((block) => block?._meta?.attachmentId).map((block) => {
    const id = block._meta.attachmentId;
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Attachment identity is invalid.");
    let content;
    if (block.type === "resource" && typeof block.resource?.text === "string") content = Buffer.from(block.resource.text, "utf8");
    else if (block.type === "resource" && typeof block.resource?.blob === "string") content = Buffer.from(block.resource.blob, "base64");
    else if (block.type === "image" && typeof block.data === "string") content = Buffer.from(block.data, "base64");
    else throw new Error("Attachment content block is invalid.");
    return { id, content };
  });
}
