import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const SAFE_AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WILDCARD_HOSTS = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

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
  if (typeof config.listenHost !== "string" || !config.listenHost) {
    fail("listenHost is required; choose an explicit interface such as 127.0.0.1 or a Tailscale address.");
  }
  if (CONTROL_CHARS.test(config.listenHost)) fail("listenHost must be a single host.");
  if (WILDCARD_HOSTS.has(config.listenHost) && config.allowWildcardBind !== true) {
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
